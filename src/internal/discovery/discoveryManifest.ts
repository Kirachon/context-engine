/**
 * R3a — canonical discovery manifest production.
 *
 * Produces one versioned, deterministic eligible-file manifest (workspace,
 * schema, source, and generation fingerprints) for a workspace, using the
 * standalone ignore compiler and eligibility allowlist in this directory.
 *
 * Scope note: this module only *produces* manifests. No existing consumer
 * (file watcher, chunk/vector store, or graph store) is wired to read from
 * it in this task -- that migration is tracked separately as R3b1-3.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { buildIndexStateWorkspaceFingerprint } from '../../mcp/indexStateStore.js';
import { ELIGIBLE_FILE_TYPES_ENGINE_VERSION, isEligibleFileName } from './eligibleFileTypes.js';
import {
  compileIgnoreRules,
  IGNORE_RULE_ENGINE_VERSION,
  normalizeDiscoveryPath,
  stableHash,
  type CompiledIgnoreRules,
  type IgnoreCompilerOptions,
} from './ignoreCompiler.js';

export const DISCOVERY_MANIFEST_SCHEMA_VERSION = 1;

export interface DiscoveryManifestFileEntry {
  readonly path: string;
  readonly hash: string;
}

export interface DiscoveryManifest {
  readonly manifest_version: number;
  readonly generated_at: string;
  readonly workspace_fingerprint: string;
  readonly schema_fingerprint: string;
  readonly source_fingerprint: string;
  readonly generation_fingerprint: string;
  readonly roots: readonly string[];
  readonly file_count: number;
  readonly files: readonly DiscoveryManifestFileEntry[];
}

export type DiscoveryIgnoreOptions = Omit<IgnoreCompilerOptions, 'workspacePath'>;

/** Internal strict proof policy. Never use timestamps as content evidence. */
export interface StrictDiscoveryVerification {
  readonly expectedRawHash: (relativePath: string) => string | undefined;
  readonly signal?: AbortSignal;
  readonly hashConcurrency?: 4 | 8 | 16;
  /** Cooperative bounded reads only on positively identified local Linux filesystems. */
  readonly cooperativeLocalReads?: boolean;
}

/** A bounded reader can capture the very bytes whose digest enters the manifest.
 * It runs only for canonically eligible paths in strict (fail-closed) discovery. */
export interface StrictDiscoveryCapture {
  readonly ignoreFiles: ReadonlyMap<string, string | null>;
  allowsEntry(relative: string, directory: boolean): boolean;
  countEntries(count: number): void;
  hashFile(absolute: string, relative: string): Promise<string>;
}

export interface RunDiscoveryOptions {
  readonly strictCapture?: StrictDiscoveryCapture;
  readonly workspacePath: string;
  /** Absolute directories to walk. Defaults to `[workspacePath]` when omitted/empty. */
  readonly indexingRoots?: readonly string[];
  readonly ignore?: DiscoveryIgnoreOptions;
  /** Publication consumers must distinguish unreadable entries from deletions. */
  readonly readMode?: 'strict' | 'best-effort';
  readonly strictVerification?: StrictDiscoveryVerification;
}

export interface DiscoveryRunResult {
  readonly ignoreRules: CompiledIgnoreRules;
  readonly roots: readonly string[];
  readonly files: readonly DiscoveryManifestFileEntry[];
}

export interface DiscoveryChangeSet {
  readonly added?: readonly string[];
  readonly removed?: readonly string[];
  readonly mutated?: readonly string[];
}

export type PathEligibilityReason =
  | 'invalid_path'
  | 'excluded_ancestor'
  | 'ignored'
  | 'not_eligible_type'
  | 'missing'
  | 'symlink'
  | 'not_a_file';

export interface PathEligibilityResult {
  readonly eligible: boolean;
  readonly reason?: PathEligibilityReason;
}

function isDirectorySegmentExcluded(
  ignoreRules: CompiledIgnoreRules,
  relativeDirPath: string,
  dirName: string
): boolean {
  if (ignoreRules.isDirectoryNameExcluded(dirName)) return true;
  if (ignoreRules.isHiddenEntryExcluded(dirName)) return true;
  return ignoreRules.matchesIgnoreRule(relativeDirPath, 'directory');
}

function isFileSegmentExcluded(
  ignoreRules: CompiledIgnoreRules,
  relativeFilePath: string,
  fileName: string
): boolean {
  if (ignoreRules.isHiddenEntryExcluded(fileName)) return true;
  return ignoreRules.matchesIgnoreRule(relativeFilePath, 'file');
}

