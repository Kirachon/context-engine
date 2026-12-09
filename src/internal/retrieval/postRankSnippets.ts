import fs from 'node:fs';
import path from 'node:path';
import type { ContextServiceClient, SearchResult } from '../../mcp/serviceClient.js';
import { matchesNormalizedPathScope } from '../../mcp/tooling/pathScope.js';
import { isGeneratedFilePath, isLikelyBinaryBuffer } from '../../security/contextPolicy.js';
import { isSecretLikePath, scanContentForSecrets } from '../../security/secretScanner.js';
import { normalizeWorkspaceRelativePath } from '../../workspace/pathValidation.js';
import { checkPathEligibility } from '../discovery/discoveryManifest.js';
import { compileIgnoreRulesFromContents, CONTEXT_IGNORE_FILE_NAMES, GITIGNORE_FILE_NAME } from '../discovery/ignoreCompiler.js';
import { queryEvidenceTerms, selectRelatedSnippets, type Range } from './relatedSnippetWindows.js';
import type { InternalRetrieveOptions } from '../handlers/types.js';

const MAX_ROWS = 8;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_WINDOW_BYTES = 3_000;
const MAX_RESPONSE_BYTES = 20_000;

const CODE_PATH = /\.(?:[cm]?[jt]sx?|py|go|rs|c|cc|cpp|h|hpp|cs|java|rb|swift|kt|kts|php)$/i;

type Client = Pick<ContextServiceClient, 'getWorkspacePath' | 'getRootsManager' | 'getActiveRetrievalProviderId'>;

function parseRange(value: string | undefined): [number, number] | null {
  const m = /^([1-9]\d{0,6})(?:-([1-9]\d{0,6}))?$/.exec(value ?? '');
  if (!m) return null;
  const first = Number(m[1]), last = Number(m[2] ?? m[1]);
  return last >= first && last - first < 100 ? [first, last] : null;
}

// A full index chunk can have a shortened preview. A free-standing preview
// must be found literally, not guessed from tokens or a ranker's path alone.
function matchesSource(preview: string, segment: string, indexed: boolean): boolean {
  const normalized = preview.replace(/\r\n/g, '\n').trim();
  if (normalized.length < 16) return false;
  if (segment.includes(normalized)) return true;
  if (!indexed || !normalized.includes('…')) return false;
  const pieces = normalized.split('…').map(s => s.trim()).filter(Boolean);
  if (!pieces.length || pieces.some(s => s.length < 12)) return false;
  let pos = 0;
  return pieces.every(s => {
    const found = segment.indexOf(s, pos);
    if (found < 0) return false;
    pos = found + s.length;
    return true;
  });
}

// Read only an already-verified, bounded regular file. A policy file is read
// via this same descriptor path: there is no second open to compile its rules.
async function readSnapshot(root: string, relative: string, maxBytes: number, allowed: () => boolean): Promise<{ bytes: Buffer; mtime: number } | null> {
  const file = path.join(root, relative);
  if (!allowed() || await fs.promises.realpath(file) !== file) return null;
  const h = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = await h.stat();
    if (!stat.isFile() || stat.size > maxBytes || !stat.ino || stat.nlink !== 1) return null;
    const verified = async () => {
      if (!allowed() || await fs.promises.realpath(file) !== file) return false;
      const current = await fs.promises.lstat(file);
      return current.isFile() && current.dev === stat.dev && current.ino === stat.ino &&
        current.size === stat.size && current.mtimeMs === stat.mtimeMs && current.ctimeMs === stat.ctimeMs;
    };
    if (!await verified()) return null;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await h.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    if (!await verified()) return null;
    return { bytes, mtime: stat.mtimeMs };
  } finally { await h.close(); }
}

async function readSource(root: string, relative: string, allowed: () => boolean) {
  const snap = await readSnapshot(root, relative, MAX_FILE_BYTES, allowed);
  if (!snap || isLikelyBinaryBuffer(snap.bytes)) return null;
  const source = snap.bytes.toString('utf8');
  if (source.includes('\uFFFD') || scanContentForSecrets(source).contentHasSecrets) return null;
  return { lines: source.split(/\r?\n/), mtime: snap.mtime };
}

async function readPolicy(root: string): Promise<Map<string, string> | null> {
  const files = new Map<string, string>();
  for (const name of [GITIGNORE_FILE_NAME, ...CONTEXT_IGNORE_FILE_NAMES]) {
    try {
      // A dangling symlink is not evidence of an absent policy.
      const stat = await fs.promises.lstat(path.join(root, name));
      if (!stat.isFile() || stat.size > 64 * 1024) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      files.set(name, '');
      continue;
    }
    const snap = await readSnapshot(root, name, 64 * 1024, () => true);
    if (!snap || snap.bytes.includes(0)) return null;
    const content = snap.bytes.toString('utf8');
    if (content.includes('\uFFFD')) return null;
    files.set(name, content);
  }
  return files;
}

