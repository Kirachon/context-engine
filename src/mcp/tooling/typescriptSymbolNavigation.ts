import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type ts from 'typescript';
import { envBool } from '../../config/env.js';
import { visitEligibleWorkspaceFiles } from '../../internal/discovery/discoveryManifest.js';
import { compileIgnoreRules } from '../../internal/discovery/ignoreCompiler.js';
import { normalizeWorkspaceRelativePath } from '../../workspace/pathValidation.js';
import type { ContextServiceClient, SymbolDefinitionKind } from '../serviceClient.js';
import { matchesNormalizedPathScope, type PathScopeInput } from './pathScope.js';

const MAX_FILES = 1500;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const sourceFile = /\.(?:ts|tsx|mts|cts)$/i;
const metadataFile = /(?:^|\/)(?:package\.json|tsconfig(?:\.[\w.-]+)?\.json)$/i;
const caseKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
const absoluteKey = (value: string) => caseKey(path.resolve(value));
const samePath = (left: string, right: string) => absoluteKey(left) === absoluteKey(right);
const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');
const inside = (root: string, file: string) => {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
};

export interface SymbolLocation {
  path: string;
  line: number;
  column: number;
}

interface NavigationRow {
  path: string;
  line: number;
  column: number;
  startLine: number;
  endLine: number;
  snippet: string;
  kind: SymbolDefinitionKind;
}

type Session = { fingerprint: string; service: ts.LanguageService };
const sessions = new WeakMap<ContextServiceClient, Session>();

export function isTypeScriptSymbolNavigationEnabled(): boolean {
  return envBool('CE_TYPESCRIPT_SYMBOL_NAVIGATION', false) && !envBool('CE_ROLLOUT_KILL_SWITCH', false);
}

export function validateSymbolLocation(value: SymbolLocation): SymbolLocation {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.path !== 'string' || value.path.length > 1024
    || Object.keys(value).some(key => !['path', 'line', 'column'].includes(key))
    || !Number.isSafeInteger(value.line) || value.line < 1
    || !Number.isSafeInteger(value.column) || value.column < 1
    || value.path.split(/[\\/]/).includes('..') || /[:\x00-\x1f]/.test(value.path)) {
    throw new Error('Invalid location: use a workspace-relative path and positive integer line and column.');
  }
  return { path: normalizeWorkspaceRelativePath(value.path, 'location.path'), line: value.line, column: value.column };
}

function kindFor(kind: string): SymbolDefinitionKind {
  switch (kind) {
    case 'class': case 'function': case 'interface': case 'type': case 'enum': case 'const': case 'method':
      return kind;
    default: return 'unknown';
  }
}

function readSnapshotFile(filename: string, maxBytes: number): Buffer {
  const resolved = fs.realpathSync(filename);
  if (!samePath(filename, resolved)) throw new Error('Indirect source path.');
  const before = fs.lstatSync(filename, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(maxBytes)) throw new Error('Unsupported source file.');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filename, flags);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.ino !== before.ino || stat.size !== before.size) {
      throw new Error('Source path changed during snapshot.');
    }
    if (stat.dev !== before.dev) {
      // Older Windows libuv versions derive st_dev differently for path and
      // handle stats. Compare full IDs from *two handles*, not just low bits.
      if (process.platform !== 'win32' || stat.ino === 0n || stat.dev === 0n
        || !samePath(filename, fs.realpathSync(filename))) throw new Error('Source identity mismatch.');
      const verifyFd = fs.openSync(filename, flags);
      try {
        const verify = fs.fstatSync(verifyFd, { bigint: true });
        if (!verify.isFile() || stat.dev !== verify.dev || stat.ino !== verify.ino) {
          throw new Error('Source identity mismatch.');
        }
      } finally { fs.closeSync(verifyFd); }
    }
    // before.size is budget-checked; exact equality above bounds this conversion.
    const size = Number(stat.size);
    const bytes = Buffer.allocUnsafe(size + 1);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const after = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(filename, { bigint: true });
    if (length !== size || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs
      || !current.isFile() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino
      || !samePath(filename, fs.realpathSync(filename))) throw new Error('Source changed during snapshot.');
    return bytes.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