async function hashFileContent(absolutePath: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const contents = signal ? await fs.promises.readFile(absolutePath, { signal }) : await fs.promises.readFile(absolutePath);
    return crypto.createHash('sha256').update(contents).digest('hex');
  } catch {
    return null;
  }
}

// Only strict graph discovery overlaps reads. Flush before descending so
// neither the number of in-flight files nor the buffers multiply with depth.
const STRICT_HASH_BATCH_SIZE = 4;
const PARALLEL_FILE_LIMIT = 1024 * 1024;

type HashCandidate = { absolutePath: string; relativePath: string };

// Small raw proofs on known local Linux filesystems avoid per-file libuv
// scheduling overhead. Unknown/network filesystems, Windows, and large files
// retain the asynchronous verifier. The event loop yields after each batch
// and after a 4ms slice; a single slow OS operation is not preemptible.
const LOCAL_LINUX_FS_TYPES = new Set([0xef53, 0x58465342, 0x794c7630, 0x01021994]);
const SMALL_PROOF_LIMIT = 64 * 1024;

async function cooperativeProofDevice(workspacePath: string, verification?: StrictDiscoveryVerification): Promise<number | undefined> {
  if (!verification?.cooperativeLocalReads || process.platform !== 'linux' ||
      typeof fs.promises.statfs !== 'function' || typeof fs.constants.O_NOFOLLOW !== 'number' ||
      typeof fs.constants.O_NONBLOCK !== 'number') return undefined;
  try {
    if (!LOCAL_LINUX_FS_TYPES.has((await fs.promises.statfs(workspacePath)).type)) return undefined;
    const device = (await fs.promises.stat(workspacePath)).dev;
    return Number.isSafeInteger(device) ? device : undefined;
  } catch {
    return undefined;
  }
}

/** Read a bounded regular file through a no-follow descriptor. Any identity
 * or size change fails closed. Only exactly the observed bytes are hashed. */
function hashSmallLocalFile(absolutePath: string, expected: fs.Stats): string {
  // O_NONBLOCK prevents a replacement FIFO from blocking the event loop
  // between lstat and open; fstat then rejects the non-regular descriptor.
  const fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino ||
        !opened.ino || opened.size !== expected.size || opened.size > SMALL_PROOF_LIMIT) {
      throw new Error('Incomplete discovery: source identity changed.');
    }
    // One extra byte detects growth without allowing unbounded allocation.
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = fs.readSync(fd, bytes, count, bytes.length - count, null);
      if (!read) break;
      count += read;
    }
    const final = fs.fstatSync(fd);
    if (count !== opened.size || final.size !== opened.size || !final.isFile() ||
        final.dev !== opened.dev || final.ino !== opened.ino ||
        final.mtimeMs !== opened.mtimeMs || final.ctimeMs !== opened.ctimeMs) {
      throw new Error('Incomplete discovery: source changed while reading.');
    }
    return crypto.createHash('sha256').update(bytes.subarray(0, count)).digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

async function flushCooperativeProof(
  batch: HashCandidate[], results: Map<string, string>,
  verification: StrictDiscoveryVerification, device: number,
): Promise<void> {
  let sliceStart = performance.now();
  for (const file of batch) {
    verification.signal?.throwIfAborted();
    const stats = fs.lstatSync(file.absolutePath);
    if (!stats.isFile()) throw new Error('Incomplete discovery: could not inspect an eligible file.');
    const hash = stats.dev === device && stats.ino && Number.isSafeInteger(stats.ino) && stats.size <= SMALL_PROOF_LIMIT
      ? hashSmallLocalFile(file.absolutePath, stats)
      : await hashFileContent(file.absolutePath, verification.signal);
    verification.signal?.throwIfAborted();
    if (hash === null || verification.expectedRawHash(file.relativePath) !== hash) {
      throw new Error('Current discovery does not match the expected raw content.');
    }
    results.set(file.relativePath, hash);
    if (performance.now() - sliceStart >= 4) {
      await new Promise<void>(resolve => setImmediate(resolve));
      verification.signal?.throwIfAborted();
      sliceStart = performance.now();
    }
  }
  // Even dense trees of tiny files yield so the caller can cancel.
  await new Promise<void>(resolve => setImmediate(resolve));
  verification.signal?.throwIfAborted();
  batch.length = 0;
}


