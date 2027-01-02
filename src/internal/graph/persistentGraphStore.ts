import { captureLegacyProjection, readHydrationMetadata, type UpgradeReadPolicy, PREVIOUS_GRAPH_ENGINE, PREVIOUS_LANGUAGE_MATRIX } from './legacyGraphUpgrade.js';
import { analyzeTypeScriptGraphs, supportsTypeScriptGraph, type SyntaxAnalysis } from './typescriptGraph.js';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { envBool } from '../../config/env.js';
import { featureEnabled } from '../../config/features.js';
import {
  buildIndexStateWorkspaceFingerprint,
  hashIndexStateContent,
  publishIndexFile,
} from '../../mcp/indexStateStore.js';
import {
  createHeuristicChunkParser,
  inferChunkLanguageId,
  type ChunkParser,
  type ChunkRecord,
} from '../retrieval/chunking.js';
import { createTreeSitterChunkParser, TREE_SITTER_CHUNK_PARSER_ID } from '../retrieval/treeSitterChunkParser.js';
import { snapshotRetrievalV2FeatureFlags, type RetrievalV2FeatureFlagsSnapshot } from '../retrieval/v2Contracts.js';
import {
  buildGraphCanonicalPathSet,
  filterToGraphCanonicalPathSet,
  resolveGraphCanonicalManifest,
} from './discoveryAdapter.js';

export const GRAPH_ARTIFACT_DIRECTORY_NAME = '.context-engine-graph';
export const GRAPH_METADATA_FILE_NAME = '.context-engine-graph-index.json';
export const GRAPH_PAYLOAD_FILE_NAME = 'graph.json';
// C2b bumped this from 1 -> 2: the metadata contract gained a required
// `manifest_generation_fingerprint` field, so a pre-C2b artifact must be
// treated as schema drift (graph_rebuild_required) rather than silently
// read as if the field were merely absent.
export const GRAPH_ARTIFACT_SCHEMA_VERSION = 2;
export const GRAPH_ENGINE_VERSION = 'typed-member-symbol-graph-v3';
export const GRAPH_ARTIFACT_LAYOUT_VERSION = 1;

export type SupportedGraphLanguage =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'csharp';

export type GraphStatus = 'ready' | 'empty' | 'degraded' | 'stale' | 'rebuild_required';
export type GraphDegradedReason =
  | 'graph_unavailable'
  | 'graph_missing'
  | 'graph_stale'
  | 'graph_rebuild_required'
  | 'graph_unsupported_language'
  | 'graph_partial'
  | 'graph_corrupt'
  | 'graph_wrong_workspace'
  | 'graph_excluded_path'
  | 'graph_hydration_disabled'
  | 'graph_manifest_unavailable'
  | 'graph_manifest_generation_mismatch';

/**
 * Env var to disable safe cold-start hydration of persisted graph artifacts
 * (C2a rollback lever). When set, `hydrate()` never reads persisted graph
 * artifacts from disk and always reports an explicit degraded status.
 */
export const GRAPH_PERSISTED_HYDRATION_DISABLED_ENV_VAR = 'CE_GRAPH_PERSISTED_HYDRATION_DISABLED';

function isPersistedHydrationDisabled(): boolean {
  return envBool(GRAPH_PERSISTED_HYDRATION_DISABLED_ENV_VAR, false);
}

export interface GraphFileRecord {
  id: string;
  path: string;
  hash: string;
  language: SupportedGraphLanguage;
  call_analysis?: 'syntax' | 'partial' | 'heuristic';
}

export interface GraphSymbolRecord {
  id: string;
  file_id: string;
  path: string;
  name: string;
  kind: string;
  language: SupportedGraphLanguage;
  start_line: number;
  end_line: number;
  parser_source: string;
  start_column?: number;
  exported?: boolean;
  callable?: boolean;
  exported_concrete_class?: boolean;
  instance_class_id?: string;
}

export interface GraphDefinitionRecord {
  id: string;
  symbol_id: string;
  path: string;
  language: SupportedGraphLanguage;
  start_line: number;
  end_line: number;
  confidence: number;
}

export interface GraphReferenceRecord {
  id: string;
  path: string;
  language: SupportedGraphLanguage;
  line: number;
  symbol_name: string;
  symbol_id: string | null;
  source_symbol_id: string | null;
  confidence: number;
}

export interface GraphImportRecord {
  id: string;
  path: string;
  language: SupportedGraphLanguage;
  line: number;
  source: string;
  imported_name: string | null;
  local_name: string | null;
}

export interface GraphContainmentRecord {
  id: string;
  parent_id: string;
  child_id: string;
  path: string;
  kind: 'file_symbol' | 'symbol_symbol';
}

export interface GraphCallEdgeRecord {
  id: string;
  path: string;
  language: SupportedGraphLanguage;
  line: number;
  source_symbol_id: string | null;
  target_symbol_id: string | null;
  target_symbol_name: string;
  confidence: number;
  column?: number;
  owner_identity?: string;
  target_imported_name?: string;
  syntax?: boolean;
  typed_member?: boolean;
}

export interface GraphPayloadFile {
  version: number;
  schema_version: number;
  workspace_fingerprint: string;
  source_fingerprint: string;
  files: GraphFileRecord[];
  symbols: GraphSymbolRecord[];
  definitions: GraphDefinitionRecord[];
  references: GraphReferenceRecord[];
  imports: GraphImportRecord[];
  containments: GraphContainmentRecord[];
  call_edges: GraphCallEdgeRecord[];
}

export interface GraphMetadataFile {
  version: number;
  schema_version: number;
  graph_engine_version: string;
  updated_at: string;
  workspace_fingerprint: string;
  feature_flags_snapshot: RetrievalV2FeatureFlagsSnapshot;
  language_matrix: SupportedGraphLanguage[];
  artifact_layout_version: number;
  graph_status: GraphStatus;
  symbols_count: number;
  edges_count: number;
  files_indexed: number;
  unsupported_files: number;
  degraded_reason: GraphDegradedReason | null;
  source_fingerprint: string;
  /**
   * C2b — the R3a canonical discovery manifest's `generation_fingerprint`
   * captured at build time (from the same `resolveGraphCanonicalManifest`
   * call `collectSourceFiles` uses). `hydrate()` re-resolves the *current*
   * canonical manifest and requires an exact match before serving a
   * persisted graph, independent of the corpus/source fingerprint below.
   * `null` only ever appears on a degraded artifact; a `ready` build always
   * required a resolvable canonical manifest to exist.
   */
  manifest_generation_fingerprint: string | null;
  payload_file: string;
}

export interface GraphRefreshResult {
  metadata: GraphMetadataFile;
  rebuilt: boolean;
  loaded_from_disk: boolean;
  warning: GraphDegradedReason | null;
}

export interface GraphStoreSnapshot extends GraphMetadataFile {
  payload_loaded: boolean;
  /** Ready live snapshot; persisted artifact remains the previous engine until indexing. */
  upgrade_mode?: 'verified_in_memory';
  /** Client-local index hash domain. Never a full canonical-manifest or disk proof. */
  verified_index_generation?: string;
}

export interface WorkspaceGraphStoreOptions {
  workspacePath: string;
  indexStatePath?: string;
  graphDirectoryPath?: string;
  graphMetadataPath?: string;
  chunkParserFactory?: () => ChunkParser | null;
  onWarning?: (message: string) => void;
}

export interface GraphRefreshOptions {
  /** Reject an invalidated in-flight discovery before it can replace the cache or files. */
  beforeApply?: () => void;
  forceRebuild?: boolean;
  indexedFiles?: Record<string, { hash: string; indexed_at?: string }>;
}

export interface UniqueExactGraphDefinition {
  path: string;
  hash: string;
  name: string;
  startLine: number;
  endLine: number;
  manifestGeneration: string;
}

export interface WorkspacePersistentGraphStore {
  /** Read only a unique exact declaration from a currently verified, complete graph. */
  getUniqueExactDefinition: (symbol: string, getIndexedFiles: () => Record<string, { hash: string }> | null) => UniqueExactGraphDefinition | null;
  /** Opaque raw hash proof from this store's locally parsed snapshot only. */
  getExactRawHashProof: (manifestGeneration: string) => ((relativePath: string) => string | undefined) | null;
  refresh: (options?: GraphRefreshOptions) => Promise<GraphRefreshResult>;
  /**
   * Safe cold-start load: validates workspace, schema, corpus/source, and
   * artifact fingerprints against the persisted metadata/payload files and
   * hydrates the in-memory cache only when every check passes. Never
   * serves excluded-path records; any missing or mismatched canonical
   * state degrades. The sole compatible previous engine may instead
   * rematerialize a bounded, doubly verified projection in memory; query
   * hydration never writes graph, index, plan or memory artifacts.
   *
   * C2b: also re-resolves the *current* canonical R3a discovery manifest
   * (a bounded verification pass, not a corpus rebuild scan) and requires
   * its `generation_fingerprint` to exactly match the persisted artifact's
   * `manifest_generation_fingerprint` before hydrating. A missing
   * canonical manifest or a fingerprint mismatch degrades explicitly and
   * never triggers a durable rebuild. One known compatible engine may
   * rematerialize a twice-proven local index projection in memory only.
   */
  hydrate: (assertCurrentUpgradeScope?: (indexGeneration?: string) => void, policy?: UpgradeReadPolicy) => Promise<GraphRefreshResult>;
  /** Optional exact artifact lease for a client-local volatile snapshot. */
  getVolatileArtifactProof?: () => (() => boolean) | undefined;
  checkVolatileEvidence?: () => boolean;
  getSnapshot: () => GraphStoreSnapshot;
  getGraph: () => GraphPayloadFile | null;
  clear: () => Promise<void>;
}

