import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { isProtectedSourcePath } from '../../security/protectedPaths.js';
import { hashIndexStateContent, type IndexStateFile } from '../../mcp/indexStateStore.js';
import { CONTEXT_IGNORE_FILE_NAMES, GITIGNORE_FILE_NAME } from '../discovery/ignoreCompiler.js';
import { buildGenerationFingerprint } from '../discovery/discoveryManifest.js';
import { resolveGraphCanonicalManifest } from './discoveryAdapter.js';

export const PREVIOUS_GRAPH_ENGINE = 'heuristic-symbol-graph-v1';
export const PREVIOUS_LANGUAGE_MATRIX = ['typescript', 'tsx', 'python', 'go', 'rust', 'java', 'csharp'] as const;
// An interactive read must never trigger an unbounded full reindex.
// Larger workspaces use the existing explicit indexing operation.
const MAX_FILES = 2048;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 32768;

function reject(): never { throw new Error('Graph upgrade proof unavailable.'); }

async function readBounded(absolute: string, root: string, limit: number, assertCurrent: () => void): Promise<Buffer> {
  assertCurrent();
  const target = await fs.promises.realpath(absolute);
  // symlinked ancestors or leaf cannot broaden the read (accept a symlinked
  // workspace itself by starting discovery from its real root).
  const relative = path.relative(root, target);
  if (path.relative(absolute, target) !== '' || !relative || relative === '..' ||
      relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) reject();
  const st = await fs.promises.lstat(target);
  if (!st.isFile() || st.size > limit) reject();
  assertCurrent();
  const fd = await fs.promises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const opened = await fd.stat();
    if (!opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev || opened.size !== st.size) reject();
    const bytes = Buffer.allocUnsafe(st.size + 1);
    let count = 0;
    while (count < bytes.length) {
      assertCurrent();
      const { bytesRead } = await fd.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    const end = await fd.stat();
    if (count !== st.size || end.size !== st.size || end.ctimeMs !== opened.ctimeMs || end.mtimeMs !== opened.mtimeMs ||
        path.relative(await fs.promises.realpath(absolute), target) !== '') reject();
    assertCurrent();
    return bytes.subarray(0, count);
  } finally { await fd.close(); }
}

/** At-use receipts are only for bounded files already proven by hydration.
 * The byte check does not trust size/mtime, never follows aliases, and cannot
 * acquire source text or trigger a fresh workspace walk. */
function receiptsCurrent(workspace: string, root: string, receipts: ReadonlyMap<string, Buffer | null>): boolean {
  try {
    if (path.relative(root, fs.realpathSync(workspace)) !== '') return false;
    for (const [absolute, expected] of receipts) {
      const initial = fs.lstatSync(absolute, {throwIfNoEntry:false});
      if (expected === null) {
        if (initial) return false;
        continue;
      }
      if (!initial?.isFile() || initial.size !== expected.length ||
          path.relative(absolute, fs.realpathSync(absolute)) !== '') return false;
      const fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      try {
        const before = fs.fstatSync(fd);
        if (!before.isFile() || before.dev !== initial.dev || before.ino !== initial.ino ||
            before.size !== expected.length) return false;
        const actual = Buffer.allocUnsafe(expected.length + 1);
        let size = 0;
        while (size < actual.length) {
          const count = fs.readSync(fd, actual, size, actual.length-size, size);
          if (count === 0) break;
          size += count;
        }
        const after = fs.fstatSync(fd);
        const named = fs.lstatSync(absolute, {throwIfNoEntry:false});
        if (!named?.isFile() || named.dev !== after.dev || named.ino !== after.ino ||
            named.size !== after.size || named.mtimeMs !== after.mtimeMs || named.ctimeMs !== after.ctimeMs ||
            before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
            path.relative(absolute, fs.realpathSync(absolute)) !== '' ||
            size !== expected.length || !actual.subarray(0,size).equals(expected)) return false;
      } finally { fs.closeSync(fd); }
    }
    return path.relative(root, fs.realpathSync(workspace)) === '';
  } catch { return false; }
}

/** Metadata is small. Never deserialize an unbounded or linked metadata
 * file just to discover its engine version. Preserve its exact old bytes. */
export async function readHydrationMetadata<T>(workspace: string, filename: string):
  Promise<{ metadata: T; artifactCurrent: () => boolean } | null> {
  try {
    const root = await fs.promises.realpath(workspace);
    const target = path.resolve(root, path.relative(workspace, filename));
    const bytes = await readBounded(target, root, 64 * 1024, () => {});
    const receipts = new Map([[target,bytes]]);
    return {metadata: JSON.parse(bytes.toString('utf8')) as T,
      artifactCurrent: () => receiptsCurrent(workspace,root,receipts)};
  } catch { return null; }
}

export type UpgradeReadPolicy = (inputs: ReadonlyMap<string, string | null>) =>
  (relative: string, directory: boolean) => boolean;