async function flushStrictHashes(batch: HashCandidate[], results: Map<string, string>, verification?: StrictDiscoveryVerification, cooperativeDevice?: number): Promise<void> {
  verification?.signal?.throwIfAborted();
  if (verification && cooperativeDevice !== undefined) {
    return flushCooperativeProof(batch, results, verification, cooperativeDevice);
  }
  // lstat does not follow a replacement symlink. This is a scheduling hint,
  // never a substitute for checking the bytes, even at an unchanged mtime.
  let parallel = batch.length > 1;
  if (parallel) {
    const stats = await Promise.allSettled(batch.map(file => fs.promises.lstat(file.absolutePath)));
    for (const result of stats) {
      if (result.status === 'rejected' || !result.value.isFile()) {
        throw new Error('Incomplete discovery: could not inspect an eligible file.');
      }
      if (result.value.size > PARALLEL_FILE_LIMIT) parallel = false;
    }
  }

  verification?.signal?.throwIfAborted();
  // hashFileContent converts failures to null, so Promise.all drains the
  // entire batch before we reject. Apply in traversal order, not I/O order:
  // distinct Unicode names can tie under the final localeCompare sort.
  const hashes = parallel ? await Promise.all(batch.map(file => hashFileContent(file.absolutePath, verification?.signal))) : null;
  verification?.signal?.throwIfAborted();
  for (const [index, file] of batch.entries()) {
    const hash = hashes ? hashes[index] : await hashFileContent(file.absolutePath, verification?.signal);
    verification?.signal?.throwIfAborted();
    if (hash === null) throw new Error('Incomplete discovery: could not read an eligible file.');
    if (verification && verification.expectedRawHash(file.relativePath) !== hash) {
      throw new Error('Current discovery does not match the expected raw content.');
    }
    results.set(file.relativePath, hash);
  }
  batch.length = 0;
}

async function walkDirectory(
  absoluteDirPath: string,
  relativeDirPath: string,
  ignoreRules: CompiledIgnoreRules,
  results: Map<string, string>,
  strict: boolean,
  verification?: StrictDiscoveryVerification,
  cooperativeDevice?: number,
  capture?: StrictDiscoveryCapture
): Promise<void> {
  verification?.signal?.throwIfAborted();
  // Do not synchronously inspect files within a different mounted filesystem.
  // Directory metadata for switching strategies is obtained asynchronously.
  if (cooperativeDevice !== undefined) {
    const directory = await fs.promises.lstat(absoluteDirPath);
    if (!directory.isDirectory()) throw new Error('Incomplete discovery: directory identity changed.');
    if (directory.dev !== cooperativeDevice) cooperativeDevice = undefined;
    verification?.signal?.throwIfAborted();
  }
  let entries: fs.Dirent[];
  try {
    if (capture) {
      // Enforce the bound while enumerating, not after readdir has allocated
      // a potentially enormous directory. Dir's async iterator closes it.
      capture.countEntries(1);
      entries = [];
      for await (const entry of await fs.promises.opendir(absoluteDirPath)) {
        capture.countEntries(1);
        entries.push(entry);
      }
    } else {
      entries = await fs.promises.readdir(absoluteDirPath, { withFileTypes: true });
    }
  } catch (error) {
    if (strict) throw error;
    return;
  }

  entries.sort((left, right) => left.name.localeCompare(right.name));

  const pending: HashCandidate[] = [];
  const batchSize = verification?.hashConcurrency === 16 ? 16 : verification?.hashConcurrency === 8 ? 8 : STRICT_HASH_BATCH_SIZE;
  for (const entry of entries) {
    verification?.signal?.throwIfAborted();
    const absoluteEntryPath = path.join(absoluteDirPath, entry.name);
    const relativeEntryPath = relativeDirPath ? `${relativeDirPath}/${entry.name}` : entry.name;

    let isSymlink = entry.isSymbolicLink();
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();

    if (!isSymlink && !isDirectory && !isFile) {
      // Dirent type is UNKNOWN on some filesystems. Resolve via lstat (never
      // stat) so a symlink is never mistaken for its followed target type.
      try {
        const lstat = await fs.promises.lstat(absoluteEntryPath);
        isSymlink = lstat.isSymbolicLink();
        isDirectory = lstat.isDirectory();
        isFile = lstat.isFile();
      } catch (error) {
        if (strict) throw error;
        continue;
      }
    }

    if (isSymlink) {
      // Never follow or index symlinks: avoids workspace escape and cycles.
      continue;
    }

    if (isDirectory) {
      if (isDirectorySegmentExcluded(ignoreRules, relativeEntryPath, entry.name)) {
        continue;
      }
      if (capture && !capture.allowsEntry(relativeEntryPath, true)) continue;
      if (pending.length) await flushStrictHashes(pending, results, verification, cooperativeDevice);
      await walkDirectory(absoluteEntryPath, relativeEntryPath, ignoreRules, results, strict, verification, cooperativeDevice, capture);
      continue;
    }

    if (isFile) {
      if (isFileSegmentExcluded(ignoreRules, relativeEntryPath, entry.name)) {
        continue;
      }
      if (!isEligibleFileName(entry.name)) {
        continue;
      }
      if (capture) {
        if (!capture.allowsEntry(relativeEntryPath, false)) continue;
        results.set(relativeEntryPath, await capture.hashFile(absoluteEntryPath, relativeEntryPath));
        continue;
      }
      if (strict) {
        // An unexpected eligible path already invalidates the proof. Refuse
        // before reading it; earlier directory batches remain fully drained.
        if (verification && verification.expectedRawHash(relativeEntryPath) === undefined) {
          throw new Error('Current discovery contains an unexpected eligible path.');
        }
        pending.push({ absolutePath: absoluteEntryPath, relativePath: relativeEntryPath });
        if (pending.length === batchSize) await flushStrictHashes(pending, results, verification, cooperativeDevice);
      } else {
        const hash = await hashFileContent(absoluteEntryPath);
        if (hash !== null) results.set(relativeEntryPath, hash);
      }
    }
  }
  if (pending.length) await flushStrictHashes(pending, results, verification, cooperativeDevice);
}