interface GraphSourceFile {
  path: string;
  hash: string;
  language: SupportedGraphLanguage | null;
}

const SUPPORTED_GRAPH_LANGUAGES: SupportedGraphLanguage[] = [
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'python',
  'go',
  'rust',
  'java',
  'csharp',
];

const EXCLUDED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  GRAPH_ARTIFACT_DIRECTORY_NAME,
  '.context-engine-lancedb',
  '.memories',
]);

function isArtifactLikeFile(relativePath: string): boolean {
  const basename = path.basename(relativePath);
  return basename.startsWith('.context-engine-');
}

function normalizePath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').trim();
}

function safeReadJson<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function stableHash(payload: unknown): string {
  return sha256(JSON.stringify(payload));
}

function toSupportedGraphLanguage(pathValue: string): SupportedGraphLanguage | null {
  const languageId = inferChunkLanguageId(pathValue);
  if (!languageId) return null;
  return SUPPORTED_GRAPH_LANGUAGES.includes(languageId as SupportedGraphLanguage)
    ? languageId as SupportedGraphLanguage
    : null;
}

function buildGraphFileId(relativePath: string): string {
  return `file:${normalizePath(relativePath)}`;
}

function buildGraphSymbolId(symbol: Pick<GraphSymbolRecord, 'path' | 'name' | 'kind' | 'start_line' | 'end_line' | 'start_column'>): string {
  return `symbol:${stableHash({
    path: normalizePath(symbol.path),
    name: symbol.name,
    kind: symbol.kind,
    start_line: symbol.start_line,
    end_line: symbol.end_line,
    start_column: symbol.start_column,
  })}`;
}

function buildGraphEdgeId(prefix: string, payload: unknown): string {
  return `${prefix}:${stableHash(payload)}`;
}

function resolveChunkParser(options: WorkspaceGraphStoreOptions): ChunkParser {
  try {
    if (typeof options.chunkParserFactory === 'function') {
      const customParser = options.chunkParserFactory();
      if (customParser) {
        return customParser;
      }
    }
  } catch {
    // Fall through to runtime resolution.
  }

  if (featureEnabled('retrieval_tree_sitter_v1')) {
    const treeSitterParser = createTreeSitterChunkParser();
    if (treeSitterParser) {
      return treeSitterParser;
    }
  }

  return createHeuristicChunkParser();
}

function buildFeatureFlagsSnapshot(): RetrievalV2FeatureFlagsSnapshot {
  return snapshotRetrievalV2FeatureFlags();
}

function buildMetadataSourceFingerprint(
  sourceFiles: GraphSourceFile[],
  featureFlagsSnapshot: RetrievalV2FeatureFlagsSnapshot,
  engine: string = GRAPH_ENGINE_VERSION,
  languageMatrix: readonly string[] = SUPPORTED_GRAPH_LANGUAGES
): string {
  return stableHash({
    files: sourceFiles
      .map((file) => ({ path: file.path, hash: file.hash, language: file.language }))
      .sort((left, right) => left.path.localeCompare(right.path)),
    featureFlagsSnapshot,
    graphEngineVersion: engine,
    languageMatrix,
  });
}

function isInsideWorkspace(workspacePath: string, targetPath: string): boolean {
  const resolvedWorkspacePath = path.resolve(workspacePath);
  const resolvedTargetPath = path.resolve(targetPath);
  return resolvedTargetPath === resolvedWorkspacePath || resolvedTargetPath.startsWith(`${resolvedWorkspacePath}${path.sep}`);
}

interface CollectedSourceFiles {
  /** Raw content hashes; the index sidecar may use a different hash domain. */
  rawHashes: ReadonlyMap<string, string>;
  /** Sorted, canonical-manifest-bound source files. Empty when unavailable. */
  files: GraphSourceFile[];
  /**
   * True when the canonical discovery manifest could not be resolved (R3b3
   * rollback lever set, or a full discovery pass failed). Callers MUST
   * treat this as an explicit degraded condition and must never substitute
   * a broad recursive scan -- see `discoveryAdapter.ts`'s module doc.
   */
  manifestUnavailable: boolean;
  /**
   * C2b — the resolved canonical manifest's `generation_fingerprint`,
   * persisted into `GraphMetadataFile.manifest_generation_fingerprint` so
   * a later `hydrate()` call can bind against it. `null` exactly when
   * `manifestUnavailable` is `true`.
   */
  manifestGenerationFingerprint: string | null;
}

/**
 * Resolves the graph's source-file corpus, bound to the canonical R3a
 * discovery manifest (R3b3): the graph can never index a path the manifest
 * would not have produced, regardless of what a caller-supplied
 * `indexedFiles` map or the `.context-engine-index-state.json` sidecar
 * claims.
 *
 * Precedence (each tier's hash domain is preserved, never mixed):
 * 1. Explicit `indexedFiles` (from the indexing lifecycle), narrowed to the
 *    canonical manifest's path set.
 * 2. The index-state sidecar's `files` map, narrowed the same way.
 * 3. The canonical manifest's own eligible-path list, with each file's
 *    content read and hashed directly (same hash function the two tiers
 *    above implicitly rely on callers having used) -- this replaces the
 *    pre-R3b3 ad hoc `listWorkspaceFiles` recursive walk entirely.
 */
async function collectSourceFiles(
  workspacePath: string,
  indexStatePath: string,
  indexedFiles?: Record<string, { hash: string }>
): Promise<CollectedSourceFiles> {
  const unavailable: CollectedSourceFiles = {
    files: [], rawHashes: new Map(), manifestUnavailable: true, manifestGenerationFingerprint: null,
  };
  const canonicalManifest = await resolveGraphCanonicalManifest({ workspacePath });
  if (!canonicalManifest) {
    return unavailable;
  }
  const canonicalPaths = buildGraphCanonicalPathSet(canonicalManifest);
  const rawHashes = new Map(canonicalManifest.files.map((file) => [file.path, file.hash]));
  const manifestGenerationFingerprint = canonicalManifest.generation_fingerprint;

  const narrowedIndexedFiles = indexedFiles && typeof indexedFiles === 'object'
    ? filterToGraphCanonicalPathSet(indexedFiles, canonicalPaths)
    : {};
  const explicitFiles = Object.entries(narrowedIndexedFiles)
    .map(([relativePath, entry]) => ({
      path: normalizePath(relativePath),
      hash: typeof entry?.hash === 'string' ? entry.hash : '',
    }))
    .filter((entry) => entry.path && entry.hash);

  // An explicit empty scope (e.g. last indexed file removed) is authoritative.
  // Never widen it to another root by falling back to the entire manifest.
  if (indexedFiles && typeof indexedFiles === 'object') {
    return {
      rawHashes,
      manifestUnavailable: false,
      manifestGenerationFingerprint,
      files: explicitFiles
        .map((entry) => ({
          ...entry,
          language: toSupportedGraphLanguage(entry.path),
        }))
        .sort((left, right) => left.path.localeCompare(right.path)),
    };
  }

  const indexState = safeReadJson<{ files?: Record<string, { hash?: string }> }>(indexStatePath);
  const narrowedIndexState = filterToGraphCanonicalPathSet(indexState?.files ?? {}, canonicalPaths);
  const fromIndexState = Object.entries(narrowedIndexState)
    .map(([relativePath, entry]) => ({
      path: normalizePath(relativePath),
      hash: typeof entry?.hash === 'string' ? entry.hash : '',
    }))
    .filter((entry) => entry.path && entry.hash);
  if (indexState?.files && typeof indexState.files === 'object') {
    return {
      rawHashes,
      manifestUnavailable: false,
      manifestGenerationFingerprint,
      files: fromIndexState
        .map((entry) => ({
          ...entry,
          language: toSupportedGraphLanguage(entry.path),
        }))
        .sort((left, right) => left.path.localeCompare(right.path)),
    };
  }

  const fromManifest: GraphSourceFile[] = [];
  for (const entry of canonicalManifest.files) {
    try {
      const content = readVerifiedSource(workspacePath, entry.path, entry.hash);
      fromManifest.push({
        path: entry.path,
        hash: hashIndexStateContent(content),
        language: toSupportedGraphLanguage(entry.path),
      });
    } catch {
      return unavailable;
    }
  }
  return { rawHashes, manifestUnavailable: false, manifestGenerationFingerprint, files: fromManifest };
}