/** Operates on a fixed final ranking; never mutates or caches the input rows. */
const verifiedRows = new WeakSet<object>();
export function hasVerifiedRelatedSnippets(row: object): boolean {
  return verifiedRows.has(row);
}

export async function expandRankedSnippets(
  query: string, rows: SearchResult[], client: Client, options?: InternalRetrieveOptions
): Promise<SearchResult[]> {
  if (!rows.length || options?.signal?.aborted) return rows;
  const budget = Math.min(MAX_RESPONSE_BYTES, options?.maxOutputLength ?? MAX_RESPONSE_BYTES);
  if (!Number.isSafeInteger(budget) || budget <= 0) return rows;
  const terms = queryEvidenceTerms(query);
  if (!terms.length || rows.some(r => r.related_snippets !== undefined)) return rows;
  let room = budget - rows.reduce((sum, r) => sum + Buffer.byteLength(r.content), 0);
  if (room <= 0) return rows; // Never discard baseline evidence to make room.
  try {
    if (client.getActiveRetrievalProviderId?.() !== 'local_native' || typeof client.getRootsManager !== 'function') return rows;
    const root = await fs.promises.realpath(client.getWorkspacePath());
    const policy = await readPolicy(root);
    if (!policy) return rows;
    const rules = compileIgnoreRulesFromContents({ workspacePath: root }, policy);
    const seen = new Map<string, Awaited<ReturnType<typeof readSource>>>();
    const out = rows.slice();
    const occupied = new Map<string, Range[]>();
    for (const r of rows) {
      const range = parseRange(r.lines), key = r.path.replace(/\\/g, '/');
      if (range) occupied.set(key, [...(occupied.get(key) ?? []), range]);
    }
    const enriched = new Set<string>();
    for (let i = 0; i < Math.min(rows.length, MAX_ROWS) && room > 0; i++) {
      if (options?.signal?.aborted) return rows;
      const r = rows[i];
      const range = parseRange(r.lines);
      if (!range || !CODE_PATH.test(r.path) || isSecretLikePath(r.path) || isGeneratedFilePath(r.path) ||
          !matchesNormalizedPathScope(r.path, options)) continue;
      try {
        const rel = normalizeWorkspaceRelativePath(r.path);
        if (rel !== r.path.replace(/\\/g, '/') || /[:%\x00-\x1f]/.test(rel) || rel.split('/').some(part => part.startsWith('.'))) continue;
        const allowed = () => client.getRootsManager()?.isRelativePathAllowed(rel) ?? true;
        if (enriched.has(rel) || !allowed()) continue;
        if (!seen.has(rel)) {
          seen.set(rel, null);
          if ((await checkPathEligibility(root, rel, rules)).eligible) seen.set(rel, await readSource(root, rel, allowed));
        }
        const src = seen.get(rel);
        const at = Date.parse(r.retrievedAt ?? '');
        if (!src || !Number.isFinite(at) || src.mtime > at || !allowed()) continue;
        const [first, last] = range;
        if (last > src.lines.length) continue;
        const indexed = r.chunkId === r.path + '#L' + first + '-L' + last;
        if (r.chunkId && !indexed) continue;
        if (!matchesSource(r.content, src.lines.slice(first-1,last).join('\n'), indexed)) continue;
        const extras = selectRelatedSnippets(src.lines, terms, occupied.get(rel) ?? [range], Math.min(MAX_WINDOW_BYTES,room));
        if (extras.length) {
          out[i] = { ...r, related_snippets: extras };
          verifiedRows.add(out[i]);
          enriched.add(rel);
          room -= extras.reduce((n, value) => n + Buffer.byteLength(value.content), 0);
        }
      } catch { /* Missing, stale, disallowed, or unreadable: preserve original. */ }
    }
    if (out.every((row, i) => row === rows[i])) return rows;
    const finalPolicy = await readPolicy(root);
    if (!finalPolicy || [...policy].some(([name, content]) => finalPolicy.get(name) !== content)) return rows;
    const manager = client.getRootsManager();
    if (manager && out.some((row, i) => row !== rows[i] && !manager.isRelativePathAllowed(normalizeWorkspaceRelativePath(row.path)))) return rows;
    return options?.signal?.aborted ? rows : out;
  } catch { return rows; }
}