function normalizeRootLabel(workspacePath: string, absoluteRoot: string): string {
  const relative = normalizeDiscoveryPath(path.relative(workspacePath, absoluteRoot));
  return relative === '' ? '.' : relative;
}

function resolveIndexingRoots(workspacePath: string, indexingRoots?: readonly string[]): string[] {
  if (!indexingRoots || indexingRoots.length === 0) {
    return [workspacePath];
  }
  return indexingRoots.map((root) => path.resolve(root));
}

/**
 * Walks the workspace (or the given subroots) from scratch and returns the
 * deterministic set of eligible files plus the compiled ignore rules used
 * to produce it. Roots are always relativized to `workspacePath`, so
 * scanning a subroot never changes the shape of the resulting paths.
 */
export async function runFullDiscovery(options: RunDiscoveryOptions): Promise<DiscoveryRunResult> {
  if (options.strictCapture && (options.readMode !== 'strict' || options.strictVerification)) {
    throw new Error('Capture requires exclusive strict discovery.');
  }
  if (options.strictVerification && options.readMode !== 'strict') throw new Error('Raw proof requires strict discovery.');
  options.strictVerification?.signal?.throwIfAborted();
  const workspacePath = path.resolve(options.workspacePath);
  const ignoreRules = compileIgnoreRules({ workspacePath, ...options.ignore }, options.readMode, options.strictCapture?.ignoreFiles);
  const absoluteRoots = resolveIndexingRoots(workspacePath, options.indexingRoots);
  const cooperativeDevice = options.strictVerification?.cooperativeLocalReads
    ? await cooperativeProofDevice(workspacePath, options.strictVerification) : undefined;

  const results = new Map<string, string>();
  for (const absoluteRoot of absoluteRoots) {
    const relativeRootPath = normalizeRootLabel(workspacePath, absoluteRoot);
    await walkDirectory(
      absoluteRoot, relativeRootPath === '.' ? '' : relativeRootPath, ignoreRules, results, options.readMode === 'strict', options.strictVerification, cooperativeDevice, options.strictCapture
    );
  }

  options.strictVerification?.signal?.throwIfAborted();
  const files = [...results.entries()]
    .map(([filePath, hash]) => ({ path: filePath, hash }))
    .sort((left, right) => left.path.localeCompare(right.path));

  const roots = [...new Set(absoluteRoots.map((root) => normalizeRootLabel(workspacePath, root)))].sort();

  return { ignoreRules, roots, files };
}

export function buildSchemaFingerprint(): string {
  return stableHash({
    manifestVersion: DISCOVERY_MANIFEST_SCHEMA_VERSION,
    ignoreRuleEngineVersion: IGNORE_RULE_ENGINE_VERSION,
    eligibleFileTypesEngineVersion: ELIGIBLE_FILE_TYPES_ENGINE_VERSION,
  });
}

export function buildSourceFingerprint(ignoreRules: CompiledIgnoreRules, roots: readonly string[]): string {
  return stableHash({
    ruleFingerprint: ignoreRules.ruleFingerprint,
    roots: [...roots].sort(),
  });
}

export function buildGenerationFingerprint(files: readonly DiscoveryManifestFileEntry[]): string {
  return stableHash({
    files: [...files].sort((left, right) => left.path.localeCompare(right.path)),
  });
}