function readVerifiedSource(workspacePath: string, relativePath: string, rawHash: string): string {
  const bytes = fs.readFileSync(path.join(workspacePath, relativePath));
  if (sha256(bytes) !== rawHash) {
    throw new Error('Graph source changed during discovery.');
  }
  return bytes.toString('utf8');
}

function getImportRecords(
  relativePath: string,
  language: SupportedGraphLanguage,
  content: string
): GraphImportRecord[] {
  const imports: GraphImportRecord[] = [];
  const lines = content.split(/\r?\n/);

  const pushImport = (line: number, source: string, importedName: string | null, localName: string | null): void => {
    imports.push({
      id: buildGraphEdgeId('import', { relativePath, language, line, source, importedName, localName }),
      path: relativePath,
      language,
      line,
      source,
      imported_name: importedName,
      local_name: localName,
    });
  };

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const trimmed = line.trim();
    if (!trimmed) return;

    if ((language === 'typescript' || language === 'tsx') && /^(import|export)\b/.test(trimmed)) {
      const sourceMatch = trimmed.match(/\bfrom\s+['"]([^'"]+)['"]/);
      const source = sourceMatch?.[1] ?? trimmed.match(/^import\s+['"]([^'"]+)['"]/)?.[1];
      if (!source) return;
      const namedImportMatch = trimmed.match(/\{([^}]+)\}/);
      if (namedImportMatch?.[1]) {
        namedImportMatch[1]
          .split(',')
          .map((token) => token.trim())
          .filter(Boolean)
          .forEach((token) => {
            const aliasMatch = token.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
            pushImport(lineNumber, source, aliasMatch?.[1] ?? null, aliasMatch?.[2] ?? aliasMatch?.[1] ?? null);
          });
        return;
      }
      const defaultImportMatch = trimmed.match(/^import\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
      pushImport(lineNumber, source, null, defaultImportMatch?.[1] ?? null);
      return;
    }

    if (language === 'python') {
      const fromMatch = trimmed.match(/^from\s+([A-Za-z0-9_./]+)\s+import\s+(.+)$/);
      if (fromMatch) {
        fromMatch[2]
          .split(',')
          .map((token) => token.trim())
          .filter(Boolean)
          .forEach((token) => {
            const aliasMatch = token.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
            pushImport(lineNumber, fromMatch[1], aliasMatch?.[1] ?? null, aliasMatch?.[2] ?? aliasMatch?.[1] ?? null);
          });
        return;
      }
      const importMatch = trimmed.match(/^import\s+([A-Za-z0-9_.,\s]+)$/);
      if (importMatch) {
        importMatch[1]
          .split(',')
          .map((token) => token.trim())
          .filter(Boolean)
          .forEach((token) => {
            const aliasMatch = token.match(/^([A-Za-z0-9_.]+)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
            const importedName = aliasMatch?.[1] ?? null;
            const localName = aliasMatch?.[2] ?? importedName?.split('.').pop() ?? null;
            if (importedName) {
              pushImport(lineNumber, importedName, importedName.split('.').pop() ?? null, localName);
            }
          });
      }
      return;
    }

    if (language === 'go') {
      const goImportMatch = trimmed.match(/^import\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\"([^\"]+)\"/);
      if (goImportMatch) {
        pushImport(lineNumber, goImportMatch[1], null, null);
      }
      return;
    }

    if (language === 'rust') {
      const rustUseMatch = trimmed.match(/^use\s+([^;]+);$/);
      if (rustUseMatch) {
        const imported = rustUseMatch[1].split('::').pop()?.replace(/[{}]/g, '').trim() ?? null;
        pushImport(lineNumber, rustUseMatch[1], imported, imported);
      }
      return;
    }

    if (language === 'java') {
      const javaImportMatch = trimmed.match(/^import\s+([A-Za-z0-9_.]+);$/);
      if (javaImportMatch) {
        pushImport(lineNumber, javaImportMatch[1], javaImportMatch[1].split('.').pop() ?? null, javaImportMatch[1].split('.').pop() ?? null);
      }
      return;
    }

    if (language === 'csharp') {
      const csharpImportMatch = trimmed.match(/^using\s+([A-Za-z0-9_.]+);$/);
      if (csharpImportMatch) {
        pushImport(lineNumber, csharpImportMatch[1], csharpImportMatch[1].split('.').pop() ?? null, csharpImportMatch[1].split('.').pop() ?? null);
      }
    }
  });

  return imports;
}

function buildSymbolsFromChunks(
  relativePath: string,
  language: SupportedGraphLanguage,
  chunks: ChunkRecord[]
): GraphSymbolRecord[] {
  return chunks
    .filter((chunk) => chunk.kind === 'declaration' && chunk.symbolName)
    .map((chunk) => {
      const symbol: GraphSymbolRecord = {
        id: '',
        file_id: buildGraphFileId(relativePath),
        path: relativePath,
        name: chunk.symbolName ?? 'anonymous',
        kind: chunk.symbolKind ?? 'declaration',
        language,
        start_line: chunk.startLine,
        end_line: chunk.endLine,
        parser_source: chunk.parserSource ?? 'heuristic-boundary',
      };
      symbol.id = buildGraphSymbolId(symbol);
      return symbol;
    })
    .sort((left, right) =>
      left.start_line - right.start_line
      || left.end_line - right.end_line
      || left.name.localeCompare(right.name)
      || left.kind.localeCompare(right.kind)
    );
}

function buildContainments(relativePath: string, symbols: GraphSymbolRecord[], chunks: ChunkRecord[]): GraphContainmentRecord[] {
  const containments: GraphContainmentRecord[] = [];
  const symbolByName = new Map(symbols.map((symbol) => [symbol.name, symbol]));

  for (const symbol of symbols) {
    containments.push({
      id: buildGraphEdgeId('contains', {
        parent: buildGraphFileId(relativePath),
        child: symbol.id,
        kind: 'file_symbol',
      }),
      parent_id: buildGraphFileId(relativePath),
      child_id: symbol.id,
      path: relativePath,
      kind: 'file_symbol',
    });
  }

  for (const chunk of chunks) {
    if (chunk.kind !== 'declaration' || !chunk.symbolName || !chunk.parentSymbol) {
      continue;
    }
    const child = symbolByName.get(chunk.symbolName);
    const parent = symbolByName.get(chunk.parentSymbol);
    if (!child || !parent) {
      continue;
    }
    containments.push({
      id: buildGraphEdgeId('contains', {
        parent: parent.id,
        child: child.id,
        kind: 'symbol_symbol',
      }),
      parent_id: parent.id,
      child_id: child.id,
      path: relativePath,
      kind: 'symbol_symbol',
    });
  }

  return containments;
}

function findContainingSymbol(symbols: GraphSymbolRecord[], line: number): GraphSymbolRecord | null {
  const matches = symbols.filter((symbol) => symbol.start_line <= line && symbol.end_line >= line);
  if (matches.length === 0) return null;
  return matches.sort((left, right) =>
    (left.end_line - left.start_line) - (right.end_line - right.start_line)
    || left.start_line - right.start_line
  )[0] ?? null;
}

function buildReferencesAndCalls(
  relativePath: string,
  language: SupportedGraphLanguage,
  content: string,
  symbols: GraphSymbolRecord[],
  imports: GraphImportRecord[]
): Pick<GraphPayloadFile, 'references' | 'call_edges'> {
  const references: GraphReferenceRecord[] = [];
  const callEdges: GraphCallEdgeRecord[] = [];
  const symbolByName = new Map(symbols.map((symbol) => [symbol.name, symbol]));
  const importedNames = new Set(
    imports
      .map((entry) => entry.local_name ?? entry.imported_name)
      .filter((value): value is string => Boolean(value))
  );
  const candidateNames = new Set([...symbolByName.keys(), ...importedNames]);
  const lines = content.split(/\r?\n/);

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const trimmed = line.trim();
    if (!trimmed) return;
    if (/^(import|export|from|using|use)\b/.test(trimmed)) return;

    const containingSymbol = findContainingSymbol(symbols, lineNumber);
    const matches = Array.from(trimmed.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g));
    for (const match of matches) {
      const name = match[1];
      if (!candidateNames.has(name)) {
        continue;
      }
      const targetSymbol = symbolByName.get(name) ?? null;
      references.push({
        id: buildGraphEdgeId('ref', {
          relativePath,
          language,
          lineNumber,
          name,
          start: match.index ?? 0,
          sourceSymbolId: containingSymbol?.id ?? null,
        }),
        path: relativePath,
        language,
        line: lineNumber,
        symbol_name: name,
        symbol_id: targetSymbol?.id ?? null,
        source_symbol_id: containingSymbol?.id ?? null,
        confidence: targetSymbol ? 1 : 0.7,
      });

      const rest = trimmed.slice((match.index ?? 0) + name.length);
      if (!/^\s*\(/.test(rest)) {
        continue;
      }
      callEdges.push({
        id: buildGraphEdgeId('call', {
          relativePath,
          language,
          lineNumber,
          name,
          sourceSymbolId: containingSymbol?.id ?? null,
        }),
        path: relativePath,
        language,
        line: lineNumber,
        source_symbol_id: containingSymbol?.id ?? null,
        target_symbol_id: targetSymbol?.id ?? null,
        target_symbol_name: name,
        confidence: targetSymbol ? 1 : 0.7,
      });
    }
  });

  return { references, call_edges: callEdges };
}