export async function captureLegacyProjection(workspace: string, indexStatePath: string, workspaceFingerprint: string,
  manifestGeneration: string, assertCurrent: () => void, policy?: UpgradeReadPolicy) {
  if (!/^[a-f0-9]{64}$/.test(manifestGeneration)) reject();
  assertCurrent();
  const root = await fs.promises.realpath(workspace);
  const relativeIndex = path.relative(workspace, indexStatePath);
  if (relativeIndex !== '.context-engine-index-state.json') reject();
  const initial = await readBounded(path.join(root, relativeIndex), root, MAX_FILE_BYTES, assertCurrent);
  const state = JSON.parse(initial.toString('utf8')) as IndexStateFile;
  if (!state || state.schema_version !== 2 || state.workspace_fingerprint !== workspaceFingerprint ||
      state.provider_id !== 'local_native' || !state.files || typeof state.files !== 'object' || Array.isArray(state.files)) reject();

  const hashes = new Map<string, string>();
  for (const [name, file] of Object.entries(state.files)) {
    // Only use sidecar keys for exact lookup, never to open source paths.
    const key = name.replace(/\\/g, '/');
    if (!file || !/^[a-f0-9]{64}$/.test(file.hash) || hashes.has(key) || isProtectedSourcePath(key)) reject();
    hashes.set(key, file.hash);
  }
  if (!hashes.size || hashes.size > MAX_FILES || state.generation_fingerprint !== buildGenerationFingerprint(
    Object.entries(state.files).map(([p,v]) => ({ path:p, hash:v.hash })))) reject();

  // IndexStatus uses slash-normalized relative paths and the index-state
  // content-hash domain (which can normalize CRLF), not raw manifest hashes.
  const indexGeneration = buildGenerationFingerprint([...hashes].map(([path, hash]) => ({ path, hash })));
  const text = new Map<string, string>();
  let initialPolicy: string | undefined;
  // Bounded index state plus three policy files, all exact original bytes.
  const receipts = new Map<string,Buffer|null>([[path.join(root,relativeIndex), initial]]);
  let boundManifest: string | null = null;
  async function verify(retain: boolean) {
    let bytes = 0, files = 0, entries = 0, seenIndexed = 0;
    const ignoreFiles = new Map<string,string|null>();
    for (const name of [GITIGNORE_FILE_NAME, ...CONTEXT_IGNORE_FILE_NAMES]) {
      try {
        const absolute = path.join(root,name);
        const bytes = await readBounded(absolute, root, 64 * 1024, assertCurrent);
        if (retain) receipts.set(absolute,bytes);
        else if (!receipts.get(absolute)?.equals(bytes)) reject();
        const content = new TextDecoder('utf-8', { fatal:true }).decode(bytes);
        if (content.includes('\0')) reject();
        ignoreFiles.set(name, content);
      }
      catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
        if (retain) receipts.set(path.join(root,name),null);
        else if (receipts.get(path.join(root,name)) !== null) reject();
        ignoreFiles.set(name,null);
      }
    }
    const allows = policy?.(ignoreFiles);
    let masked = false;
    const manifest = await resolveGraphCanonicalManifest({ workspacePath: workspace, strictCapture: {
      ignoreFiles,
      allowsEntry(relative, directory) {
        assertCurrent();
        if (!allows || allows(relative, directory)) return true;
        masked = true;
        return false;
      },
      countEntries(count) {
        entries += count;
        if (entries > MAX_ENTRIES) reject();
        if (entries === 1 || entries % 64 === 0) assertCurrent();
      },
      async hashFile(_absolute, relative) {
        assertCurrent();
        // Require exact set equality before opening a new or unindexed file.
        if (++files > MAX_FILES || !hashes.has(relative) || isProtectedSourcePath(relative)) reject();
        const data = await readBounded(path.join(root, relative), root, Math.min(MAX_FILE_BYTES, MAX_BYTES-bytes), assertCurrent);
        assertCurrent();
        bytes += data.byteLength;
        const expected = hashes.get(relative);
        if (expected) {
          const value = data.toString('utf8');
          if (hashIndexStateContent(value) !== expected) reject();
          if (retain) text.set(relative, value);
          seenIndexed++;
        }
        // Only bytes in the current AND previously indexed projection were read.
        return createHash('sha256').update(data).digest('hex');
      },
    }});
    assertCurrent();
    if (!manifest || (!retain && initialPolicy !== manifest.source_fingerprint) ||
        (!masked && manifest.generation_fingerprint !== manifestGeneration) || seenIndexed !== hashes.size ||
        !initial.equals(await readBounded(path.join(root, relativeIndex), root, MAX_FILE_BYTES, assertCurrent))) reject();
    const bound = masked ? null : manifestGeneration;
    if (!retain && bound !== boundManifest) reject();
    boundManifest = bound;
    initialPolicy = manifest.source_fingerprint;
    return new Map(manifest.files.map(f => [f.path,f.hash]));
  }
  const rawHashes = await verify(true);
  return { hashes, rawHashes, text, boundManifest, indexGeneration, verify: () => verify(false),
    artifactCurrent: () => receiptsCurrent(workspace,root,receipts) };
}