function assembleManifest(
  workspacePath: string,
  ignoreRules: CompiledIgnoreRules,
  roots: readonly string[],
  files: readonly DiscoveryManifestFileEntry[]
): DiscoveryManifest {
  return {
    manifest_version: DISCOVERY_MANIFEST_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    workspace_fingerprint: buildIndexStateWorkspaceFingerprint(workspacePath),
    schema_fingerprint: buildSchemaFingerprint(),
    source_fingerprint: buildSourceFingerprint(ignoreRules, roots),
    generation_fingerprint: buildGenerationFingerprint(files),
    roots,
    file_count: files.length,
    files,
  };
}

/** Runs a full discovery pass and assembles the versioned manifest artifact (in-memory only). */
export async function produceDiscoveryManifest(options: RunDiscoveryOptions): Promise<DiscoveryManifest> {
  const workspacePath = path.resolve(options.workspacePath);
  const { ignoreRules, roots, files } = await runFullDiscovery(options);
  return assembleManifest(workspacePath, ignoreRules, roots, files);
}

/**
 * Evaluates whether one relative path would be included by a full
 * discovery pass, without walking the rest of the tree. Shares the exact
 * ancestor/file exclusion predicates used by `runFullDiscovery`, so
 * incremental application and full discovery can never disagree on a
 * given path's eligibility.
 */
export async function checkPathEligibility(
  workspacePath: string,
  relativePath: string,
  ignoreRules: CompiledIgnoreRules
): Promise<PathEligibilityResult> {
  const normalized = normalizeDiscoveryPath(relativePath);
  if (
    !normalized ||
    path.isAbsolute(normalized) ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    return { eligible: false, reason: 'invalid_path' };
  }

  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return { eligible: false, reason: 'invalid_path' };
  }

  let builtPath = '';
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    builtPath = builtPath ? `${builtPath}/${segment}` : segment;
    if (isDirectorySegmentExcluded(ignoreRules, builtPath, segment)) {
      return { eligible: false, reason: 'excluded_ancestor' };
    }
  }

  const fileName = segments[segments.length - 1];
  if (isFileSegmentExcluded(ignoreRules, normalized, fileName)) {
    return { eligible: false, reason: 'ignored' };
  }
  if (!isEligibleFileName(fileName)) {
    return { eligible: false, reason: 'not_eligible_type' };
  }

  const absolutePath = path.join(workspacePath, normalized);
  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(absolutePath);
  } catch {
    return { eligible: false, reason: 'missing' };
  }
  if (lstat.isSymbolicLink()) {
    return { eligible: false, reason: 'symlink' };
  }
  if (!lstat.isFile()) {
    return { eligible: false, reason: 'not_a_file' };
  }

  return { eligible: true };
}

/**
 * Applies an add/remove/mutate change set to a previously produced
 * manifest without re-walking the whole tree. `roots` are carried over
 * unchanged (incremental updates never change the configured scan scope).
 */
export async function applyIncrementalDiscovery(
  previousManifest: DiscoveryManifest,
  workspacePath: string,
  changes: DiscoveryChangeSet,
  ignoreOptions?: DiscoveryIgnoreOptions
): Promise<DiscoveryManifest> {
  const resolvedWorkspacePath = path.resolve(workspacePath);
  const ignoreRules = compileIgnoreRules({ workspacePath: resolvedWorkspacePath, ...ignoreOptions });

  const fileMap = new Map<string, string>(previousManifest.files.map((entry) => [entry.path, entry.hash]));

  for (const removedPath of changes.removed ?? []) {
    fileMap.delete(normalizeDiscoveryPath(removedPath));
  }

  const candidatePaths = [...(changes.added ?? []), ...(changes.mutated ?? [])];
  for (const candidatePath of candidatePaths) {
    const normalized = normalizeDiscoveryPath(candidatePath);
    const eligibility = await checkPathEligibility(resolvedWorkspacePath, normalized, ignoreRules);
    if (!eligibility.eligible) {
      fileMap.delete(normalized);
      continue;
    }
    const hash = await hashFileContent(path.join(resolvedWorkspacePath, normalized));
    if (hash === null) {
      fileMap.delete(normalized);
      continue;
    }
    fileMap.set(normalized, hash);
  }

  const files = [...fileMap.entries()]
    .map(([filePath, hash]) => ({ path: filePath, hash }))
    .sort((left, right) => left.path.localeCompare(right.path));

  return assembleManifest(resolvedWorkspacePath, ignoreRules, previousManifest.roots, files);
}