type ImportedMemberHint = {
  edge: GraphCallEdgeRecord;
  source: string;
  imported: string;
};

/** A two-pass link over verified, already-indexed records only. No package
 * resolution, path probing or external TypeScript compiler host. Hints are
 * retained privately for incremental relinking, not served as edges. */
function linkImportedMembers(
  symbols: readonly GraphSymbolRecord[], files: readonly GraphFileRecord[],
  hints: readonly ImportedMemberHint[], edges: GraphCallEdgeRecord[]
): void {
  const key = (a: string, b: string) => JSON.stringify([a,b]);
  const stem = (f: string) => f.replace(/\.[cm]?[jt]sx?$/i,'');
  const compatible = (specifier:string, target:string): boolean => {
    const ext = path.posix.extname(specifier);
    if (!ext) return true;
    if (ext === '.js') return /\.(js|jsx|ts|tsx)$/.test(target);
    if (ext === '.jsx') return /\.(jsx|tsx)$/.test(target);
    if (ext === '.mjs') return /\.(mjs|mts)$/.test(target);
    if (ext === '.cjs') return /\.(cjs|cts)$/.test(target);
    return specifier === target || target.endsWith(ext) && supportsTypeScriptGraph(specifier);
  };
  const modulePaths = new Map<string,string|null>();
  for (const f of files) {
    if (!supportsTypeScriptGraph(f.path)) continue;
    const k = stem(f.path);
    modulePaths.set(k, modulePaths.has(k) || f.call_analysis !== 'syntax' ? null : f.path);
  }
  const classes = new Map<string,string|null>(), methods = new Map<string,string|null>();
  for (const sym of symbols) {
    if (sym.exported_concrete_class) {
      const k=key(sym.path,sym.name);
      classes.set(k,classes.has(k)?null:sym.id);
    }
    if (sym.instance_class_id) {
      const k=key(sym.instance_class_id,sym.name);
      methods.set(k,methods.has(k)?null:sym.id);
    }
  }
  for (const hint of hints) {
    const file = modulePaths.get(stem(path.posix.join(path.posix.dirname(hint.edge.path),hint.source)));
    const cls = file && compatible(hint.source,file) && classes.get(key(file,hint.imported));
    const id = cls && methods.get(key(cls,hint.edge.target_symbol_name));
    if (id) edges.push({...hint.edge,target_symbol_id:id});
  }
}

function buildSyntaxRecords(
  relativePath: string, language: SupportedGraphLanguage, syntax: SyntaxAnalysis,
  chunkSymbols: GraphSymbolRecord[]
): { symbols: GraphSymbolRecord[]; imports: GraphImportRecord[]; references: GraphReferenceRecord[]; call_edges: GraphCallEdgeRecord[]; memberHints: ImportedMemberHint[] } {
  const represented = new Map(chunkSymbols.map(row => [row.name + ':' + row.start_line, row]));
  const byKey = new Map<number, GraphSymbolRecord>();
  for (const declaration of syntax.symbols) {
    const old = represented.get(declaration.name + ':' + declaration.line);
    // Avoid materializing every local temporary variable; preserve declarations
    // already indexed, and add exact function/arrow/method ownership.
    if (declaration.kind === 'const' && !declaration.callable && !old && !declaration.exported) continue;
    const row: GraphSymbolRecord = {
      id: '', file_id: buildGraphFileId(relativePath), path: relativePath,
      language, name: declaration.name, kind: declaration.kind, start_line: declaration.line,
      end_line: declaration.endLine, start_column: declaration.column,
      parser_source: 'typescript-ast', exported: declaration.exported, callable: declaration.callable,
    };
    // Preserve the opt-in tree-sitter proof marker only when both real syntax
    // parsers agree; other syntax records never claim tree-sitter provenance.
    if (old?.parser_source === TREE_SITTER_CHUNK_PARSER_ID &&
        old.end_line === row.end_line && old.kind === row.kind) row.parser_source = old.parser_source;
    if (declaration.exportedConcreteClass) row.exported_concrete_class = true;
    const cls = declaration.instanceClassKey === undefined ? undefined : byKey.get(declaration.instanceClassKey);
    if (cls) row.instance_class_id = cls.id;
    row.id = buildGraphSymbolId(row); byKey.set(declaration.key, row);
  }
  const symbols = [...byKey.values()].sort((a,b) => a.start_line-b.start_line || (a.start_column ?? 0)-(b.start_column ?? 0));
  const imports = syntax.imports.map(row => ({
    id: buildGraphEdgeId('import', {relativePath, ...row}), path: relativePath, language,
    line: row.line, source: row.source, imported_name: row.imported, local_name: row.local,
  }));
  const references = syntax.references.flatMap(row => {
    const target = row.localKey === undefined ? undefined : byKey.get(row.localKey);
    if (!target && !row.imported) return [];
    return [{ id: buildGraphEdgeId('ref', {relativePath, line:row.line, column:row.column, name:row.name}),
      path: relativePath, language, line: row.line, symbol_name: row.name,
      symbol_id: target?.id ?? null, source_symbol_id: row.ownerKey === undefined ? null : byKey.get(row.ownerKey)?.id ?? null,
      confidence: target ? 1 : 0.7 }];
  });
  const call_edges: GraphCallEdgeRecord[] = syntax.complete ? syntax.calls.flatMap(row => {
    const target = row.localKey === undefined ? undefined : byKey.get(row.localKey);
    if (!target && !row.imported) return [];
    return [{ id: buildGraphEdgeId('call', {relativePath, line:row.line, column:row.column, name:row.name}),
      path: relativePath, language, line: row.line, column:row.column, syntax: true,
      owner_identity: row.ownerIdentity,
      target_symbol_id: target?.id ?? null, target_symbol_name: row.name, target_imported_name: row.imported?.imported,
      source_symbol_id: row.ownerKey === undefined ? null : byKey.get(row.ownerKey)?.id ?? null,
      confidence: target ? 1 : 0.7 }];
  }) : [];
  const memberHints: ImportedMemberHint[] = [];
  for (const call of syntax.complete ? syntax.memberCalls : []) {
    const local = call.localMethodKey === undefined ? undefined : byKey.get(call.localMethodKey);
    const edge: GraphCallEdgeRecord = {
      id: buildGraphEdgeId('call',{relativePath,line:call.line,column:call.column,name:call.name}),
      path:relativePath, language, line:call.line, column:call.column, syntax:true, typed_member:true,
      owner_identity:call.ownerIdentity, target_symbol_id:local?.id ?? null, target_symbol_name:call.name,
      source_symbol_id:call.ownerKey===undefined?null:byKey.get(call.ownerKey)?.id??null, confidence:1
    };
    if (local?.instance_class_id) call_edges.push(edge);
    else if (call.receiverImport) memberHints.push({edge,...call.receiverImport});
  }
  return { symbols, imports, references, call_edges, memberHints };
}

function buildDefinitions(symbols: GraphSymbolRecord[]): GraphDefinitionRecord[] {
  return symbols.map((symbol) => ({
    id: buildGraphEdgeId('def', {
      symbolId: symbol.id,
      path: symbol.path,
      startLine: symbol.start_line,
      endLine: symbol.end_line,
    }),
    symbol_id: symbol.id,
    path: symbol.path,
    language: symbol.language,
    start_line: symbol.start_line,
    end_line: symbol.end_line,
    confidence: 1,
  }));
}

function validateMetadata(
  metadata: GraphMetadataFile | null,
  workspaceFingerprint: string,
  sourceFingerprint: string,
  featureFlagsSnapshot: RetrievalV2FeatureFlagsSnapshot,
  manifestGenerationFingerprint: string | null
): metadata is GraphMetadataFile {
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.schema_version !== GRAPH_ARTIFACT_SCHEMA_VERSION) return false;
  if (metadata.graph_engine_version !== GRAPH_ENGINE_VERSION) return false;
  if (metadata.workspace_fingerprint !== workspaceFingerprint) return false;
  if (metadata.artifact_layout_version !== GRAPH_ARTIFACT_LAYOUT_VERSION) return false;
  if (metadata.source_fingerprint !== sourceFingerprint) return false;
  // C2b: an existing artifact can only be reused without a rebuild when it
  // was also built against the exact same canonical manifest generation.
  if (metadata.manifest_generation_fingerprint !== manifestGenerationFingerprint) return false;
  if (JSON.stringify(metadata.feature_flags_snapshot) !== JSON.stringify(featureFlagsSnapshot)) return false;
  if (!Array.isArray(metadata.language_matrix)) return false;
  return true;
}