function createSession(
  compiler: typeof ts, config: string, root: string, files: Map<string, string>, names: string[], fingerprint: string
): Session | null {
  // The compiler sees only immutable workspace snapshots and its bundled standard library.
  const lib = path.dirname(compiler.getDefaultLibFilePath({}));
  const trustedLibrary = (file: string) =>
    samePath(path.dirname(file), lib) && /^lib(?:\.[\w.-]+)?\.d\.ts$/i.test(path.basename(file));
  const readFile = (file: string) =>
    files.get(absoluteKey(file)) ?? (trustedLibrary(file) ? compiler.sys.readFile(file) : undefined);
  const fileExists = (file: string) =>
    files.has(absoluteKey(file)) || (trustedLibrary(file) && compiler.sys.fileExists(file));
  const directories = new Set<string>();
  for (const name of names) {
    for (let dir = path.dirname(name); inside(root, dir); dir = path.dirname(dir)) {
      directories.add(absoluteKey(dir));
      if (samePath(dir, root)) break;
    }
  }
  const directoryExists = (dir: string) => directories.has(absoluteKey(dir)) || samePath(dir, lib);
  const readDirectory: ts.ParseConfigHost['readDirectory'] = (dir, extensions, excludes, includes, depth) => {
    // TypeScript's in-memory-host file matcher respects tsconfig include/exclude and depth.
    const filesByDirectory = new Map<string, { files: string[]; directories: string[] }>();
    const entry = (p: string) => {
      const key = absoluteKey(p);
      const value = filesByDirectory.get(key) ?? { files: [], directories: [] };
      filesByDirectory.set(key, value);
      return value;
    };
    for (const f of names) entry(path.dirname(f)).files.push(path.basename(f));
    for (const d of directories) if (!samePath(d, root)) entry(path.dirname(d)).directories.push(path.basename(d));
    const matchFiles = (compiler as typeof ts & {
      matchFiles: (dir: string, ext: readonly string[], ex: readonly string[] | undefined,
        inc: readonly string[] | undefined, sensitive: boolean, cwd: string, depth: number | undefined,
        entries: (dir: string) => { files: string[]; directories: string[] }, realpath: (file: string) => string) => string[];
    }).matchFiles;
    return matchFiles(dir, extensions ?? [], excludes, includes, compiler.sys.useCaseSensitiveFileNames,
      root, depth, p => filesByDirectory.get(absoluteKey(p)) ?? { files: [], directories: [] }, p => p);
  };
  const parsed = compiler.getParsedCommandLineOfConfigFile(config, {
    allowJs: false, plugins: [], types: [], noEmit: true,
  }, { readFile, fileExists, useCaseSensitiveFileNames: compiler.sys.useCaseSensitiveFileNames,
    readDirectory, getCurrentDirectory: () => root, onUnRecoverableConfigFileDiagnostic: () => {} });
  if (!parsed || parsed.errors.length || parsed.projectReferences?.length) return null;
  const service = compiler.createLanguageService({
    getScriptFileNames: () => parsed.fileNames.filter(fileExists),
    getCompilationSettings: () => parsed.options,
    getScriptVersion: () => '1',
    getScriptSnapshot(file) {
      const text = readFile(file);
      return text === undefined ? undefined : compiler.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => root,
    getDefaultLibFileName: options => compiler.getDefaultLibFilePath(options),
    readFile, fileExists, directoryExists, useCaseSensitiveFileNames: () => compiler.sys.useCaseSensitiveFileNames,
  });
  return { fingerprint, service };
}

/** Exact cursor identity only. Empty results must not fall back to a different same-name symbol. */
export async function lookupTypeScriptSymbol(
  client: ContextServiceClient, options: {
    location: SymbolLocation; symbol: string; kind: 'definition' | 'references'; scope: PathScopeInput; topK: number;
  }
): Promise<NavigationRow[]> {
  const { location, symbol, kind, scope, topK } = options;
  if (!sourceFile.test(location.path)) return [];
  try {
    const root = fs.realpathSync(client.getWorkspacePath());
    const manager = client.getRootsManager();
    const rootList = () => manager?.isEnforcementActive() ? [...manager.getAllowedRoots()] : [root];
    const roots = rootList().filter(p => inside(root, p) && samePath(p, fs.realpathSync(p)));
    const policy = JSON.stringify(rootList());
    const allowed = (p: string) => inside(root, p) && (manager?.isAbsolutePathAllowed(p) ?? true);
    const target = path.resolve(root, location.path);
    if (!roots.length || !allowed(target)) return [];
    const ignores = compileIgnoreRules({ workspacePath: root }).ruleFingerprint;
    const files = new Map<string, string>();
    const names: string[] = [];
    const hasher = createHash('sha256');
    let remaining = MAX_PROJECT_BYTES;
    await visitEligibleWorkspaceFiles({ workspacePath: root, indexingRoots: roots }, async (file, rel) => {
      if ((!metadataFile.test(rel) && !sourceFile.test(rel)) || !allowed(file) || files.has(absoluteKey(file))) return;
      if (files.size >= MAX_FILES) throw new Error('TypeScript navigation file budget exceeded.');
      const bytes = readSnapshotFile(file, Math.min(remaining, MAX_FILE_BYTES));
      remaining -= bytes.length;
      files.set(absoluteKey(file), bytes.toString('utf8').replace(/^\uFEFF/, ''));
      names.push(file);
      hasher.update(JSON.stringify([rel, bytes.length])).update(bytes);
    }, MAX_ENTRIES);
    if (!files.has(absoluteKey(target)) || JSON.stringify(rootList()) !== policy
      || compileIgnoreRules({ workspacePath: root }).ruleFingerprint !== ignores) return [];
    let config: string | undefined;
    for (let dir = path.dirname(target); inside(root, dir); dir = path.dirname(dir)) {
      const candidate = path.join(dir, 'tsconfig.json');
      if (files.has(absoluteKey(candidate))) { config = candidate; break; }
      if (samePath(dir, root)) break;
    }
    if (!config) return [];
    const compiler = (await import('typescript')).default;
    if (JSON.stringify(rootList()) !== policy) return [];
    const fingerprint = hasher.update(JSON.stringify([absoluteKey(config), policy, ignores])).digest('hex');
    let session: Session | null | undefined = sessions.get(client);
    if (session?.fingerprint !== fingerprint) {
      session?.service.dispose();
      sessions.delete(client);
      session = createSession(compiler, config, root, files, names, fingerprint);
      if (!session) return [];
      sessions.set(client, session);
    }
    const program = session.service.getProgram();
    const source = program?.getSourceFile(target);
    if (!program || !source) return [];
    const lineStarts = source.getLineStarts();
    const beginning = lineStarts[location.line - 1];
    if (beginning === undefined) return [];
    const end = lineStarts[location.line] ?? source.text.length;
    const pos = beginning + location.column - 1;
    if (pos >= end || /[\r\n]/.test(source.text[pos] ?? '')) return [];
    let token: ts.Node = source;
    for (;;) {
      const next = token.forEachChild(node => node.getStart(source) <= pos && pos < node.getEnd() ? node : undefined);
      if (!next) break;
      token = next;
    }
    if (!compiler.isIdentifier(token) || token.text !== symbol) return [];
    const checker = program.getTypeChecker();
    const resolved = checker.getSymbolAtLocation(token);
    if (!resolved || (resolved.flags & compiler.SymbolFlags.Alias
      && !checker.getAliasedSymbol(resolved).declarations?.length)) return [];
    const spanKey = (file: string, span: ts.TextSpan) => JSON.stringify([absoluteKey(file), span.start, span.length]);
    const groups = kind === 'references' ? session.service.findReferences(target, pos) ?? [] : [];
    // isDefinition is not supplied consistently when starting from a usage.
    const declarationSpans = new Set(groups.map(group => spanKey(group.definition.fileName, group.definition.textSpan)));
    for (const declaration of [
      ...(resolved.declarations ?? []),
      ...(resolved.flags & compiler.SymbolFlags.Alias ? checker.getAliasedSymbol(resolved).declarations ?? [] : []),
    ]) {
      const name = (declaration as ts.NamedDeclaration).name;
      if (name && !compiler.isExportSpecifier(declaration)) {
        const file = declaration.getSourceFile();
        declarationSpans.add(spanKey(file.fileName, { start: name.getStart(file), length: name.getWidth(file) }));
      }
    }
    const raw = kind === 'definition'
      ? session.service.getDefinitionAtPosition(target, pos)
      : groups.flatMap(group => group.references.filter(ref =>
        !ref.isDefinition && !declarationSpans.has(spanKey(ref.fileName, ref.textSpan))));
    const seen = new Set<string>();
    const rows: Array<Omit<NavigationRow, 'snippet' | 'startLine' | 'endLine'> & { source: ts.SourceFile }> = [];
    const accessible = new Map<string, boolean>();
    for (const hit of raw ?? []) {
      const hitKey = absoluteKey(hit.fileName);
      if (!accessible.has(hitKey)) accessible.set(hitKey, files.has(hitKey) && allowed(hit.fileName));
      if (!accessible.get(hitKey)) continue;
      const file = relative(root, hit.fileName);
      if (!matchesNormalizedPathScope(file, scope)) continue;
      const hitSource = program.getSourceFile(hit.fileName);
      if (!hitSource) continue;
      const { line, character } = hitSource.getLineAndCharacterOfPosition(hit.textSpan.start);
      const key = JSON.stringify([caseKey(file), line, character]);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ path: file, line: line + 1, column: character + 1, source: hitSource,
        kind: 'kind' in hit && typeof hit.kind === 'string' ? kindFor(hit.kind) : 'unknown' });
      if (kind === 'definition') break;
    }
    return rows.sort((a,b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column)
      .slice(0, topK).map(({source, ...row}) => {
        const lines = source.getLineStarts();
        const first = Math.max(0, row.line - 2);
        const last = Math.min(lines.length, row.line + 1);
        const snippet = lines.slice(first, last).map((start, i) => {
          const end = lines[first + i + 1] ?? source.text.length;
          return source.text.slice(start, Math.min(end, start + 400)).replace(/[\r\n]+$/, '');
        }).join('\n');
        return { ...row, snippet, startLine: first + 1, endLine: last };
      });
  } catch {
    return [];
  }
}