function isPathWithinExcludedScope(relativePath: string): boolean {
  const normalized = normalizePath(relativePath);
  if (!normalized || path.isAbsolute(normalized)) {
    return true;
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    return true;
  }
  if (segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment))) {
    return true;
  }
  return isArtifactLikeFile(normalized);
}

function payloadReferencesExcludedPaths(payload: GraphPayloadFile): boolean {
  const collections: Array<{ path: string }[]> = [
    payload.files,
    payload.symbols,
    payload.definitions,
    payload.references,
    payload.imports,
    payload.containments,
    payload.call_edges,
  ];
  for (const collection of collections) {
    if (!Array.isArray(collection)) {
      continue;
    }
    for (const record of collection) {
      if (typeof record?.path !== 'string' || isPathWithinExcludedScope(record.path)) {
        return true;
      }
    }
  }
  return false;
}

interface CanonicalSourceLookup {
  /** Whether a canonical corpus reference (explicit files or index-state sidecar) is available. */
  available: boolean;
  sourceFingerprint: string | null;
}

/**
 * Resolves the corpus/source fingerprint used to validate persisted graph
 * freshness WITHOUT ever walking the workspace filesystem. Only explicit
 * `indexedFiles` (passed by the indexing lifecycle) or the already-persisted
 * `.context-engine-index-state.json` sidecar are consulted. If neither
 * canonical reference exists, `available` is false and callers must treat
 * the corpus/source state as unverifiable (never fall back to a scan).
 */
function resolveCanonicalSourceFingerprint(
  indexStatePath: string,
  featureFlagsSnapshot: RetrievalV2FeatureFlagsSnapshot,
  indexedFiles?: Record<string, { hash: string }>
): CanonicalSourceLookup {
  const explicitFiles = indexedFiles && typeof indexedFiles === 'object'
    ? Object.entries(indexedFiles)
      .map(([relativePath, entry]) => ({
        path: normalizePath(relativePath),
        hash: typeof entry?.hash === 'string' ? entry.hash : '',
      }))
      .filter((entry) => entry.path && entry.hash)
    : [];

  if (explicitFiles.length > 0) {
    const sourceFiles = explicitFiles
      .map((entry) => ({ ...entry, language: toSupportedGraphLanguage(entry.path) }))
      .sort((left, right) => left.path.localeCompare(right.path));
    return {
      available: true,
      sourceFingerprint: buildMetadataSourceFingerprint(sourceFiles, featureFlagsSnapshot),
    };
  }

  const indexState = safeReadJson<{ files?: Record<string, { hash?: string }> }>(indexStatePath);
  if (!indexState || typeof indexState !== 'object' || typeof indexState.files !== 'object' || indexState.files === null) {
    return { available: false, sourceFingerprint: null };
  }

  const sourceFiles = Object.entries(indexState.files)
    .map(([relativePath, entry]) => ({
      path: normalizePath(relativePath),
      hash: typeof entry?.hash === 'string' ? entry.hash : '',
    }))
    .filter((entry) => entry.path && entry.hash)
    .map((entry) => ({ ...entry, language: toSupportedGraphLanguage(entry.path) }))
    .sort((left, right) => left.path.localeCompare(right.path));

  return {
    available: true,
    sourceFingerprint: buildMetadataSourceFingerprint(sourceFiles, featureFlagsSnapshot),
  };
}

function validatePayload(
  payload: GraphPayloadFile | null,
  workspaceFingerprint: string,
  sourceFingerprint: string
): payload is GraphPayloadFile {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.schema_version !== GRAPH_ARTIFACT_SCHEMA_VERSION) return false;
  if (payload.workspace_fingerprint !== workspaceFingerprint) return false;
  if (payload.source_fingerprint !== sourceFingerprint) return false;
  return Array.isArray(payload.files)
    && Array.isArray(payload.symbols)
    && Array.isArray(payload.definitions)
    && Array.isArray(payload.references)
    && Array.isArray(payload.imports)
    && Array.isArray(payload.containments)
    && Array.isArray(payload.call_edges);
}

// Graph data is a JSON tree of mostly flat records. Copy its containers
// directly so each reader still gets an isolated snapshot without allocating
// and reparsing the entire graph as a string on every search.
function copyGraphData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyGraphData) as T;

  const copy = { ...value };
  for (const key in copy) {
    const field = copy[key];
    if (field !== null && typeof field === 'object' && Object.hasOwn(copy, key)) {
      copy[key] = copyGraphData(field);
    }
  }
  return copy;
}

export function createWorkspacePersistentGraphStore(
  options: WorkspaceGraphStoreOptions
): WorkspacePersistentGraphStore {
  const workspacePath = path.resolve(options.workspacePath);
  const graphDirectoryPath = options.graphDirectoryPath ?? path.join(workspacePath, GRAPH_ARTIFACT_DIRECTORY_NAME);
  const graphMetadataPath = options.graphMetadataPath ?? path.join(workspacePath, GRAPH_METADATA_FILE_NAME);
  const payloadPath = path.join(graphDirectoryPath, GRAPH_PAYLOAD_FILE_NAME);
  const indexStatePath = options.indexStatePath ?? path.join(workspacePath, '.context-engine-index-state.json');
  const chunkParser = resolveChunkParser(options);

  let snapshot: GraphStoreSnapshot = {
    version: GRAPH_ARTIFACT_SCHEMA_VERSION,
    schema_version: GRAPH_ARTIFACT_SCHEMA_VERSION,
    graph_engine_version: GRAPH_ENGINE_VERSION,
    updated_at: new Date(0).toISOString(),
    workspace_fingerprint: buildIndexStateWorkspaceFingerprint(workspacePath),
    feature_flags_snapshot: buildFeatureFlagsSnapshot(),
    language_matrix: [...SUPPORTED_GRAPH_LANGUAGES],
    artifact_layout_version: GRAPH_ARTIFACT_LAYOUT_VERSION,
    graph_status: 'empty',
    symbols_count: 0,
    edges_count: 0,
    files_indexed: 0,
    unsupported_files: 0,
    degraded_reason: null,
    source_fingerprint: stableHash({ workspacePath }),
    manifest_generation_fingerprint: null,
    payload_file: normalizePath(path.relative(workspacePath, payloadPath)),
    payload_loaded: false,
  };
  let payloadCache: GraphPayloadFile | null = null;
  // Only a successful, local parse produces these offsets. Never infer them
  // from a disk payload, an index-sidecar hash, an mtime or a watcher event.
  // Retain no source text or duplicate graph rows.
  let parsedFiles = new Map<string, { rawHash: string; symbolOffset: number; hints?: ImportedMemberHint[] }>();
  let publishedDigest: string | null = null;
  let volatileLease: { artifacts: () => boolean; assertScope: () => void } | undefined;
  let volatileRevoked = false;

  function checkVolatileEvidence(): boolean {
    if (volatileRevoked) return false;
    if (!volatileLease) return true;
    try {
      volatileLease.assertScope();
      if (volatileLease.artifacts()) {
        volatileLease.assertScope();
        return true;
      }
    } catch { /* scope or proof was lost */ }
    volatileRevoked = true;
    applyDegradedHydration('rebuild_required','graph_rebuild_required',snapshot.workspace_fingerprint,snapshot.feature_flags_snapshot);
    return false;
  }

  function loadPayload(): GraphPayloadFile | null {
    if (!payloadCache || !publishedDigest) return safeReadJson<GraphPayloadFile>(payloadPath);
    // A no-op refresh or hydration may reuse verified offsets only for the
    // exact bytes this store published, never offsets from an external writer.
    try {
      const bytes = fs.readFileSync(payloadPath);
      return sha256(bytes) === publishedDigest ? payloadCache : JSON.parse(bytes.toString('utf8'));
    } catch {
      return null;
    }
  }

  function adoptPayload(payload: GraphPayloadFile | null): void {
    if (payload !== payloadCache) {
      parsedFiles.clear();
      publishedDigest = null;
      payloadCache = payload;
    }
  }

  function buildDegradedMetadata(
    status: GraphStatus,
    reason: GraphDegradedReason,
    workspaceFingerprint: string,
    featureFlagsSnapshot: RetrievalV2FeatureFlagsSnapshot
  ): GraphMetadataFile {
    return {
      version: GRAPH_ARTIFACT_SCHEMA_VERSION,
      schema_version: GRAPH_ARTIFACT_SCHEMA_VERSION,
      graph_engine_version: GRAPH_ENGINE_VERSION,
      updated_at: new Date().toISOString(),
      workspace_fingerprint: workspaceFingerprint,
      feature_flags_snapshot: featureFlagsSnapshot,
      language_matrix: [...SUPPORTED_GRAPH_LANGUAGES],
      artifact_layout_version: GRAPH_ARTIFACT_LAYOUT_VERSION,
      graph_status: status,
      symbols_count: 0,
      edges_count: 0,
      files_indexed: 0,
      unsupported_files: 0,
      degraded_reason: reason,
      source_fingerprint: stableHash({ workspacePath }),
      manifest_generation_fingerprint: null,
      payload_file: normalizePath(path.relative(workspacePath, payloadPath)),
    };
  }

  function applyDegradedHydration(
    status: GraphStatus,
    reason: GraphDegradedReason,
    workspaceFingerprint: string,
    featureFlagsSnapshot: RetrievalV2FeatureFlagsSnapshot
  ): GraphRefreshResult {
    const degradedMetadata = buildDegradedMetadata(status, reason, workspaceFingerprint, featureFlagsSnapshot);
    adoptPayload(null);
    snapshot = { ...degradedMetadata, payload_loaded: false };
    options.onWarning?.(`[graph] cold-start hydration degraded_reason=${reason}`);
    return {
      metadata: degradedMetadata,
      rebuilt: false,
      loaded_from_disk: false,
      warning: reason,
    };
  }

  function applyDegradedRefresh(
    status: GraphStatus,
    reason: GraphDegradedReason,
    workspaceFingerprint: string,
    featureFlagsSnapshot: RetrievalV2FeatureFlagsSnapshot
  ): GraphRefreshResult {
    const degradedMetadata = buildDegradedMetadata(status, reason, workspaceFingerprint, featureFlagsSnapshot);
    adoptPayload(null);
    snapshot = { ...degradedMetadata, payload_loaded: false };
    options.onWarning?.(`[graph] refresh degraded_reason=${reason}`);
    return {
      metadata: degradedMetadata,
      rebuilt: false,
      loaded_from_disk: false,
      warning: reason,
    };
  }

  async function hydrate(assertCurrentUpgradeScope: (indexGeneration?: string) => void = () => {}, policy?: UpgradeReadPolicy): Promise<GraphRefreshResult> {
    const workspaceFingerprint = buildIndexStateWorkspaceFingerprint(workspacePath);
    const featureFlagsSnapshot = buildFeatureFlagsSnapshot();
    volatileLease = undefined;
    volatileRevoked = false;

    if (isPersistedHydrationDisabled()) {
      return applyDegradedHydration('degraded', 'graph_hydration_disabled', workspaceFingerprint, featureFlagsSnapshot);
    }

    const metadataExists = fs.existsSync(graphMetadataPath);
    const payloadExists = fs.existsSync(payloadPath);
    if (!metadataExists || !payloadExists) {
      return applyDegradedHydration('empty', 'graph_missing', workspaceFingerprint, featureFlagsSnapshot);
    }

    const hydration = await readHydrationMetadata<GraphMetadataFile>(workspacePath, graphMetadataPath);
    const metadataFromDisk = hydration?.metadata;
    if (!metadataFromDisk || typeof metadataFromDisk !== 'object') {
      return applyDegradedHydration('degraded', 'graph_corrupt', workspaceFingerprint, featureFlagsSnapshot);
    }

    if (metadataFromDisk.workspace_fingerprint !== workspaceFingerprint) {
      return applyDegradedHydration('rebuild_required', 'graph_wrong_workspace', workspaceFingerprint, featureFlagsSnapshot);
    }

    // Never trust a row of the old graph. One known engine upgrade may
    // rematerialize its exact indexed projection from current verified
    // bytes, in memory only. Unknown schema/layout or unprovable ancestry
    // remains rebuild_required until an explicit reindex.
    const priorEngine = metadataFromDisk.graph_engine_version;
    const legacyV1 = priorEngine === PREVIOUS_GRAPH_ENGINE;
    const priorLanguages = legacyV1 ? PREVIOUS_LANGUAGE_MATRIX : SUPPORTED_GRAPH_LANGUAGES;
    if (metadataFromDisk.version === GRAPH_ARTIFACT_SCHEMA_VERSION &&
        (legacyV1 || priorEngine === 'syntax-bound-symbol-graph-v2') &&
        metadataFromDisk.schema_version === GRAPH_ARTIFACT_SCHEMA_VERSION &&
        metadataFromDisk.artifact_layout_version === GRAPH_ARTIFACT_LAYOUT_VERSION &&
        metadataFromDisk.graph_status === 'ready' && metadataFromDisk.degraded_reason === null &&
        JSON.stringify(metadataFromDisk.language_matrix) === JSON.stringify(priorLanguages) &&
        metadataFromDisk.manifest_generation_fingerprint && featureFlagsSnapshot.index_state_store &&
        !featureFlagsSnapshot.rollout_kill_switch) {
      try {
        const previous = await captureLegacyProjection(workspacePath, indexStatePath, workspaceFingerprint,
          metadataFromDisk.manifest_generation_fingerprint, assertCurrentUpgradeScope, policy);
        const {indexGeneration, artifactCurrent} = previous;
        const metadataCurrent = hydration.artifactCurrent;
        assertCurrentUpgradeScope(indexGeneration);
        const files = [...previous.hashes].map(([p,h]) => ({ path:p, hash:h, language:toSupportedGraphLanguage(p) }))
          .sort((l,r) => l.path.localeCompare(r.path));
        const legacyFiles = legacyV1 ? files.map(f => ({...f, language: f.language === 'javascript' || f.language === 'jsx' ? null : f.language})) : files;
        if (metadataFromDisk.source_fingerprint === buildMetadataSourceFingerprint(legacyFiles,
          metadataFromDisk.feature_flags_snapshot, priorEngine, priorLanguages)) {
          return await buildFromCollected({ files, rawHashes: previous.rawHashes, manifestUnavailable:false,
            manifestGenerationFingerprint: previous.boundManifest }, { forceRebuild: true }, {
              source: previous.text, indexGeneration,
              assertScope: () => assertCurrentUpgradeScope(indexGeneration),
              artifacts: () => artifactCurrent() && metadataCurrent(),
              verify: async () => { await previous.verify(); previous.text.clear(); }
            });
        }
      } catch {
        // No writes or partial adoption, including cancellation, changed
        // roots/inputs and oversized projections.
      }
    }

    if (
      metadataFromDisk.schema_version !== GRAPH_ARTIFACT_SCHEMA_VERSION
      || metadataFromDisk.graph_engine_version !== GRAPH_ENGINE_VERSION
      || metadataFromDisk.artifact_layout_version !== GRAPH_ARTIFACT_LAYOUT_VERSION
    ) {
      return applyDegradedHydration('rebuild_required', 'graph_rebuild_required', workspaceFingerprint, featureFlagsSnapshot);
    }

    // C2b: bind cold-start hydration to the SAME canonical R3a discovery
    // manifest that `refresh()`/`collectSourceFiles` bind the corpus to.
    // This is a bounded verification pass (never a corpus rebuild scan):
    // its only purpose is to compare `generation_fingerprint`s, and a
    // missing manifest or a mismatch always degrades explicitly rather
    // than falling back to a rebuild or trusting the artifact anyway.
    const canonicalManifest = await resolveGraphCanonicalManifest({ workspacePath });
    if (!canonicalManifest) {
      return applyDegradedHydration('degraded', 'graph_manifest_unavailable', workspaceFingerprint, featureFlagsSnapshot);
    }
    if (metadataFromDisk.manifest_generation_fingerprint !== canonicalManifest.generation_fingerprint) {
      return applyDegradedHydration('stale', 'graph_manifest_generation_mismatch', workspaceFingerprint, featureFlagsSnapshot);
    }

    // Corpus/source freshness can only be confirmed against a canonical,
    // scan-free reference (explicit indexedFiles or the index-state
    // sidecar). If neither exists, freshness is unverifiable; treat that
    // the same as a confirmed mismatch rather than trusting the artifact.
    const canonicalSource = resolveCanonicalSourceFingerprint(indexStatePath, featureFlagsSnapshot);
    if (!canonicalSource.available || canonicalSource.sourceFingerprint !== metadataFromDisk.source_fingerprint) {
      return applyDegradedHydration('stale', 'graph_stale', workspaceFingerprint, featureFlagsSnapshot);
    }

    const payloadFromDisk = loadPayload();
    if (!validatePayload(payloadFromDisk, workspaceFingerprint, metadataFromDisk.source_fingerprint)) {
      return applyDegradedHydration('degraded', 'graph_corrupt', workspaceFingerprint, featureFlagsSnapshot);
    }

    if (payloadReferencesExcludedPaths(payloadFromDisk)) {
      return applyDegradedHydration('degraded', 'graph_excluded_path', workspaceFingerprint, featureFlagsSnapshot);
    }

    adoptPayload(payloadFromDisk);
    snapshot = { ...metadataFromDisk, payload_loaded: true, upgrade_mode: undefined, verified_index_generation: undefined };
    return {
      metadata: metadataFromDisk,
      rebuilt: false,
      loaded_from_disk: true,
      warning: metadataFromDisk.degraded_reason,
    };
  }

  async function clear(): Promise<void> {
    volatileLease = undefined;
    volatileRevoked = false;
    for (const targetPath of [graphMetadataPath, graphDirectoryPath]) {
      if (!isInsideWorkspace(workspacePath, targetPath) || !fs.existsSync(targetPath)) {
        continue;
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
    adoptPayload(null);
    snapshot = {
      ...snapshot,
      updated_at: new Date(0).toISOString(),
      graph_status: 'empty',
      symbols_count: 0,
      edges_count: 0,
      files_indexed: 0,
      unsupported_files: 0,
      degraded_reason: null,
      payload_loaded: false,
    };
  }

  async function refresh(refreshOptions?: GraphRefreshOptions): Promise<GraphRefreshResult> {
    const collected = await collectSourceFiles(workspacePath, indexStatePath, refreshOptions?.indexedFiles);
    return buildFromCollected(collected, refreshOptions);
  }

  async function buildFromCollected(collected: CollectedSourceFiles, refreshOptions?: GraphRefreshOptions,
    upgrade?: { source: ReadonlyMap<string,string>; indexGeneration: string; verify(): Promise<void>; assertScope(): void;
      artifacts(): boolean }): Promise<GraphRefreshResult> {
    const workspaceFingerprint = buildIndexStateWorkspaceFingerprint(workspacePath);
    const featureFlagsSnapshot = buildFeatureFlagsSnapshot();
    const readSource = (p: string, hash: string): string => {
      if (!upgrade) return readVerifiedSource(workspacePath,p,hash);
      const source = upgrade.source.get(p);
      if (source === undefined) throw new Error('Graph source outside legacy projection.');
      return source;
    };
    // No await between this guard and adoption / publication.
    refreshOptions?.beforeApply?.();
    // Ordinary refresh has no further asynchronous waits. Retire the
    // volatile lease only as its replacement is being applied.
    if (!upgrade) {
      volatileLease = undefined;
      volatileRevoked = false;
    }
    if (collected.manifestUnavailable) {
      // Never fall back to a broad scan when the canonical manifest cannot
      // be resolved (rollback lever set, or discovery itself failed): stay
      // degraded, and never touch whatever is already persisted on disk.
      return applyDegradedRefresh('degraded', 'graph_manifest_unavailable', workspaceFingerprint, featureFlagsSnapshot);
    }
    const sourceFiles = collected.files;
    const manifestGenerationFingerprint = collected.manifestGenerationFingerprint;
    const sourceFingerprint = buildMetadataSourceFingerprint(sourceFiles, featureFlagsSnapshot);
    const payloadRelativePath = normalizePath(path.relative(workspacePath, payloadPath));

    if (!refreshOptions?.forceRebuild) {
      const metadataFromDisk = safeReadJson<GraphMetadataFile>(graphMetadataPath);
      const validMetadata = validateMetadata(
        metadataFromDisk,
        workspaceFingerprint,
        sourceFingerprint,
        featureFlagsSnapshot,
        manifestGenerationFingerprint
      );
      // A changed generation must not deserialize the entire obsolete graph.
      const payloadFromDisk = validMetadata ? loadPayload() : null;
      if (
        validMetadata && metadataFromDisk.degraded_reason !== 'graph_partial'
        && validatePayload(payloadFromDisk, workspaceFingerprint, sourceFingerprint)
        && (payloadFromDisk === payloadCache || !payloadReferencesExcludedPaths(payloadFromDisk))
      ) {
        adoptPayload(payloadFromDisk);
        snapshot = { ...metadataFromDisk, payload_loaded: true, upgrade_mode: undefined, verified_index_generation: undefined };
        return {
          metadata: metadataFromDisk,
          rebuilt: false,
          loaded_from_disk: true,
          warning: metadataFromDisk.degraded_reason,
        };
      }
    }

    const files: GraphFileRecord[] = [];
    const symbols: GraphSymbolRecord[] = [];
    const definitions: GraphDefinitionRecord[] = [];
    const references: GraphReferenceRecord[] = [];
    const imports: GraphImportRecord[] = [];
    const containments: GraphContainmentRecord[] = [];
    const callEdges: GraphCallEdgeRecord[] = [];

    let unsupportedFiles = 0;
    const previous = !refreshOptions?.forceRebuild && snapshot.graph_status === 'ready'
      && JSON.stringify(snapshot.feature_flags_snapshot) === JSON.stringify(featureFlagsSnapshot)
      ? payloadCache : null;
    const previousFilesByPath = new Map(previous?.files.map(row => [row.path, row]) ?? []);
    const nextParsedFiles: typeof parsedFiles = new Map();
    const reused = new Set<string>();

    // Bound the compiler program and source buffers by documents and bytes.
    // Unchanged files never enter this batch; each verified changed document
    // is parsed once and discarded immediately after its graph rows are made.
    const pendingSyntax = new Map<string, { content: string; syntax: SyntaxAnalysis }>();
    const MAX_SYNTAX_BATCH_FILES = 24;
    const MAX_SYNTAX_BATCH_BYTES = 2 * 1024 * 1024;
    for (let sourceIndex=0; sourceIndex<sourceFiles.length; sourceIndex++) {
      if (upgrade && sourceIndex % MAX_SYNTAX_BATCH_FILES === 0) {
        await new Promise<void>(resolve => setImmediate(resolve));
        upgrade.assertScope();
      }
      const sourceFile = sourceFiles[sourceIndex];
      if (!sourceFile.language) {
        unsupportedFiles += 1;
        continue;
      }

      const rawHash = collected.rawHashes.get(sourceFile.path);
      if (!rawHash) {
        if (upgrade) throw new Error('Missing legacy source proof.');
        return applyDegradedRefresh('degraded', 'graph_partial', workspaceFingerprint, featureFlagsSnapshot);
      }
      const graphFile: GraphFileRecord = {
        id: buildGraphFileId(sourceFile.path),
        path: sourceFile.path,
        hash: sourceFile.hash,
        language: sourceFile.language,
      };
      files.push(graphFile);
      nextParsedFiles.set(sourceFile.path, { rawHash, symbolOffset: symbols.length });

      // Reuse lexical records only. Cross-file method edges are rebound below
      // using the full new set of accessible modules and declarations.
      const prior = parsedFiles.get(sourceFile.path);
      if (previous && prior?.rawHash === rawHash) {
        reused.add(sourceFile.path);
        if (prior.hints) nextParsedFiles.get(sourceFile.path)!.hints = prior.hints;
        graphFile.call_analysis = previousFilesByPath.get(sourceFile.path)?.call_analysis;
        for (let i = prior.symbolOffset; previous.symbols[i]?.path === sourceFile.path; i++) {
          symbols.push(previous.symbols[i]);
          definitions.push(previous.definitions[i]);
        }
        continue;
      }

      let content: string;
      let chunks: ChunkRecord[];
      let syntax: SyntaxAnalysis | undefined;
      try {
        if (supportsTypeScriptGraph(sourceFile.path)) {
          if (!pendingSyntax.has(sourceFile.path)) {
            const batch: Array<{file: string; content: string}> = [];
            let bytes=0;
            for (let j=sourceIndex; j<sourceFiles.length && batch.length<MAX_SYNTAX_BATCH_FILES && bytes<MAX_SYNTAX_BATCH_BYTES; j++) {
              const item=sourceFiles[j];
              if (!item.language || !supportsTypeScriptGraph(item.path)) continue;
              const hash=collected.rawHashes.get(item.path);
              if (!hash) throw new Error('Missing verified source hash');
              if (previous && parsedFiles.get(item.path)?.rawHash === hash) continue;
              const text=readSource(item.path,hash);
              batch.push({file:item.path,content:text}); bytes+=Buffer.byteLength(text,'utf8');
            }
            const analysed=analyzeTypeScriptGraphs(batch);
            for (const item of batch) pendingSyntax.set(item.file,{content:item.content,syntax:analysed.get(item.file)!});
          }
          const ready=pendingSyntax.get(sourceFile.path);
          if (!ready) throw new Error('Missing verified syntax batch result');
          ({content,syntax}=ready); pendingSyntax.delete(sourceFile.path);
        } else content = readSource(sourceFile.path, rawHash);
        chunks = chunkParser.parse(content, { path: sourceFile.path });
      } catch {
        if (upgrade) throw new Error('Legacy source parse failed.');
        // A partial replacement must not erase the last good artifacts or
        // make a failed parse permanently reusable on the next refresh.
        return applyDegradedRefresh('degraded', 'graph_partial', workspaceFingerprint, featureFlagsSnapshot);
      }

      const chunkSymbols = buildSymbolsFromChunks(sourceFile.path, sourceFile.language, chunks);
      const syntaxRecords = syntax ? buildSyntaxRecords(sourceFile.path, sourceFile.language, syntax, chunkSymbols) : undefined;
      if (syntaxRecords?.memberHints.length) nextParsedFiles.get(sourceFile.path)!.hints = syntaxRecords.memberHints;
      graphFile.call_analysis = syntax ? syntax.complete ? 'syntax' : 'partial' : 'heuristic';
      const fileSymbols = syntaxRecords?.symbols ?? chunkSymbols;
      const fileImports = syntaxRecords?.imports ?? getImportRecords(sourceFile.path, sourceFile.language, content);
      const fileReferencesAndCalls = syntaxRecords ?? buildReferencesAndCalls(
        sourceFile.path, sourceFile.language, content, fileSymbols, fileImports
      );
      symbols.push(...fileSymbols);
      definitions.push(...buildDefinitions(fileSymbols));
      containments.push(...buildContainments(sourceFile.path, fileSymbols, chunks));
      imports.push(...fileImports);
      references.push(...fileReferencesAndCalls.references);
      callEdges.push(...fileReferencesAndCalls.call_edges);
      if (upgrade && files.length + symbols.length + definitions.length + imports.length + references.length +
          containments.length + callEdges.length > 300_000) throw new Error('Graph upgrade row budget exceeded.');
    }

    const crossMemberHints = Array.from(nextParsedFiles.values()).flatMap(row=>row.hints ?? []);
    const crossMemberIds = new Set(crossMemberHints.map(hint=>hint.edge.id));
    if (previous && reused.size) {
      for (const row of previous.references) if (reused.has(row.path)) references.push(row);
      for (const row of previous.imports) if (reused.has(row.path)) imports.push(row);
      for (const row of previous.containments) if (reused.has(row.path)) containments.push(row);
      for (const row of previous.call_edges) if (reused.has(row.path) && !crossMemberIds.has(row.id)) callEdges.push(row);
    }

    linkImportedMembers(symbols,files,crossMemberHints,callEdges);
    if (upgrade && files.length + symbols.length + definitions.length + references.length + imports.length +
        containments.length + callEdges.length > 300_000) throw new Error('Graph upgrade row budget exceeded.');
    const graphStatus: GraphStatus = files.length ? 'ready' : unsupportedFiles ? 'degraded' : 'empty';
    const degradedReason: GraphDegradedReason | null =
      graphStatus === 'degraded' ? 'graph_unsupported_language' : null;

    const payload: GraphPayloadFile = {
      version: GRAPH_ARTIFACT_SCHEMA_VERSION,
      schema_version: GRAPH_ARTIFACT_SCHEMA_VERSION,
      workspace_fingerprint: workspaceFingerprint,
      source_fingerprint: sourceFingerprint,
      files,
      symbols,
      definitions,
      references: references.sort((left, right) => left.id.localeCompare(right.id)),
      imports: imports.sort((left, right) => left.id.localeCompare(right.id)),
      containments: containments.sort((left, right) => left.id.localeCompare(right.id)),
      call_edges: callEdges.sort((left, right) => left.id.localeCompare(right.id)),
    };
    const metadata: GraphMetadataFile = {
      version: GRAPH_ARTIFACT_SCHEMA_VERSION,
      schema_version: GRAPH_ARTIFACT_SCHEMA_VERSION,
      graph_engine_version: GRAPH_ENGINE_VERSION,
      updated_at: new Date().toISOString(),
      workspace_fingerprint: workspaceFingerprint,
      feature_flags_snapshot: featureFlagsSnapshot,
      language_matrix: [...SUPPORTED_GRAPH_LANGUAGES],
      artifact_layout_version: GRAPH_ARTIFACT_LAYOUT_VERSION,
      graph_status: graphStatus,
      symbols_count: payload.symbols.length,
      edges_count:
        payload.references.length
        + payload.imports.length
        + payload.containments.length
        + payload.call_edges.length,
      files_indexed: payload.files.length,
      unsupported_files: unsupportedFiles,
      degraded_reason: degradedReason,
      source_fingerprint: sourceFingerprint,
      manifest_generation_fingerprint: manifestGenerationFingerprint,
      payload_file: payloadRelativePath,
    };

    // Stage metadata before replacing the payload. This protects both prior
    // files on staging failure, not a crash between the two final renames.
    if (upgrade) {
      await upgrade.verify();
      upgrade.assertScope();
      if (!upgrade.artifacts()) throw new Error('Previous graph artifact evidence changed.');
      upgrade.assertScope();
      volatileLease = {artifacts:upgrade.artifacts, assertScope:upgrade.assertScope};
      parsedFiles = nextParsedFiles;
      publishedDigest = null; // Never claim volatile bytes were published.
      payloadCache = payload;
      snapshot = { ...metadata, payload_loaded: true, upgrade_mode: 'verified_in_memory', verified_index_generation: upgrade.indexGeneration };
      return { metadata, rebuilt: true, loaded_from_disk: false, warning: degradedReason };
    }
    const encoded = JSON.stringify(payload, null, 2);
    fs.mkdirSync(graphDirectoryPath, { recursive: true });
    fs.mkdirSync(path.dirname(graphMetadataPath), { recursive: true });
    publishIndexFile(graphMetadataPath, JSON.stringify(metadata, null, 2), () => {
      publishIndexFile(payloadPath, encoded);
    });

    publishedDigest = sha256(encoded);
    parsedFiles = nextParsedFiles;
    payloadCache = payload;
    snapshot = { ...metadata, payload_loaded: true };
    if (degradedReason) {
      options.onWarning?.(`[graph] persisted with degraded_reason=${degradedReason}`);
    }

    return {
      metadata,
      rebuilt: true,
      loaded_from_disk: false,
      warning: degradedReason,
    };
  }

  return {
    refresh,
    hydrate,
    getVolatileArtifactProof: () => volatileLease?.artifacts,
    checkVolatileEvidence,
    getSnapshot: () => { checkVolatileEvidence(); return { ...snapshot }; },
    getGraph: () => checkVolatileEvidence() ? copyGraphData(payloadCache) : null,
    getExactRawHashProof: generation => {
      if (!payloadCache || !publishedDigest || snapshot.graph_status !== 'ready' ||
          snapshot.degraded_reason || snapshot.manifest_generation_fingerprint !== generation ||
          parsedFiles.size !== snapshot.files_indexed) return null;
      // Capture the generation's private raw hash table, not index-normalized
      // hashes or file timestamps. Refresh/clear invalidates the callback.
      const current = parsedFiles;
      const payload = payloadCache;
      return relativePath => current === parsedFiles && payload === payloadCache &&
        snapshot.manifest_generation_fingerprint === generation && publishedDigest
        ? current.get(relativePath)?.rawHash : undefined;
    },
    getUniqueExactDefinition: (name, getIndexedFiles) => {
      if (!payloadCache || !publishedDigest || parsedFiles.size !== snapshot.files_indexed ||
          snapshot.graph_status !== 'ready' || snapshot.degraded_reason ||
          !snapshot.payload_loaded || !snapshot.manifest_generation_fingerprint ||
          snapshot.unsupported_files !== 0) return null;
      // Reject absent or ambiguous names before opening or parsing the index
      // sidecar. Every emitted declaration must come from the real AST parser.
      let symbol: GraphSymbolRecord | undefined;
      for (const row of payloadCache.symbols) {
        if (row.parser_source !== TREE_SITTER_CHUNK_PARSER_ID) return null;
        if (row.name === name) {
          if (symbol) return null;
          symbol = row;
        }
      }
      if (!symbol || (symbol.language !== 'typescript' && symbol.language !== 'tsx')) return null;
      const indexedFiles = getIndexedFiles();
      if (!indexedFiles) return null;
      const indexedCount = Object.keys(indexedFiles).length;
      if (snapshot.files_indexed !== indexedCount) return null;
      const flags = buildFeatureFlagsSnapshot();
      const expected = resolveCanonicalSourceFingerprint(indexStatePath, flags, indexedFiles);
      if (!expected.available || expected.sourceFingerprint !== snapshot.source_fingerprint ||
          payloadCache.source_fingerprint !== snapshot.source_fingerprint) return null;
      // Claim uniqueness only within a complete, supported, AST-backed corpus.
      // A partial or duplicated artifact is never a reason to promote a hit.
      const paths = new Set<string>();
      if (payloadCache.files.length !== indexedCount ||
          payloadCache.files.some(file => {
            if (paths.has(file.path)) return true;
            paths.add(file.path);
            return (file.language !== 'typescript' && file.language !== 'tsx') ||
              !Object.hasOwn(indexedFiles, file.path) || indexedFiles[file.path].hash !== file.hash;
          })) return null;
      const definitions = payloadCache.definitions.filter(row => row.symbol_id === symbol.id);
      const definition = definitions[0];
      const file = payloadCache.files.find(row => row.path === symbol.path);
      if (definitions.length !== 1 || !definition || !file || definition.path !== file.path ||
          symbol.file_id !== file.id || definition.start_line !== symbol.start_line ||
          definition.end_line !== symbol.end_line || definition.language !== symbol.language) return null;
      return { path: file.path, hash: file.hash, name, startLine: definition.start_line, endLine: definition.end_line,
        manifestGeneration: snapshot.manifest_generation_fingerprint };
    },
    clear,
  };
}
