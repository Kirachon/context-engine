import { edgeMatchesGraphTarget, matchesDeclaration, ownerLabel, selectLiveCalls, summarizeLiveCalls, type CallDeclaration, type NamedCallFile } from '../internal/graph/callTarget.js';
import { analyzeTypeScriptGraph, supportsTypeScriptGraph } from '../internal/graph/typescriptGraph.js';
/**
 * Layer 2: Context Service Layer
 *
 * This layer adapts raw retrieval from the legacy runtime (Layer 1)
 * into agent-friendly context bundles optimized for prompt enhancement.
 *
 * Responsibilities:
 * - Decide how much context to return
 * - Format snippets for optimal LLM consumption
 * - Deduplicate results by file path
 * - Enforce token/file limits
 * - Apply relevance scoring and ranking
 * - Generate context summaries and hints
 * - Manage token budgets for LLM context windows
 */

import * as crypto from 'crypto';
import { selectBudgetedSources } from '../context/sourceBudget.js';
import { evidenceQueryTerms, estimateEvidenceTokens, selectEvidenceSlices } from '../context/evidenceSlices.js';
import * as fs from 'fs';
import * as path from 'path';
import { readExactSymbolPathHints } from '../internal/graph/exactPathHints.js';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { Worker } from 'worker_threads';
import type { WorkerMessage } from '../worker/messages.js';
import { featureEnabled } from '../config/features.js';
import { isProtectedSourcePath, protectedPathFingerprint } from '../security/protectedPaths.js';
import { envBool, envInt, envMs, envPerfProfile } from '../config/env.js';
import { resetWatchedScope, watchedPolicy, watchedScope } from '../internal/discovery/watchedPolicy.js';
import { checkPathEligibility } from '../internal/discovery/discoveryManifest.js';
import { compileIgnoreRules, IgnoreGlobMatcher, isPrivatePlanStorePath, PRIVATE_PLAN_STORE_DIRECTORY_NAMES, type CompiledIgnoreRules } from '../internal/discovery/ignoreCompiler.js';
import { incCounter, observeDurationMs, setGauge } from '../metrics/metrics.js';
import { formatRequestLogPrefix } from '../telemetry/requestContext.js';
import { assertPathInsideWorkspace } from '../workspace/pathValidation.js';
import type { RootsManager } from './roots/rootsManager.js';
import type { ClientCapabilitiesManager } from './capabilities/clientCapabilities.js';
import { evaluateStartupAutoIndex } from './tooling/indexFreshness.js';
import {
  computeIndexGenerationFingerprint,
  evaluateCorpusFreshness,
  type IndexStaleCause,
} from './tooling/corpusFreshness.js';
import {
  buildCompositeHealth,
  type CompositeHealth,
  type HealthComponents,
  type SessionHealthInput,
} from './tooling/compositeHealth.js';
import {
  filterEntriesByPathScope,
  matchesNormalizedPathScope,
  normalizePathScopeInput,
  scopeApplied,
  serializeNormalizedPathScope,
  type PathScopeInput,
  type NormalizedPathScope,
} from './tooling/pathScope.js';
import {
  EXTERNAL_GROUNDING_PROVIDER_VERSION,
  fetchExternalGrounding,
  serializeExternalSourcesForCache,
  type ExternalReferenceSnippet,
  type GroundingWarning,
  type NormalizedExternalSource,
} from './tooling/externalGrounding.js';
import {
  buildIndexStateWorkspaceFingerprint,
  hashIndexStateContent,
  JsonIndexStateStore,
  type IndexStateFile,
  type IndexStateLoadMetadata,
  type IndexStateLoadResult,
  publishIndexFile,
  readIndexFileRevision,
} from './indexStateStore.js';
import { IndexPublicationBusyError, IndexPublicationReleaseError, withIndexLifecyclePublication } from './indexPublicationGuard.js';
import { isMemorySuggestionPath, MEMORY_SUGGESTIONS_DIR, MemorySuggestionStore } from './memorySuggestionStore.js';
import { filterDefaultMemories } from './memoryQuarantine.js';
import {
  APPROVED_MEMORY_DIR, APPROVED_MEMORY_PATHS, hasApprovedMemoryState, isApprovedMemoryStatePath,
  readApprovedMemoryFile, appendApprovedMemoryFile, splitApprovedMemoryEntries, type ApprovedMemoryFile,
} from './approvedMemoryFiles.js';
import { resolveAIProviderId } from '../ai/providers/factory.js';
import type { AIProvider, AIProviderId } from '../ai/providers/types.js';
import { createRetrievalProvider } from '../retrieval/providers/factory.js';
import { resolveRetrievalProviderId, shouldRunShadowCompare } from '../retrieval/providers/env.js';
import {
  parseFormattedResults as parseFormattedSemanticResults,
} from '../retrieval/providers/semanticRuntime.js';
import type { SqliteOperationState } from '../internal/retrieval/sqliteLexicalIndex.js';
import type { EmbeddingRuntimeStatus } from '../internal/retrieval/embeddingRuntime.js';
import { describeVectorEmbeddingRuntime, getVectorSearchStatus, forgetVectorSearchStatus, type VectorSearchStatus } from '../internal/retrieval/vectorSearchStatus.js';
import { scoreLexicalCandidates } from '../internal/retrieval/lexical.js';
import { definitionGraphProof } from '../internal/retrieval/definitionGraphProof.js';
import { questionFacets, linkedCallSites, pairedMethodCalls, failureOutcomes, behaviorQuestionPlan } from '../internal/retrieval/behaviorLinks.js';
import { definitionConcepts, isSafeBehaviorSource, isSafeBehaviorWindow } from '../internal/retrieval/definitionEvidence.js';
import { createEvidenceRelationIndex, nominateRelatedEvidence, composeConnectedEvidence, containsGuardEffect, selectDiverseEvidence, newEvidenceSyntaxCache, type EvidenceRelationIndex, type EvidenceSyntaxCache } from '../internal/retrieval/evidenceComposition.js';
import { attachVerifiedPassageHints, readVerifiedPassageHints, buildVerifiedPassageLexicalIndex, nominateVerifiedPassages, verifiedPassageQueryTerms, type VerifiedPassageSource } from '../internal/retrieval/verifiedPassageLexical.js';
import { behaviorConcepts, createBehaviorCatalog, nominateBodyFiles, prepareBodyPositions, rankBodyWindows, type BodyPositionIndex, type BehaviorCatalog } from '../internal/retrieval/behaviorEvidence.js';
import { createDefinitionCatalog, parseDefinitionQuery, selectDefinitionSites, selectSourceDefinition, sourceDefinitionSnippet, isSafeDefinitionExcerpt, type DefinitionCatalog } from '../internal/retrieval/definitionEvidence.js';
import { parseQuestionEvidence, hasQuestionBasename, questionEvidenceOffset, questionEvidenceAnchor } from '../internal/retrieval/questionEvidence.js';
import { lowercaseIndexToSourceOffset, sliceKeywordSourceWindow } from '../internal/retrieval/keywordSourceWindow.js';
import { parseFreshnessQuestion, parseQuestion, questionPassage, questionPathScore } from '../internal/retrieval/questionPassage.js';
import {
  snapshotRetrievalV2FeatureFlags,
  type RetrievalArtifactV2Metadata,
  type RetrievalFallbackDomain,
} from '../internal/retrieval/v2Contracts.js';
import {
  buildConnectorFingerprint,
  createConnectorRegistry,
  formatConnectorHint,
} from '../internal/connectors/registry.js';
import {
  createHeuristicChunkParser,
  extractDeclarationMetadata,
  type ChunkRecord,
} from '../internal/retrieval/chunking.js';
import { createTreeSitterChunkParser, TREE_SITTER_CHUNK_PARSER_ID } from '../internal/retrieval/treeSitterChunkParser.js';
import {
  type GraphDegradedReason,
  type GraphPayloadFile,
  type GraphStatus,
  type GraphStoreSnapshot,
} from '../internal/graph/persistentGraphStore.js';
import { resolveGraphCanonicalManifest } from '../internal/graph/discoveryAdapter.js';
import { scanContentForSecrets } from '../security/secretScanner.js';
import { isOperationalDocsQuery } from '../retrieval/providers/queryHeuristics.js';
import {
  ServiceClientGraphAccess,
  type ServiceClientGraphNavigationSnapshot,
} from './serviceClientGraphAccess.js';
import {
  clearLocalNativeIndexLifecycle,
  finalizeLocalNativeIndexLifecycle,
} from './serviceClientLifecycle.js';
import {
  ServiceClientRuntimeAccess,
} from './serviceClientRuntimeAccess.js';
import { ServiceClientRetrievalAccess } from './serviceClientRetrievalAccess.js';
import {
  getConfiguredShadowCompareState,
  keywordFallbackOptions,
  type ServiceClientRetrievalSearchOptions,
} from './serviceClientRetrievalRuntime.js';
import type {
  RetrievalProvider,
  RetrievalProviderId,
} from '../retrieval/providers/types.js';

// ============================================================================
// Type Definitions
// ============================================================================

export interface SearchResult {
  path: string;
  content: string;
  score?: number;
  lines?: string;
  /** Relevance score normalized to 0-1 range */
  relevanceScore?: number;
  matchType?: 'semantic' | 'keyword' | 'hybrid';
  retrievedAt?: string;
  chunkId?: string;
  /** Internal local snippets whose ranking already uses term proximity. */
  questionPassage?: true;
  /** Verified contiguous source body range, not necessarily a declaration header. */
  bodyPassage?: true;
  bodyAnchor?: {start:number;length:number};
  /** A named decision body, not just a text window mentioning the topic. */
  decisionPassage?: true;
  /** Verified source declaration; internal evidence anchor, not a semantic score. */
  definitionPassage?: { symbol: string; offset: number };
}

export type { IndexStaleCause };

export interface IndexStatus {
  workspace: string;
  status: 'idle' | 'indexing' | 'error';
  lastIndexed: string | null;
  fileCount: number;
  isStale: boolean;
  lastError?: string;
  embeddingRuntime?: EmbeddingRuntimeStatus;
  retrievalProvider?: RetrievalProviderId;
  vectorSearch?: VectorSearchStatus;
  /**
   * R4 — additive stale causes. Present when corpus/age checks classify the
   * index as stale; omitted/empty when healthy.
   */
  staleCauses?: IndexStaleCause[];
  /** Generation fingerprint persisted at last successful index (additive). */
  indexedGenerationFingerprint?: string | null;
  /** Live corpus generation fingerprint computed at status time (additive). */
  currentGenerationFingerprint?: string | null;
  /** No complete proof was available for the current corpus. */
  freshnessCheckIncomplete?: boolean;
  /** Marker-only mode intentionally does not store per-file hashes. */
  freshnessCheckUnavailable?: 'index_state_store_disabled';
  /** A legacy/partial marker has no authoritative count. */
  fileCountKnown?: boolean;
  /**
   * R6 — additive subsystem health. Legacy fields above are unchanged;
   * overall never collapses unknown/unavailable critical subsystems to
   * unqualified healthy.
   */
  components?: HealthComponents;
  composite?: CompositeHealth;
}

export interface WorkspaceIndexOptions {
  force?: boolean;
  signal?: AbortSignal;
  isCancelled?: () => boolean;
}

export interface IndexResult {
  indexed: number;
  skipped: number;
  errors: string[];
  duration: number;
  /** Internal outcome for lifecycle reporting: the authoritative artifact was replaced. */
  publication?: 'committed';
  /**
   * Total number of indexable (non-ignored, supported) files discovered for the run.
   * Useful when indexing is optimized to skip unchanged files.
   */
  totalIndexable?: number;
  /** Number of files skipped because they were unchanged (when enabled). */
  unchangedSkipped?: number;
  /** Deterministic counts for why files were skipped during indexing. */
  skipReasons?: Partial<Record<IndexSkipReason, number>>;
  /** Deterministic denominator for skip reason ratio calculations. */
  skipReasonTotal?: number;
  /** Deterministic counts for file handling outcomes, including metadata-only fallbacks. */
  fileOutcomes?: Partial<Record<IndexFileOutcome, number>>;
  /** Deterministic denominator for file outcome ratio calculations. */
  fileOutcomeTotal?: number;
}

const ROOTS_INTERRUPTED_INDEX = 'Workspace roots refresh is pending or changed; previous index preserved.';

export function indexInterruptedByRoots(result: IndexResult): boolean {
  return result.errors.length === 1 && result.errors[0] === ROOTS_INTERRUPTED_INDEX;
}

export interface StartupAutoIndexResult {
  started: boolean;
  reason: 'healthy' | 'indexing' | 'unindexed' | 'stale' | 'error' | 'disabled';
  summary: string;
}

// Native discovery and watcher events must address the same index entry.
// A backslash is an ordinary filename character on POSIX.
function indexPathKey(relativePath: string): string {
  return path.sep === '\\' ? relativePath.replace(/\\/g, '/') : relativePath;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSymbolUsagePattern(symbol: string): RegExp {
  return new RegExp(`(^|[^A-Za-z0-9_$])${escapeRegExp(symbol)}([^A-Za-z0-9_$]|$)`);
}

function isDeclarationLikeSymbolLine(line: string, symbol: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) {
    return false;
  }

  const escapedSymbol = escapeRegExp(symbol);
  if (/^import\b/.test(trimmed)) {
    return true;
  }

  if (new RegExp(`^export\\s+(type\\s+)?\\{[^}]*\\b${escapedSymbol}\\b[^}]*\\}(\\s+from\\b.*)?;?$`).test(trimmed)) {
    return true;
  }

  const declarationPatterns = [
    new RegExp(`\\b(function|class|interface|type|enum|const|let|var)\\s+${escapedSymbol}\\b`),
    new RegExp(`\\b(def|func)\\s+${escapedSymbol}\\b`),
    new RegExp(`^(async\\s+)?\\*?${escapedSymbol}\\s*\\(`),
    new RegExp(`^(get|set)\\s+${escapedSymbol}\\s*\\(`),
    new RegExp(`\\b(public|private|protected|internal|static|async|abstract|virtual|override|readonly|final|sealed)\\b.*\\b${escapedSymbol}\\s*\\(`),
    new RegExp(`\\b${escapedSymbol}\\s*[:=]\\s*(async\\s+)?function\\b`),
  ];

  return declarationPatterns.some((pattern) => pattern.test(trimmed));
}

// A bare call and a method declaration both begin with the symbol and "(".
// Only relax the fallback's declaration filter for complete call statements.
function isStandaloneSymbolCall(lines: string[], index: number, symbol: string): boolean {
  const line = lines[index].trim();
  return line.startsWith(symbol)
    && /^\s*\(.*\)\s*;?\s*(?:\/\/.*)?$/.test(line.slice(symbol.length))
    && !(lines[index + 1] ?? '').trimStart().startsWith('{');
}

function buildSymbolReferenceSnippet(
  content: string,
  referenceLineIndex: number,
  windowRadius: number = 2
): { snippet: string; startLine: number; endLine: number } {
  const lines = content.split(/\r?\n/);
  const startIndex = Math.max(0, referenceLineIndex - windowRadius);
  const endIndex = Math.min(lines.length - 1, referenceLineIndex + windowRadius);
  return {
    snippet: lines.slice(startIndex, endIndex + 1).join('\n').trim(),
    startLine: startIndex + 1,
    endLine: endIndex + 1,
  };
}

function resolveLookupIntent(query: string): LookupIntentResolution {
  const trimmed = query.trim();
  if (!trimmed) {
    return { intent: 'discovery' };
  }

  for (const candidate of LOOKUP_INTENT_PATTERNS) {
    const match = trimmed.match(candidate.pattern);
    if (match?.[1]) {
      return {
        intent: candidate.intent,
        symbol: match[1],
      };
    }
  }

  return { intent: 'discovery' };
}

const CALL_RELATIONSHIPS_KEYWORD_BLOCKLIST = new Set<string>([
  'if', 'else', 'for', 'while', 'switch', 'case', 'return', 'typeof', 'instanceof',
  'await', 'new', 'function', 'class', 'super', 'this', 'throw', 'try', 'catch',
  'finally', 'do', 'in', 'of', 'void', 'delete', 'yield', 'async', 'default',
  'with', 'var', 'let', 'const', 'true', 'false', 'null', 'undefined', 'break',
  'continue', 'import', 'export', 'from', 'as', 'extends', 'implements', 'interface',
  'type', 'enum', 'public', 'private', 'protected', 'static', 'abstract', 'readonly',
  'override', 'get', 'set', 'constructor',
  'def', 'func', 'lambda', 'pass', 'raise', 'except', 'elif', 'fn', 'print',
]);

function buildCallSitePattern(symbol: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(symbol)}\\s*\\(`);
}

function findEnclosingDeclaration(lines: string[], lineIndex: number): string | undefined {
  for (let i = lineIndex; i >= 0; i -= 1) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed) continue;

    let m: RegExpMatchArray | null;
    m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (m) return m[1];
    m = trimmed.match(/^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (m) return m[1];
    m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*[:=]\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/);
    if (m) return m[1];
    m = trimmed.match(/^(?:public|private|protected|static|async|abstract|override|readonly)(?:\s+(?:public|private|protected|static|async|abstract|override|readonly))*\s+(?:[A-Za-z_$][A-Za-z0-9_$]*\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/);
    if (m && !CALL_RELATIONSHIPS_KEYWORD_BLOCKLIST.has(m[1])) return m[1];
    m = trimmed.match(/^(?:get|set)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/);
    if (m) return m[1];
    m = trimmed.match(/^def\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (m) return m[1];
    m = trimmed.match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (m) return m[1];
    m = trimmed.match(/^(?:async\s+)?\*?([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{?\s*$/);
    if (m && !CALL_RELATIONSHIPS_KEYWORD_BLOCKLIST.has(m[1])) return m[1];
  }
  return undefined;
}

function extractCalleeIdentifiers(
  bodyText: string,
  excludeSymbol: string
): Array<{ identifier: string; lineOffset: number; count: number }> {
  const lines = bodyText.split(/\r?\n/);
  const stats = new Map<string, { lineOffset: number; count: number }>();
  const identifierRegex = /([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    let match: RegExpExecArray | null;
    identifierRegex.lastIndex = 0;
    while ((match = identifierRegex.exec(line)) !== null) {
      const identifier = match[1];
      if (CALL_RELATIONSHIPS_KEYWORD_BLOCKLIST.has(identifier)) continue;
      if (identifier === excludeSymbol) continue;
      const before = line.slice(0, match.index);
      if (/[A-Za-z0-9_$]$/.test(before)) continue;
      const existing = stats.get(identifier);
      if (existing) {
        existing.count += 1;
      } else {
        stats.set(identifier, { lineOffset: i, count: 1 });
      }
    }
  }

  return [...stats.entries()].map(([identifier, info]) => ({
    identifier,
    lineOffset: info.lineOffset,
    count: info.count,
  }));
}

function extractFunctionBody(
  lines: string[],
  definitionLineIndex: number
): { bodyText: string; bodyStartLineIndex: number } | undefined {
  let depth = 0;
  let started = false;
  let bodyStartLineIndex = definitionLineIndex;
  const bodyLines: string[] = [];

  for (let i = definitionLineIndex; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    let lineToAppend = '';
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (!started) {
        if (ch === '{') {
          started = true;
          depth = 1;
          bodyStartLineIndex = i;
          continue;
        }
      } else {
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            bodyLines.push(lineToAppend);
            return { bodyText: bodyLines.join('\n'), bodyStartLineIndex };
          }
        }
        lineToAppend += ch;
      }
    }
    if (started) bodyLines.push(lineToAppend);
  }

  if (!started) return undefined;
  return { bodyText: bodyLines.join('\n'), bodyStartLineIndex };
}

export type CallRelationshipDirection = 'callers' | 'callees' | 'both';

export interface CallRelationshipsCallerEntry {
  file: string;
  line: number;
  snippet: string;
  score: number;
  callerSymbol?: string;
  column?: number;
  callerKey?: string;
}

export interface CallRelationshipsCalleeEntry {
  file: string;
  line: number;
  snippet: string;
  score: number;
  calleeSymbol: string;
  column?: number;
}

export interface CallRelationshipsResult {
  symbol: string;
  callers: CallRelationshipsCallerEntry[];
  callees: CallRelationshipsCalleeEntry[];
  metadata: {
    symbol: string;
    direction: CallRelationshipDirection;
    totalCallers: number;
    totalCallees: number;
    targetResolution?: { state: 'selected' | 'ambiguous' | 'not_found'; candidates: CallDeclaration[]; bounded: boolean };
    resolutionBackend?: SymbolNavigationBackend;
    fallbackReason?: SymbolNavigationFallbackReason;
    graphStatus?: GraphStatus | 'unavailable';
    graphDegradedReason?: GraphDegradedReason | null;
    coverage?: {
      direct_scope: string; complete: false; possibly_truncated: boolean;
      distinct_caller_owners: number | null; unresolved_and_external_excluded: boolean;
    };
  };
}

export type SymbolDefinitionKind =
  | 'class'
  | 'function'
  | 'interface'
  | 'type'
  | 'enum'
  | 'const'
  | 'method'
  | 'unknown';

export type SymbolDefinitionResult =
  | { found: false; symbol: string; metadata?: SymbolNavigationDiagnostics }
  | {
      found: true;
      symbol: string;
      file: string;
      line: number;
      column?: number;
      kind: SymbolDefinitionKind;
      snippet: string;
      score: number;
      metadata?: SymbolNavigationDiagnostics;
    };

function classifySymbolDefinitionKind(line: string, symbol: string): SymbolDefinitionKind {
  const trimmed = line.trim();
  const escapedSymbol = escapeRegExp(symbol);

  if (new RegExp(`\\bclass\\s+${escapedSymbol}\\b`).test(trimmed)) return 'class';
  if (new RegExp(`\\binterface\\s+${escapedSymbol}\\b`).test(trimmed)) return 'interface';
  if (new RegExp(`\\benum\\s+${escapedSymbol}\\b`).test(trimmed)) return 'enum';
  if (new RegExp(`\\btype\\s+${escapedSymbol}\\b`).test(trimmed)) return 'type';
  if (new RegExp(`\\bfunction\\s+${escapedSymbol}\\b`).test(trimmed)) return 'function';
  if (new RegExp(`\\b(def|func)\\s+${escapedSymbol}\\b`).test(trimmed)) return 'function';
  if (new RegExp(`\\b${escapedSymbol}\\s*[:=]\\s*(async\\s+)?function\\b`).test(trimmed)) return 'function';
  if (new RegExp(`\\b(const|let|var)\\s+${escapedSymbol}\\b`).test(trimmed)) return 'const';
  if (new RegExp(`^(get|set)\\s+${escapedSymbol}\\s*\\(`).test(trimmed)) return 'method';
  if (new RegExp(`\\b(public|private|protected|internal|static|async|abstract|virtual|override|readonly|final|sealed)\\b.*\\b${escapedSymbol}\\s*\\(`).test(trimmed)) {
    return 'method';
  }
  if (new RegExp(`^(async\\s+)?\\*?${escapedSymbol}\\s*\\(`).test(trimmed)) return 'method';
  return 'unknown';
}

export interface WatcherStatus {
  enabled: boolean;
  watching: number;
  pendingChanges: number;
  lastFlush?: string;
}

export interface SnippetInfo {
  text: string;
  lines: string;
  /** Relevance score for this snippet (0-1) */
  relevance: number;
  /** Estimated token count */
  tokenCount: number;
  /** Type of code (function, class, import, etc.) */
  codeType?: string;
}

export interface FileContext {
  path: string;
  /** File extension for syntax highlighting hints */
  extension: string;
  /** High-level summary of what this file contains */
  summary: string;
  /** Relevance score for this file (0-1) */
  relevance: number;
  /** Estimated total token count for this file's context */
  tokenCount: number;
  snippets: SnippetInfo[];
  /** Related files that might be needed for full context */
  relatedFiles?: string[];
  /** Short reason this file was selected into the context pack. */
  selectionRationale?: string;
  /** Internal source-verified declaration ordering (not a relevance score). */
  definitionPriority?: number;
}

/** A memory entry retrieved from .memories/ directory */
export type MemoryPriority = 'critical' | 'helpful' | 'archive';

export interface MemoryEntry {
  /** Category of the memory (preferences, decisions, facts) */
  category: string;
  /** Content of the memory */
  content: string;
  /** Relevance score (0-1) */
  relevanceScore: number;
  /** Optional title parsed from memory heading */
  title?: string;
  /** Optional subtype tag (for example: review_finding, incident) */
  subtype?: string;
  /** Optional priority used by ranking */
  priority?: MemoryPriority;
  /** Optional metadata tags */
  tags?: string[];
  /** Optional source reference */
  source?: string;
  /** Optional linked file paths */
  linkedFiles?: string[];
  /** Optional linked plan identifiers */
  linkedPlans?: string[];
  /** Optional evidence reference */
  evidence?: string;
  /** Optional owner for lifecycle maintenance */
  owner?: string;
  /** Optional created timestamp (ISO) */
  createdAt?: string;
  /** Optional updated timestamp (ISO) */
  updatedAt?: string;
  /** True when selected as part of the startup memory pack */
  startupPack?: boolean;
  /** Final ranking score used for sorting */
  rankScore?: number;
}

export interface ContextBundle {
  /** High-level summary of the context */
  summary: string;
  /** Query that generated this context */
  query: string;
  /** Files with relevant context, ordered by relevance */
  files: FileContext[];
  /** Key insights and hints for the LLM */
  hints: string[];
  /** Dependency map between selected files and related file suggestions. */
  dependencyMap?: Record<string, string[]>;
  /** Relevant memories from .memories/ directory */
  memories?: MemoryEntry[];
  /** Optional external references supplied by the caller. */
  externalReferences?: ExternalReferenceSnippet[];
  /** Metadata about the context bundle */
  metadata: {
    totalFiles: number;
    totalSnippets: number;
    totalTokens: number;
    tokenBudget: number;
    truncated: boolean;
    truncationReasons?: ContextTruncationReason[];
    searchTimeMs: number;
    memoriesIncluded?: number;
    memoryCandidates?: number;
    memoriesStartupPackIncluded?: number;
    draftMemoriesIncluded?: number;
    draftMemoryCandidates?: number;
    externalSourcesRequested?: number;
    externalSourcesUsed?: number;
    externalWarnings?: GroundingWarning[];
    routingDiagnostics?: ContextRoutingDiagnostics;
  };
}

export type IndexSkipReason =
  | 'file_too_large'
  | 'binary_file'
  | 'read_error'
  | 'ignored_or_unsupported'
  | 'invalid_path'
  | 'unchanged';

export type IndexFileOutcome =
  | 'full_content'
  | 'metadata_only'
  | 'size_skip'
  | 'binary_skip'
  | 'read_error'
  | 'ignored_or_unsupported'
  | 'invalid_path'
  | 'unchanged';

export interface ContextRoutingDiagnostics {
  selectedIntent: LookupIntent;
  selectedRoute: 'semantic_discovery' | 'lookup_definition' | 'lookup_references' | 'lookup_body' | 'semantic_fallback';
  symbol: string | null;
  symbolHit: boolean;
  declarationHit: boolean;
  parserSource: string | null;
  parserProvenance: string[];
  downgradeReason: 'definition_snippet' | null;
  fallbackReason: 'lookup_symbol_not_found' | 'lookup_body_unavailable' | 'lookup_route_error' | null;
  oversizedFileOutcome: IndexFileOutcome | null;
  shadowCompare?: ContextRoutingShadowCompareReceipt;
}

export interface ContextRoutingShadowCompareReceipt {
  enabled: boolean;
  executed: boolean;
  sampleRate: number;
  primaryRoute: ContextRoutingDiagnostics['selectedRoute'];
  shadowRoute: 'semantic_discovery';
  primaryResultCount: number;
  shadowResultCount: number;
  overlapCount: number;
  top1Overlap: boolean;
  misrouteDetected: boolean;
}

type FileReadResult =
  | { content: string; outcome: 'full_content' | 'metadata_only'; skipReason?: undefined }
  | { content: null; outcome: 'size_skip' | 'binary_skip' | 'read_error'; skipReason: 'file_too_large' | 'binary_file' | 'read_error' };

export type ContextTruncationReason = 'token_budget' | 'external_grounding';
type LookupIntent = 'discovery' | 'definition' | 'references' | 'body';
type LookupIntentResolution = { intent: LookupIntent; symbol?: string };
type LookupRouteAttempt = {
  results: SearchResult[];
  selectedRoute: ContextRoutingDiagnostics['selectedRoute'];
  symbolHit: boolean;
  declarationHit: boolean;
  parserSource: string | null;
  parserProvenance: string[];
  downgradeReason: ContextRoutingDiagnostics['downgradeReason'];
  fallbackReason: ContextRoutingDiagnostics['fallbackReason'];
  oversizedFileOutcome: ContextRoutingDiagnostics['oversizedFileOutcome'];
};
type HydratedDefinitionSearchResult = {
  result: SearchResult | null;
  declarationHit: boolean;
  parserSource: string | null;
  parserProvenance: string[];
  downgradeReason: ContextRoutingDiagnostics['downgradeReason'];
};

export type PathScopeOptions = PathScopeInput;

export interface ContextOptions extends PathScopeInput {
  /** Maximum number of files to include (default: 5) */
  maxFiles?: number;
  /** Estimated budget for selected source snippets and memories (default: 8000); excludes response metadata */
  tokenBudget?: number;
  /** Include related/dependency files (default: true) */
  includeRelated?: boolean;
  /** Minimum relevance score to include (0-1, default: 0.3) */
  minRelevance?: number;
  /** Include file summaries (default: true) */
  includeSummaries?: boolean;
  /** Include memories from .memories/ directory (default: true) */
  includeMemories?: boolean;
  /** Include session-scoped draft memory suggestions when explicitly enabled. */
  includeDraftMemories?: boolean;
  /** Session ID required when includeDraftMemories is enabled. */
  draftSessionId?: string;
  /** Bypass caches (default: false). */
  bypassCache?: boolean;
  /** Prefer a local keyword-first search path before semantic fallback. */
  preferLocalSearch?: boolean;
  /** Queue lane for semantic retrieval work (default: interactive). */
  priority?: 'interactive' | 'background';
  /** Optional workspace-relative include glob filters. */
  includePaths?: string[];
  /** Optional workspace-relative exclude glob filters. */
  excludePaths?: string[];
  /** Optional normalized external references supplied by caller. */
  externalSources?: NormalizedExternalSource[];
}

const LOOKUP_INTENT_PATTERNS: ReadonlyArray<{ intent: LookupIntent; pattern: RegExp }> = [
  {
    intent: 'body',
    pattern: /\b(?:show|get|find|inspect)?\s*(?:body|implementation|refactor(?:\s+target)?)\b(?:\s+(?:of|for))?\s+`?([A-Za-z_$][A-Za-z0-9_$]*)`?/i,
  },
  {
    intent: 'definition',
    pattern: /\b(?:definition|declaration)\b(?:\s+(?:of|for))?\s+`?([A-Za-z_$][A-Za-z0-9_$]*)`?/i,
  },
  {
    intent: 'references',
    pattern: /\breferences?\b(?:\s+(?:of|for))?\s+`?([A-Za-z_$][A-Za-z0-9_$]*)`?/i,
  },
];
const MAX_HYDRATED_DECLARATION_LINES = 80;
const MAX_HYDRATED_DECLARATION_CHARS = 4_000;

export interface SearchDiagnostics {
  filters_applied: string[];
  filtered_paths_count: number;
  second_pass_used: boolean;
}

export type SymbolNavigationBackend = 'graph' | 'heuristic_fallback';

export type SymbolNavigationFallbackReason =
  | GraphDegradedReason
  | 'graph_symbol_not_found'
  | 'graph_definition_not_found'
  | 'graph_reference_not_found'
  | 'ambiguous_call_target'
  | 'graph_call_edge_not_found'
  | 'graph_scope_filtered'
  | null;

export interface SymbolNavigationDiagnostics {
  tool:
    | 'symbol_search'
    | 'symbol_references'
    | 'symbol_definition'
    | 'call_relationships';
  backend: SymbolNavigationBackend;
  graph_status: GraphStatus | 'unavailable';
  graph_degraded_reason: GraphDegradedReason | null;
  fallback_reason: SymbolNavigationFallbackReason;
}

interface MemoryRetrievalResult {
  selected: MemoryEntry[];
  candidateCount: number;
  startupPackCount: number;
}

type ChunkSearchEngine = {
  search: (query: string, topK: number, options?: ChunkSearchOptions) => Promise<SearchResult[]>;
  clearCache?: () => void;
};

type ChunkSearchOptions = {
  bypassCache?: boolean;
  workspacePath?: string;
  indexStatePath?: string;
  chunkIndexPath?: string;
  includeArtifacts?: boolean;
  includeDocs?: boolean;
  includeJson?: boolean;
  queryTokens?: string[];
  symbolTokens?: string[];
  codeIntent?: boolean;
  opsEvidenceIntent?: boolean;
  normalizedQuery?: string;
};

type LexicalSearchEngine = {
  getOperationState?: () => SqliteOperationState;
  refresh?: () => Promise<void> | void;
  applyWorkspaceChanges?: (changes: WorkspaceFileChange[]) => Promise<void> | void;
  search: (query: string, topK: number, options?: LexicalSearchOptions) => Promise<SearchResult[]>;
  clearCache?: () => void;
};

// A lexical index is a workspace resource, not a per-client resource. Reusing
// the initialized engine prevents every short-lived client from rescanning and
// hashing the entire workspace before its first local-native retrieval.
const sharedLexicalSearchEngines = new Map<string, LexicalSearchEngine>();

type LexicalSearchOptions = {
  bypassCache?: boolean;
  workspacePath?: string;
  indexStatePath?: string;
  sqliteIndexPath?: string;
  includeArtifacts?: boolean;
  includeDocs?: boolean;
  includeJson?: boolean;
  queryTokens?: string[];
  symbolTokens?: string[];
  codeIntent?: boolean;
  opsEvidenceIntent?: boolean;
  normalizedQuery?: string;
};

export interface RetrievalRuntimeMetadata {
  providerId: RetrievalProviderId;
  shadowCompare: {
    enabled: boolean;
    sampleRate: number;
  };
  v2: {
    retrievalRewriteV2: boolean;
    retrievalRankingV2: boolean;
    retrievalRankingV3: boolean;
    retrievalRequestMemoV2: boolean;
  };
}

export interface RetrievalArtifactMetadataOptions {
  fallbackDomain?: RetrievalFallbackDomain;
  fallbackReason?: string | null;
}

export type RetrievalArtifactObservability = RetrievalArtifactV2Metadata & {
  shadow_compare: {
    enabled: boolean;
    sampleRate: number;
  };
};

export interface WorkspaceFileChange {
  type: 'add' | 'change' | 'unlink';
  path: string;
}

// ============================================================================
// Constants
// ============================================================================

/** Maximum file size to read (1MB per best practices - larger files typically are generated/data) */
const MAX_FILE_SIZE = 1 * 1024 * 1024;
const LARGE_FILE_PROBE_BYTES = 8192;

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  throw error;
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

/** Special files to index by exact name (no extension-based matching) */
const INDEXABLE_FILES_BY_NAME = new Set([
  'Makefile',
  'makefile',
  'GNUmakefile',
  'Dockerfile',
  'dockerfile',
  'Containerfile',
  'Jenkinsfile',
  'Vagrantfile',
  'Procfile',
  'Rakefile',
  'Gemfile',
  'Brewfile',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.npmrc',
  '.nvmrc',
  '.npmignore',
  '.prettierrc',
  '.eslintrc',
  '.babelrc',
  '.browserslistrc',
  '.editorconfig',
  'tsconfig.json',
  'jsconfig.json',
  'package.json',
  'composer.json',
  'pubspec.yaml',
  'analysis_options.yaml',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'requirements.txt',
  'Pipfile',
  'Cargo.toml',
  'go.mod',
  'go.sum',
  'build.gradle',
  'settings.gradle',
  'pom.xml',
  'CMakeLists.txt',
  'meson.build',
  'WORKSPACE',
  'BUILD',
  'BUILD.bazel',
]);

/** Default token budget for context */
const DEFAULT_TOKEN_BUDGET = 8000;

/** Cache TTL in milliseconds (1 minute) */
const CACHE_TTL_MS = envMs('CE_SEARCH_CACHE_TTL_MS', 60_000, { min: 0 });

/**
 * Version for the semantic-search cache key shape (see {@link SemanticSearchCacheIdentity}).
 * Bump this whenever a result-affecting field is added to, removed from, or
 * reinterpreted within the identity so that entries written under the
 * previous shape can never collide with entries written under the new one.
 * A bump here also invalidates the on-disk cache namespace: see
 * `PERSISTENT_SEARCH_CACHE_FILE_VERSION` below.
 */
const SEMANTIC_SEARCH_CACHE_KEY_VERSION = 3;

// Keep repaired results and negative cache entries separate from opt-out runs.
const exactPathHintRescueEnabled = () => envBool('CE_EXACT_PATH_HINT_RESCUE', true) && !envBool('CE_FAST_EXACT_GRAPH_RESCUE', false);

/**
 * Version of the persisted `.context-engine-search-cache.json` payload shape.
 * Bumped alongside `SEMANTIC_SEARCH_CACHE_KEY_VERSION` so that cache files
 * written before the maxOutputLength/versioned-key fix (C3) are ignored
 * wholesale on load rather than being reused under a collision-prone key
 * format.
 */
const PERSISTENT_SEARCH_CACHE_FILE_VERSION = 3;

/** Default timeout for AI API calls in milliseconds (2 minutes) */
const DEFAULT_API_TIMEOUT_MS = 120000;
const DEFAULT_SEARCH_QUEUE_MAX = 50;
const SEARCH_QUEUE_TIMEOUT_ADMISSION_SLOT_MS = 2500;
const SEARCH_QUEUE_TIMEOUT_EXECUTION_FLOOR_MS = 2000;
const FALLBACK_DISCOVER_FILES_CACHE_TTL_MS = envMs('CE_FALLBACK_DISCOVER_FILES_CACHE_TTL_MS', 30_000, {
  min: 0,
  max: 5 * 60_000,
});
const FALLBACK_SEARCH_READ_CONCURRENCY = envInt('CE_FALLBACK_SEARCH_READ_CONCURRENCY', 8, {
  min: 1,
  max: 16,
});

// An old read in client A can finish after client B observed new bytes.
// Never let a late shared entry replace B's view of the current corpus.
type SharedFallbackFileList = {
  workspacePath: string;
  corpus?: string | null;
  cacheKey: string;
  cachedAt: number;
  files: string[];
};

const sharedFallbackFileListCache = new Map<string, SharedFallbackFileList>();

function clearSharedFallbackFileListCache(workspacePath: string): void {
  const normalizedWorkspacePath = path.resolve(workspacePath);
  for (const [cacheKey, entry] of sharedFallbackFileListCache.entries()) {
    if (entry.workspacePath === normalizedWorkspacePath) {
      sharedFallbackFileListCache.delete(cacheKey);
    }
  }
}

type SharedFallbackFileContent = {
  workspacePath: string;
  corpus?: string | null;
  mtimeMs: number;
  size: number;
  cachedAt: number;
  content: string;
};

const MAX_SHARED_FALLBACK_FILE_CONTENT_ENTRIES = 4096;
const sharedFallbackFileContentCache = new Map<string, SharedFallbackFileContent>();

function clearSharedFallbackFileContentCache(workspacePath: string): void {
  const normalizedWorkspacePath = path.resolve(workspacePath);
  for (const [filePath, entry] of sharedFallbackFileContentCache.entries()) {
    if (entry.workspacePath === normalizedWorkspacePath) {
      sharedFallbackFileContentCache.delete(filePath);
    }
  }
}

type SearchAndAskPriority = 'interactive' | 'background';

function formatScopedLog(message: string): string {
  return `${formatRequestLogPrefix()} ${message}`;
}
type SearchQueueRejectMode = 'observe' | 'shadow' | 'enforce';

function resolveSearchQueueRejectMode(raw: string | undefined): SearchQueueRejectMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'observe' || normalized === 'shadow' || normalized === 'enforce') {
    return normalized;
  }
  // Staged rollout policy: observe/shadow can surface saturation before we
  // flip the queue to hard enforcement, but enforce remains the default.
  return 'enforce';
}

/** State file name for persisting index state */
const STATE_FILE_NAME = '.context-engine-context-state.json';
const LEGACY_STATE_FILE_NAME = '.augment-context-state.json';

/** Separate fingerprint file (stable across restarts; only changes when we save a new index). */
const INDEX_FINGERPRINT_FILE_NAME = '.context-engine-index-fingerprint.json';
const LEGACY_INDEX_FINGERPRINT_FILE_NAME = '.augment-index-fingerprint.json';

/** File name for persisting semantic search cache (safe to delete). */
const SEARCH_CACHE_FILE_NAME = '.context-engine-search-cache.json';
const LEGACY_SEARCH_CACHE_FILE_NAME = '.augment-search-cache.json';

/** File name for persisting context bundle cache (safe to delete). */
const CONTEXT_CACHE_FILE_NAME = '.context-engine-context-cache.json';
const LEGACY_CONTEXT_CACHE_FILE_NAME = '.augment-context-cache.json';

/** Persistent cache TTL (7 days). */
const PERSISTENT_CACHE_TTL_MS = envMs('CE_PERSISTENT_CACHE_TTL_MS', 7 * 24 * 60 * 60 * 1000, { min: 0 });

const PERSISTENT_SEARCH_CACHE_MAX_ENTRIES = envInt('CE_PERSIST_SEARCH_CACHE_MAX_ENTRIES', 500, { min: 0, max: 10000 });
const PERSISTENT_CONTEXT_CACHE_MAX_ENTRIES = envInt('CE_PERSIST_CONTEXT_CACHE_MAX_ENTRIES', 100, { min: 0, max: 5000 });

/** Context ignore file names (in order of preference) */
const CONTEXT_IGNORE_FILES = ['.contextignore', '.augment-ignore'];

/** Memory directory for persistent cross-session memories */

const nodeRequire = createRequire(import.meta.url);

// ============================================================================
// Request Queue for Serializing SDK Calls
// ============================================================================

/**
 * Queue for serializing searchAndAsk calls to prevent provider runtime concurrency issues.
 *
 * The active semantic retrieval runtime may not be thread-safe for concurrent
 * searchAndAsk calls. This queue ensures only one call runs at a time
 * while allowing other operations to continue.
 *
 * Includes timeout protection to prevent indefinite hangs on API calls.
 */
class SearchQueueFullError extends Error {
  readonly code = 'SEARCH_QUEUE_FULL';
  readonly retryAfterMs: number;

  constructor(
    maxQueueSize: number,
    lane: SearchAndAskPriority,
    envVarName: 'CE_SEARCH_AND_ASK_QUEUE_MAX' | 'CE_SEARCH_AND_ASK_QUEUE_MAX_BACKGROUND',
    retryAfterMs: number
  ) {
    super(
      `Search queue is full for ${lane} lane (max ${maxQueueSize}). Try again later or increase ${envVarName}. retry_after_ms=${retryAfterMs}`
    );
    this.name = 'SearchQueueFullError';
    this.retryAfterMs = retryAfterMs;
  }
}

class SearchQueue {
  private queue: Array<{
    execute: () => Promise<string>;
    resolve: (value: string) => void;
    reject: (error: Error) => void;
    timeoutMs: number;
    settled: boolean;
    timer: NodeJS.Timeout;
    removeAbortListener?: () => void;
  }> = [];
  private running = false;
  private maxQueueSize: number;
  private lane: SearchAndAskPriority;
  private maxQueueEnvVarName: 'CE_SEARCH_AND_ASK_QUEUE_MAX' | 'CE_SEARCH_AND_ASK_QUEUE_MAX_BACKGROUND';
  private rejectMode: SearchQueueRejectMode;

  constructor(
    maxQueueSize: number,
    lane: SearchAndAskPriority,
    maxQueueEnvVarName: 'CE_SEARCH_AND_ASK_QUEUE_MAX' | 'CE_SEARCH_AND_ASK_QUEUE_MAX_BACKGROUND',
    rejectMode: SearchQueueRejectMode
  ) {
    this.maxQueueSize = maxQueueSize;
    this.lane = lane;
    this.maxQueueEnvVarName = maxQueueEnvVarName;
    this.rejectMode = rejectMode;
  }

  /**
   * Create a promise that resolves with a timeout
   */
  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`${operation} timed out after ${timeoutMs}ms. Consider breaking down the query into smaller parts.`));
      }, timeoutMs);

      promise
        .then((result) => {
          clearTimeout(timeoutId);
          resolve(result);
        })
        .catch((error) => {
          clearTimeout(timeoutId);
          reject(error);
        });
    });
  }

  /**
   * Enqueue a searchAndAsk call for serialized execution with timeout protection
   * @param fn The function to execute
   * @param timeoutMs Timeout in milliseconds (default: 120000 = 2 minutes)
   */
  async enqueue(
    fn: () => Promise<string>,
    timeoutMs: number = DEFAULT_API_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<string> {
    if (signal?.aborted) {
      return Promise.reject(new Error('searchAndAsk request cancelled before queue admission.'));
    }
    if (this.maxQueueSize > 0 && this.queue.length >= this.maxQueueSize) {
      const retryAfterMs =
        Math.max(1, this.queue.length) * SEARCH_QUEUE_TIMEOUT_ADMISSION_SLOT_MS + SEARCH_QUEUE_TIMEOUT_EXECUTION_FLOOR_MS;
      if (this.rejectMode === 'enforce') {
        return Promise.reject(
          new SearchQueueFullError(this.maxQueueSize, this.lane, this.maxQueueEnvVarName, retryAfterMs)
        );
      }
      console.error(
        `[SearchQueue] ${this.rejectMode} mode: queue saturation observed for ${this.lane} lane; ` +
        `max=${this.maxQueueSize} current=${this.queue.length} retry_after_ms=${retryAfterMs}`
      );
    }
    return new Promise<string>((resolve, reject) => {
      const item: {
        execute: () => Promise<string>;
        resolve: (value: string) => void;
        reject: (error: Error) => void;
        timeoutMs: number;
        settled: boolean;
        timer: NodeJS.Timeout;
        removeAbortListener?: () => void;
      } = {
        execute: fn,
        resolve,
        reject,
        timeoutMs,
        settled: false,
        timer: setTimeout(() => {
          if (item.settled) return;
          item.settled = true;
          item.reject(
            new Error(
              `AI API request timed out after ${timeoutMs}ms (including queue wait time).`
            )
          );
        }, timeoutMs),
      };
      const settleWithError = (error: Error): void => {
        if (item.settled) return;
        item.settled = true;
        clearTimeout(item.timer);
        item.removeAbortListener?.();
        item.reject(error);
      };
      const onAbort = () => {
        settleWithError(new Error('searchAndAsk request cancelled while waiting in queue.'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        item.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
      }
      this.queue.push(item);
      this.processQueue();
    });
  }

  /**
   * Process the queue, executing one call at a time with timeout protection
   */
  private async processQueue(): Promise<void> {
    if (this.running || this.queue.length === 0) {
      return;
    }

    this.running = true;
    const item = this.queue.shift()!;
    if (item.settled) {
      this.running = false;
      if (this.queue.length > 0) {
        this.processQueue();
      }
      return;
    }

    try {
      // Wrap the execution with timeout protection
      const result = await this.withTimeout(
        item.execute(),
        item.timeoutMs,
        'AI API request'
      );
      if (!item.settled) {
        item.settled = true;
        clearTimeout(item.timer);
        item.removeAbortListener?.();
        item.resolve(result);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(formatScopedLog(`[SearchQueue] Request failed: ${errorMessage}`));
      if (!item.settled) {
        item.settled = true;
        clearTimeout(item.timer);
        item.removeAbortListener?.();
        item.reject(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.running = false;
      // Process next item if available
      if (this.queue.length > 0) {
        this.processQueue();
      }
    }
  }

  /**
   * Get current queue length (for monitoring/debugging)
   */
  get length(): number {
    return this.queue.length;
  }

  /**
   * Total in-flight + waiting requests.
   */
  get depth(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  /**
   * Check if a call is currently running
   */
  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Clear all pending items in the queue (for cleanup/shutdown)
   */
  clearPending(): number {
    const count = this.queue.length;
    for (const item of this.queue) {
      if (!item.settled) {
        item.settled = true;
        clearTimeout(item.timer);
        item.removeAbortListener?.();
        item.reject(new Error('Queue cleared'));
      }
    }
    this.queue = [];
    return count;
  }
}

/** Default directories to always exclude - organized by category */
const DEFAULT_EXCLUDED_DIRS = new Set([
  // === Dependency Directories (packages/ can contain monorepo source) ===
  'node_modules',
  'vendor',          // Go, PHP, Ruby
  'Pods',            // iOS/CocoaPods
  '.pub-cache',      // Dart pub cache

  // === Build Output Directories ===
  'dist',
  'build',
  'out',
  'target',          // Rust, Java/Maven
  'bin',             // Go, .NET
  'obj',             // .NET
  'release',
  'debug',
  '.output',

  // === Version Control ===
  '.git',
  '.svn',
  '.hg',
  '.fossil',

  // === Python Virtual Environments & Caches ===
  '__pycache__',
  'venv',
  '.venv',
  'env',
  '.env',            // Also a directory in some cases
  '.tox',
  '.nox',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'htmlcov',
  '.eggs',
  '*.egg-info',

  // === Flutter/Dart Specific ===
  '.dart_tool',      // Dart tooling cache (critical to exclude)
  '.flutter-plugins',
  '.flutter-plugins-dependencies',
  'ephemeral',       // Flutter platform ephemeral directories
  '.symlinks',       // iOS Flutter symlinks

  // === Gradle/Android ===
  '.gradle',

  // === IDE & Editor Directories ===
  '.idea',
  '.vscode',
  '.vs',
  '.fleet',
  '.zed',
  '.cursor',
  'resources',       // IDE resources (e.g., Antigravity)
  'extensions',      // IDE extensions

  // === Test Coverage & Reports ===
  'coverage',
  '.nyc_output',
  'test-results',
  'reports',

  // === Modern Build Tools ===
  '.next',           // Next.js
  '.nuxt',           // Nuxt.js
  '.svelte-kit',     // SvelteKit
  '.astro',          // Astro
  '.cache',
  '.parcel-cache',
  '.turbo',
  '.angular',
  '.webpack',
  '.esbuild',
  '.rollup.cache',
  MEMORY_SUGGESTIONS_DIR, ...PRIVATE_PLAN_STORE_DIRECTORY_NAMES,

  // === Temporary & Generated ===
  'tmp',
  'temp',
  '.tmp',
  '.temp',
  'logs',
]);

/** Default file patterns to always exclude - organized by category */
const DEFAULT_EXCLUDED_PATTERNS = [
  // === Minified/Bundled Files ===
  '*.min.js',
  '*.min.css',
  '*.bundle.js',
  '*.chunk.js',

  // === Source Maps ===
  '*.map',
  '*.js.map',
  '*.css.map',

  // === Lock Files (auto-generated, verbose, low AI value) ===
  '*.lock',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'Gemfile.lock',
  'poetry.lock',
  'composer.lock',
  'pubspec.lock',      // Flutter/Dart
  'bun.lockb',         // Bun (binary)
  'shrinkwrap.yaml',

  // === Generated Code - Dart/Flutter ===
  '*.g.dart',          // json_serializable, build_runner
  '*.freezed.dart',    // freezed package
  '*.mocks.dart',      // mockito
  '*.gr.dart',         // auto_route
  '*.pb.dart',         // protobuf
  '*.pbjson.dart',     // protobuf JSON
  '*.pbserver.dart',   // protobuf server

  // === Generated Code - Other Languages ===
  '*.generated.ts',
  '*.generated.js',
  '*.pb.go',           // Go protobuf
  '*.pb.cc',           // C++ protobuf
  '*.pb.h',
  '*_pb2.py',          // Python protobuf
  '*_pb2_grpc.py',

  // === Logs & Temporary Files ===
  '*.log',
  '*.tmp',
  '*.temp',
  '*.bak',
  '*.swp',
  '*.swo',
  '*~',                // Backup files

  // === Context Engine Cache/State ===
  '.context-engine-search-cache.json',
  '.augment-search-cache.json',

  // === Compiled Python ===
  '*.pyc',
  '*.pyo',
  '*.pyd',

  // === Compiled Java/JVM ===
  '*.class',
  '*.jar',
  '*.war',
  '*.ear',

  // === Compiled Binaries & Libraries ===
  '*.dll',
  '*.exe',
  '*.so',
  '*.dylib',
  '*.a',
  '*.lib',
  '*.o',
  '*.obj',
  '*.wasm',
  '*.dill',            // Dart kernel

  // === Binary Images ===
  '*.png',
  '*.jpg',
  '*.jpeg',
  '*.gif',
  '*.bmp',
  '*.webp',
  '*.ico',
  '*.icns',
  '*.tiff',
  '*.tif',
  '*.svg',             // Often large, sometimes useful
  '*.psd',
  '*.ai',
  '*.sketch',

  // === Fonts ===
  '*.ttf',
  '*.otf',
  '*.woff',
  '*.woff2',
  '*.eot',

  // === Media Files ===
  '*.mp3',
  '*.mp4',
  '*.wav',
  '*.ogg',
  '*.webm',
  '*.mov',
  '*.avi',
  '*.flv',
  '*.m4a',
  '*.m4v',

  // === Documents & Archives ===
  '*.pdf',
  '*.doc',
  '*.docx',
  '*.xls',
  '*.xlsx',
  '*.ppt',
  '*.pptx',
  '*.zip',
  '*.tar',
  '*.gz',
  '*.rar',
  '*.7z',

  // === Secrets & Credentials (security) ===
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.env.staging',
  '*.key',
  '*.pem',
  '*.p12',
  '*.jks',
  '*.keystore',
  'secrets.yaml',
  'secrets.json',

  // === IDE-specific Files ===
  '*.iml',
  '.project',
  '.classpath',

  // === OS Files ===
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',

  // === Flutter-specific Generated ===
  '.flutter-plugins',
  '.flutter-plugins-dependencies',
  '*.stamp',
];

// Experimental opt-in: application PHP templates in exactly the root-level
// Laravel convention; other resources remain hard-excluded. Ordinary ignore,
// roots, protected paths and regular-file checks still apply independently.
const frameworkTemplatesEnabled = () => process.env.CE_FRAMEWORK_TEMPLATES === '1' &&
  process.env.CONTEXT_ENGINE_OFFLINE_ONLY === '1';
function excludeSourceDirectory(relativePath: string): boolean {
  const segments = relativePath.replace(/\\/g, '/').split('/');
  const basename = segments[segments.length - 1];
  if (frameworkTemplatesEnabled() && segments[0] === 'resources') {
    if (segments.length === 1) return false;
    if (segments[1] !== 'views') return true;
  }
  return DEFAULT_EXCLUDED_DIRS.has(basename);
}
function allowedFrameworkResourceFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  if (!frameworkTemplatesEnabled() || !normalized.startsWith('resources/')) return true;
  return normalized.startsWith('resources/views/') && normalized.endsWith('.php');
}

/** File extensions to index - organized by category for maintainability */
const INDEXABLE_EXTENSIONS = new Set([
  // === TypeScript/JavaScript ===
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',

  // === Python ===
  '.py', '.pyw', '.pyi',  // Added .pyi for type stubs

  // === JVM Languages ===
  '.java', '.kt', '.kts', '.scala', '.groovy',

  // === Go ===
  '.go',

  // === Rust ===
  '.rs',

  // === C/C++ ===
  '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hxx',

  // === .NET ===
  '.cs', '.fs', '.fsx',  // Added F#

  // === Ruby ===
  '.rb', '.rake', '.gemspec',

  // === PHP ===
  '.php',

  // === Mobile Development ===
  '.swift',
  '.m', '.mm',  // Objective-C
  '.dart',      // Flutter/Dart (Essential per best practices)
  '.arb',       // Flutter internationalization files

  // === Frontend Frameworks ===
  '.vue', '.svelte', '.astro',

  // === Web Templates & Styles ===
  '.html', '.htm',
  '.css', '.scss', '.sass', '.less', '.styl',

  // === Configuration Files ===
  '.json', '.yaml', '.yml', '.toml',
  '.xml',       // Android manifests, Maven configs, etc.
  '.plist',     // iOS configuration files
  '.gradle',    // Android build files
  '.properties', // Java properties files
  '.ini', '.cfg', '.conf',
  '.editorconfig',
  '.env.example', '.env.template', '.env.sample',  // Environment templates (NOT actual .env)

  // === Documentation ===
  '.md', '.mdx', '.txt', '.rst',

  // === Database ===
  '.sql', '.prisma',

  // === API/Schema Definitions ===
  '.graphql', '.gql',
  '.proto',     // Protocol Buffers
  '.thrift',    // Apache Thrift IDL
  '.avsc',      // Avro schema
  '.avdl',      // Avro IDL
  '.capnp',     // Cap'n Proto schema
  '.openapi', '.swagger',

  // === Shell Scripts ===
  '.sh', '.bash', '.zsh', '.fish',
  '.ps1', '.psm1', '.bat', '.cmd',

  // === Infrastructure & DevOps ===
  '.dockerfile',
  '.tf', '.hcl',  // Terraform
  '.nix',         // Nix configuration
  '.bicep',       // Azure Bicep templates
  '.rego',        // Open Policy Agent
  '.cue',         // CUE configuration language
  '.jsonnet', '.libsonnet', // Jsonnet
  '.http', '.rest', // API request collections

  // ============================================================================
  // NEW EXTENSIONS (44 additions - 2025-12-22)
  // ============================================================================

  // === Functional Programming Languages ===
  '.ex', '.exs',            // Elixir (Phoenix framework, distributed systems)
  '.erl', '.hrl',           // Erlang (OTP, telecom, distributed systems)
  '.hs', '.lhs',            // Haskell (functional programming, Pandoc)
  '.clj', '.cljs', '.cljc', // Clojure (JVM functional, ClojureScript)
  '.ml', '.mli',            // OCaml (functional, type systems, compilers)

  // === Scientific & Data Languages ===
  '.r', '.R',               // R language (statistics, data science, academia)
  '.jl',                    // Julia (scientific computing, ML, high-performance)

  // === Scripting Languages ===
  '.lua',                   // Lua (game dev, Neovim, embedded scripting)
  '.pl', '.pm', '.pod',     // Perl (system admin, text processing, legacy)
  '.tcl',                   // Tcl scripting

  // === Modern Systems Languages ===
  '.zig',                   // Zig (modern C replacement, growing adoption)
  '.nim',                   // Nim (efficient, expressive, Python-like syntax)
  '.cr',                    // Crystal (Ruby-like syntax, compiled performance)
  '.v',                     // V language (simple, fast compilation)

  // === Build Systems ===
  '.cmake',                 // CMake (cross-platform C/C++ builds)
  '.mk', '.mak',            // Make (alternative Makefile extensions)
  '.bazel', '.bzl',         // Bazel (Google's build tool, monorepos)
  '.ninja',                 // Ninja (fast build system)
  '.sbt',                   // Scala Build Tool
  '.podspec',               // CocoaPods (iOS dependency management)
  '.sln',                   // Visual Studio solution

  // === Documentation Formats ===
  '.adoc', '.asciidoc',     // AsciiDoc (technical docs, books)
  '.tex', '.latex',         // LaTeX (academic papers, technical docs)
  '.org',                   // Org-mode (Emacs docs, literate programming)
  '.wiki',                  // Wiki markup

  // === Web Templates ===
  '.hbs', '.handlebars',    // Handlebars (template engine)
  '.ejs',                   // Embedded JavaScript templates
  '.pug', '.jade',          // Pug templates (Node.js, formerly Jade)
  '.jsp',                   // JavaServer Pages
  '.erb',                   // Embedded Ruby (Rails views)
  '.twig',                  // Twig (PHP/Symfony templates)

  // === Additional Enterprise/Scientific Languages ===
  '.kql',                   // Kusto query language
  '.sol',                   // Solidity
  '.sv', '.vh', '.vhd', '.vhdl', // Hardware description languages
  '.cob', '.cbl', '.cpy',   // COBOL
  '.f', '.f90', '.f95', '.f03', '.f08', // Fortran
  '.pas', '.pp',            // Pascal

  // === Build Files (by name, not extension - handled separately) ===
  // Makefile, Dockerfile, Jenkinsfile - handled in shouldIndexFile
]);

// ============================================================================
// Cache Entry Type
// ============================================================================

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

interface PersistentCacheFile {
  version: number;
  entries: Record<string, CacheEntry<SearchResult[]>>;
}

/**
 * Complete, typed identity of a `semanticSearch()` request, covering every
 * field known to affect the *content* of the returned `SearchResult[]`
 * (as opposed to scheduling-only options like `priority` or cache-control
 * flags like `bypassCache`, which never change what is returned).
 *
 * This is the single source of truth for the memory cache key, the
 * persistent (on-disk) cache key, and the in-flight request-dedup key --
 * all three MUST derive from the same identity so a request can never be
 * served a result computed for a different provider/query/topK/scope/
 * output-limit combination.
 *
 * When adding a new option to `semanticSearch()` that changes its output,
 * add the field here, thread it through `getCommitAwareCacheKey`, and bump
 * `SEMANTIC_SEARCH_CACHE_KEY_VERSION`.
 */
interface SemanticSearchCacheIdentity {
  /** Cache key format version (see `SEMANTIC_SEARCH_CACHE_KEY_VERSION`). */
  keyVersion: number;
  /** Active retrieval provider/runtime (e.g. `local_native`, `openai_session`). */
  retrievalProvider: RetrievalProviderId;
  /** Raw search query text. */
  query: string;
  /** Requested result count. */
  topK: number;
  /** Normalized include/exclude path-scope fragment (`scope=...`). */
  scopeFragment: string;
  /** Result truncation / output-length limit; `'default'` when unset. */
  maxOutputLength: number | 'default';
  exactPathHints: boolean;
  /** Optional commit-scoped namespace prefix (reactive review mode). */
  commitPrefix?: string;
}

function reactiveCommitNamespace(hash?: string | null): string {
  return hash ? `reactive-commit-v1:${JSON.stringify(hash.slice(0, 12))}:` : '';
}

function serializeSemanticSearchCacheIdentity(identity: SemanticSearchCacheIdentity): string {
  const base = [
    `v${identity.keyVersion}`,
    identity.retrievalProvider,
    identity.query,
    String(identity.topK),
    identity.scopeFragment,
    `maxOutputLength=${identity.maxOutputLength}`,
    `exactPathHints=${identity.exactPathHints}`,
  ].join(':');
  return reactiveCommitNamespace(identity.commitPrefix) + base;
}

interface PersistentContextCacheFile {
  version: number;
  entries: Record<string, CacheEntry<ContextBundle>>;
}

interface IndexFingerprintFile {
  version: number;
  fingerprint: string;
  updatedAt: string;
}

interface ChunkIndexInvalidationNotice {
  reason: 'chunking_config' | 'workspace_fingerprint' | 'parser' | 'invalid_payload';
  chunkIndexPath: string;
}

interface KeywordFallbackSearchInFlightRequest {
  generation: number;
  commitRevision?: number;
  signal?: AbortSignal;
  shouldCache: boolean;
  promise: Promise<SearchResult[]>;
}

interface SemanticSearchInFlightRequest {
  generation: number;
  commitRevision?: number;
  subscribers?: SearchSubscribers;
  promise: Promise<SearchResult[]>;
}

// A provider request belongs to every caller sharing it. An unsignalled
// caller stays interested until completion; a shared signal counts once.
class SearchSubscribers {
  private readonly controller = new AbortController();
  private readonly signals = new Set<AbortSignal | undefined>();
  readonly signal = this.controller.signal;

  private readonly onAbort = () => {
    for (const signal of this.signals) {
      if (!signal?.aborted) return;
    }
    this.controller.abort();
  };

  add(signal?: AbortSignal): void {
    this.signals.add(signal);
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  dispose(): void {
    for (const signal of this.signals) signal?.removeEventListener('abort', this.onAbort);
    this.signals.clear();
  }
}

// ============================================================================
// Context Service Client
// ============================================================================

export class ContextServiceClient {
  private workspacePath: string;
  private rootsManager: RootsManager | null = null;
  private clientCapabilitiesManager: ClientCapabilitiesManager | null = null;
  private indexChain: Promise<void> = Promise.resolve();
  private indexStateStore: JsonIndexStateStore | null = null;
  private indexStateProviderMismatchWarned = false;
  private indexStateSchemaWarningWarned = false;
  private indexStateCompatibilityWarned = false;
  private chunkIndexCompatibilityWarned = false;

  /** LRU cache for search results */
  private searchCache: Map<string, CacheEntry<SearchResult[]>> = new Map();

  /** Maximum cache size */
  private readonly maxCacheSize = 100;

  /** Persistent semantic search cache (best-effort). */
  private persistentSearchCache: Map<string, CacheEntry<SearchResult[]>> = new Map();
  private persistentCacheLoaded = false;
  private persistentCacheWriteTimer: NodeJS.Timeout | null = null;
  private semanticSearchCacheGeneration = 0;
  private handlerMemoRevision = 0;
  private semanticSearchInFlight: Map<string, SemanticSearchInFlightRequest> = new Map();
  private chunkSearchEngine: ChunkSearchEngine | null = null;
  private chunkSearchEngineLoadAttempted = false;
  private chunkSearchVerifiedGeneration: string | null = null;
  private lexicalSqliteSearchEngine: LexicalSearchEngine | null = null;
  private lexicalSqliteSearchEngineLoadAttempted = false;
  private lexicalSearchVerifiedGeneration: string | null = null;
  private readonly graphAccess: ServiceClientGraphAccess;

  /** Persistent context bundle cache (best-effort). */
  private persistentContextCache: Map<string, CacheEntry<ContextBundle>> = new Map();
  private persistentContextCacheLoaded = false;
  private persistentContextCacheWriteTimer: NodeJS.Timeout | null = null;

  /** Index status metadata */
  private indexStatus: IndexStatus;
  private startupAutoIndexScheduled = false;

  /** Whether lightweight disk hydration has already been attempted for this process. */
  private indexStatusDiskHydrated = false;

  /** Loaded ignore patterns (from .gitignore and .contextignore) */
  private ignorePatterns: string[] = [];
  private readonly ignoreGlobMatchers = new IgnoreGlobMatcher();

  /** Flag to track if ignore patterns have been loaded */
  private ignorePatternsLoaded: boolean = false;
  private lookupPolicyVerified: boolean | undefined;

  /**
   * Queue lanes for serializing searchAndAsk calls to prevent SDK concurrency issues.
   * Interactive lane remains default behavior. Background lane isolates long-running
   * non-interactive work so it cannot starve user-facing requests.
   */
  private readonly searchQueueInteractiveMax = envInt('CE_SEARCH_AND_ASK_QUEUE_MAX', DEFAULT_SEARCH_QUEUE_MAX);
  private readonly searchQueueBackgroundMax = envInt(
    'CE_SEARCH_AND_ASK_QUEUE_MAX_BACKGROUND',
    this.searchQueueInteractiveMax
  );
  private readonly searchQueueRejectMode = resolveSearchQueueRejectMode(process.env.CE_SEARCH_AND_ASK_QUEUE_REJECT_MODE);
  private readonly searchQueues: Record<SearchAndAskPriority, SearchQueue> = {
    interactive: new SearchQueue(
      this.searchQueueInteractiveMax,
      'interactive',
      'CE_SEARCH_AND_ASK_QUEUE_MAX',
      this.searchQueueRejectMode
    ),
    background: new SearchQueue(
      this.searchQueueBackgroundMax,
      'background',
      'CE_SEARCH_AND_ASK_QUEUE_MAX_BACKGROUND',
      this.searchQueueRejectMode
    ),
  };

  // ============================================================================
  // Reactive Commit Cache (Phase 1)
  // ============================================================================

  /** Enable commit-based cache keying for reactive reviews */
  private commitCacheEnabled: boolean = false;

  /** Current commit hash for cache key generation */
  private currentCommitHash: string | null = null;

  /** Cache hit counter for telemetry */
  private cacheHits: number = 0;

  /** Cache miss counter for telemetry */
  private cacheMisses: number = 0;
  private readonly aiProviderId: AIProviderId;
  private readonly retrievalProviderId: RetrievalProviderId;
  private readonly retrievalProvider: RetrievalProvider;
  private readonly runtimeAccess: ServiceClientRuntimeAccess;
  private readonly retrievalAccess: ServiceClientRetrievalAccess;
  private readonly connectorRegistry = createConnectorRegistry();
  private aiProvider: AIProvider | null = null;
  private lastSearchDiagnostics: SearchDiagnostics | null = null;
  private lastSymbolNavigationDiagnostics: SymbolNavigationDiagnostics | null = null;
  private fallbackDiscoverFilesCache: SharedFallbackFileList | null = null;
  private fallbackDiscoverFilesInFlight: {
    cacheKey: string; scope?: string; request: Promise<string[]>;
  } | null = null;
  private readonly questionPassages: boolean;
  private readonly questionActions: boolean;
  private readonly freshnessQuestions: boolean;
  private readonly questionEvidence: boolean;
  private readonly definitionEvidence: boolean;
  private definitionCatalog?: { key: string; store: object; catalog: DefinitionCatalog; behaviors?: BehaviorCatalog | null; relations?: EvidenceRelationIndex | null; compositionSyntax?: EvidenceSyntaxCache; safeBodies?: Map<string,boolean>; positions?:Map<string,BodyPositionIndex>; positionBytes?:number };
  // Directory membership only: a per-client, bounded optimization. It is
  // never proof that a name is absent or that previously seen file bytes stand.
  private symbolWalk?: {
    until:number; root:string; rules:string; legacy:string; access:()=>boolean;
    directories:Array<[string,fs.BigIntStats]>; entries:string[];
  };
  private keywordFallbackSearchCacheGeneration = 0;
  private keywordFallbackSearchCache: Map<string, CacheEntry<SearchResult[]>> = new Map();
  private keywordFallbackSearchInFlight: Map<string, KeywordFallbackSearchInFlightRequest> = new Map();

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath;
    this.graphAccess = new ServiceClientGraphAccess({
      workspacePath,
      upgradeReadPolicy: inputs => {
        const rules = watchedPolicy(this)?.rules;
        const patterns = [...DEFAULT_EXCLUDED_PATTERNS];
        for (const value of inputs.values()) if (value !== null) patterns.push(...this.parseIgnoreFile(value));
        return (file, directory) => {
          const name = path.basename(file);
          return !(name.startsWith('.') && !INDEXABLE_FILES_BY_NAME.has(name)) &&
            !(directory && excludeSourceDirectory(file)) &&
            !this.shouldIgnorePath(file, directory, rules, patterns) &&
            (directory || this.shouldIndexFile(file));
        };
      },
      captureUpgradeScope: () => {
        const scope = this.captureLookupAccessScope();
        const allowed = this.canAccessWorkspaceGit();
        return () => allowed && scope();
      },
      debugSearch: process.env.CE_DEBUG_SEARCH === 'true',
      logWarning: (message) => console.warn(message),
    });
    this.aiProviderId = resolveAIProviderId();
    this.runtimeAccess = new ServiceClientRuntimeAccess({
      workspacePath,
      getAIProviderId: () => this.aiProviderId,
      getCachedProvider: () => this.aiProvider,
      setCachedProvider: (provider) => {
        this.aiProvider = provider;
      },
    });
    const activeRetrievalProviderId = resolveRetrievalProviderId();
    this.retrievalAccess = new ServiceClientRetrievalAccess({
      retrievalProviderId: activeRetrievalProviderId,
      workspacePath,
      getIndexFingerprint: () => this.getIndexFingerprint(),
      searchAndAsk: (searchQuery, prompt, options) => this.searchAndAsk(searchQuery, prompt, options),
      keywordFallbackSearch: (query, topK, options) => this.keywordFallbackSearch(query, topK, options),
      indexWorkspaceLocalNativeFallback: () => this.indexWorkspaceLocalNativeFallback(),
      indexFilesLocalNativeFallback: (filePaths) => this.indexFilesLocalNativeFallback(filePaths),
      clearIndexWithProviderRuntime: (options) => this.clearIndexWithProviderRuntime(options),
      getIndexStatus: async () => this.getIndexStatus(),
    });
    this.retrievalProvider = createRetrievalProvider({
      providerId: activeRetrievalProviderId,
      callbacks: this.createRetrievalProviderCallbacks(),
    });
    this.retrievalProviderId = this.retrievalProvider.id;
    // Neither passage scorer changes the stored index or runs on a remote provider.
    this.freshnessQuestions = this.retrievalProviderId === 'local_native'
      && featureEnabled('index_state_store') && !featureEnabled('rollout_kill_switch')
      && !this.isLexicalSqliteSearchEnabled() && !this.isChunkAwareExactSearchEnabled()
      && !featureEnabled('retrieval_lancedb_v1');
    this.questionPassages = this.freshnessQuestions && envBool('CONTEXT_ENGINE_OFFLINE_ONLY', false)
      && envBool('CE_RETRIEVAL_QUESTION_PASSAGES_V1', false)
      && envPerfProfile() === 'default' && !featureEnabled('retrieval_request_memo_v2')
      && !envBool('CE_INTERNAL_REQUEST_CACHE', false) && !featureEnabled('retrieval_hybrid_v1')
      && !envBool('CE_WATCHER_POLICY_REFRESH', false);
    this.definitionEvidence = this.retrievalProviderId === 'local_native' && featureEnabled('index_state_store')
      && !featureEnabled('rollout_kill_switch') && envBool('CE_RETRIEVAL_DEFINITION_EVIDENCE_V1', true);
    this.questionEvidence = this.freshnessQuestions && !this.questionPassages && envBool('CE_RETRIEVAL_QUESTION_EVIDENCE_V1', true);
    this.questionActions = this.questionPassages && envBool('CE_RETRIEVAL_QUESTION_ACTIONS_V1', false);
    this.indexStatus = {
      workspace: workspacePath,
      status: 'idle',
      lastIndexed: null,
      fileCount: 0,
      isStale: true,
    };
  }

  getActiveAIProviderId(): AIProviderId {
    return this.runtimeAccess.getActiveAIProviderId();
  }

  getActiveRetrievalProviderId(): RetrievalProviderId {
    return this.retrievalProviderId;
  }

  getRetrievalRuntimeMetadata(): RetrievalRuntimeMetadata {
    return this.retrievalAccess.getRuntimeMetadata();
  }

  getRetrievalArtifactMetadata(
    options?: RetrievalArtifactMetadataOptions
  ): RetrievalArtifactObservability {
    return this.retrievalAccess.getArtifactMetadata(options);
  }

  getActiveAIModelLabel(): string {
    return this.runtimeAccess.getActiveAIModelLabel();
  }

  getLastSearchDiagnostics(): SearchDiagnostics | null {
    if (!this.lastSearchDiagnostics) {
      return null;
    }
    return {
      filters_applied: [...this.lastSearchDiagnostics.filters_applied],
      filtered_paths_count: this.lastSearchDiagnostics.filtered_paths_count,
      second_pass_used: this.lastSearchDiagnostics.second_pass_used,
    };
  }

  private setLastSearchDiagnostics(next: SearchDiagnostics | null): void {
    this.lastSearchDiagnostics = next;
  }

  getLastSymbolNavigationDiagnostics(): SymbolNavigationDiagnostics | null {
    if (!this.lastSymbolNavigationDiagnostics) {
      return null;
    }
    return { ...this.lastSymbolNavigationDiagnostics };
  }

  private setLastSymbolNavigationDiagnostics(next: SymbolNavigationDiagnostics | null): void {
    this.lastSymbolNavigationDiagnostics = next ? { ...next } : null;
  }

  private createRetrievalProviderCallbacks() {
    return this.retrievalAccess.createProviderCallbacks();
  }

  private normalizePathScopeOptions(scope?: PathScopeOptions): NormalizedPathScope | undefined {
    const normalizedScope = normalizePathScopeInput(scope);
    return scopeApplied(normalizedScope) ? normalizedScope : undefined;
  }

  private getPathScopeCacheFragment(scope?: PathScopeOptions): string {
    const normalizedScope = this.normalizePathScopeOptions(scope);
    const key = normalizedScope ? `scope=${serializeNormalizedPathScope(normalizedScope)}` : 'scope=unscoped';
    const policy = watchedScope(this);
    const rootScope = this.rootsManager?.isEnforcementActive()
      ? `:roots=${JSON.stringify(this.rootsManager.getAllowedRoots())}` : '';
    const suffix = ':privacy=' + protectedPathFingerprint();
    return (policy ? `${key}:watch=${policy}${rootScope}` : key + rootScope) + suffix;
  }

  private pathMatchesScope(filePath: string, scope?: PathScopeOptions): boolean {
    return matchesNormalizedPathScope(filePath, this.normalizePathScopeOptions(scope));
  }

  /** Confirm that the policy checked at request start has not been superseded.
   * Do not return old results while an ignore-rule reconciliation is pending.
   */
  isLookupPolicyCurrent(): boolean {
    if (this.lookupPolicyVerified === false) return false;
    if (this.lookupPolicyVerified === undefined && !watchedPolicy(this)) return true;
    try {
      const policy = watchedPolicy(this);
      if (policy) {
        if (policy.readRules().ruleFingerprint !== policy.rules.ruleFingerprint) throw new Error('Policy changed');
      } else {
        const next = this.readIgnorePatterns(true);
        if (next.length !== this.ignorePatterns.length ||
            next.some((pattern, i) => pattern !== this.ignorePatterns[i])) throw new Error('Policy changed');
      }
      return true;
    } catch {
      this.lookupPolicyVerified = false;
      this.invalidateCorpusResults();
      return false;
    }
  }

  /** A request started in one access generation must never publish an answer
   * after a concurrent roots or ignore policy change, including A -> B -> A.
   * No second corpus scan is required to enforce this access fence.
   */
  captureLookupAccessScope(): () => boolean {
    const manager = this.rootsManager;
    const roots = manager?.getAllowedRoots();
    const enforced = manager?.isEnforcementActive();
    const watch = watchedScope(this);
    const patterns = this.lookupPolicyVerified === undefined ? undefined : this.ignorePatterns;
    const privacy = protectedPathFingerprint();
    return () => privacy === protectedPathFingerprint() && manager === this.rootsManager && roots === manager?.getAllowedRoots() &&
      enforced === manager?.isEnforcementActive() && !manager?.isRefreshPending?.() &&
      watch === watchedScope(this) && (!patterns || patterns === this.ignorePatterns) &&
      this.isLookupPolicyCurrent();
  }

  /** Disallow accelerated index results when the current source set has not
   * been proven equal to the saved generation. Direct internal calls that
   * have not requested status keep their existing caller-managed contract.
   * Restricted roots use the scope-first live path, not a shared global index.
   */
  canUseSavedRetrievalIndexes(): boolean {
    if (this.lookupPolicyVerified === false || this.rootsManager?.isEnforcementActive()) return false;
    if (this.lookupPolicyVerified === undefined) return true;
    const { currentGenerationFingerprint: current, indexedGenerationFingerprint: indexed } = this.indexStatus;
    return this.indexStatus.status === 'idle' && !this.indexStatus.freshnessCheckIncomplete &&
      Boolean(current && current === indexed);
  }

  private isLookupPathAllowed(filePath: string, sourceScope?: { root: string; privacy: string }): boolean {
    const lookupRelative = path.relative(this.workspacePath, path.resolve(this.workspacePath, filePath));
    if (isProtectedSourcePath(lookupRelative) || isApprovedMemoryStatePath(lookupRelative)) return false;
    if (this.rootsManager?.isRelativePathAllowed(filePath) === false) return false;
    if (this.lookupPolicyVerified === undefined) {
      // An older index may point through an alias which now names a protected file.
      try {
        const abs = this.validateFilePath(filePath);
        if (!fs.existsSync(abs)) return true;
        this.resolveReadableSourcePath(filePath, sourceScope);
        return true;
      } catch { return false; }
    }
    if (!this.lookupPolicyVerified) return false;
    try {
      const relative = lookupRelative;
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
      const safe = this.resolveReadableSourcePath(filePath, sourceScope);
      if (!fs.statSync(safe).isFile()) return false;
      const segments = relative.split(path.sep);
      let current = '';
      const rules = watchedPolicy(this)?.rules;
      for (let i = 0; i < segments.length; i++) {
        current = path.join(current, segments[i]);
        const directory = i !== segments.length - 1;
        if (directory && (segments[i].startsWith('.') || excludeSourceDirectory(current))) return false;
        if (this.shouldIgnorePath(current, directory, rules)) return false;
      }
      return this.shouldIndexFile(relative);
    } catch {
      return false;
    }
  }

  /** Experimental, metadata-only exact template locator on a pinned healthy index. */
  public locateIndexedTemplatePaths(paths: string[], generation: string, scope: PathScopeOptions): string[] {
    const reject = () => { throw new Error('Indexed template discovery unavailable or generation unverifiable.'); };
    if (!frameworkTemplatesEnabled() || !this.isOfflineMode() ||
        this.getActiveRetrievalProviderId() !== 'local_native' || watchedPolicy(this) ||
        !Array.isArray(paths) || paths.length < 1 || paths.length > 12) return reject();
    // No globs, traversal, hidden names, arbitrary extensions, or filesystem listing.
    if (!paths.every(p => typeof p === 'string' && p.length <= 450 &&
        p.split('/').every(x => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(x) && !x.endsWith('.')) &&
        /(^|\/)(views|templates)\/.+\.(php|html?|twig|ejs|hbs|handlebars|pug|jade|erb|jsp)$/.test(p))) return reject();
    const pinned = () => {
      const x = this.getIndexStatus();
      return !!generation && x.status === 'idle' && !!x.lastIndexed && x.fileCount > 0 &&
        !x.isStale && !x.freshnessCheckIncomplete && !x.freshnessCheckUnavailable &&
        !x.lastError && x.indexedGenerationFingerprint === generation && x.currentGenerationFingerprint === generation;
    };
    if (!pinned() || !this.lookupPolicyVerified) return reject();
    const store = this.getIndexStateStore();
    if (!store) return reject();
    const loaded = store.loadWithMetadata({ forUpdate: true });
    const files = this.indexStateForActiveProvider(loaded).files;
    if (!loaded.revision || computeIndexGenerationFingerprint(files) !== generation) return reject();
    const sourceScope = this.captureSourceReadScope();
    const selected = this.filterPathsByScope([...new Set(paths)], scope);
    const matches = selected.filter(p => {
      if (!Object.prototype.hasOwnProperty.call(files,p) || !this.isLookupPathAllowed(p,sourceScope)) return false;
      const check = this.readFileContents(p, files[p].hash, sourceScope);
      return check.outcome === 'full_content' && check.content !== null && this.hashContent(check.content) === files[p].hash;
    });
    this.assertSourceReadScope(sourceScope);
    if (store.revision() !== loaded.revision || !pinned()) return reject();
    return matches;
  }

  public filterSearchResultsByScope<T extends SearchResult>(results: T[], scope?: PathScopeOptions): T[] {
    const normalizedScope = this.normalizePathScopeOptions(scope);
    if (!this.isLookupPolicyCurrent()) return [];
    let sourceScope: { root: string; privacy: string };
    try { sourceScope = this.captureSourceReadScope(); } catch { return []; }
    const allowed = results.filter(result => this.isLookupPathAllowed(result.path, sourceScope));
    try { this.assertSourceReadScope(sourceScope); } catch { return []; }
    return normalizedScope ? filterEntriesByPathScope(allowed, normalizedScope) : allowed;
  }

  private filterPathsByScope(paths: string[], scope?: PathScopeOptions): string[] {
    const normalizedScope = this.normalizePathScopeOptions(scope);
    if (!normalizedScope) {
      return paths;
    }
    return paths.filter((filePath) => matchesNormalizedPathScope(filePath, normalizedScope));
  }

  private getFallbackDiscoverFilesCacheKey(): string {
    const policy = watchedPolicy(this);
    if (policy) return JSON.stringify([policy.revision, this.rootsManager?.getAllowedRootsForPolicy() ?? null]);
    if (!this.rootsManager?.isEnforcementActive()) {
      return this.workspacePath;
    }

    const allowedRoots = this.rootsManager.getAllowedRoots().join('|');
    return `${this.workspacePath}::roots::${allowedRoots}`;
  }

  private async getCachedFallbackFiles(options?: { bypassCache?: boolean }): Promise<string[]> {
    const cacheKey = this.getFallbackDiscoverFilesCacheKey();
    const corpus = this.indexStatus.currentGenerationFingerprint;
    // Two failed scans do not establish a shared generation.
    const bypassCache = options?.bypassCache === true || (corpus === null && featureEnabled('index_state_store'));
    const scope = watchedScope(this);
    const now = Date.now();
    const cached = this.fallbackDiscoverFilesCache;
    if (
      !bypassCache
      && this.fallbackDiscoverFilesInFlight?.cacheKey === cacheKey
      && this.fallbackDiscoverFilesInFlight.scope === scope
    ) {
      return this.fallbackDiscoverFilesInFlight.request;
    }
    if (
      !bypassCache
      && cached
      && cached.cacheKey === cacheKey
      && cached.corpus === corpus
      && (now - cached.cachedAt) <= FALLBACK_DISCOVER_FILES_CACHE_TTL_MS
    ) {
      return cached.files;
    }

    if (!bypassCache) {
      const sharedCached = sharedFallbackFileListCache.get(cacheKey);
      if (
        sharedCached
        && sharedCached.workspacePath === path.resolve(this.workspacePath)
        && sharedCached.cacheKey === cacheKey
        && sharedCached.corpus === corpus
        && (now - sharedCached.cachedAt) <= FALLBACK_DISCOVER_FILES_CACHE_TTL_MS
      ) {
        this.fallbackDiscoverFilesCache = sharedCached;
        return sharedCached.files;
      }
    }

    const fetchFiles = this.discoverWorkspaceFiles();
    if (!bypassCache) {
      this.fallbackDiscoverFilesInFlight = { cacheKey, scope, request: fetchFiles };
    }

    let files: string[];
    let publish = false;
    try {
      files = await fetchFiles;
    } finally {
      if (this.fallbackDiscoverFilesInFlight?.request === fetchFiles) {
        this.fallbackDiscoverFilesInFlight = null;
        publish = scope === watchedScope(this) && cacheKey === this.getFallbackDiscoverFilesCacheKey();
      }
    }

    if (publish) {
      const sharedCacheEntry = {
        workspacePath: path.resolve(this.workspacePath),
        corpus,
        cacheKey,
        cachedAt: Date.now(),
        files,
      };
      sharedFallbackFileListCache.set(cacheKey, sharedCacheEntry);
      this.fallbackDiscoverFilesCache = sharedCacheEntry;
    }

    return files;
  }

  private async getFallbackSearchFileContent(filePath: string, bypassCache: boolean, signal?: AbortSignal): Promise<string | null> {
    const workspacePath = path.resolve(this.workspacePath);
    const candidatePath = path.resolve(this.workspacePath, filePath);
    if (isProtectedSourcePath(path.relative(workspacePath, candidatePath))) return null;
    const scope = watchedScope(this);
    const generation = this.keywordFallbackSearchCacheGeneration;
    const corpus = this.indexStatus.currentGenerationFingerprint;
    const cacheable = !bypassCache && !(corpus === null && featureEnabled('index_state_store'));

    if (cacheable) {
      const cached = sharedFallbackFileContentCache.get(candidatePath);
      if (cached && cached.workspacePath === workspacePath && cached.corpus === corpus) {
        try {
          const safeFullPath = this.resolveReadableSourcePath(filePath);
          const stats = fs.statSync(safeFullPath);
          if (
            (Date.now() - cached.cachedAt) <= FALLBACK_DISCOVER_FILES_CACHE_TTL_MS
            && stats.size <= MAX_FILE_SIZE
            && cached.mtimeMs === stats.mtimeMs
            && cached.size === stats.size
          ) {
            return cached.content;
          }
        } catch {
          // Fall through to the secure getFile path for missing or changed files.
        }
      }
    }

    // getFile enforces the size limit. Only full text may be ranked or cached.
    const { content } = this.classifySmallFile(await this.getFile(filePath));
    if (content === null) return null;
    // A cancelled read can finish after its replacement and see the new
    // file's timestamp while still holding the old bytes.
    if (cacheable && !signal?.aborted
        && generation === this.keywordFallbackSearchCacheGeneration && scope === watchedScope(this)) {
      try {
        const safeFullPath = this.resolveReadableSourcePath(filePath);
        const stats = fs.statSync(safeFullPath);
        if (stats.size <= MAX_FILE_SIZE) {
          if (sharedFallbackFileContentCache.size >= MAX_SHARED_FALLBACK_FILE_CONTENT_ENTRIES) {
            const oldestKey = sharedFallbackFileContentCache.keys().next().value;
            if (oldestKey) {
              sharedFallbackFileContentCache.delete(oldestKey);
            }
          }
          sharedFallbackFileContentCache.set(path.resolve(safeFullPath), {
            workspacePath,
            corpus,
            mtimeMs: stats.mtimeMs,
            size: stats.size,
            cachedAt: Date.now(),
            content,
          });
        }
      } catch {
        // Test doubles or a disappearing file: return the secure getFile result without caching.
      }
    }
    return content;
  }

  private getIndexStateStore(): JsonIndexStateStore | null {
    if (!featureEnabled('index_state_store')) {
      return null;
    }
    if (!this.indexStateStore) {
      this.indexStateStore = new JsonIndexStateStore(this.workspacePath);
    }
    return this.indexStateStore;
  }

  private warnIndexStateLoadMetadata(metadata: IndexStateLoadMetadata): void {
    if (metadata.warnings.length === 0 || this.indexStateSchemaWarningWarned) {
      return;
    }
    this.indexStateSchemaWarningWarned = true;
    console.warn(formatScopedLog(`[ContextServiceClient] ${metadata.warnings[0]}`));
  }

  private getCurrentIndexStateWorkspaceFingerprint(): string {
    return buildIndexStateWorkspaceFingerprint(this.workspacePath);
  }

  private getCurrentIndexStateFeatureFlagsSnapshot(): string {
    const flags = snapshotRetrievalV2FeatureFlags();
    return JSON.stringify(frameworkTemplatesEnabled() ? { ...flags, frameworkTemplates: true } : flags);
  }

  private indexStateForActiveProvider(loaded: IndexStateLoadResult): IndexStateFile {
    this.warnIndexStateLoadMetadata(loaded.metadata);

    if (typeof loaded.metadata.unsupported_schema_version === 'number') {
      return {
        ...loaded.state,
        provider_id: this.retrievalProviderId,
        files: {},
      };
    }

    if (loaded.state.provider_id === this.retrievalProviderId) {
      const workspaceMatches = loaded.state.workspace_fingerprint === this.getCurrentIndexStateWorkspaceFingerprint();
      const featureFlagsMatch =
        (!frameworkTemplatesEnabled() && typeof loaded.state.feature_flags_snapshot !== 'string')
        || loaded.state.feature_flags_snapshot === this.getCurrentIndexStateFeatureFlagsSnapshot();
      if (workspaceMatches && featureFlagsMatch) {
        if (path.sep === '\\') {
          // Previous builds could store both separators after a watched
          // edit. Migrate this fresh read only; never write from a status call.
          const files = loaded.state.files;
          for (const source of Object.keys(files)) {
            const key = indexPathKey(source);
            if (key === source) continue;
            const canonical = files[key];
            // Prefer the canonical form for equal or ambiguous timestamps.
            if (!canonical || Date.parse(files[source]?.indexed_at) > Date.parse(canonical.indexed_at)) {
              files[key] = files[source];
            }
            delete files[source];
          }
        }
        return loaded.state;
      }

      if (!this.indexStateCompatibilityWarned) {
        this.indexStateCompatibilityWarned = true;
        console.warn(
          formatScopedLog(
            `[ContextServiceClient] Ignoring index state entries for incompatible workspace/feature-flags snapshot while active provider is "${this.retrievalProviderId}".`
          )
        );
      }

      return {
        ...loaded.state,
        provider_id: this.retrievalProviderId,
        files: {},
      };
    }

    if (!this.indexStateProviderMismatchWarned) {
      this.indexStateProviderMismatchWarned = true;
      console.warn(
        formatScopedLog(
          `[ContextServiceClient] Ignoring index state entries for provider "${loaded.state.provider_id}" while active provider is "${this.retrievalProviderId}".`
        )
      );
    }

    return {
      ...loaded.state,
      provider_id: this.retrievalProviderId,
      files: {},
    };
  }

  private hashContent(contents: string): string {
    return hashIndexStateContent(contents);
  }

  /**
   * Get the workspace path for this client
   */
  getWorkspacePath(): string {
    return this.workspacePath;
  }

  /** Repository-wide operations are not authorized by a narrower negotiated root. */
  canAccessWorkspaceGit(): boolean {
    return !this.rootsManager?.isEnforcementActive() || this.rootsManager.isAbsolutePathAllowed(this.workspacePath);
  }

  setRootsManager(rootsManager: RootsManager | null): void {
    resetWatchedScope(this);
    this.invalidateCorpusResults();
    if (this.rootsManager !== rootsManager) forgetVectorSearchStatus(this.workspacePath);
    this.rootsManager = rootsManager;
    clearSharedFallbackFileListCache(this.workspacePath);
    this.fallbackDiscoverFilesCache = null;
  }

  getRootsManager(): RootsManager | null {
    return this.rootsManager;
  }

  setClientCapabilitiesManager(manager: ClientCapabilitiesManager | null): void {
    this.clientCapabilitiesManager = manager;
  }

  getClientCapabilitiesManager(): ClientCapabilitiesManager | null {
    return this.clientCapabilitiesManager;
  }

  /**
   * Compute age-based staleness from last indexed timestamp (stale if >24h or missing).
   * R4 corpus/generation checks are layered on top in refreshCorpusFreshness().
   */
  private computeAgeIsStale(lastIndexed: string | null): boolean {
    if (!lastIndexed) return true;
    const last = Date.parse(lastIndexed);
    if (Number.isNaN(last)) return true;
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    return Date.now() - last > ONE_DAY_MS;
  }

  /** @deprecated Prefer computeAgeIsStale; retained for call-site compatibility. */
  private computeIsStale(lastIndexed: string | null): boolean {
    return this.computeAgeIsStale(lastIndexed);
  }

  private discoverFilesSync(
    dirPath: string, relativeTo: string = this.workspacePath, rules = watchedPolicy(this)?.rules,
    localPatterns?: string[]
  ): string[] {
    const files: string[] = [];
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        const relativePath = indexPathKey(path.relative(relativeTo, fullPath));

        if (entry.name.startsWith('.') && !INDEXABLE_FILES_BY_NAME.has(entry.name)) {
          continue;
        }
        if (entry.isDirectory() && excludeSourceDirectory(relativePath)) {
          continue;
        }
        if (this.shouldIgnorePath(relativePath, entry.isDirectory(), rules, localPatterns)) {
          continue;
        }
        if (entry.isDirectory()) {
          files.push(...this.discoverFilesSync(fullPath, relativeTo, rules, localPatterns));
        } else if (entry.isFile() && this.shouldIndexFile(frameworkTemplatesEnabled() ? relativePath : entry.name)) {
          files.push(relativePath);
        }
      }
    } catch {
      // A partial list cannot prove that an indexed subtree was deleted.
      throw new Error('Incomplete workspace directory scan.');
    }
    return files;
  }

  private discoverWorkspaceFilesSync(localPatterns?: string[]): string[] {
    const rules = watchedPolicy(this)?.rules;
    if (!rules && !localPatterns) {
      if (!this.canAccessWorkspaceGit()) localPatterns = this.readIgnorePatterns(true);
      else this.loadIgnorePatterns();
    }
    const indexingRoots = this.rootsManager?.getIndexingRoots() ?? [this.workspacePath];
    const discovered = new Set<string>();
    for (const indexingRoot of indexingRoots) {
      if (!this.isDiscoveryRootAllowed(indexingRoot, rules, localPatterns)) continue;
      for (const filePath of this.discoverFilesSync(indexingRoot, this.workspacePath, rules, localPatterns)) {
        discovered.add(filePath);
      }
    }
    return this.filterPathsByClientRoots([...discovered]);
  }

  /**
   * R4 — compare index-state generation/content against the live eligible corpus
   * without relying on mtimes or lastIndexed age alone.
   */
  private refreshCorpusFreshness(): void {
    const ageIsStale = this.computeAgeIsStale(this.indexStatus.lastIndexed);
    const store = this.getIndexStateStore();

    // A failed read cannot establish a new generation or any file deltas.
    // Keep the last known index, but never certify a partial scan as fresh.
    const markIncomplete = () => {
      // An incomplete scan cannot vouch for answers from any previous scan,
      // including another incomplete one.
      this.invalidateCorpusResults();
      this.indexStatus = {
        ...this.indexStatus,
        isStale: true,
        freshnessCheckIncomplete: true,
        freshnessCheckUnavailable: undefined,
        currentGenerationFingerprint: null,
        staleCauses: ageIsStale ? (this.indexStatus.lastIndexed ? ['age'] : ['unindexed']) : undefined,
      };
    };

    // Ignore controls are access policy, not a query-cache optimization.
    // Check them even in marker-only and optional indexed retrieval modes.
    let localPatterns: string[] | undefined;
    try {
      const policy = watchedPolicy(this);
      if (policy) {
        if (policy.readRules().ruleFingerprint !== policy.rules.ruleFingerprint) {
          throw new Error('Pending watcher rule reconciliation');
        }
      } else {
        localPatterns = this.readIgnorePatterns(true);
        this.checkLocalIgnorePatterns(localPatterns);
        this.acceptIgnorePatterns(localPatterns);
      }
      this.lookupPolicyVerified = true;
    } catch {
      this.lookupPolicyVerified = false;
      return markIncomplete();
    }

    if (this.indexStatus.status === 'indexing') return;

    if (!store) {
      // A marker timestamp is not proof of unchanged or complete data.
      // Do not replay cached search results when the corpus cannot be checked.
      this.invalidateCorpusResults();
      this.indexStatus = {
        ...this.indexStatus,
        isStale: true,
        freshnessCheckIncomplete: true,
        freshnessCheckUnavailable: 'index_state_store_disabled',
        staleCauses: ageIsStale ? (this.indexStatus.lastIndexed ? ['age'] : ['unindexed']) : undefined,
        indexedGenerationFingerprint: null,
        currentGenerationFingerprint: null,
      };
      return;
    }

    let indexedState: IndexStateFile;
    let eligibleFiles: string[];
    let sourceScope: { root: string; privacy: string };
    try {
      sourceScope = this.captureSourceReadScope();
      const loaded = store.loadWithMetadata({ forUpdate: true });
      if ((!loaded.revision && this.indexStatus.lastIndexed) || loaded.metadata.unsupported_schema_version !== undefined) {
        return markIncomplete();
      }
      indexedState = this.indexStateForActiveProvider(loaded);
      eligibleFiles = this.discoverWorkspaceFilesSync(localPatterns);
    } catch {
      return markIncomplete();
    }

    const indexedFiles = indexedState.files;
    const currentFiles: Record<string, { hash: string }> = {};
    for (const relativePath of eligibleFiles) {
      const result = this.readFileContents(relativePath, indexedFiles[relativePath]?.hash, sourceScope);
      if (result.outcome === 'read_error') return markIncomplete();
      if (result.content !== null) {
        currentFiles[relativePath] = { hash: this.hashContent(result.content) };
      }
    }

    try { this.assertSourceReadScope(sourceScope); } catch { return markIncomplete(); }
    if (localPatterns) {
      try {
        this.checkLocalIgnorePatterns(localPatterns);
        this.acceptIgnorePatterns(localPatterns);
      } catch {
        this.lookupPolicyVerified = false;
        return markIncomplete();
      }
    }
    const assessment = evaluateCorpusFreshness({
      lastIndexed: this.indexStatus.lastIndexed,
      ageIsStale,
      // Always derive from normalized indexed path keys so Windows '\\' vs '/'
      // never leaves a healthy corpus marked generation_changed.
      indexedGenerationFingerprint: Object.keys(indexedFiles).length ? null : computeIndexGenerationFingerprint(indexedFiles),
      indexedFiles,
      currentFiles,
    });

    // An empty unindexed corpus has no generation. Two null values are not
    // proof that answers collected during an interrupted build are current.
    if (assessment.currentGenerationFingerprint === null ||
        assessment.currentGenerationFingerprint !== this.indexStatus.currentGenerationFingerprint) {
      this.invalidateCorpusResults();
      this.clearChunkSearchEngineCache();
      this.clearLexicalSqliteSearchEngineCache();
    }
    this.indexStatus = {
      ...this.indexStatus,
      fileCount: Object.keys(indexedFiles).length,
      fileCountKnown: true,
      isStale: assessment.isStale,
      freshnessCheckIncomplete: undefined,
      freshnessCheckUnavailable: undefined,
      staleCauses: assessment.staleCauses.length > 0 ? assessment.staleCauses : undefined,
      indexedGenerationFingerprint: assessment.indexedGenerationFingerprint,
      currentGenerationFingerprint: assessment.currentGenerationFingerprint,
    };
  }

  /**
   * Resolve the next lastIndexed value while guarding against stale timestamp clobbering.
   * - `undefined`: keep current value
   * - `null`: explicitly clear current value
   * - `string`: keep the most recent valid timestamp between current and incoming
   */
  private resolveLastIndexed(nextValue: string | null | undefined): string | null {
    if (nextValue === undefined) {
      return this.indexStatus.lastIndexed;
    }
    if (nextValue === null) {
      return null;
    }

    const current = this.indexStatus.lastIndexed;
    if (!current) {
      return nextValue;
    }

    const currentMs = Date.parse(current);
    const nextMs = Date.parse(nextValue);

    if (Number.isNaN(currentMs)) {
      return nextValue;
    }
    if (Number.isNaN(nextMs)) {
      return current;
    }

    return nextMs >= currentMs ? nextValue : current;
  }

  /**
   * Update index status with staleness recompute
   */
  private updateIndexStatus(partial: Partial<IndexStatus>): void {
    const isSuccessfulIndexCycle =
      this.indexStatus.status === 'indexing' &&
      partial.status === 'idle' &&
      partial.lastIndexed !== undefined &&
      partial.lastIndexed !== null;
    const isCompletedClear = partial.status === 'idle' && partial.lastIndexed === null && partial.fileCount === 0;
    const shouldClearLastError = Object.prototype.hasOwnProperty.call(partial, 'lastError')
      && partial.lastError === undefined
      && (isSuccessfulIndexCycle || isCompletedClear);
    const normalizedPartial: Partial<IndexStatus> = { ...partial };
    if (
      !shouldClearLastError &&
      Object.prototype.hasOwnProperty.call(normalizedPartial, 'lastError') &&
      normalizedPartial.lastError === undefined
    ) {
      delete normalizedPartial.lastError;
    }
    const nextLastIndexed = this.resolveLastIndexed(partial.lastIndexed);
    const nextIsStale =
      normalizedPartial.isStale !== undefined
        ? normalizedPartial.isStale
        : this.computeAgeIsStale(nextLastIndexed);

    this.indexStatus = {
      ...this.indexStatus,
      ...normalizedPartial,
      lastIndexed: nextLastIndexed,
      isStale: nextIsStale,
    };
  }

  // Only the persisted, offline file-search path verifies a live corpus
  // before each MCP lookup. Other providers and the watched policy own their
  // own scope/caches; a glob refresh must not enable or bypass those paths.
  private pollLocalIgnorePatterns(): boolean {
    return this.retrievalProviderId === 'local_native' && this.isOfflineMode() &&
      featureEnabled('index_state_store') && !watchedPolicy(this) &&
      !featureEnabled('rollout_kill_switch') && !featureEnabled('retrieval_request_memo_v2') &&
      !envBool('CE_INTERNAL_REQUEST_CACHE', false) && !featureEnabled('retrieval_hybrid_v1') &&
      !featureEnabled('retrieval_chunk_search_v1') && !featureEnabled('retrieval_sqlite_fts5_v1') &&
      !featureEnabled('retrieval_lancedb_v1');
  }

  private readIgnorePatterns(strict: boolean): string[] {
    const patterns = [...DEFAULT_EXCLUDED_PATTERNS];
    for (const name of ['.gitignore', ...CONTEXT_IGNORE_FILES]) {
      const file = path.join(this.workspacePath, name);
      try {
        let text: string;
        if (strict) {
          const entry = fs.lstatSync(file, { throwIfNoEntry: false });
          if (!entry) continue;
          if (!entry.isFile() || entry.size > MAX_FILE_SIZE) throw new Error('Invalid ignore file');
          text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
          if (text.includes('\0')) throw new Error('Invalid ignore file');
        } else {
          if (!fs.existsSync(file)) continue;
          text = fs.readFileSync(file, 'utf-8');
        }
        const lines = this.parseIgnoreFile(text);
        for (const pattern of lines) patterns.push(pattern);
        if (process.env.CE_DEBUG_INDEX === 'true') console.error(`Loaded ${lines.length} patterns from ${name}`);
      } catch (error) {
        if (strict) throw new Error(`Could not verify ${name}. Check the ignore file and retry indexing.`);
        console.error(`Error loading ${name}:`, error);
      }
    }
    return patterns;
  }

  private checkLocalIgnorePatterns(candidate: string[]): void {
    const current = this.readIgnorePatterns(true);
    if (watchedPolicy(this) || current.length !== candidate.length ||
        current.some((pattern, i) => pattern !== candidate[i])) {
      throw new Error('Ignore rules changed during discovery. Retry indexing.');
    }
  }

  private acceptIgnorePatterns(patterns: string[]): void {
    if (this.ignorePatternsLoaded) {
      if (patterns.length === this.ignorePatterns.length &&
          patterns.every((pattern, i) => this.ignorePatterns[i] === pattern)) return;
      this.invalidateCorpusResults();
      this.ignoreGlobMatchers.clear();
    }
    this.ignorePatterns = patterns;
    this.ignorePatternsLoaded = true;
  }

  private loadIgnorePatterns(): void {
    if (!this.ignorePatternsLoaded) this.acceptIgnorePatterns(this.readIgnorePatterns(this.pollLocalIgnorePatterns()));
  }

  /**
   * Parse an ignore file content into patterns
   */
  private parseIgnoreFile(content: string): string[] {
    return content
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#')); // Remove empty lines and comments
  }

  /**
   * Get the loaded ignore patterns for use by external components (e.g., FileWatcher).
   * Loads patterns from .gitignore and .contextignore if not already loaded.
   * Returns patterns suitable for chokidar's ignored option.
   */
  getIgnorePatterns(): string[] {
    this.loadIgnorePatterns();
    return [...this.ignorePatterns];
  }

  /**
   * Get the default excluded directories as an array.
   * Useful for file watchers that need to ignore these directories.
   */
  getExcludedDirectories(): string[] {
    return Array.from(DEFAULT_EXCLUDED_DIRS);
  }

  // ==========================================================================
  // Policy / Environment Checks
  // ==========================================================================

  /**
   * Determine whether offline-only policy is enabled via env var.
   */
  private isOfflineMode(): boolean {
    return this.runtimeAccess.isOfflineMode();
  }

  /**
   * Check if a path should be ignored based on loaded patterns
   *
   * Handles gitignore-style patterns:
   * - Patterns starting with / are anchored to root
   * - Patterns ending with / only match directories
   * - Other patterns match anywhere in the path
   */
  private shouldIgnorePath(
    relativePath: string, directory = false, rules?: CompiledIgnoreRules, patterns = this.ignorePatterns
  ): boolean {
    // Normalize path separators
    const normalizedPath = relativePath.replace(/\\/g, '/');
    if (isProtectedSourcePath(normalizedPath) || isMemorySuggestionPath(normalizedPath) || isPrivatePlanStorePath(normalizedPath)) {
      return true;
    }
    const fileName = path.basename(normalizedPath);
    if (rules) {
      return (directory && rules.isDirectoryNameExcluded(fileName)) ||
        rules.isHiddenEntryExcluded(fileName) ||
        rules.matchesIgnoreRule(normalizedPath, directory ? 'directory' : 'file');
    }

    return this.ignoreGlobMatchers.matchesLegacy(normalizedPath, fileName, patterns);
  }

  // ==========================================================================
  // SDK Initialization
  // ==========================================================================

  /**
   * Preferred write path for workspace state.
   */
  private getStateFilePath(): string {
    return this.getPreferredWorkspaceArtifactPath(STATE_FILE_NAME);
  }

  private getPreferredWorkspaceArtifactPath(fileName: string): string {
    return path.join(this.workspacePath, fileName);
  }

  private resolveWorkspaceArtifactPath(preferredFileName: string, legacyFileName?: string): string {
    const preferredPath = this.getPreferredWorkspaceArtifactPath(preferredFileName);
    if (fs.existsSync(preferredPath)) {
      return preferredPath;
    }

    if (legacyFileName) {
      const legacyPath = path.join(this.workspacePath, legacyFileName);
      if (fs.existsSync(legacyPath)) {
        return legacyPath;
      }
    }

    return preferredPath;
  }

  private getReadableStateFilePath(): string {
    return this.resolveWorkspaceArtifactPath(STATE_FILE_NAME, LEGACY_STATE_FILE_NAME);
  }

  /**
   * Best-effort, lightweight index status hydration from persisted files.
   * This intentionally avoids ensureInitialized()/SDK boot so callers like
   * getIndexStatus() can surface persisted metadata immediately after restart.
   */
  private hydrateIndexStatusFromDisk(): void {
    if (this.indexStatusDiskHydrated) {
      return;
    }
    this.indexStatusDiskHydrated = true;

    const nextStatus: Partial<IndexStatus> = {};

    try {
      const stateFilePath = this.getReadableStateFilePath();
      if (fs.existsSync(stateFilePath)) {
        const stats = fs.statSync(stateFilePath);
        const restoredAt = stats.mtime.toISOString();
        const shouldHydrateStatus = this.indexStatus.status !== 'indexing' && this.indexStatus.status !== 'error';
        if (shouldHydrateStatus) {
          nextStatus.status = 'idle';
          const resolvedLastIndexed = this.resolveLastIndexed(restoredAt);
          if (resolvedLastIndexed !== this.indexStatus.lastIndexed) {
            nextStatus.lastIndexed = resolvedLastIndexed;
          }
          if (!this.indexStatus.fileCount && !featureEnabled('index_state_store')) {
            nextStatus.fileCountKnown = false;
            try {
              const marker = stats.size <= 64 * 1024
                ? JSON.parse(fs.readFileSync(stateFilePath, 'utf8')) : null;
              if (marker?.provider === this.retrievalProviderId && marker.version === 1 &&
                  Number.isSafeInteger(marker.fileCount) && marker.fileCount >= 0) {
                nextStatus.fileCount = marker.fileCount;
                nextStatus.fileCountKnown = true;
              }
            } catch { /* legacy marker without a count */ }
          }
        }
      }
    } catch {
      // Best-effort only; keep existing in-memory status on any fs/stat failure.
    }

    if (!this.indexStatus.fileCount) {
      try {
        const store = new JsonIndexStateStore(this.workspacePath);
        const known = Object.keys(this.indexStateForActiveProvider(store.loadWithMetadata()).files).length;
        if (known > 0 && nextStatus.fileCountKnown !== true) {
          nextStatus.fileCount = known;
          nextStatus.fileCountKnown = true;
        }
      } catch {
        // Best-effort only; ignore parse/read errors.
      }
    }

    if (Object.keys(nextStatus).length > 0) {
      this.updateIndexStatus(nextStatus);
    }
  }

  private enqueueIndexing<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.indexChain.then(fn, fn);
    this.indexChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async runIndexWorker(files?: string[]): Promise<IndexResult> {
    const startTime = Date.now();
    return new Promise<IndexResult>((resolve, reject) => {
      const workerSpec = this.getIndexWorkerSpec();
      if (!workerSpec) {
        reject(new Error('Index worker unavailable: missing built worker (dist/worker/IndexWorker.js) and tsx loader is not installed/resolvable.'));
        return;
      }
      const worker = new Worker(workerSpec.url, {
        execArgv: workerSpec.execArgv,
        workerData: {
          workspacePath: this.workspacePath,
          files,
        },
      });

      let done = false;
      const finalize = async (fn: () => void): Promise<void> => {
        if (done) return;
        done = true;
        try {
          await worker.terminate();
        } catch {
          // ignore
        }
        fn();
      };

      worker.on('message', (message: WorkerMessage) => {
        if (message.type === 'index_complete') {
          void finalize(() => {
            resolve({
              indexed: message.count,
              skipped: message.skipped ?? 0,
              errors: message.errors ?? [],
              duration: message.duration ?? (Date.now() - startTime),
              totalIndexable: message.totalIndexable,
              unchangedSkipped: message.unchangedSkipped,
            });
          });
        } else if (message.type === 'index_error') {
          void finalize(() => {
            reject(new Error(message.error));
          });
        }
      });

      worker.on('error', (error) => {
        void finalize(() => {
          reject(error);
        });
      });

      worker.on('exit', (code) => {
        if (done) return;
        if (code !== 0) {
          void finalize(() => {
            reject(new Error(`Index worker exited with code ${code}`));
          });
        } else {
          void finalize(() => {
            resolve({
              indexed: 0,
              skipped: 0,
              errors: [],
              duration: Date.now() - startTime,
            });
          });
        }
      });
    });
  }

  private getIndexWorkerSpec(): { url: URL; execArgv?: string[] } | null {
    const jsUrl = new URL('../worker/IndexWorker.js', import.meta.url);
    const jsPath = fileURLToPath(jsUrl);
    if (fs.existsSync(jsPath)) {
      return { url: jsUrl };
    }

    // Development / tsx execution: spawn the TS worker with tsx loader.
    // Important: resolve tsx relative to THIS package, not process.cwd(),
    // since some clients (e.g. GUI wrappers) run with a different cwd.
    const require = createRequire(import.meta.url);
    let tsxEntrypoint: string | null = null;
    try {
      tsxEntrypoint = require.resolve('tsx');
    } catch {
      tsxEntrypoint = null;
    }

    if (!tsxEntrypoint) {
      return null;
    }

    return {
      url: new URL('../worker/IndexWorker.dev.ts', import.meta.url),
      execArgv: ['--import', tsxEntrypoint],
    };
  }

  // ==========================================================================
  // File Discovery
  // ==========================================================================

  /**
   * Check if a file should be indexed based on extension or name
   */
  private shouldIndexFile(filePath: string): boolean {
    if (isProtectedSourcePath(filePath) || isApprovedMemoryStatePath(filePath) || !allowedFrameworkResourceFile(filePath)) return false;
    const fileName = path.basename(filePath);

    // Check if file matches by exact name first (Makefile, Dockerfile, etc.)
    if (INDEXABLE_FILES_BY_NAME.has(fileName)) {
      return true;
    }

    // Then check by extension
    const ext = path.extname(filePath).toLowerCase();
    return INDEXABLE_EXTENSIONS.has(ext);
  }

  /**
   * Recursively discover all indexable files in a directory
   */
  private async discoverFiles(
    dirPath: string, relativeTo: string = dirPath, rules?: CompiledIgnoreRules, requireComplete = false,
    localPatterns?: string[], proofWalk?: {directory: (dir:string)=>void; legacy?: string[]}
  ): Promise<string[]> {
    if (!rules && !localPatterns) this.loadIgnorePatterns();

    const debugIndex = process.env.CE_DEBUG_INDEX === 'true';

    const files: string[] = [];

    try {
      proofWalk?.directory(dirPath);
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        const relativePath = path.relative(relativeTo, fullPath);

        // Skip hidden files/directories (starting with .) except for special dotfiles
        if (entry.name.startsWith('.') && !INDEXABLE_FILES_BY_NAME.has(entry.name)) {
          continue;
        }

        // Skip default excluded directories
        if (entry.isDirectory() && excludeSourceDirectory(relativePath)) {
          if (debugIndex) {
            console.error(`Skipping excluded directory: ${relativePath}`);
          }
          continue;
        }

        // Check against loaded ignore patterns
        if (this.shouldIgnorePath(relativePath, entry.isDirectory(), rules, localPatterns) ||
            (proofWalk?.legacy && this.shouldIgnorePath(relativePath,entry.isDirectory(),undefined,proofWalk.legacy))) {
          if (debugIndex) {
            console.error(`Skipping ignored path: ${relativePath}`);
          }
          continue;
        }

        if (entry.isDirectory()) {
          const subFiles = await this.discoverFiles(fullPath, relativeTo, rules, requireComplete, localPatterns,proofWalk);
          files.push(...subFiles);
        } else if (entry.isFile() && this.shouldIndexFile(frameworkTemplatesEnabled() ? relativePath : entry.name)) {
          files.push(relativePath);
        }
      }
    } catch (error) {
      // Search can use a reachable subset. A rebuild must not publish it
      // as a complete corpus, even if a directory vanished mid-walk.
      if (requireComplete) {
        throw new Error('Workspace rebuild could not list every directory. The previous index was preserved.');
      }
      if (rules) throw error;
      const fsError = error as NodeJS.ErrnoException;
      if (fsError?.code === 'ENOENT') {
        if (debugIndex) {
          console.error(`[discoverFiles] Directory disappeared during scan (skipping): ${dirPath}`);
        }
      } else {
        console.error(`Error discovering files in ${dirPath}:`, error);
      }
    }

    return files;
  }

  private filterPathsByClientRoots(paths: string[]): string[] {
    return this.rootsManager?.filterAllowedRelativePaths(paths) ?? paths;
  }

  // A subroot skips the normal walk of its ancestors. Check those segments
  // explicitly so a narrowed root cannot re-enable an ignored directory.
  private isDiscoveryRootAllowed(root: string, rules?: CompiledIgnoreRules, localPatterns?: string[]): boolean {
    const relative = path.relative(this.workspacePath, root);
    if (!relative) return true;
    if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
    let dir = '';
    for (const segment of relative.split(path.sep)) {
      dir = path.join(dir, segment);
      if (segment.startsWith('.') || excludeSourceDirectory(dir) ||
          this.shouldIgnorePath(dir, true, rules, localPatterns)) return false;
      const stat = fs.lstatSync(path.join(this.workspacePath, dir));
      if (!stat.isDirectory()) return false;
    }
    return true;
  }

  private async discoverWorkspaceFiles(
    rules = watchedPolicy(this)?.rules, requireComplete = false, localPatterns?: string[],
    proofWalk?: {directory: (dir:string)=>void; legacy?: string[]}
  ): Promise<string[]> {
    // A subroot skip must use the exact same legacy snapshot as the walk.
    // Local caller-managed caches may predate a new ignore control, so for
    // narrowed roots without a watched rule set read a strict snapshot first.
    if (!rules && !localPatterns) {
      if (!this.canAccessWorkspaceGit()) localPatterns = this.readIgnorePatterns(true);
      else this.loadIgnorePatterns();
    }
    const indexingRoots = this.rootsManager?.getIndexingRoots() ?? [this.workspacePath];
    const discovered = new Set<string>();

    for (const indexingRoot of indexingRoots) {
      if (!this.isDiscoveryRootAllowed(indexingRoot, rules, localPatterns)) continue;
      const files = await this.discoverFiles(indexingRoot, this.workspacePath, rules, requireComplete, localPatterns,proofWalk);
      for (const filePath of files) {
        discovered.add(filePath);
      }
    }

    return this.filterPathsByClientRoots([...discovered]);
  }

  /**
   * Check if file content appears to be binary
   */
  private isBinaryContent(content: string): boolean {
    // Check for null bytes or high concentration of non-printable characters
    const nonPrintableCount = (content.match(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g) || []).length;
    const ratio = nonPrintableCount / content.length;
    return ratio > 0.1 || content.includes('\x00');
  }

  private isLikelyBinaryBuffer(buffer: Buffer): boolean {
    if (buffer.length === 0) {
      return false;
    }

    let nonPrintableCount = 0;
    for (const byte of buffer) {
      if (byte === 0) {
        return true;
      }
      if ((byte < 32 || byte > 126) && byte !== 9 && byte !== 10 && byte !== 13) {
        nonPrintableCount += 1;
      }
    }

    return (nonPrintableCount / buffer.length) > 0.1;
  }

  private buildLargeFileMetadataSummary(relativePath: string, sizeBytes: number, modifiedTimeMs: number): string {
    return [
      '[context-engine large-file metadata]',
      `path: ${relativePath}`,
      `extension: ${path.extname(relativePath) || '(none)'}`,
      `size_bytes: ${sizeBytes}`,
      `modified_time_ms: ${Math.trunc(modifiedTimeMs)}`,
      'index_strategy: metadata_only',
      'reason_code: metadata_only',
      `safe_size_limit_bytes: ${MAX_FILE_SIZE}`,
      'note: content omitted because the file exceeded the safe indexing threshold',
    ].join('\n');
  }

  // An empty string is indexed text; null means the file contributes no hash.
  private classifySmallFile(content: string): FileReadResult {
    return this.isBinaryContent(content)
      ? { content: null, outcome: 'binary_skip', skipReason: 'binary_file' }
      : { content, outcome: 'full_content' };
  }

  private classifyLargeFile(relativePath: string, stats: fs.Stats, probe: Buffer): FileReadResult {
    return this.isLikelyBinaryBuffer(probe)
      ? { content: null, outcome: 'binary_skip', skipReason: 'binary_file' }
      : { content: this.buildLargeFileMetadataSummary(relativePath, stats.size, stats.mtimeMs), outcome: 'metadata_only' };
  }

  /** Synchronous status must hash the same representation as the index writer. */
  private readFileContents(relativePath: string, indexedHash?: string, sourceScope?: { root: string; privacy: string }): FileReadResult {
    try {
      const fullPath = this.resolveReadableSourcePath(relativePath, sourceScope, true);
      const stats = fs.statSync(fullPath);
      if (!stats.isFile()) return { content: null, outcome: 'read_error', skipReason: 'read_error' };
      if (stats.size <= MAX_FILE_SIZE) {
        return this.classifySmallFile(fs.readFileSync(fullPath, 'utf-8'));
      }

      const fd = fs.openSync(fullPath, 'r');
      try {
        const probe = Buffer.alloc(LARGE_FILE_PROBE_BYTES);
        const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
        const result = this.classifyLargeFile(relativePath, stats, probe.subarray(0, bytesRead));
        if (result.outcome === 'metadata_only' && path.sep === '\\' && indexedHash && relativePath.includes('/')) {
          // Older Windows builds hashed the native path inside the metadata.
          // Accept only the exact legacy digest, including the current size and mtime.
          const native = this.buildLargeFileMetadataSummary(path.win32.normalize(relativePath), stats.size, stats.mtimeMs);
          if (this.hashContent(native) === indexedHash) return { ...result, content: native };
        }
        return result;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return { content: null, outcome: 'read_error', skipReason: 'read_error' };
    }
  }

  private async readFileContentsAsync(
    relativePath: string, signal?: AbortSignal, sourceScope?: { root: string; privacy: string }
  ): Promise<FileReadResult> {
    try {
      throwIfAborted(signal);
      const fullPath = this.resolveReadableSourcePath(relativePath, sourceScope, true);
      const stats = await fs.promises.stat(fullPath);
      throwIfAborted(signal);
      if (!stats.isFile()) throw new Error(`Indexable path is not a regular file: ${relativePath}`);

      let result: FileReadResult;
      if (stats.size > MAX_FILE_SIZE) {
        const handle = await fs.promises.open(fullPath, 'r');
        let closePromise: Promise<void> | undefined;
        const closeHandle = (): Promise<void> => {
          closePromise ??= handle.close();
          return closePromise;
        };
        const closeOnAbort = (): void => {
          void closeHandle().catch(() => undefined);
        };
        signal?.addEventListener('abort', closeOnAbort, { once: true });
        try {
          throwIfAborted(signal);
          const probe = Buffer.alloc(LARGE_FILE_PROBE_BYTES);
          const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
          throwIfAborted(signal);
          result = this.classifyLargeFile(relativePath, stats, probe.subarray(0, bytesRead));
        } finally {
          signal?.removeEventListener('abort', closeOnAbort);
          await closeHandle();
        }
        throwIfAborted(signal);
      } else {
        const content = await fs.promises.readFile(fullPath, { encoding: 'utf-8', signal });
        throwIfAborted(signal);
        result = this.classifySmallFile(content);
      }

      if (result.outcome === 'metadata_only') {
        console.error(`Indexing large file as metadata-only: ${relativePath} (${(stats.size / 1024 / 1024).toFixed(2)}MB)`);
      } else if (result.outcome === 'binary_skip') {
        console.error(`Skipping ${stats.size > MAX_FILE_SIZE ? 'large ' : ''}binary file: ${relativePath}`);
      }
      return result;
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      console.error(`Error reading file ${relativePath}:`, error);
      return { content: null, outcome: 'read_error', skipReason: 'read_error' };
    }
  }

  // ==========================================================================
  // Cache Management
  // ==========================================================================

  /**
   * Get cached search results if valid
   */
  private getCachedSearch(cacheKey: string): SearchResult[] | null {
    const entry = this.searchCache.get(cacheKey);
    if (entry && Date.now() - entry.timestamp < CACHE_TTL_MS) {
      return entry.data;
    }
    // Remove stale entry
    if (entry) {
      this.searchCache.delete(cacheKey);
    }
    return null;
  }

  /**
   * Cache search results with LRU eviction
   */
  private setCachedSearch(cacheKey: string, results: SearchResult[]): void {
    // LRU eviction if cache is full
    if (this.searchCache.size >= this.maxCacheSize) {
      const oldestKey = this.searchCache.keys().next().value;
      if (oldestKey) {
        this.searchCache.delete(oldestKey);
      }
    }
    this.searchCache.set(cacheKey, {
      data: results,
      timestamp: Date.now(),
    });
  }

  /** Invalidate result and in-flight layers together, without resetting policy or hit counters. */
  private invalidateCorpusResults(): void {
    this.searchCache.clear();
    this.semanticSearchCacheGeneration += 1;
    this.semanticSearchInFlight.clear();
    this.keywordFallbackSearchCacheGeneration += 1;
    this.keywordFallbackSearchCache.clear();
    this.keywordFallbackSearchInFlight.clear();
    clearSharedFallbackFileListCache(this.workspacePath);
    clearSharedFallbackFileContentCache(this.workspacePath);
    this.fallbackDiscoverFilesCache = null;
    this.fallbackDiscoverFilesInFlight = null;
  }
  /**
   * Clear the search cache
   */
  clearCache(): void {
    resetWatchedScope(this);
    this.invalidateCorpusResults();
    this.clearChunkSearchEngineCache();
    this.clearLexicalSqliteSearchEngineCache();
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  private isChunkAwareExactSearchEnabled(): boolean {
    return featureEnabled('retrieval_chunk_search_v1');
  }

  private isLexicalSqliteSearchEnabled(): boolean {
    return featureEnabled('retrieval_sqlite_fts5_v1');
  }

  private clearChunkSearchEngineCache(): void {
    try {
      this.chunkSearchEngine?.clearCache?.();
    } catch {
      // Best-effort cache reset only.
    } finally {
      this.chunkSearchEngine = null;
      this.chunkSearchEngineLoadAttempted = false;
      this.chunkSearchVerifiedGeneration = null;
    }
  }

  private clearLexicalSqliteSearchEngineCache(): void {
    try {
      this.lexicalSqliteSearchEngine?.clearCache?.();
    } catch {
      // Best-effort cache reset only.
    } finally {
      this.lexicalSqliteSearchEngine = null;
      this.lexicalSqliteSearchEngineLoadAttempted = false;
      this.lexicalSearchVerifiedGeneration = null;
    }
  }

  private clearGraphStoreCache(): void {
    this.definitionCatalog = undefined;
    this.graphAccess.clearCache();
  }

  private canAccessWorkspaceGraph(): boolean {
    return !this.rootsManager?.isRefreshPending() && this.canAccessWorkspaceGit();
  }

  private getGraphStore() {
    if (!this.canAccessWorkspaceGraph()) {
      this.clearGraphStoreCache();
      return Promise.resolve(null);
    }
    return this.graphAccess.getStore();
  }

  private async refreshGraphStore(
    options?: { indexedFiles?: Record<string, { hash: string; indexed_at?: string }> },
    checkPublication = false
  ): Promise<void> {
    // The canonical graph manifest and artifact describe the entire workspace.
    // A narrower local index is not authority to read, hydrate or publish that
    // graph. Preserve the prior disk artifact for a future full-scope rebuild.
    if (!this.canAccessWorkspaceGraph()) {
      this.clearGraphStoreCache();
      return;
    }
    await this.graphAccess.refresh(options);
    // Graph access normally catches I/O errors and invalidates its cache. For
    // a generation publisher that did request a refresh, a missing snapshot
    // is a failed auxiliary step, not proof that the primary save failed.
    if (checkPublication && this.canAccessWorkspaceGraph() && this.graphAccess.peekCachedSnapshot().snapshot === null) {
      throw new Error('Graph refresh did not return an artifact.');
    }
  }

  async getGraphNavigationSnapshot(): Promise<ServiceClientGraphNavigationSnapshot> {
    // An artifact covers the full workspace. For a pending/narrow root use
    // the scoped live path instead; never start workspace-wide hydration.
    const denied = { payload: null, snapshot: null, fallbackReason: 'graph_unavailable' as const };
    if (!this.canAccessWorkspaceGraph()) {
      this.clearGraphStoreCache();
      return denied;
    }
    const current = this.captureLookupAccessScope();
    if (!current()) return denied;
    const state = await this.graphAccess.getNavigationSnapshot();
    if (!current() || state.isCurrent?.() === false) return denied;
    // Previously persisted graph data must not supply symbol names or neighbors
    // from a path which the current launch profile no longer permits.
    if (state.payload?.files.some(file => isProtectedSourcePath(file.path))) {
      return { payload: null, snapshot: null, fallbackReason: 'graph_unavailable' };
    }
    return state;
  }

  private buildSymbolNavigationDiagnostics(
    tool: SymbolNavigationDiagnostics['tool'],
    backend: SymbolNavigationBackend,
    graphState: { snapshot: GraphStoreSnapshot | null; fallbackReason: GraphDegradedReason | 'graph_missing' | null;
      isCurrent?: () => boolean },
    fallbackReason: SymbolNavigationFallbackReason
  ): SymbolNavigationDiagnostics {
    if (graphState.isCurrent?.() === false) {
      return {tool, backend: 'heuristic_fallback', graph_status:'rebuild_required',
        graph_degraded_reason:'graph_rebuild_required', fallback_reason:'graph_rebuild_required'};
    }
    return {
      tool,
      backend,
      graph_status: graphState.snapshot?.graph_status ?? 'unavailable',
      graph_degraded_reason: graphState.snapshot?.degraded_reason ?? null,
      fallback_reason: fallbackReason,
    };
  }

  private normalizeGraphPath(value: string): string {
    return value.replace(/\\/g, '/');
  }

  // Graph discovery honors negation; the legacy local index does not.
  // A subroot also skips ancestor checks in an ordinary directory walk.
  // Require both scopes, without changing the client's accepted rules.
  private symbolReadScope() {
    const policy = watchedPolicy(this);
    const legacy = policy ? undefined : this.readIgnorePatterns(true);
    const rules = policy?.readRules() ?? compileIgnoreRules({ workspacePath: this.workspacePath }, 'strict');
    const allowed = (file: string) => {
      if (!legacy) return true;
      const parts = this.normalizeGraphPath(file).split('/');
      let current = '';
      return parts.every((part, i) => {
        current = current ? current + '/' + part : part;
        return !this.shouldIgnorePath(current, i < parts.length - 1, undefined, legacy);
      });
    };
    return { rules, allowed };
  }

  /** A denied workspace-wide graph is not permission to use caller-managed
   * ignore caches. Restricted roots require live strict rule validation, even
   * when no graph hit was attempted. Retain that rule snapshot through the
   * fallback source reads so a mid-request policy change cannot publish old
   * evidence. Full-workspace routes keep their existing cache contract. */
  private captureRestrictedSymbolScope(): () => boolean {
    const manager = this.rootsManager;
    const roots = manager?.getAllowedRoots();
    const enforced = manager?.isEnforcementActive();
    if (this.canAccessWorkspaceGit() && !manager?.isRefreshPending()) {
      return () => manager === this.rootsManager && roots === manager?.getAllowedRoots() &&
        enforced === manager?.isEnforcementActive() && !manager?.isRefreshPending();
    }
    try {
      const accessCurrent = this.captureLookupAccessScope();
      const fingerprint = this.symbolReadScope().rules.ruleFingerprint;
      return () => {
        try {
          return accessCurrent() && this.symbolReadScope().rules.ruleFingerprint === fingerprint;
        } catch { return false; }
      };
    } catch { return () => false; }
  }

  // A ready graph is a snapshot, not a lease on its sources. Validate just
  // the paths in this response, once each, and build snippets from those reads.
  private async liveGraphSnippets(
    payload: GraphPayloadFile,
    sites: { path: string; name: string; line: number; end?: number }[]
  ): Promise<ReturnType<typeof buildSymbolReferenceSnippet>[] | null> {
    const roots = this.rootsManager?.getAllowedRoots();
    const hashes = new Map(payload.files.map(file => [file.path, file.hash]));
    const sources = new Map<string, string>();
    const snippets: ReturnType<typeof buildSymbolReferenceSnippet>[] = [];
    try {
      const { rules, allowed } = this.symbolReadScope();
      for (const site of sites) {
        let content = sources.get(site.path);
        if (content === undefined) {
          if (this.rootsManager && !this.rootsManager.isRelativePathAllowed(site.path)) return null;
          if (!allowed(site.path) || !(await checkPathEligibility(this.workspacePath, site.path, rules)).eligible) return null;
          content = await this.getFile(site.path);
          // files[].hash is the index digest (possibly EOL-normalized),
          // not the raw-byte hash used by the graph parser's transient cache.
          if (this.hashContent(content) !== hashes.get(site.path)) return null;
          sources.set(site.path, content);
        }
        const lines = content.split(/\r?\n/);
        const end = site.end ?? site.line;
        if (site.line < 1 || end > lines.length ||
            !lines.slice(site.line - 1, end).some(line => line.includes(site.name))) return null;
        snippets.push(buildSymbolReferenceSnippet(content, site.line - 1));
      }
    } catch {
      return null;
    }
    return roots === this.rootsManager?.getAllowedRoots() ? snippets : null;
  }

  /**
   * A graph miss alone is never evidence of absence. For small, complete
   * allowed file sets, a live lexical scan is cheaper than repeated ranking
   * and parsing. No negative answer is stored or shared across requests.
   */
  async canProveAbsentSymbol(
    symbol: string, scope?: PathScopeInput & {bypassCache?:boolean}, knownState?: ServiceClientGraphNavigationSnapshot
  ): Promise<boolean> {
    if (!/^[a-zA-Z_$][\w$]{2,127}$/.test(symbol) || !this.canAccessWorkspaceGraph()) return false;
    const state = knownState ?? await this.getGraphNavigationSnapshot();
    const graph = state.payload;
    if (!graph || state.snapshot?.graph_status !== 'ready' || state.isCurrent?.() === false) return false;
    if (graph.symbols.some(r => r.name === symbol) || graph.references.some(r => r.symbol_name === symbol) ||
        graph.call_edges.some(r => r.target_symbol_name === symbol)) return false;
    try {
      const lookup = this.captureLookupAccessScope(), restricted = this.captureRestrictedSymbolScope();
      const source = this.captureSourceReadScope(), {rules} = this.symbolReadScope();
      const patterns = watchedPolicy(this) ? undefined : this.readIgnorePatterns(true);
      const current = () => lookup() && restricted() && state.isCurrent?.() !== false
        && rules.ruleFingerprint === this.symbolReadScope().rules.ruleFingerprint
        && (!patterns || JSON.stringify(this.readIgnorePatterns(true)) === JSON.stringify(patterns));
      const same = (a:fs.BigIntStats,b:fs.BigIntStats) => a.dev===b.dev && a.ino===b.ino && a.size===b.size &&
        a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
      const dirsCurrent = (dirs:Array<[string,fs.BigIntStats]>) => dirs.every(([dir,stat])=>{
        const live=fs.lstatSync(dir,{bigint:true,throwIfNoEntry:false});
        return !!live && live.isDirectory() && same(stat,live);
      });
      const legacy=JSON.stringify(patterns??null), previous=this.symbolWalk;
      if (!current()) return false;
      let directories:Array<[string,fs.BigIntStats]>, discovered:string[];
      if (!scope?.bypassCache && previous && previous.until>Date.now() && previous.root===source.root &&
          previous.rules===rules.ruleFingerprint && previous.legacy===legacy && previous.access() &&
          dirsCurrent(previous.directories)) {
        ({directories,entries:discovered}=previous);
      } else {
        this.symbolWalk=undefined; directories=[];
        const proofWalk = {legacy:patterns,directory:(dir:string)=>{
          const stat=fs.lstatSync(dir,{bigint:true});
          if (!stat.isDirectory() || directories.length>=2048) throw new Error('Incomplete traversal');
          directories.push([dir,stat]);
        }};
        discovered=await this.discoverWorkspaceFiles(rules,true,patterns,proofWalk);
      }
      const paths=this.filterPathsByScope(discovered.map(f=>this.normalizeGraphPath(f)),normalizePathScopeInput(scope));
      if (!paths.length || paths.length>2048 || !current()) return false;
      const witnesses:Array<[string,fs.BigIntStats]> = [];
      const controlPaths = ['.gitignore',...CONTEXT_IGNORE_FILES].map(name=>path.join(this.workspacePath,name));
      const controlStats = controlPaths.map(file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false}));
      const controlsCurrent = () => lookup() && restricted() && controlPaths.every((file,i)=>{
        const before=controlStats[i], after=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
        return before && after ? same(before,after) : before===after;
      });
      if (!current()) return false;
      const needle = symbol.toLowerCase();
      let bytes = 0;
      for (const file of paths) {
        if (this.rootsManager?.isRelativePathAllowed(file) === false || isProtectedSourcePath(file) ||
            isApprovedMemoryStatePath(file)) return false;
        const safe = this.resolveReadableSourcePath(file,source,true);
        const before = fs.statSync(safe,{bigint:true});
        bytes += Number(before.size);
        if (!before.isFile() || before.nlink!==1n || before.size > BigInt(MAX_FILE_SIZE) || bytes > 32*1024*1024 || !controlsCurrent()) return false;
        const fd=fs.openSync(safe,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0));
        let raw:string;
        try {
          if (!same(before,fs.fstatSync(fd,{bigint:true})) || this.resolveReadableSourcePath(file,source,true)!==safe ||
              !same(before,fs.lstatSync(safe,{bigint:true})) || !controlsCurrent()) return false;
          const data=Buffer.allocUnsafe(Number(before.size)+1);
          let count=0;
          while(count<data.length){
            const n=fs.readSync(fd,data,count,data.length-count,count);
            if (!n) break;
            count+=n;
          }
          if (count!==Number(before.size) || !same(before,fs.fstatSync(fd,{bigint:true}))) return false;
          raw=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,count));
        } finally {fs.closeSync(fd);}
        // Binary/unsupported text is not evidence of absence. Recognize
        // escaped identifier spellings without interpreting executable code.
        if (raw.includes('\0') || raw.toLowerCase().includes(needle)) return false;
        if (raw.includes('\\u') && raw.replace(/\\u(?:\{([a-f\d]{1,6})\}|([a-f\d]{4}))/gi,
            (all,a:string,b:string) => {
              const cp=Number.parseInt(a??b,16);
              return cp<=0x10ffff?String.fromCodePoint(cp):all;
            }).toLowerCase().includes(needle)) return false;
        if (!same(before,fs.statSync(safe,{bigint:true}))) return false;
        witnesses.push([file,before]);
      }
      // Recheck membership and file identities to reject changes during
      // discovery/reading. Never use mtimes as a substitute for a byte read.
      if (!current()) return false;
      if (!dirsCurrent(directories)) return false;
      for (const [file, before] of witnesses) {
        if (!same(before,fs.statSync(this.resolveReadableSourcePath(file,source,true),{bigint:true}))) return false;
      }
      if (!current()) return false;
      if (!scope?.bypassCache && discovered.length<=2048) {
        this.symbolWalk={until:Date.now()+30_000,root:source.root,rules:rules.ruleFingerprint,legacy,
          access:()=>lookup()&&restricted(),directories,entries:discovered};
      }
      return true;
    } catch { this.symbolWalk=undefined; return false; }
  }

  private async symbolFallback(
    symbol: string, topK: number, options: (PathScopeInput & { bypassCache?: boolean }) | undefined, stale: boolean
  ): Promise<SearchResult[]> {
    // A prior empty result cannot establish that a new name is absent.
    // Restricted roots deliberately receive no shared graph, so their fallback
    // must verify current ignore rules just like a rejected graph hit. A warm
    // legacy file list can otherwise revive an ignored subroot.
    if (!stale && this.canAccessWorkspaceGit() && !this.rootsManager?.isRefreshPending()) {
      return this.localKeywordSearch(symbol, topK, { ...options, bypassCache: true });
    }
    // Reuse the bounded, scope-first file scan, but never consult a stale
    // result, file list, chunk or SQLite index for a rejected graph hit.
    try {
      const roots = this.rootsManager?.getAllowedRoots();
      const scopeCurrent = this.captureRestrictedSymbolScope();
      if (!scopeCurrent()) return [];
      const { rules, allowed } = this.symbolReadScope();
      const liveSymbolFiles = (await this.discoverWorkspaceFiles(rules)).filter(allowed);
      if (!scopeCurrent()) return [];
      const hits = await this.keywordFallbackSearch(symbol, topK, { ...options, bypassCache: true, liveSymbolFiles, liveSymbolScopeCurrent: scopeCurrent });
      return scopeCurrent() && roots === this.rootsManager?.getAllowedRoots() ? hits : [];
    } catch {
      return [];
    }
  }

  private scoreGraphPath(pathValue: string): number {
    const normalizedPath = this.normalizeGraphPath(pathValue);
    let score = 0;
    if (normalizedPath.startsWith('src/')) score += 30;
    if (normalizedPath.startsWith('tests/') || normalizedPath.startsWith('test/')) score -= 10;
    if (/\/__tests__\//.test(normalizedPath)) score -= 5;
    if (normalizedPath.includes('node_modules/')) score -= 50;
    score -= Math.min(20, normalizedPath.length / 8);
    return score;
  }

  private findDefinitionRecordForSymbol(
    payload: GraphPayloadFile,
    symbolId: string
  ) {
    return payload.definitions.find((definition) => definition.symbol_id === symbolId) ?? null;
  }
 
  private async refreshLexicalSqliteSearchEngine(changes?: WorkspaceFileChange[]): Promise<void> {
    if (!this.isLexicalSqliteSearchEnabled()) {
      return;
    }

    const lexicalSearchEngine = this.getLexicalSqliteSearchEngine();
    if (!lexicalSearchEngine) {
      return;
    }

    try {
      if (changes && changes.length > 0 && typeof lexicalSearchEngine.applyWorkspaceChanges === 'function') {
        try {
          await lexicalSearchEngine.applyWorkspaceChanges(changes);
          return;
        } catch (error) {
          if (process.env.CE_DEBUG_SEARCH === 'true') {
            console.error('[lexicalSearch] incremental background refresh failed, retrying full refresh:', error);
          }
        }
      }

      if (typeof lexicalSearchEngine.refresh === 'function') {
        await lexicalSearchEngine.refresh();
      }
    } catch (error) {
      if (process.env.CE_DEBUG_SEARCH === 'true') {
        console.error('[lexicalSearch] background refresh failed:', error);
      }
    }
  }

  private buildChunkSearchEngineFromModule(moduleExports: Record<string, unknown>): ChunkSearchEngine | null {
    const workspacePath = this.workspacePath;
    const indexStatePath = path.join(this.workspacePath, '.context-engine-index-state.json');
    const chunkIndexPath = path.join(this.workspacePath, '.context-engine-chunk-index.json');
    const moduleOptions = {
      workspacePath,
      indexStatePath,
      chunkIndexPath,
      onInvalidatedIndex: (details: ChunkIndexInvalidationNotice) => {
        this.handleIncompatibleChunkIndex(details);
      },
    };

    const factoryCandidates = [
      moduleExports.createWorkspaceChunkSearchIndex,
      moduleExports.createChunkSearchIndex,
      moduleExports.default,
    ];

    for (const candidate of factoryCandidates) {
      if (typeof candidate !== 'function') {
        continue;
      }

      try {
        const factory = candidate as (options: {
          workspacePath: string;
          indexStatePath: string;
          chunkIndexPath: string;
        }) => ChunkSearchEngine | null | undefined;
        const engine = factory(moduleOptions);
        if (engine && typeof engine.search === 'function') {
          return engine;
        }
      } catch {
        // Try the next factory candidate.
      }
    }

    const directSearch = moduleExports.search;
    if (typeof directSearch === 'function') {
      const search = directSearch as (
        query: string,
        topK: number,
        options?: ChunkSearchOptions
      ) => Promise<SearchResult[]>;
      return {
        search: (query: string, topK: number, options?: ChunkSearchOptions) =>
          search(
            query,
            topK,
            {
              ...moduleOptions,
              ...options,
            }
          ),
        clearCache: typeof moduleExports.clearCache === 'function'
          ? () => {
              void (moduleExports.clearCache as () => void)();
            }
          : undefined,
      };
    }

    return null;
  }

  private buildLexicalSqliteSearchEngineFromModule(moduleExports: Record<string, unknown>): LexicalSearchEngine | null {
    const workspacePath = this.workspacePath;
    const indexStatePath = path.join(this.workspacePath, '.context-engine-index-state.json');
    const sqliteIndexPath = path.join(this.workspacePath, '.context-engine-lexical-index.sqlite');
    const moduleOptions = { workspacePath, indexStatePath, sqliteIndexPath };

    const factoryCandidates = [
      moduleExports.createWorkspaceLexicalSearchIndex,
      moduleExports.createLexicalSearchIndex,
      moduleExports.default,
    ];

    for (const candidate of factoryCandidates) {
      if (typeof candidate !== 'function') {
        continue;
      }

      try {
        const factory = candidate as (options: {
          workspacePath: string;
          indexStatePath: string;
          sqliteIndexPath: string;
        }) => LexicalSearchEngine | null | undefined;
        const engine = factory(moduleOptions);
        if (engine && typeof engine.search === 'function') {
          return engine;
        }
      } catch {
        // Try the next factory candidate.
      }
    }

    const directSearch = moduleExports.search;
    if (typeof directSearch === 'function') {
      const search = directSearch as (
        query: string,
        topK: number,
        options?: LexicalSearchOptions
      ) => Promise<SearchResult[]>;
      return {
        search: (query: string, topK: number, options?: LexicalSearchOptions) =>
          search(
            query,
            topK,
            {
              ...moduleOptions,
              ...options,
            }
          ),
        refresh: typeof moduleExports.refresh === 'function'
          ? () => {
              const refresh = moduleExports.refresh as () => Promise<void> | void;
              return refresh();
            }
          : undefined,
        applyWorkspaceChanges: typeof moduleExports.applyWorkspaceChanges === 'function'
          ? (changes: WorkspaceFileChange[]) => {
              const applyWorkspaceChanges = moduleExports.applyWorkspaceChanges as (
                nextChanges: WorkspaceFileChange[]
              ) => Promise<void> | void;
              return applyWorkspaceChanges(changes);
            }
          : undefined,
        clearCache: typeof moduleExports.clearCache === 'function'
          ? () => {
              void (moduleExports.clearCache as () => void)();
            }
          : undefined,
      };
    }

    return null;
  }

  private getChunkSearchEngine(): ChunkSearchEngine | null {
    if (!this.isChunkAwareExactSearchEnabled()) {
      return null;
    }

    if (this.chunkSearchEngine) {
      return this.chunkSearchEngine;
    }

    if (this.chunkSearchEngineLoadAttempted) {
      return null;
    }

    this.chunkSearchEngineLoadAttempted = true;

    try {
      const moduleExports = nodeRequire('../internal/retrieval/chunkIndex.js') as Record<string, unknown>;
      const engine = this.buildChunkSearchEngineFromModule(moduleExports);
      if (engine) {
        this.chunkSearchEngine = engine;
        return engine;
      }
    } catch (error) {
      if (process.env.CE_DEBUG_SEARCH === 'true') {
        console.error('[chunkSearch] Exact-search helper unavailable, falling back to file scan:', error);
      }
    }

    return null;
  }

  private handleIncompatibleChunkIndex(details: ChunkIndexInvalidationNotice): void {
    this.handlerMemoRevision += 1;
    this.invalidatePersistentContextCacheArtifacts();

    const statePath = this.getReadableStateFilePath();
    if (fs.existsSync(statePath)) {
      this.writeIndexFingerprintFile(crypto.randomUUID());
    }

    if (this.chunkIndexCompatibilityWarned) {
      return;
    }
    this.chunkIndexCompatibilityWarned = true;
    console.warn(
      formatScopedLog(
        `[ContextServiceClient] Discarding incompatible chunk index (${details.reason}) at ${details.chunkIndexPath}; semantic fallback will continue until the chunk index is rebuilt.`
      )
    );
  }

  private invalidatePersistentContextCacheArtifacts(): void {
    this.persistentContextCache.clear();
    this.persistentContextCacheLoaded = false;

    if (this.persistentContextCacheWriteTimer) {
      clearTimeout(this.persistentContextCacheWriteTimer);
      this.persistentContextCacheWriteTimer = null;
    }

    const cachePaths = [
      this.getPreferredWorkspaceArtifactPath(CONTEXT_CACHE_FILE_NAME),
      this.getReadablePersistentContextCachePath(),
    ];
    for (const cachePath of new Set(cachePaths)) {
      if (!fs.existsSync(cachePath)) {
        continue;
      }
      try {
        fs.unlinkSync(cachePath);
      } catch {
        // Best-effort cache invalidation only.
      }
    }
  }

  private getLexicalSqliteSearchEngine(): LexicalSearchEngine | null {
    if (!this.isLexicalSqliteSearchEnabled()) {
      return null;
    }

    if (this.lexicalSqliteSearchEngine) {
      return this.lexicalSqliteSearchEngine;
    }

    if (this.lexicalSqliteSearchEngineLoadAttempted) {
      return null;
    }

    const workspaceKey = path.resolve(this.workspacePath);
    const sharedEngine = sharedLexicalSearchEngines.get(workspaceKey);
    if (sharedEngine) {
      this.lexicalSqliteSearchEngine = sharedEngine;
      return sharedEngine;
    }

    this.lexicalSqliteSearchEngineLoadAttempted = true;

    try {
      const modulePaths = [
        '../internal/retrieval/sqliteLexicalIndex.js',
        path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          '../../dist/internal/retrieval/sqliteLexicalIndex.js'
        ),
      ];
      let moduleExports: Record<string, unknown> | null = null;
      for (const modulePath of modulePaths) {
        try {
          moduleExports = nodeRequire(modulePath) as Record<string, unknown>;
          break;
        } catch {
          // Source-mode execution may not have a sibling .js helper; try dist.
        }
      }
      if (!moduleExports) {
        return null;
      }
      const engine = this.buildLexicalSqliteSearchEngineFromModule(moduleExports);
      if (engine) {
        this.lexicalSqliteSearchEngine = engine;
        sharedLexicalSearchEngines.set(workspaceKey, engine);
        return engine;
      }
    } catch (error) {
      if (process.env.CE_DEBUG_SEARCH === 'true') {
        console.error('[lexicalSearch] SQLite helper unavailable, falling back to chunk/file scan:', error);
      }
    }

    return null;
  }

  private isPersistentCacheEnabled(): boolean {
    if (process.env.JEST_WORKER_ID) return false;
    const raw = process.env.CE_PERSIST_SEARCH_CACHE;
    if (!raw) return true;
    const normalized = raw.toLowerCase();
    return !(normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off');
  }

  private getReadablePersistentCachePath(): string {
    return this.resolveWorkspaceArtifactPath(SEARCH_CACHE_FILE_NAME, LEGACY_SEARCH_CACHE_FILE_NAME);
  }

  private loadPersistentCacheIfNeeded(): void {
    if (!this.isPersistentCacheEnabled()) return;
    if (this.persistentCacheLoaded) return;
    this.persistentCacheLoaded = true;

    const cachePath = this.getReadablePersistentCachePath();
    if (!fs.existsSync(cachePath)) return;

    try {
      const raw = fs.readFileSync(cachePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistentCacheFile>;
      if (!parsed || typeof parsed !== 'object') return;
      // Files written under a prior key-shape (e.g. missing maxOutputLength from the
      // cache identity) are intentionally quarantined here rather than migrated, per
      // C3's rollback policy: never reuse the collision-prone namespace.
      if (parsed.version !== PERSISTENT_SEARCH_CACHE_FILE_VERSION) return;
      if (!parsed.entries || typeof parsed.entries !== 'object') return;

      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!entry || typeof entry !== 'object') continue;
        const ts = (entry as any).timestamp;
        const data = (entry as any).data;
        if (typeof ts !== 'number' || !Array.isArray(data)) continue;
        if (now - ts > PERSISTENT_CACHE_TTL_MS) continue;
        this.persistentSearchCache.set(key, { timestamp: ts, data });
      }
    } catch {
      // Ignore corrupt cache files.
    }
  }

  private schedulePersistentCacheWrite(): void {
    if (!this.isPersistentCacheEnabled()) return;
    if (this.persistentCacheWriteTimer) return;

    this.persistentCacheWriteTimer = setTimeout(() => {
      this.persistentCacheWriteTimer = null;
      void this.writePersistentCacheToDisk();
    }, 250);
  }

  private async writePersistentCacheToDisk(): Promise<void> {
    try {
      const cachePath = this.getPreferredWorkspaceArtifactPath(SEARCH_CACHE_FILE_NAME);
      const tmpPath = `${cachePath}.tmp`;

      const entries: Record<string, CacheEntry<SearchResult[]>> = {};
      for (const [key, value] of this.persistentSearchCache.entries()) {
        entries[key] = value;
      }

      const payload: PersistentCacheFile = { version: PERSISTENT_SEARCH_CACHE_FILE_VERSION, entries };
      await fs.promises.writeFile(tmpPath, JSON.stringify(payload), 'utf-8');
      await fs.promises.rename(tmpPath, cachePath);
    } catch {
      // Best-effort cache; ignore failures.
    }
  }

  private writeIndexFingerprintFile(fingerprint: string, stagingPath?: string): void {
    const fingerprintPath = this.getPreferredWorkspaceArtifactPath(INDEX_FINGERPRINT_FILE_NAME);
    try {
      const tmpPath = `${fingerprintPath}.tmp`;
      const payload: IndexFingerprintFile = {
        version: 1,
        fingerprint,
        updatedAt: new Date().toISOString(),
      };
      if (stagingPath) {
        publishIndexFile(fingerprintPath, JSON.stringify(payload), undefined, stagingPath);
      } else {
        fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf-8');
        fs.renameSync(tmpPath, fingerprintPath);
      }
    } catch (error) {
      if (stagingPath) throw error;
      // Best-effort outside a generation's publication transaction.
    }
  }

  private getIndexFingerprint(): string {
    try {
      const statePath = this.getReadableStateFilePath();
      if (!fs.existsSync(statePath)) return 'no-state';

      const fingerprintPath = this.resolveWorkspaceArtifactPath(
        INDEX_FINGERPRINT_FILE_NAME,
        LEGACY_INDEX_FINGERPRINT_FILE_NAME
      );
      if (fs.existsSync(fingerprintPath)) {
        try {
          const raw = fs.readFileSync(fingerprintPath, 'utf-8');
          const parsed = JSON.parse(raw) as Partial<IndexFingerprintFile>;
          const fp = (parsed as any)?.fingerprint;
          if (parsed?.version === 1 && typeof fp === 'string' && fp.length > 0) {
            return `fingerprint:${fp}`;
          }
        } catch {
          // Ignore parse errors; we'll recreate below.
        }
      }

      // Fingerprint file missing/corrupt: create one. This stays stable across restarts
      // even if the SDK touches the state file timestamps.
      const fingerprint = crypto.randomUUID();
      this.writeIndexFingerprintFile(fingerprint);
      return `fingerprint:${fingerprint}`;
    } catch {
      return 'unknown';
    }
  }

  /** Handler memo entries are valid only for a verified saved corpus.
   * The caller owns the pre-lookup status scan; no second filesystem walk.
   */
  getHandlerMemoGeneration(): string | null {
    const { currentGenerationFingerprint: current, indexedGenerationFingerprint: indexed } = this.indexStatus;
    if (!this.canUseSavedRetrievalIndexes() || !featureEnabled('index_state_store') || !current || current !== indexed ||
        this.indexStatus.status !== 'idle' || this.indexStatus.freshnessCheckIncomplete || this.indexStatus.isStale) {
      return null;
    }
    return JSON.stringify([protectedPathFingerprint(), this.retrievalProviderId, current, this.semanticSearchCacheGeneration,
      this.commitCacheEnabled ? this.currentCommitHash : null, this.handlerMemoRevision, this.definitionEvidence, "connected-evidence-v2",
      envBool('CE_RETRIEVAL_CONNECTED_EVIDENCE_V2',false),envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false)]);
  }

  // Reuse the snapshot already checked by MCP. A handler memo outlives the
  // service's own caches, so never serve a decision passage across an edit.
  // Undefined leaves unrelated requests alone; null skips an unsafe memo.
  getQuestionMemoScope(query: string): string | null | undefined {
    if (!this.freshnessQuestions || !parseFreshnessQuestion(query)) return;
    const { currentGenerationFingerprint: current, indexedGenerationFingerprint: indexed } = this.indexStatus;
    return current && current === indexed && !this.indexStatus.isStale && this.indexStatus.status === 'idle'
      ? `${current}:${this.keywordFallbackSearchCacheGeneration}:${protectedPathFingerprint()}` : null;
  }

  // The index marker rotates on publication, not on edits. Only reuse disk
  // answers for a verified local generation; a dirty, incomplete or not-yet-
  // observed workspace must not replay (or populate) the last good namespace.
  private getResultCacheFingerprint(query?: string): string | null {
    if (!this.canUseSavedRetrievalIndexes()) return null;
    const checked = this.isLocalNativeRetrievalProvider() && featureEnabled('index_state_store');
    const { currentGenerationFingerprint: current, indexedGenerationFingerprint: indexed } = this.indexStatus;
    if (checked && (!current || current !== indexed || this.indexStatus.status !== 'idle')) return null;
    const marker = this.getIndexFingerprint();
    if (marker === 'no-state' || marker === 'unknown') return null;
    let key = (checked ? `${marker}:corpus=${current}` : marker) + ':privacy=' + protectedPathFingerprint()
      + ':source-snippets-v5:definitions-v6=' + this.definitionEvidence
      + ':connected-v2=' + envBool('CE_RETRIEVAL_CONNECTED_EVIDENCE_V2',false)
      + ':verified-passages-v1=' + envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false);
    // Both parsers can accept the same question. Their selection also depends
    // on the requested limit, so namespace the evidence mode independently.
    if (this.questionEvidence && query && parseQuestionEvidence(query)) key += ':question-evidence-v2';
    if (this.freshnessQuestions && query && parseFreshnessQuestion(query)) {
      return key + (this.isOfflineMode() ? ':freshness-questions-v1' : ':freshness-questions-online-v1');
    }
    if (this.questionActions) return key + ':question-passages-actions-v1';
    return this.questionPassages ? key + ':question-passages-v1' : key;
  }

  private getPersistentSearch(cacheKey: string): SearchResult[] | null {
    if (!this.isPersistentCacheEnabled()) return null;
    this.loadPersistentCacheIfNeeded();
    const entry = this.persistentSearchCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > PERSISTENT_CACHE_TTL_MS) {
      this.persistentSearchCache.delete(cacheKey);
      return null;
    }
    // Touch for LRU behavior.
    this.persistentSearchCache.delete(cacheKey);
    this.persistentSearchCache.set(cacheKey, entry);
    return entry.data;
  }

  private setPersistentSearch(cacheKey: string, results: SearchResult[]): void {
    if (!this.isPersistentCacheEnabled()) return;
    this.loadPersistentCacheIfNeeded();
    // Cap persistent cache size to avoid unbounded growth.
    if (this.persistentSearchCache.size >= PERSISTENT_SEARCH_CACHE_MAX_ENTRIES) {
      const oldestKey = this.persistentSearchCache.keys().next().value;
      if (oldestKey) {
        this.persistentSearchCache.delete(oldestKey);
      }
    }
    this.persistentSearchCache.set(cacheKey, { data: results, timestamp: Date.now() });
    this.schedulePersistentCacheWrite();
  }

  // ==========================================================================
  // Persistent Context Bundle Cache (Phase 1A)
  // ==========================================================================

  private isPersistentContextCacheEnabled(): boolean {
    if (process.env.JEST_WORKER_ID) return false;
    const raw = process.env.CE_PERSIST_CONTEXT_CACHE;
    if (!raw) return true;
    const normalized = raw.toLowerCase();
    return !(normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off');
  }

  private getReadablePersistentContextCachePath(): string {
    return this.resolveWorkspaceArtifactPath(CONTEXT_CACHE_FILE_NAME, LEGACY_CONTEXT_CACHE_FILE_NAME);
  }

  private loadPersistentContextCacheIfNeeded(): void {
    if (!this.isPersistentContextCacheEnabled()) return;
    if (this.persistentContextCacheLoaded) return;
    this.persistentContextCacheLoaded = true;

    const cachePath = this.getReadablePersistentContextCachePath();
    if (!fs.existsSync(cachePath)) return;

    try {
      const raw = fs.readFileSync(cachePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistentContextCacheFile>;
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.version !== 1) return;
      if (!parsed.entries || typeof parsed.entries !== 'object') return;

      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!entry || typeof entry !== 'object') continue;
        const ts = (entry as any).timestamp;
        const data = (entry as any).data;
        if (typeof ts !== 'number' || !data || typeof data !== 'object') continue;
        if (now - ts > PERSISTENT_CACHE_TTL_MS) continue;
        this.persistentContextCache.set(key, { timestamp: ts, data: data as ContextBundle });
      }
    } catch {
      // Ignore corrupt cache files.
    }
  }

  private schedulePersistentContextCacheWrite(): void {
    if (!this.isPersistentContextCacheEnabled()) return;
    if (this.persistentContextCacheWriteTimer) return;

    this.persistentContextCacheWriteTimer = setTimeout(() => {
      this.persistentContextCacheWriteTimer = null;
      void this.writePersistentContextCacheToDisk();
    }, 250);
  }

  private async writePersistentContextCacheToDisk(): Promise<void> {
    try {
      const cachePath = this.getPreferredWorkspaceArtifactPath(CONTEXT_CACHE_FILE_NAME);
      const tmpPath = `${cachePath}.tmp`;

      const entries: Record<string, CacheEntry<ContextBundle>> = {};
      for (const [key, value] of this.persistentContextCache.entries()) {
        entries[key] = value;
      }

      const payload: PersistentContextCacheFile = { version: 1, entries };
      await fs.promises.writeFile(tmpPath, JSON.stringify(payload), 'utf-8');
      await fs.promises.rename(tmpPath, cachePath);
    } catch {
      // Best-effort cache; ignore failures.
    }
  }

  private getPersistentContextBundle(cacheKey: string): ContextBundle | null {
    if (!this.isPersistentContextCacheEnabled()) return null;
    this.loadPersistentContextCacheIfNeeded();
    const entry = this.persistentContextCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > PERSISTENT_CACHE_TTL_MS) {
      this.persistentContextCache.delete(cacheKey);
      return null;
    }
    // Touch for LRU behavior.
    this.persistentContextCache.delete(cacheKey);
    this.persistentContextCache.set(cacheKey, entry);
    return entry.data;
  }

  private setPersistentContextBundle(cacheKey: string, bundle: ContextBundle): void {
    if (!this.isPersistentContextCacheEnabled()) return;
    this.loadPersistentContextCacheIfNeeded();

    if (this.persistentContextCache.size >= PERSISTENT_CONTEXT_CACHE_MAX_ENTRIES) {
      const oldestKey = this.persistentContextCache.keys().next().value;
      if (oldestKey) {
        this.persistentContextCache.delete(oldestKey);
      }
    }
    this.persistentContextCache.set(cacheKey, { data: bundle, timestamp: Date.now() });
    this.schedulePersistentContextCacheWrite();
  }

  // ==========================================================================
  // Reactive Commit Cache Methods (Phase 1)
  // ==========================================================================

  /**
   * Enable commit-based cache keying for reactive mode.
   * When enabled, cache keys are prefixed with the commit hash for consistency.
   * 
   * @param commitHash Git commit hash to use as cache key prefix
   */
  enableCommitCache(commitHash: string): void {
    if (process.env.REACTIVE_COMMIT_CACHE !== 'true') {
      console.error('[ContextServiceClient] Commit cache feature flag not enabled (set REACTIVE_COMMIT_CACHE=true)');
      return;
    }
    resetWatchedScope(this);
    this.handlerMemoRevision += 1;
    this.commitCacheEnabled = true;
    this.currentCommitHash = commitHash;
    console.error(`[ContextServiceClient] Commit cache enabled for ${commitHash.substring(0, 12)}`);
  }

  /**
   * Disable commit-based cache keying and clear the current commit hash.
   */
  disableCommitCache(): void {
    if (this.commitCacheEnabled) {
      console.error('[ContextServiceClient] Commit cache disabled');
    }
    resetWatchedScope(this);
    this.handlerMemoRevision += 1;
    this.commitCacheEnabled = false;
    this.currentCommitHash = null;
  }

  /**
   * Build the complete, versioned semantic-search cache key (see
   * {@link SemanticSearchCacheIdentity}). Used for the memory cache, the
   * persistent on-disk cache, and in-flight request de-duplication so all
   * three layers agree on request identity.
   *
   * Every result-affecting option accepted by `semanticSearch()` MUST be
   * threaded through here -- omitting one (as `maxOutputLength` previously
   * was) lets requests with different result contracts collide on the same
   * cache entry.
   *
   * @param query Search query
   * @param topK Number of results
   * @param providerId Active retrieval provider (defaults to the client's current provider)
   * @param scope Path include/exclude scope
   * @param maxOutputLength Result truncation / output-length limit
   * @returns Cache key string
   */
  private getCommitAwareCacheKey(
    query: string,
    topK: number,
    providerId?: RetrievalProviderId,
    scope?: PathScopeOptions,
    maxOutputLength?: number
  ): string {
    const retrievalProvider = providerId ?? this.getActiveRetrievalProviderId();
    const key=serializeSemanticSearchCacheIdentity({
      keyVersion: SEMANTIC_SEARCH_CACHE_KEY_VERSION,
      retrievalProvider,
      query,
      topK,
      scopeFragment: this.getPathScopeCacheFragment(scope),
      maxOutputLength: maxOutputLength ?? 'default',
      exactPathHints: exactPathHintRescueEnabled(),
      commitPrefix: (this.commitCacheEnabled && this.currentCommitHash)
        ? this.currentCommitHash.substring(0, 12)
        : undefined,
    });
    return envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false)?key+':verified-passages-v1':key;
  }

  private getKeywordFallbackSearchCacheKey(query: string, topK: number, scope?: PathScopeOptions): string {
    const baseKey = `keyword:${query}:${topK}:${this.getPathScopeCacheFragment(scope)}:exactPathHints=${exactPathHintRescueEnabled()}:verifiedPassages=${envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false)}`;
    if (this.commitCacheEnabled && this.currentCommitHash) {
      return reactiveCommitNamespace(this.currentCommitHash) + baseKey;
    }
    return baseKey;
  }

  private getCachedKeywordFallbackSearch(cacheKey: string): SearchResult[] | null {
    const entry = this.keywordFallbackSearchCache.get(cacheKey);
    if (entry && Date.now() - entry.timestamp < CACHE_TTL_MS) {
      return entry.data;
    }
    if (entry) {
      this.keywordFallbackSearchCache.delete(cacheKey);
    }
    return null;
  }

  private setCachedKeywordFallbackSearch(cacheKey: string, results: SearchResult[]): void {
    if (this.keywordFallbackSearchCache.size >= this.maxCacheSize) {
      const oldestKey = this.keywordFallbackSearchCache.keys().next().value;
      if (oldestKey) {
        this.keywordFallbackSearchCache.delete(oldestKey);
      }
    }
    this.keywordFallbackSearchCache.set(cacheKey, {
      data: results,
      timestamp: Date.now(),
    });
  }

  /**
   * Prefetch context for files in background (non-blocking).
   * Useful for warming the cache before a review starts.
   * 
   * @param filePaths Array of file paths to prefetch
   * @param commitHash Optional commit hash for cache keying
   */
  async prefetchFilesContext(filePaths: string[], commitHash?: string): Promise<void> {
    if (commitHash) {
      this.enableCommitCache(commitHash);
    }

    // Use setImmediate to avoid blocking the event loop
    setImmediate(async () => {
      console.error(`[prefetch] Starting prefetch for ${filePaths.length} files`);
      const startTime = Date.now();
      let successCount = 0;

      for (const filePath of filePaths) {
        try {
          await this.semanticSearch(`file:${filePath}`, 5);
          successCount++;
        } catch (e) {
          console.error(`[prefetch] Failed for ${filePath}:`, e);
        }
      }

      const elapsed = Date.now() - startTime;
      console.error(`[prefetch] Completed: ${successCount}/${filePaths.length} files in ${elapsed}ms`);
    });
  }

  /**
   * Invalidate cache entries for a specific commit or all entries.
   * 
   * @param commitHash Optional commit hash to invalidate (all if not provided)
   */
  invalidateCommitCache(commitHash?: string): void {
    if (!commitHash) {
      this.clearCache();
      console.error('[ContextServiceClient] Cleared entire cache');
      return;
    }

    const prefix = commitHash.substring(0, 12);
    const commitKey = reactiveCommitNamespace(prefix);
    // Commit keys are a namespace, not a substring of a query. Persistent
    // keys place the namespace first so an unrelated user's query containing
    // a commit prefix can never be removed. Old reactive disk keys go cold.
    const drop = <T>(map: Map<string, T>, match: (key: string) => boolean) => {
      let count = 0;
      for (const key of map.keys()) if (match(key) && map.delete(key)) count++;
      return count;
    };
    const matches = (key: string) => key.startsWith(commitKey);
    const matchesKeyword = (key: string) => {
      if (!key.startsWith('["')) return matches(key);
      // A freshness-question cache key wraps the commit-aware base key.
      try {
        const base: unknown = JSON.parse(key)[0];
        return typeof base === 'string' && matches(base);
      } catch { return false; }
    };
    if (this.commitCacheEnabled && this.currentCommitHash?.substring(0, 12) === prefix) {
      this.handlerMemoRevision++;
    }
    let invalidated = drop(this.searchCache, matches) + drop(this.keywordFallbackSearchCache, matchesKeyword);
    drop(this.semanticSearchInFlight, key => matches(key) || key.startsWith('bypass:' + commitKey));
    drop(this.keywordFallbackSearchInFlight, matchesKeyword);
    // Load before pruning so this also works before the first disk-cache hit.
    // Persistence retains its ordinary best-effort, debounced write contract.
    this.loadPersistentCacheIfNeeded();
    this.loadPersistentContextCacheIfNeeded();
    const search = drop(this.persistentSearchCache, matches);
    const context = drop(this.persistentContextCache, matches);
    if (search) this.schedulePersistentCacheWrite();
    if (context) this.schedulePersistentContextCacheWrite();
    invalidated += search + context;

    console.error(`[ContextServiceClient] Invalidated ${invalidated} cache entries for commit ${prefix}`);
  }

  /**
   * Get cache statistics for telemetry and monitoring.
   * 
   * @returns Cache statistics object
   */
  getCacheStats(): { size: number; hitRate: number; commitKeyed: boolean; currentCommit: string | null; hits: number; misses: number } {
    const total = this.cacheHits + this.cacheMisses;
    return {
      size: this.searchCache.size,
      hitRate: total > 0 ? this.cacheHits / total : 0,
      commitKeyed: this.commitCacheEnabled,
      currentCommit: this.currentCommitHash,
      hits: this.cacheHits,
      misses: this.cacheMisses,
    };
  }

  private isLocalNativeRetrievalProvider(): boolean {
    return this.retrievalProviderId === 'local_native' || this.retrievalProviderId === 'local_native_v2';
  }

  private normalizeWorkspaceChangePath(rawPath: string): string | null {
    const relativePath = path.isAbsolute(rawPath)
      ? path.relative(this.workspacePath, rawPath)
      : rawPath;
    const normalized = indexPathKey(relativePath).trim();
    if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized) || isApprovedMemoryStatePath(normalized)) {
      return null;
    }
    return normalized;
  }

  private writeLocalNativeStateMarker(indexedAtIso: string, beforePublish?: () => void, fileCount?: number, stagingPath?: string): void {
    const stateFilePath = this.getStateFilePath();
    const payload = {
      version: 1,
      provider: this.retrievalProviderId,
      indexedAt: indexedAtIso,
      ...(fileCount !== undefined ? { fileCount } : {}),
    };
    try {
      publishIndexFile(stateFilePath, JSON.stringify(payload), beforePublish, stagingPath);
    } catch (error) {
      if (beforePublish || stagingPath) throw error;
      // Auxiliary marker only when a committed state store exists.
    }
  }

  private recordCommittedIndexFailure(
    step: string, indexedAtIso: string, fileCount: number, fileCountKnown: boolean
  ): string {
    const message = 'Replacement index was published, but ' + step +
      ' failed. ' + (step.includes('claim cleanup')
        ? 'Check file access and restart the writer before retrying indexing.'
        : 'Retry indexing to repair the incomplete finalization.');
    // Do not reuse previous-generation results after a failed ancillary step.
    // Mark committed count/time explicitly so a catch cannot restore prior status.
    this.updateIndexStatus({ status: 'error', lastError: message, lastIndexed: indexedAtIso, fileCount, fileCountKnown });
    this.clearGraphStoreCache();
    this.clearCache();
    return message;
  }

  private async indexWorkspaceLocalNativeFallback(
    refreshRules = false, options?: WorkspaceIndexOptions
  ): Promise<IndexResult> {
    const startTime = Date.now();
    const rootManager = this.rootsManager;
    const allowedRoots = rootManager?.getAllowedRoots();
    const sourceScope = this.captureSourceReadScope();
    const checkCancelled = () => {
      throwIfAborted(options?.signal);
      if (sourceScope.privacy !== protectedPathFingerprint()) throw new Error('Protected paths changed during indexing. Previous index preserved.');
      if (rootManager !== this.rootsManager || allowedRoots !== rootManager?.getAllowedRoots() ||
          rootManager?.isRefreshPending?.()) throw new Error(ROOTS_INTERRUPTED_INDEX);
      if (options?.isCancelled?.()) {
        const error = new Error('Workspace indexing was cancelled.');
        error.name = 'AbortError';
        throw error;
      }
    };
    checkCancelled();
    const policy = watchedPolicy(this);
    const scope = watchedScope(this);
    const rules = refreshRules ? policy?.readRules() : policy?.rules;
    // Stage a single immutable rule set; an interrupted walk must not
    // partially replace the accepted scope or mix old and new rules.
    const localPatterns = (this.pollLocalIgnorePatterns() || (!rules && !this.canAccessWorkspaceGit()))
      ? this.readIgnorePatterns(true) : undefined;
    const roots = localPatterns ? this.rootsManager?.getAllowedRoots() : undefined;
    if (!rules && !localPatterns) this.loadIgnorePatterns();
    const store = this.getIndexStateStore();
    const expectedRevision = store ? store.revision() : readIndexFileRevision(this.getReadableStateFilePath());
    const prior = store ? this.indexStateForActiveProvider(store.loadWithMetadata()) : null;
    const filePaths = await this.discoverWorkspaceFiles(rules, true, localPatterns);
    checkCancelled();
    const indexedAtIso = new Date().toISOString();
    if (!rules && filePaths.length === 0) {
      // An empty/unconfigured discovery is not a replacement for the last index.
      return {
        indexed: 0,
        skipped: 0,
        errors: ['No indexable files found'],
        duration: Date.now() - startTime,
      };
    }

    const nextFiles: Record<string, { hash: string; indexed_at: string }> = {};
    let indexed = 0;
    let skipped = 0;
    let unchangedSkipped = 0;
    const skipReasons: Partial<Record<IndexSkipReason, number>> = {};
    const fileOutcomes: Partial<Record<IndexFileOutcome, number>> = {};
    const skipUnchanged = !options?.force && Boolean(store) && (refreshRules || featureEnabled('skip_unchanged_indexing'));

    for (const discoveredPath of filePaths) {
      const relativePath = indexPathKey(discoveredPath);
      checkCancelled();
      const readResult = await this.readFileContentsAsync(relativePath, options?.signal, sourceScope);
      checkCancelled();
      if (readResult.content === null) {
        if (readResult.outcome === 'read_error') {
          throw new Error('Workspace rebuild could not read every eligible file. The previous index was preserved.');
        }
        skipped += 1;
        skipReasons[readResult.skipReason] = (skipReasons[readResult.skipReason] ?? 0) + 1;
        fileOutcomes[readResult.outcome] = (fileOutcomes[readResult.outcome] ?? 0) + 1;
        continue;
      }
      const contents = readResult.content;
      fileOutcomes[readResult.outcome] = (fileOutcomes[readResult.outcome] ?? 0) + 1;

      const nextHash = this.hashContent(contents);
      if (skipUnchanged) {
        const previous = prior?.files[relativePath];
        if (previous?.hash === nextHash) {
          unchangedSkipped += 1;
          skipReasons.unchanged = (skipReasons.unchanged ?? 0) + 1;
          fileOutcomes.unchanged = (fileOutcomes.unchanged ?? 0) + 1;
          nextFiles[relativePath] = previous;
          continue;
        }
      }

      indexed += 1;
      if (store) {
        nextFiles[relativePath] = {
          hash: nextHash,
          indexed_at: indexedAtIso,
        };
      }
    }

    checkCancelled();
    this.assertSourceReadScope(sourceScope);
    if (policy && (scope !== watchedScope(this) || policy.readRules().ruleFingerprint !== rules?.ruleFingerprint)) {
      throw new Error('Watcher scope or rule files changed during discovery');
    }
    let committed = false;
    let step = 'primary publication';
    let finalizationError: string | undefined;
    try {
      await withIndexLifecyclePublication(this.workspacePath, async (publicationLease) => {
        if (store) {
          store.save({
            version: typeof prior?.version === 'number' ? prior.version + 1 : 2,
            provider_id: this.retrievalProviderId,
            updated_at: indexedAtIso,
            feature_flags_snapshot: this.getCurrentIndexStateFeatureFlagsSnapshot(),
            generation_fingerprint: computeIndexGenerationFingerprint(nextFiles),
            files: nextFiles,
          }, { throwOnError: true, publicationLease, expectedRevision, beforePublish: () => {
            if (localPatterns) {
              if (roots !== this.rootsManager?.getAllowedRoots()) throw new Error('Workspace roots changed during discovery.');
              this.checkLocalIgnorePatterns(localPatterns);
            }
            checkCancelled();
            this.assertSourceReadScope(sourceScope);
          } });
        } else {
          // Without a JSON state store, the marker is the primary artifact.
          this.writeLocalNativeStateMarker(indexedAtIso, () => {
            if (readIndexFileRevision(this.getReadableStateFilePath()) !== expectedRevision) {
              throw new Error('Index changed during the rebuild. The replacement was not published.');
            }
            checkCancelled();
            this.assertSourceReadScope(sourceScope);
          }, filePaths.length - skipped, publicationLease.stagingPath);
        }
        // No await between the last validation, atomic state replace and the
        // in-process revision swap. Search continues on the prior rules until here.
        committed = true;
        step = 'in-process policy update';
        if (policy && rules) policy.publish(rules);
        if (localPatterns) this.acceptIgnorePatterns(localPatterns);

        await finalizeLocalNativeIndexLifecycle({
          indexedAtIso,
          fileCount: store ? Object.keys(nextFiles).length : filePaths.length - skipped,
          status: 'idle',
          lastError: undefined,
          writeStateMarker: (nextIndexedAtIso) => { step = 'state marker refresh'; if (store) this.writeLocalNativeStateMarker(nextIndexedAtIso, undefined, Object.keys(nextFiles).length, publicationLease.stagingPath); },
          writeFingerprint: () => { step = 'cache fingerprint refresh'; this.writeIndexFingerprintFile(crypto.randomUUID(), publicationLease.stagingPath); },
          updateIndexStatus: (partial) => { step = 'status refresh'; this.updateIndexStatus({ ...partial, fileCountKnown: true }); },
          clearCache: () => { step = 'cache reset'; this.clearCache(); },
          refreshGraphStore: (graphOptions) => { step = 'graph refresh'; return this.refreshGraphStore(graphOptions, true); },
          graphIndexedFiles: store ? nextFiles : undefined,
        });
      });
    } catch (error) {
      if (!committed) throw error;
      finalizationError = this.recordCommittedIndexFailure(
        error instanceof IndexPublicationReleaseError
          ? (error.priorStepFailed ? step + ' and publication claim cleanup' : 'publication claim cleanup') : step,
        indexedAtIso, store ? Object.keys(nextFiles).length : filePaths.length - skipped, true
      );
    }

    const skipReasonTotal = Object.values(skipReasons).reduce((sum, count) => sum + (count ?? 0), 0);
    const fileOutcomeTotal = Object.values(fileOutcomes).reduce((sum, count) => sum + (count ?? 0), 0);

    return {
      indexed,
      skipped: skipped + unchangedSkipped,
      errors: finalizationError ? [finalizationError] : [],
      publication: 'committed',
      duration: Date.now() - startTime,
      totalIndexable: filePaths.length - skipped,
      unchangedSkipped,
      skipReasons: Object.keys(skipReasons).length > 0 ? skipReasons : undefined,
      skipReasonTotal: skipReasonTotal > 0 ? skipReasonTotal : undefined,
      fileOutcomes: Object.keys(fileOutcomes).length > 0 ? fileOutcomes : undefined,
      fileOutcomeTotal: fileOutcomeTotal > 0 ? fileOutcomeTotal : undefined,
    };
  }

  private async indexFilesLocalNativeFallback(
    filePaths: string[], deletedPaths: string[] = []
  ): Promise<IndexResult> {
    const startTime = Date.now();
    const rootManager = this.rootsManager;
    const allowedRoots = rootManager?.getAllowedRoots();
    if (rootManager?.isRefreshPending?.()) throw new Error('Workspace roots refresh is pending; previous index preserved.');
    const sourceScope = this.captureSourceReadScope();
    const policy = watchedPolicy(this);
    const rules = policy?.rules;
    const scope = watchedScope(this);
    const localPatterns = !rules && !this.canAccessWorkspaceGit() ? this.readIgnorePatterns(true) : undefined;
    if (!rules && !localPatterns && filePaths.length) this.loadIgnorePatterns();
    const checkScope = () => {
      this.assertSourceReadScope(sourceScope);
      if (scope !== watchedScope(this) || rootManager !== this.rootsManager ||
          allowedRoots !== rootManager?.getAllowedRoots() || rootManager?.isRefreshPending?.()) {
        throw new Error('Workspace roots or watcher scope changed during update');
      }
      if (localPatterns) this.checkLocalIgnorePatterns(localPatterns);
    };
    const uniquePaths = new Set(filePaths.map(rawPath => indexPathKey(
      path.isAbsolute(rawPath) ? path.relative(this.workspacePath, rawPath) : rawPath
    )));
    const normalizedPaths: string[] = [];
    let skipped = 0;
    const skipReasons: Partial<Record<IndexSkipReason, number>> = {};
    const fileOutcomes: Partial<Record<IndexFileOutcome, number>> = {};

    for (const relativePath of uniquePaths) {
      if (!relativePath || relativePath.startsWith('..')) {
        skipped += 1;
        skipReasons.invalid_path = (skipReasons.invalid_path ?? 0) + 1;
        fileOutcomes.invalid_path = (fileOutcomes.invalid_path ?? 0) + 1;
        continue;
      }
      const ignored = !this.isDiscoveryRootAllowed(path.dirname(path.join(this.workspacePath, relativePath)), rules, localPatterns) ||
        (rules ? !(await checkPathEligibility(this.workspacePath, relativePath, rules)).eligible
          : this.shouldIgnorePath(relativePath, false, undefined, localPatterns));
      if (ignored || !this.shouldIndexFile(relativePath)) {
        skipped += 1;
        skipReasons.ignored_or_unsupported = (skipReasons.ignored_or_unsupported ?? 0) + 1;
        fileOutcomes.ignored_or_unsupported = (fileOutcomes.ignored_or_unsupported ?? 0) + 1;
        continue;
      }
      normalizedPaths.push(relativePath);
    }

    if (normalizedPaths.length === 0 && deletedPaths.length === 0) {
      this.updateIndexStatus({
        status: 'error',
        lastError: 'No indexable file changes provided',
      });
      this.clearCache();
      return {
        indexed: 0,
        skipped,
        errors: ['No indexable file changes provided'],
        duration: Date.now() - startTime,
      };
    }

    const indexedAtIso = new Date().toISOString();
    const store = this.getIndexStateStore();
    const expectedMarkerRevision = store ? undefined : readIndexFileRevision(this.getReadableStateFilePath());
    const snapshot = store?.loadWithMetadata({ forUpdate: true });
    const prior = snapshot ? this.indexStateForActiveProvider(snapshot) : null;
    const nextFiles: Record<string, { hash: string; indexed_at: string }> = prior ? { ...prior.files } : {};
    // The watcher has already normalized and coalesced these paths. Stage
    // deletions in the same snapshot as edits, never as an earlier commit.
    let removed = 0;
    for (const filePath of deletedPaths) {
      if (Object.prototype.hasOwnProperty.call(nextFiles, filePath)) {
        delete nextFiles[filePath];
        removed += 1;
      }
    }
    if (!normalizedPaths.length && !removed) {
      // No persisted match (including marker-only mode). Disk-backed search
      // still needs to forget the deleted path.
      this.clearCache();
      if (policy && rules) policy.publish(rules);
      return { indexed: 0, skipped, errors: [], duration: Date.now() - startTime };
    }
    let indexed = 0;
    // Optional no-op optimization for a previously verified local text corpus.
    // Never infer equivalence from size/mtime, normalized EOLs, metadata
    // summaries, a cold/partial state, or a restricted/watched scope.
    const accessCurrent = this.captureLookupAccessScope();
    const shouldCheckNoop = envBool('CE_SKIP_UNCHANGED_INCREMENTAL_BATCH', false) &&
      !featureEnabled('rollout_kill_switch') && featureEnabled('skip_unchanged_indexing') &&
      !featureEnabled('hash_normalize_eol') && this.pollLocalIgnorePatterns() &&
      !!store && !!snapshot?.revision && !!prior?.generation_fingerprint &&
      prior.feature_flags_snapshot === this.getCurrentIndexStateFeatureFlagsSnapshot() &&
      this.indexStatus.status === 'idle' && !this.indexStatus.isStale &&
      !this.indexStatus.freshnessCheckIncomplete &&
      this.indexStatus.currentGenerationFingerprint === prior.generation_fingerprint &&
      this.indexStatus.indexedGenerationFingerprint === prior.generation_fingerprint &&
      !rootManager?.isEnforcementActive() && !policy &&
      deletedPaths.length === 0 && skipped === 0 && normalizedPaths.length > 0 &&
      normalizedPaths.length <= 128;
    // No-op proof is deliberately stricter than an ordinary incremental
    // read: full discovery skips links, so neither a link nor a replaced
    // inode may qualify for retaining an earlier published generation.
    const sourceIdentity = (relativePath: string): string => {
      const segments = path.relative(this.workspacePath, path.resolve(this.workspacePath, relativePath)).split(path.sep);
      let current = this.workspacePath;
      const identities: string[] = [];
      const capture = (isFile: boolean) => {
        const stat = fs.lstatSync(current, { bigint: true });
        if (stat.isSymbolicLink() || (isFile ? !stat.isFile() : !stat.isDirectory()) || stat.ino === 0n) {
          throw new Error('Incremental no-op proof requires unchanged regular paths; retry a normal index.');
        }
        identities.push([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'));
      };
      capture(false);
      for (const [i, segment] of segments.entries()) {
        if (!segment || segment === '..') throw new Error('Invalid incremental no-op path.');
        current = path.join(current, segment);
        capture(i === segments.length - 1);
      }
      return identities.join('|');
    };
    const observedIdentities = new Map<string, string>();
    let identicalTextFiles = 0;

    for (const relativePath of normalizedPaths) {
      if (localPatterns) checkScope();
      if (shouldCheckNoop) observedIdentities.set(relativePath, sourceIdentity(relativePath));
      const readResult = await this.readFileContentsAsync(relativePath, undefined, sourceScope);
      if (shouldCheckNoop && observedIdentities.get(relativePath) !== sourceIdentity(relativePath)) {
        throw new Error('Source identity changed during the incremental check. Retry indexing.');
      }
      if (readResult.content === null) {
        // Only unlink events prove deletion. A transient read error must not
        // turn an incomplete batch into the next published snapshot.
        if (readResult.outcome === 'read_error') {
          throw new Error('Incremental update could not read every changed file. Retry indexing.');
        }
        skipped += 1;
        skipReasons[readResult.skipReason] = (skipReasons[readResult.skipReason] ?? 0) + 1;
        fileOutcomes[readResult.outcome] = (fileOutcomes[readResult.outcome] ?? 0) + 1;
        // A tracked text file becoming binary leaves the searchable corpus.
        // Count that removal so a binary-only batch refreshes the graph too.
        if (store && Object.prototype.hasOwnProperty.call(nextFiles, relativePath)) {
          delete nextFiles[relativePath];
          removed += 1;
        }
        continue;
      }
      const contents = readResult.content;
      fileOutcomes[readResult.outcome] = (fileOutcomes[readResult.outcome] ?? 0) + 1;
      indexed += 1;
      if (store) {
        const hash = this.hashContent(contents);
        if (shouldCheckNoop && readResult.outcome === 'full_content' &&
            !contents.includes('\uFFFD') && prior?.files[relativePath]?.hash === hash) {
          identicalTextFiles += 1;
        }
        nextFiles[relativePath] = { hash, indexed_at: indexedAtIso };
      }
    }

    checkScope();
    if (shouldCheckNoop && store && snapshot && removed === 0 && skipped === 0 &&
        identicalTextFiles === normalizedPaths.length) {
      // A concurrent writer may have changed the snapshot while we read.
      // Recheck both revision and policy; do not publish under stale access.
      if (store.revision() !== snapshot.revision) {
        throw new Error('Index changed during the incremental check. Retry indexing.');
      }
      if (!accessCurrent()) throw new Error('Workspace access changed during the incremental check. Retry indexing.');
      for (const [relativePath, identity] of observedIdentities) {
        if (sourceIdentity(relativePath) !== identity) {
          throw new Error('Source identity changed during the incremental check. Retry indexing.');
        }
      }
      // Keep the prior timestamp and generation. A no-op is not a fresh
      // full-corpus verification. Invalidate possibly overlapping answers,
      // but avoid rewriting the index and rebuilding the dependency graph.
      this.clearCache();
      return {
        indexed: 0, skipped: identicalTextFiles, unchangedSkipped: identicalTextFiles,
        errors: [], duration: Date.now() - startTime,
        skipReasons: { unchanged: identicalTextFiles }, skipReasonTotal: identicalTextFiles,
        fileOutcomes: { unchanged: identicalTextFiles }, fileOutcomeTotal: identicalTextFiles,
      };
    }
    const updated = indexed > 0 || removed > 0;
    let committed = false;
    let step = 'primary publication';
    let finalizationError: string | undefined;
    try {
      await withIndexLifecyclePublication(this.workspacePath, async (publicationLease) => {
        if (store && prior && snapshot) {
          store.save({
            version: typeof prior.version === 'number' ? prior.version + 1 : 2,
            provider_id: this.retrievalProviderId,
            updated_at: indexedAtIso,
            feature_flags_snapshot: this.getCurrentIndexStateFeatureFlagsSnapshot(),
            generation_fingerprint: computeIndexGenerationFingerprint(nextFiles),
            files: nextFiles,
          }, { throwOnError: true, publicationLease, expectedRevision: snapshot.revision ?? null, beforePublish: checkScope });
        } else {
          this.writeLocalNativeStateMarker(indexedAtIso, () => {
            if (expectedMarkerRevision !== undefined && readIndexFileRevision(this.getReadableStateFilePath()) !== expectedMarkerRevision) {
              throw new Error('Index changed during the incremental update. Retry indexing.');
            }
            checkScope();
          }, undefined, publicationLease.stagingPath);
        }
        committed = true;
        step = 'in-process policy update';
        if (policy && rules) policy.publish(rules);
        if (localPatterns) this.acceptIgnorePatterns(localPatterns);

        await finalizeLocalNativeIndexLifecycle({
          indexedAtIso,
          fileCount: store ? Object.keys(nextFiles).length : Math.max(this.indexStatus.fileCount, indexed),
          status: updated ? 'idle' : 'error',
          lastError: updated ? undefined : 'No indexable file changes provided',
          writeStateMarker: (nextIndexedAtIso) => { step = 'state marker refresh'; if (store) this.writeLocalNativeStateMarker(nextIndexedAtIso, undefined, Object.keys(nextFiles).length, publicationLease.stagingPath); },
          writeFingerprint: () => { step = 'cache fingerprint refresh'; this.writeIndexFingerprintFile(crypto.randomUUID(), publicationLease.stagingPath); },
          updateIndexStatus: (partial) => { step = 'status refresh'; this.updateIndexStatus({ ...partial, fileCountKnown: !!store }); },
          clearCache: () => { step = 'cache reset'; this.clearCache(); },
          refreshGraphStore: (graphOptions) => { step = 'graph refresh'; return this.refreshGraphStore(graphOptions, true); },
          graphIndexedFiles: store ? nextFiles : undefined,
          shouldRefreshGraph: updated,
        });
      });
    } catch (error) {
      if (!committed) throw error;
      finalizationError = this.recordCommittedIndexFailure(
        error instanceof IndexPublicationReleaseError
          ? (error.priorStepFailed ? step + ' and publication claim cleanup' : 'publication claim cleanup') : step,
        indexedAtIso, store ? Object.keys(nextFiles).length : Math.max(this.indexStatus.fileCount, indexed), !!store
      );
    }

    const skipReasonTotal = Object.values(skipReasons).reduce((sum, count) => sum + (count ?? 0), 0);
    const fileOutcomeTotal = Object.values(fileOutcomes).reduce((sum, count) => sum + (count ?? 0), 0);

    return {
      indexed,
      skipped,
      errors: finalizationError ? [finalizationError] : updated ? [] : ['No indexable file changes provided'],
      publication: 'committed',
      duration: Date.now() - startTime,
      skipReasons: Object.keys(skipReasons).length > 0 ? skipReasons : undefined,
      skipReasonTotal: skipReasonTotal > 0 ? skipReasonTotal : undefined,
      fileOutcomes: Object.keys(fileOutcomes).length > 0 ? fileOutcomes : undefined,
      fileOutcomeTotal: fileOutcomeTotal > 0 ? fileOutcomeTotal : undefined,
    };
  }

  // ==========================================================================
  // Core Operations
  // ==========================================================================

  /**
   * Index the workspace directory via the active retrieval provider.
   */
  async indexWorkspace(options?: WorkspaceIndexOptions): Promise<IndexResult> {
    const run = async () => {
      const started = Date.now();
      this.hydrateIndexStatusFromDisk();
      const before = this.indexStatus;
      this.updateIndexStatus({ status: 'indexing' });
      try {
        const result = await (options && this.isLocalNativeRetrievalProvider()
          ? this.indexWorkspaceLocalNativeFallback(false, options)
          : this.retrievalProvider.indexWorkspace());
        if (result.errors.length > 0) {
          this.updateIndexStatus({ status: 'error', lastError: result.errors[0] });
        }
        return result;
      } catch (error) {
        if (options?.signal?.aborted || options?.isCancelled?.() || isAbortError(error)) {
          this.indexStatus = before;
          throw error;
        }
        const lastError = error instanceof Error ? error.message : String(error);
        this.updateIndexStatus({ status: 'error', lastError });
        return { indexed: 0, skipped: 0, errors: [lastError], duration: Date.now() - started };
      }
    };
    const policy = watchedPolicy(this);
    // An initial build has no prior revision: a later clear must wait for
    // publication, just as it already waits for incremental writes.
    return policy ? policy.serialize(run) : this.enqueueIndexing(run);
  }

  /**
   * Run workspace indexing in a background worker thread.
   */
  async indexWorkspaceInBackground(): Promise<void> {
    const currentStatus = this.getIndexStatusBeforeStarting();
    if (currentStatus.status === 'indexing') {
      return;
    }
    this.updateIndexStatus({ status: 'indexing', lastError: undefined });
    return this.runBackgroundIndexingCore();
  }

  startAutoIndexOnStartupIfNeeded(options?: {
    enabled?: boolean;
    /** Re-arm only a stdio startup job interrupted by an actual change of scope. */
    onRootsInterrupted?: () => void;
    log?: (message: string) => void;
  }): StartupAutoIndexResult {
    const enabled = options?.enabled ?? true;
    const log = options?.log ?? console.error;

    if (!enabled) {
      return {
        started: false,
        reason: 'disabled',
        summary: 'Startup auto-index is disabled.',
      };
    }

    const status = this.getIndexStatus();
    const decision = evaluateStartupAutoIndex(status);
    const canRetryRoots = options?.onRootsInterrupted && this.rootsManager &&
      !this.rootsManager.isRefreshPending() && this.rootsManager.getIndexingRoots().length > 0 &&
      status.status === 'error' && status.lastError === ROOTS_INTERRUPTED_INDEX;
    if (!decision.shouldAutoIndex && !canRetryRoots) {
      return {
        started: false,
        reason: decision.freshness.code,
        summary: decision.freshness.summary,
      };
    }

    if (this.indexStatus.status === 'indexing' || this.startupAutoIndexScheduled) {
      return {
        started: false,
        reason: 'indexing',
        summary: 'Startup auto-index skipped because indexing is already in progress.',
      };
    }

    const startScope = this.rootsManager?.getAllowedRoots();
    this.startupAutoIndexScheduled = true;
    this.updateIndexStatus({ status: 'indexing', lastError: undefined });
    setImmediate(() => {
      this.startupAutoIndexScheduled = false;
      void this.runBackgroundIndexingCore(() => {
        if (this.rootsManager?.getAllowedRoots() !== startScope) options?.onRootsInterrupted?.();
      }).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        log(`[startup] Background indexing failed: ${message}`);
      });
    });

    return {
      started: true,
      reason: decision.freshness.code,
      summary: decision.freshness.summary,
    };
  }

  private async runBackgroundIndexingCore(onRootsInterrupted?: () => void): Promise<void> {
    if (this.isOfflineMode()) {
      const message = 'Background indexing is disabled while CONTEXT_ENGINE_OFFLINE_ONLY is enabled.';
      console.error(message);
      this.updateIndexStatus({ status: 'error', lastError: message });
      throw new Error(message);
    }

    if (this.isLocalNativeRetrievalProvider()) {
      const result = await this.indexWorkspace();
      if (indexInterruptedByRoots(result)) onRootsInterrupted?.();
      return;
    }

    const workerSpec = this.getIndexWorkerSpec();
    if (!workerSpec) {
      console.error('[indexWorkspaceInBackground] Index worker unavailable; falling back to in-process indexing.');
      await this.indexWorkspace();
      return;
    }

    return new Promise((resolve, reject) => {
      const worker = new Worker(workerSpec.url, {
        execArgv: workerSpec.execArgv,
        workerData: {
          workspacePath: this.workspacePath,
        },
      });

      let settled = false;
      worker.on('message', (message: WorkerMessage) => {
        if (message.type === 'index_complete') {
          void (async () => {
            if (settled) return;
            settled = true;

            const nextFileCount =
              message.totalIndexable ??
              (this.indexStatus.fileCount > 0 ? this.indexStatus.fileCount : message.count);

            this.updateIndexStatus({
              status: message.errors?.length ? 'error' : 'idle',
              lastIndexed: new Date().toISOString(),
              fileCount: nextFileCount,
              lastError: message.errors?.[message.errors.length - 1],
            });

            this.clearCache();

            await worker.terminate();
            resolve();
          })().catch(async (e) => {
            try {
              await worker.terminate();
            } catch {
              // ignore
            }
            reject(e);
          });
        } else if (message.type === 'index_error') {
          if (settled) return;
          settled = true;
          this.updateIndexStatus({
            status: 'error',
            lastError: message.error,
          });
          void worker.terminate().finally(() => {
            reject(new Error(message.error));
          });
        }
      });

      worker.on('error', (error) => {
        if (settled) return;
        settled = true;
        this.updateIndexStatus({ status: 'error', lastError: String(error) });
        void worker.terminate().finally(() => {
          reject(error);
        });
      });

      worker.on('exit', (code) => {
        if (settled) return;
        settled = true;
        if (code !== 0) {
          const err = new Error(`Index worker exited with code ${code}`);
          this.updateIndexStatus({ status: 'error', lastError: err.message });
          reject(err);
        }
      });
    });
  }

  /** A cold offline client has no earlier corpus or rules to invalidate. */
  getIndexStatusBeforeStarting(): IndexStatus {
    // Keep checking warm clients. Reads can arrive during indexing, when
    // the usual status scan is suspended and old results could be reused.
    if (this.indexStatusDiskHydrated || this.ignorePatternsLoaded ||
        this.indexStatus.currentGenerationFingerprint != null ||
        this.indexStatus.status === 'indexing' || !this.pollLocalIgnorePatterns() ||
        this.searchCache.size > 0 || this.semanticSearchInFlight.size > 0 ||
        this.keywordFallbackSearchCache.size > 0 || this.keywordFallbackSearchInFlight.size > 0 ||
        this.fallbackDiscoverFilesCache || this.fallbackDiscoverFilesInFlight) {
      return this.getIndexStatus();
    }
    this.hydrateIndexStatusFromDisk();
    // Without a verified generation, fallback must not inherit a sibling
    // client's in-memory sources or discovery during a build.
    this.indexStatus = { ...this.indexStatus, currentGenerationFingerprint: null };
    return { ...this.indexStatus };
  }

  /** Get current index metadata, checking the corpus where configured. */
  getIndexStatus(options?: { session?: SessionHealthInput }): IndexStatus {
    this.hydrateIndexStatusFromDisk();
    // Refresh age + corpus/generation staleness (R4).
    this.updateIndexStatus({});
    this.refreshCorpusFreshness();
    if (this.indexStatus.status !== 'indexing' && !this.rootsManager?.isRefreshPending() && this.canAccessWorkspaceGit()) {
      const indexed = this.indexStatus.indexedGenerationFingerprint;
      const current = this.indexStatus.currentGenerationFingerprint;
      const lost = this.indexStatus.freshnessCheckIncomplete === true ||
        (!!this.indexStatus.lastIndexed && (!indexed || !current));
      this.graphAccess.observeIndexGeneration(indexed, current, lost);
    }
    const base = this.withRetrievalRuntimeStatus(this.indexStatus);
    const composite = this.buildCompositeHealthForStatus(base, options?.session);
    return {
      ...base,
      components: composite.components,
      composite,
    };
  }

  /**
   * R6 — build additive composite health for index/retrieval status surfaces.
   * Optional session probe is supplied by the HTTP layer only.
   */
  getCompositeHealth(session?: SessionHealthInput): CompositeHealth {
    return this.buildCompositeHealthForStatus(this.withRetrievalRuntimeStatus(this.indexStatus), session);
  }

  getVectorSearchScopeKey(): string {
    return this.getPathScopeCacheFragment();
  }

  private withRetrievalRuntimeStatus(status: IndexStatus): IndexStatus {
    const enabled = featureEnabled('retrieval_lancedb_v1');
    if (!status.lastIndexed || status.isStale || status.status !== 'idle' || this.rootsManager?.isRefreshPending?.()) {
      forgetVectorSearchStatus(this.workspacePath);
    }
    const vectorSearch = getVectorSearchStatus(
      this.workspacePath, status.indexedGenerationFingerprint ?? null, enabled, this.getVectorSearchScopeKey()
    );
    const embeddingRuntime = describeVectorEmbeddingRuntime(vectorSearch, enabled);
    return { ...status, retrievalProvider: this.retrievalProviderId, vectorSearch, embeddingRuntime };
  }

  private buildCompositeHealthForStatus(
    status: IndexStatus,
    session?: SessionHealthInput
  ): CompositeHealth {
    const graphAllowed = this.canAccessWorkspaceGraph();
    if (!graphAllowed) this.clearGraphStoreCache();
    const graphPeek = graphAllowed ? this.graphAccess.peekCachedSnapshot() : { loadAttempted: false, snapshot: null };
    let graphStatus: 'ready' | 'empty' | 'degraded' | 'stale' | 'rebuild_required' | 'unavailable' | null =
      null;
    let degradedReason: string | null | undefined;
    if (!graphAllowed) {
      graphStatus = 'unavailable';
      degradedReason = 'root_scope_restricted';
    } else if (graphPeek.snapshot) {
      graphStatus = graphPeek.snapshot.graph_status;
      degradedReason = graphPeek.snapshot.degraded_reason;
    } else if (graphPeek.loadAttempted) {
      graphStatus = 'unavailable';
      degradedReason = 'graph_store_unavailable';
    }

    return buildCompositeHealth({
      corpus: {
        status: status.status,
        isStale: status.isStale,
        lastIndexed: status.lastIndexed,
        staleCauses: status.staleCauses,
      },
      lexical: {
        featureEnabled: this.isLexicalSqliteSearchEnabled(),
        engineLoaded: this.lexicalSqliteSearchEngine !== null,
        operationState: this.lexicalSqliteSearchEngine?.getOperationState?.(),
        localNativeProvider: this.isLocalNativeRetrievalProvider(),
        loadAttempted: this.lexicalSqliteSearchEngineLoadAttempted,
      },
      vector: {
        searchState: status.vectorSearch?.state,
        backend: status.vectorSearch?.backend,
        runtimeState: status.embeddingRuntime?.state ?? null,
        hashFallbackActive: status.embeddingRuntime?.hashFallbackActive,
        loadFailures: status.embeddingRuntime?.loadFailures,
      },
      graph: {
        status: graphStatus,
        degradedReason,
        verifiedInMemory: Boolean(graphPeek.snapshot && 'upgrade_mode' in graphPeek.snapshot &&
          graphPeek.snapshot.upgrade_mode === 'verified_in_memory'),
        loadAttempted: graphPeek.loadAttempted,
      },
      cancellationQueue: {
        interactiveDepth: this.searchQueues.interactive.depth,
        interactiveMax: this.searchQueueInteractiveMax,
        backgroundDepth: this.searchQueues.background.depth,
        backgroundMax: this.searchQueueBackgroundMax,
      },
      session,
    });
  }

  /**
   * Incrementally index a list of file paths (relative to workspace)
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    const write = async () => {
      const codePaths = filePaths.filter(file => {
        const relative = path.relative(this.workspacePath, path.resolve(this.workspacePath, file));
        return !isProtectedSourcePath(relative) && !isApprovedMemoryStatePath(relative);
      });
      const omitted = filePaths.length - codePaths.length;
      if (!codePaths.length && omitted) {
        const excluded = filePaths.some(f => isProtectedSourcePath(path.relative(this.workspacePath, path.resolve(this.workspacePath, f))));
        return { indexed: 0, skipped: omitted, errors: excluded ? ['No indexable file changes provided'] : [], duration: 0 };
      }
      const result = await this.retrievalProvider.indexFiles(this.filterPathsByClientRoots(codePaths));
      return omitted ? { ...result, skipped: result.skipped + omitted } : result;
    };
    const policy = watchedPolicy(this);
    // The watcher policy has its own writer queue. Ordinary local updates
    // also need to wait for this client's previous batch to finish.
    return policy ? policy.serialize(write) : this.enqueueIndexing(write);
  }

  /**
   * Apply watcher-originated file changes using the incremental local-native paths.
   * Delete events prune persisted index-state entries to avoid full reindex work.
   */
  async applyWorkspaceChanges(changes: WorkspaceFileChange[]): Promise<void> {
    if (!Array.isArray(changes) || changes.length === 0) {
      return;
    }

    const policy = watchedPolicy(this);
    const write = async () => {
      if (policy?.isRefresh(changes)) {
        await this.indexWorkspaceLocalNativeFallback(true);
        return;
      }
      try {
        await this.applyIncrementalChanges(changes);
      } catch (error) {
        // The previous snapshot is still valid for recovery, but files on
        // disk have changed. Do not serve cached hits for a deleted file.
        this.clearCache();
        throw error;
      }
    };
    return policy ? policy.serialize(write) : this.enqueueIndexing(write);
  }

  private async applyIncrementalChanges(changes: WorkspaceFileChange[]): Promise<void> {
    const latestByPath = new Map<string, WorkspaceFileChange['type']>();
    for (const change of changes) {
      if (!change || typeof change.path !== 'string') {
        continue;
      }
      if (change.type !== 'add' && change.type !== 'change' && change.type !== 'unlink') {
        continue;
      }
      const normalizedPath = this.normalizeWorkspaceChangePath(change.path);
      if (!normalizedPath) {
        continue;
      }
      latestByPath.set(normalizedPath, change.type);
    }

    if (latestByPath.size === 0) {
      return;
    }

    const deletedPaths: string[] = [];
    const upsertPaths: string[] = [];
    for (const [filePath, changeType] of latestByPath.entries()) {
      if (changeType === 'unlink' || isProtectedSourcePath(filePath)) {
        deletedPaths.push(filePath);
      } else {
        upsertPaths.push(filePath);
      }
    }

    // This whole watcher batch is already serialized. Avoid re-entering
    // indexFiles' queue, and publish local mixed batches only once.
    const upserts = this.filterPathsByClientRoots(upsertPaths);
    const deletions = watchedPolicy(this) ? this.filterPathsByClientRoots(deletedPaths) : deletedPaths;
    if (deletions.length && this.isLocalNativeRetrievalProvider()) {
      await this.indexFilesLocalNativeFallback(upserts, deletions);
    } else {
      if (deletions.length) this.clearCache();
      if (upsertPaths.length) await this.retrievalProvider.indexFiles(upserts);
    }

    await this.refreshLexicalSqliteSearchEngine(
      Array.from(latestByPath.entries()).map(([path, type]) => ({ path, type }))
    );
  }

  /**
   * Clear index state and caches
   */
  async clearIndex(): Promise<void> {
    const policy = watchedPolicy(this);
    const clear = async () => {
      forgetVectorSearchStatus(this.workspacePath);
      try {
        await this.retrievalProvider.clearIndex();
        if (policy) policy.publish(policy.rules);
      } catch (cause) {
        // Guard contention means cleanup never started; do not discard the
        // known good status or misreport the previous generation as damaged.
        if (cause instanceof IndexPublicationBusyError) throw cause;
        // Cleanup may have removed only part of the previous generation.
        // Do not certify it as either healthy or fully cleared.
        this.indexStatusDiskHydrated = false;
        this.clearGraphStoreCache();
        const lastError = 'Index clear incomplete. Check file access and retry clear_index.';
        this.updateIndexStatus({ status: 'error', lastError, lastIndexed: null, fileCount: 0 });
        throw new Error(lastError, { cause });
      }
    };
    return policy ? policy.serialize(clear) : this.enqueueIndexing(clear);
  }

  private async clearIndexWithProviderRuntime(options?: { localNative?: boolean }): Promise<void> {
    if (options?.localNative) {
      console.error('[clearIndex] Clearing local_native retrieval metadata.');
    }
    await withIndexLifecyclePublication(this.workspacePath, async () => {
      this.indexStatusDiskHydrated = false;
      await clearLocalNativeIndexLifecycle({
        fingerprintPath: path.join(this.workspacePath, INDEX_FINGERPRINT_FILE_NAME),
        stateStorePaths: [
          path.join(this.workspacePath, '.context-engine-index-state.json'),
          path.join(this.workspacePath, '.augment-index-state.json'),
        ],
        stateFilePaths: [
          this.getStateFilePath(),
          this.getReadableStateFilePath(),
        ],
        clearCache: () => this.clearCache(),
        resetIgnorePatterns: () => {
          this.ignorePatternsLoaded = false;
          this.ignorePatterns = [];
          this.ignoreGlobMatchers.clear();
        },
        clearGraphArtifacts: () => this.graphAccess.clearArtifacts(),
        updateIndexStatus: (partial) => this.updateIndexStatus({ ...partial, fileCountKnown: true }),
        logInfo: (message) => console.error(message),
        logError: (message, error) => console.error(message, error),
      });
      // The preferred marker can mask a legacy marker until removal. Never
      // silently expand this clear to paths that were not originally selected.
      if (fs.existsSync(this.getReadableStateFilePath())) {
        throw new Error('A retrieval state marker is still present.');
      }
    });
  }

  /**
   * Perform semantic search using the active retrieval provider.
   */
  async semanticSearch(
    query: string,
    topK: number = 10,
    options?: {
      bypassCache?: boolean;
      maxOutputLength?: number;
      priority?: 'interactive' | 'background';
      includePaths?: string[];
      excludePaths?: string[];
      /** R1b: propagated into the active retrieval provider and used to
       * skip publishing this call's cache entry once the caller has
       * already given up on the result. */
      signal?: AbortSignal;
    }
  ): Promise<SearchResult[]> {
    options?.signal?.throwIfAborted();
    const accessCurrent = this.captureLookupAccessScope();
    if (!accessCurrent()) return [];
    if (!this.canUseSavedRetrievalIndexes()) {
      const live = await this.keywordFallbackSearch(query, topK, {
        ...options, bypassCache: true,
      });
      return accessCurrent() ? live : [];
    }
    const metricsStart = Date.now();
    const debugSearch = process.env.CE_DEBUG_SEARCH === 'true';
    const bypassCache = options?.bypassCache ?? false;
    const normalizedScope = this.normalizePathScopeOptions(options);
    const retrievalProvider = this.getActiveRetrievalProviderId();
    this.setLastSearchDiagnostics(null);

    // A healthy local index may already contain the decision body. Keep
    // ordinary mentions, scoped searches and uncertain results on the provider.
    const questionScope = !normalizedScope && topK <= 10 && this.getQuestionMemoScope(query);
    if (questionScope && !this.isOfflineMode()) {
      const local = await this.localKeywordSearch(query, topK, options).catch(() => []);
      options?.signal?.throwIfAborted();
      if (local[0]?.decisionPassage && questionScope === this.getQuestionMemoScope(query)) return accessCurrent() ? local : [];
      this.setLastSearchDiagnostics(null);
    }

    // Use commit-aware cache key when reactive mode is enabled. maxOutputLength is
    // result-affecting (it truncates/limits returned content) so it MUST be part of
    // the identity here, not just the in-flight dedup key -- see SemanticSearchCacheIdentity.
    const watchScope = watchedScope(this);
    const memoryCacheKey = this.getCommitAwareCacheKey(
      query,
      topK,
      retrievalProvider,
      normalizedScope,
      options?.maxOutputLength
    );

    if (!bypassCache) {
      const cached = this.getCachedSearch(memoryCacheKey);
      if (cached) {
        this.cacheHits++;
        incCounter(
          'context_engine_semantic_search_total',
          { cache: 'memory', bypass: bypassCache ? 'true' : 'false' },
          1,
          'Total semanticSearch calls (labeled by cache path).'
        );
        observeDurationMs(
          'context_engine_semantic_search_duration_seconds',
          { cache: 'memory', bypass: bypassCache ? 'true' : 'false' },
          Date.now() - metricsStart,
          { help: 'semanticSearch end-to-end duration in seconds (includes cache hits).' }
        );
        if (debugSearch) {
          console.error(
            formatScopedLog(
              `[semanticSearch] Cache hit (queryLength=${query.length}, topK=${topK}, provider=${retrievalProvider})`
            )
          );
        }
        return this.filterSearchResultsByScope(cached, normalizedScope);
      }
    }

    // The internal Symbol hints are deliberately omitted from the disk
    // representation; don't replay a stripped semantic candidate in the
    // opt-in experiment. In-memory entries have a separate flag namespace.
    const needsPassageHints=envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false)&&!normalizedScope&&!!verifiedPassageQueryTerms(query);
    const indexFingerprint = bypassCache||needsPassageHints ? null : this.getResultCacheFingerprint(query);
    const commitRevision = this.commitCacheEnabled ? this.handlerMemoRevision : undefined;
    const diskNamespace = this.commitCacheEnabled ? reactiveCommitNamespace(this.currentCommitHash) : '';
    const persistentCacheKey = indexFingerprint ? `${diskNamespace}${indexFingerprint}:${memoryCacheKey}` : null;

    if (!bypassCache && persistentCacheKey) {
      const persistent = this.getPersistentSearch(persistentCacheKey);
      if (persistent) {
        this.cacheHits++;
        incCounter(
          'context_engine_semantic_search_total',
          { cache: 'persistent', bypass: bypassCache ? 'true' : 'false' },
          1,
          'Total semanticSearch calls labeled by cache path.'
        );
        observeDurationMs(
          'context_engine_semantic_search_duration_seconds',
          { cache: 'persistent', bypass: bypassCache ? 'true' : 'false' },
          Date.now() - metricsStart,
          { help: 'semanticSearch end-to-end duration in seconds (includes cache hits).' }
        );
        return this.filterSearchResultsByScope(persistent, normalizedScope);
      }
    }

    // A normal request can read a warm keyword fallback; a bypass cannot.
    const inFlightKey = bypassCache ? `bypass:${memoryCacheKey}` : memoryCacheKey;
    const inFlightRequest = this.semanticSearchInFlight.get(inFlightKey);
    if (inFlightRequest) {
      if (
        inFlightRequest.generation === this.semanticSearchCacheGeneration &&
        inFlightRequest.commitRevision === commitRevision &&
        !inFlightRequest.subscribers?.signal.aborted
      ) {
        inFlightRequest.subscribers?.add(options?.signal);
        this.cacheHits++;
        incCounter(
          'context_engine_semantic_search_total',
          { cache: 'inflight', bypass: bypassCache ? 'true' : 'false' },
          1,
          'Total semanticSearch calls labeled by cache path.'
        );
        const searchResults = await inFlightRequest.promise;
        observeDurationMs(
          'context_engine_semantic_search_duration_seconds',
          { cache: 'inflight', bypass: bypassCache ? 'true' : 'false' },
          Date.now() - metricsStart,
          { help: 'semanticSearch end-to-end duration in seconds (includes cache hits).' }
        );
        return accessCurrent() ? this.filterSearchResultsByScope(searchResults, normalizedScope) : [];
      }

      this.semanticSearchInFlight.delete(inFlightKey);
    }

    const currentSearchGeneration = this.semanticSearchCacheGeneration;
    // Without an owner signal the first caller cannot cancel this work.
    const subscribers = options?.signal ? new SearchSubscribers() : undefined;
    subscribers?.add(options?.signal);
    const providerOptions = subscribers ? { ...options, signal: subscribers.signal } : options;
    const sharedRequest: SemanticSearchInFlightRequest = {
      generation: currentSearchGeneration,
      commitRevision,
      subscribers,
      promise: Promise.resolve().then(async () => {
        try {
          providerOptions?.signal?.throwIfAborted();
          const baselineResults = this.filterSearchResultsByScope(
            await this.retrievalProvider.search(query, topK, providerOptions),
            normalizedScope
          );
          const searchResults = await this.rescueExactGraphDefinition(query, baselineResults, topK, providerOptions);

          if (
            sharedRequest.generation === this.semanticSearchCacheGeneration &&
            (commitRevision === undefined || this.handlerMemoRevision === commitRevision) &&
            watchScope === watchedScope(this) && accessCurrent() &&
            !bypassCache &&
            !providerOptions?.signal?.aborted
          ) {
            this.setCachedSearch(memoryCacheKey, searchResults);
            if (persistentCacheKey) {
              this.setPersistentSearch(persistentCacheKey, searchResults);
            }
          }
          if (!providerOptions?.signal?.aborted) this.maybeRunRetrievalShadowCompare(query, topK, searchResults);
          this.cacheMisses++;
          incCounter(
            'context_engine_semantic_search_total',
            { cache: 'miss', bypass: bypassCache ? 'true' : 'false' },
            1,
            'Total semanticSearch calls labeled by cache path.'
          );
          observeDurationMs(
            'context_engine_semantic_search_duration_seconds',
            { cache: 'miss', bypass: bypassCache ? 'true' : 'false' },
            Date.now() - metricsStart,
            { help: 'semanticSearch end-to-end duration in seconds (includes cache hits).' }
          );
          return searchResults;
        } catch (error) {
          if (providerOptions?.signal?.aborted) throw error;
          console.error(formatScopedLog('Search failed:'), error);
          this.cacheMisses++;
          incCounter(
            'context_engine_semantic_search_total',
            { cache: 'error', bypass: bypassCache ? 'true' : 'false' },
            1,
            'Total semanticSearch calls labeled by cache path.'
          );
          observeDurationMs(
            'context_engine_semantic_search_duration_seconds',
            { cache: 'error', bypass: bypassCache ? 'true' : 'false' },
            Date.now() - metricsStart,
            { help: 'semanticSearch end-to-end duration in seconds (includes cache hits).' }
          );
          try {
            return await this.keywordFallbackSearch(query, topK, keywordFallbackOptions(providerOptions));
          } catch (fallbackError) {
            if (providerOptions?.signal?.aborted) throw fallbackError;
            return [];
          }
        } finally {
          subscribers?.dispose();
          if (this.semanticSearchInFlight.get(inFlightKey) === sharedRequest) {
            this.semanticSearchInFlight.delete(inFlightKey);
          }
        }
      }),
    };
    this.semanticSearchInFlight.set(inFlightKey, sharedRequest);

    try {
      const result = await sharedRequest.promise;
      return accessCurrent() ? this.filterSearchResultsByScope(result, normalizedScope) : [];
    } finally {
      if (this.semanticSearchInFlight.get(inFlightKey) === sharedRequest) {
        this.semanticSearchInFlight.delete(inFlightKey);
      }
    }
  }

  private async searchWithProviderRuntime(
    query: string,
    topK: number,
    options?: ServiceClientRetrievalSearchOptions
  ): Promise<SearchResult[]> {
    return this.retrievalAccess.searchWithProviderRuntime(query, topK, options);
  }

  /** Experimental bounded rescue: only an explicitly uncached, offline exact
   * identifier request may use an already-loaded, fully verified graph.
   * Never hydrate, invoke models, widen paths, or cache this result. */
  private async rescueExactGraphDefinition(
    query: string, results: SearchResult[], topK: number,
    options?: { bypassCache?: boolean; includePaths?: string[]; excludePaths?: string[]; signal?: AbortSignal }
  ): Promise<SearchResult[]> {
    const name = query.trim();
    const current = this.indexStatus.currentGenerationFingerprint;
    const verified = () => this.lookupPolicyVerified === true && this.canUseSavedRetrievalIndexes() &&
      !this.indexStatus.isStale && !this.indexStatus.freshnessCheckIncomplete &&
      this.indexStatus.status === 'idle' && current != null &&
      current === this.indexStatus.currentGenerationFingerprint && current === this.indexStatus.indexedGenerationFingerprint;
    if (results.length !== 0 || !envBool('CE_FAST_EXACT_GRAPH_RESCUE', false) || envPerfProfile() !== 'fast' || !options?.bypassCache ||
        options?.includePaths?.length || options?.excludePaths?.length || options?.signal?.aborted ||
        !this.isOfflineMode() || !this.isLocalNativeRetrievalProvider() || this.rootsManager?.isEnforcementActive() ||
        !/^[A-Za-z_][A-Za-z0-9_]{7,79}$/.test(name) || !/[a-z][A-Z]|_[a-zA-Z]/.test(name) ||
        !Number.isInteger(topK) || topK < 1 || topK > 10 || !verified()) return results;
    const accessCurrent = this.captureLookupAccessScope();
    try {
      const observed: { store?: JsonIndexStateStore; indexed?: Record<string, { hash: string }>; revision?: string; flags?: string; provider?: string } = {};
      const candidate = this.graphAccess.peekUniqueExactDefinition(name, () => {
        const store = this.getIndexStateStore();
        if (!store || !accessCurrent()) return null;
        const loaded = store.loadWithMetadata({ forUpdate: true });
        const indexed = this.indexStateForActiveProvider(loaded).files;
        if (!loaded.revision || computeIndexGenerationFingerprint(indexed) !== current) return null;
        observed.store = store;
        observed.indexed = indexed;
        observed.revision = loaded.revision;
        observed.flags = this.getCurrentIndexStateFeatureFlagsSnapshot();
        observed.provider = this.retrievalProviderId;
        return indexed;
      });
      const { store, indexed, revision, flags, provider } = observed;
      if (!candidate || !store || !indexed || !revision ||
          candidate.path.replace(/\\/g, '/').toLowerCase().startsWith('artifacts/') ||
          !this.isLookupPathAllowed(candidate.path)) return results;
      const { rules, allowed } = this.symbolReadScope();
      if (!allowed(candidate.path) || !(await checkPathEligibility(this.workspacePath, candidate.path, rules)).eligible) return results;
      const content = await this.getFile(candidate.path);
      options.signal?.throwIfAborted();
      if (this.hashContent(content) !== candidate.hash || !accessCurrent() || !verified() ||
          scanContentForSecrets(content).contentHasSecrets) return results;
      const parser = createTreeSitterChunkParser();
      const declarations = parser?.parse(content, { path: candidate.path }).filter(chunk =>
        chunk.kind === 'declaration' && chunk.parserSource === TREE_SITTER_CHUNK_PARSER_ID && chunk.symbolName === name);
      if (declarations?.length !== 1 || declarations[0].startLine !== candidate.startLine ||
          declarations[0].endLine !== candidate.endLine) return results;
      const lines = content.split(/\r?\n/);
      const header = lines[candidate.startLine - 1]?.trim();
      if (!header || candidate.startLine < 1 || candidate.endLine > lines.length ||
          extractDeclarationMetadata(header).symbolName !== name) return results;
      // One additional bounded read at most; preserve all other ranking and cap.
      const snippet = lines.slice(candidate.startLine - 1, Math.min(candidate.endLine, candidate.startLine + 7)).join('\n').slice(0, 600).trimEnd();
      if (!snippet.includes(name)) return results;
      // A new declaration elsewhere can invalidate uniqueness even if a large
      // file retained its size/mtime. Verify fresh raw bytes for the complete
      // eligible graph corpus (only for an otherwise viable rescue).
      const expectedRawHash = this.graphAccess.peekExactRawHashProof(candidate.manifestGeneration);
      if (!expectedRawHash) return results;
      const manifest = await resolveGraphCanonicalManifest({
        workspacePath: this.workspacePath,
        strictVerification: { expectedRawHash, signal: options.signal, hashConcurrency: 16, cooperativeLocalReads: !envBool('CE_FAST_EXACT_GRAPH_ASYNC_ONLY', false) },
      });
      options.signal?.throwIfAborted();
      if (!manifest || manifest.generation_fingerprint !== candidate.manifestGeneration ||
          manifest.files.length !== Object.keys(indexed).length ||
          manifest.files.some(file => !Object.hasOwn(indexed, file.path))) return results;
      // The exact same sidecar bytes prove that its already verified path/hash
      // set is unchanged. Reject even metadata-only writes; do not reuse a
      // parsed generation when the sidecar, active provider or flags changed.
      if (this.getIndexStateStore() !== store || store.revision() !== revision ||
          this.retrievalProviderId !== provider || this.getCurrentIndexStateFeatureFlagsSnapshot() !== flags) return results;
      const recheck = this.graphAccess.peekUniqueExactDefinition(name, () => indexed);
      if (!recheck || JSON.stringify(recheck) !== JSON.stringify(candidate) || !accessCurrent() || !verified()) return results;
      return [{
        path: candidate.path, content: snippet, lines: `${candidate.startLine}-${candidate.startLine + snippet.split('\n').length - 1}`,
        relevanceScore: 1, matchType: 'keyword' as const, retrievedAt: new Date().toISOString(),
      }, ...results].slice(0, topK);
    } catch {
      options?.signal?.throwIfAborted();
      return results;
    }
  }

  /**
   * Final bounded local definition merge. The graph supplies candidate paths
   * and declaration coordinates, not source text or an absence guarantee.
   * Its catalog is keyed by the observed corpus and graph store generation.
   * Every returned definition is re-read under current source authorization.
   */
  async prioritizeDefinitionEvidence(query: string, baseline: SearchResult[], topK: number,
    options?: { includePaths?: string[]; excludePaths?: string[]; signal?: AbortSignal; fileLimit?: number }): Promise<SearchResult[]> {
    if (!this.definitionEvidence || !Number.isInteger(topK) || topK < 1 || topK > 100) return baseline;
    const general=behaviorQuestionPlan(query);
    const declaration=parseDefinitionQuery(query);
    const plan=declaration && ('exact' in declaration || declaration.shortLabel && !general) ? declaration : declaration && !('exact' in declaration) && !declaration.shortLabel ? declaration : general??declaration;
    if (!plan) return baseline;
    options?.signal?.throwIfAborted();
    // Exact-looking queries may match a literal identifier usage, but never
    // claim that a longer identifier is an exact match for its prefix.
    const base = 'exact' in plan ? baseline.filter(r => plan.boundary.test(r.content)) : baseline;
    const accessCurrent = this.captureLookupAccessScope();
    const generation = this.indexStatus.currentGenerationFingerprint;
    const verified = () => this.lookupPolicyVerified === true && this.canUseSavedRetrievalIndexes() &&
      this.getHandlerMemoGeneration() !== null && generation === this.indexStatus.currentGenerationFingerprint && accessCurrent();
    if (!accessCurrent()) return [];
    if (!verified()) return base;
    // Keep the experimental decision/unit passages and explicit references on
    // their own established route; a declaration name does not prove behavior.
    if (!('exact' in plan) && (this.questionPassages ||
      parseQuestionEvidence(query)?.literal || parseQuestionEvidence(query)?.clamp)) return base;
    // A dedicated local decision window is already evidence for this request.
    // Allow verified body/relationship companions, but never replace it with
    // a name-only definition or a second relaxed lexical scan if none survives.
    const dedicatedDecision = !('exact' in plan) && this.freshnessQuestions &&
      parseFreshnessQuestion(query) && base.find(row => row.questionPassage && row.decisionPassage);
    try {
      const store = await this.getGraphStore();
      if (!store || !verified()) return base;
      const snapshot = store.getSnapshot();
      const proof = definitionGraphProof(snapshot, generation, this.indexStatus.indexedGenerationFingerprint);
      if (!proof) return base;
      const key = JSON.stringify([generation, proof, snapshot.source_fingerprint,
        snapshot.graph_engine_version, snapshot.updated_at, protectedPathFingerprint()]);
      if (this.definitionCatalog?.store !== store || this.definitionCatalog.key !== key) {
        const payload = store.getGraph();
        if (!payload || !verified()) return base;
        // Never let a protected path's names influence even relative ranking.
        const catalog = createDefinitionCatalog(payload, file => !isProtectedSourcePath(file) && this.isLookupPathAllowed(file));
        if (!catalog) return base;
        this.definitionCatalog = { store, key, catalog };
      }
      const catalog = this.definitionCatalog.catalog;
      const scope = normalizePathScopeInput(options);
      const allowedPath = (file: string) => matchesNormalizedPathScope(file, scope)
        && !isProtectedSourcePath(file) && !file.replace(/\\/g, '/').toLowerCase().startsWith('artifacts/');
      const wanted = Math.min(topK, 'exact' in plan ? 8 : 4);
      const sites = selectDefinitionSites(catalog, plan, Math.min(16, wanted * 3), allowedPath);
      const { rules, allowed } = this.symbolReadScope();
      const hits: SearchResult[] = [];
      const paths = new Set<string>();
      const alternates: SearchResult[] = [];
      const inspected = new Set<string>();
      const inspect = async (file: string, nominated?: typeof sites[number]):
        Promise<{ hit: SearchResult; score: number } | undefined> => {
        options?.signal?.throwIfAborted();
        if (!verified() || inspected.has(file)) return;
        inspected.add(file);
        try {
          if (!allowedPath(file) || !this.isLookupPathAllowed(file) || !allowed(file) ||
              !(await checkPathEligibility(this.workspacePath, file, rules)).eligible) return;
          const content = await this.getFile(file);
          const hash = this.hashContent(content);
          if (hash !== (nominated ?? catalog.byPath.get(file)?.[0])?.hash) return;
          const chosen = selectSourceDefinition(catalog, plan, file, content, nominated);
          if (!chosen || chosen.site.hash !== hash) return;
          const snippet = sourceDefinitionSnippet(chosen.site, content);
          if (!snippet || !isSafeDefinitionExcerpt(content, snippet.content, file)) return;
          // Compact noun labels may genuinely describe two similarly named
          // declarations in one file (e.g. singular and batch operations).
          // Preserve a close, independently verified alternate rather than
          // inventing a preference from an underspecified label.
          if (!('exact' in plan) && plan.shortLabel && topK > 1 && alternates.length < 2) {
            const alternate = selectSourceDefinition(catalog, plan, file, content, nominated, new Set([chosen.site.name]));
            if (alternate && alternate.site.hash === hash && alternate.score >= chosen.score * 0.82 && alternate.score > 0) {
              const alternateSnippet = sourceDefinitionSnippet(alternate.site, content);
              if (alternateSnippet && isSafeDefinitionExcerpt(content, alternateSnippet.content, file)) alternates.push({
                path: file, content: alternateSnippet.content, lines: alternateSnippet.lines,
                relevanceScore: 0.85, matchType: 'keyword', retrievedAt: new Date().toISOString(),
                definitionPassage: { symbol: alternate.site.name, offset: alternateSnippet.symbolOffset },
              });
            }
          }
          return {
            score: chosen.score,
            hit: { path: file, content: snippet.content, lines: snippet.lines,
              relevanceScore: 'exact' in plan ? 1 : 0.9 - hits.length * 0.04,
              matchType: 'keyword', retrievedAt: new Date().toISOString(),
              definitionPassage: { symbol: chosen.site.name, offset: snippet.symbolOffset },
            },
          };
        } catch {
          options?.signal?.throwIfAborted();
          // An inaccessible or changed file cannot be definition evidence.
          return;
        }
      };
      // Descriptive behavior queries often name several things performed by a
      // declaration without naming it. Re-rank verified declaration bodies
      // from a bounded graph-nominated file window instead of rescanning up to
      // 540 keyword candidate files. No extra reads for identifier/label lookups.
      const behavioral = !('exact' in plan) && !plan.shortLabel && !plan.wantsTests && !plan.wantsTypes &&
        !!general && plan.concepts.length>=3 && !(plan.concepts.length<=3 && /^\s*(?:where|which)\b/i.test(query));
      const behaviorHits: SearchResult[] = [];
      const connectedEnabled=envBool('CE_RETRIEVAL_CONNECTED_EVIDENCE_V2',false);
      let promotedEvidenceCount=0;
      const verifiedEvidenceDocs=new Map<string,{lines:string[];sites:NonNullable<ReturnType<typeof catalog.byPath.get>>}>();
      if (behavioral && verified()) {
        const holder = this.definitionCatalog;
        if (holder.behaviors === undefined) {
          const graph = store.getGraph();
          holder.behaviors = graph ? createBehaviorCatalog(graph, catalog) ?? null : null;
        }
        if (connectedEnabled && holder.relations === undefined) {
          const graph = store.getGraph();
          holder.relations = graph ? createEvidenceRelationIndex(graph, catalog) ?? null : null;
        }
        const candidates = holder.behaviors && nominateBodyFiles(holder.behaviors, plan.concepts, allowedPath);
        if (candidates && candidates.terms.length >= 2) {
          const safeBodies = holder.safeBodies ??= new Map();
          const facets=questionFacets(query);
          const docs=verifiedEvidenceDocs;
          const choices: Array<{ score: number; terms:string[]; hit: SearchResult; owner:string; site:typeof sites[number]; refs:Set<string>; companion?:SearchResult }> = [];
          let remaining = 2 * 1024 * 1024;
          const sourceScope = this.captureSourceReadScope();
          // A name-only graph is not a complete candidate generator. Fuse
          // independently nominated files from each source, retaining caps and
          // revalidating policy and source bytes below before returning text.
          const relationPaths=connectedEnabled&&holder.relations ? nominateRelatedEvidence(holder.relations,candidates.terms,sites,base,candidates.paths,
            p=>allowedPath(p)&&holder.behaviors?.get(p)?.test===false) : [];
          const passageHints=envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false)&&!dedicatedDecision ? readVerifiedPassageHints(base)
            .filter(h=>allowedPath(h.path)&&catalog.byPath.get(h.path)?.[0]?.hash===h.hash&&Number.isFinite(h.score)) : [];
          const hintPaths=[...new Set(passageHints.map(h=>h.path))].slice(0,6),hintHits:Array<{hit:SearchResult;score:number}>=[];
          const lanes=hintPaths.length?
            [candidates.paths.slice(0,4),base.slice(0,5).map(x=>x.path),hintPaths,sites.slice(0,5).map(x=>x.path),relationPaths,candidates.paths]:
            [candidates.paths.slice(0,7),base.slice(0,6).map(x=>x.path),sites.slice(0,5).map(x=>x.path),relationPaths,candidates.paths];
          const window=[...new Set(lanes.flat())].filter(p=>allowedPath(p)&&catalog.byPath.has(p)&&holder.behaviors?.get(p)?.test===false).slice(0,44);
          for (const file of window) {
            if (!verified() || remaining <= 0) break;
            options?.signal?.throwIfAborted();
            const fileSites = catalog.byPath.get(file);
            if (!fileSites?.length || !this.isLookupPathAllowed(file) || !allowed(file) ||
                !(await checkPathEligibility(this.workspacePath, file, rules)).eligible) continue;
            try {
              const safePath = this.resolveReadableSourcePath(file, sourceScope, true);
              const fd = fs.openSync(safePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
              let content: string;
              try {
                const st = fs.fstatSync(fd);
                if (!st.isFile() || !st.size || st.size > Math.min(remaining, 512 * 1024)) continue;
                remaining -= st.size;
                const bytes = Buffer.alloc(st.size);
                if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
                    fs.fstatSync(fd).size !== bytes.length) continue;
                content = bytes.toString('utf8');
              } finally { fs.closeSync(fd); }
              this.assertSourceReadScope(sourceScope);
              const digest=this.hashContent(content);
              if (!verified() || digest !== fileSites[0].hash) continue;
              // Memoize only a whole-file safety decision on this catalog and
              // verified digest. No source, fragments, snippets or queries.
              const safeKey=file+'\0'+digest;
              let safe=safeBodies.get(safeKey);
              if(safe===undefined){
                safe=isSafeBehaviorSource(content,file);
                if(safeBodies.size<5000) safeBodies.set(safeKey,safe);
              }
              if(!safe)continue;
              const textLines=content.split('\n');
              docs.set(file,{lines:textLines,sites:fileSites});
              // A volatile hint is a nomination, never content. Construct the
              // source range only after live eligibility, matching digest and
              // whole-source secret checks above. All ranges are integer and
              // bounded against the actual current original source lines.
              for(const h of passageHints){
                if(h.path!==file||h.hash!==digest||![h.start,h.end,h.anchorLine].every(Number.isSafeInteger)||
                    h.start<1||h.end<h.start||h.end>textLines.length||h.anchorLine<h.start||h.anchorLine>h.end||h.end-h.start>64)continue;
                const owner=fileSites.filter(s=>['function','method','const','variable'].includes(s.kind)&&s.start<=h.anchorLine&&s.end>=h.anchorLine)
                  .sort((a,b)=>(a.end-a.start)-(b.end-b.start))[0];
                const whole=owner&&owner.end-owner.start<=55&&textLines.slice(owner.start-1,owner.end).join('\n').length<=3600;
                const start=whole?owner.start:Math.max(owner?.start??1,h.start-4),end=whole?owner.end:Math.min(owner?.end??textLines.length,h.end+6);
                if(start>h.anchorLine||end<h.anchorLine||end>textLines.length)continue;
                const snippet=textLines.slice(start-1,end).join('\n');
                if(Buffer.byteLength(snippet)>4200||!isSafeBehaviorWindow(snippet))continue;
                const line=textLines[h.anchorLine-1],length=line.trim().length;
                const offset=textLines.slice(start-1,h.anchorLine-1).reduce((n,l)=>n+l.length+1,0)+line.length-line.trimStart().length;
                const hit:SearchResult={path:file,lines:start+'-'+end,content:snippet,relevanceScore:Math.max(.4,h.score/(.65+h.score)),
                  bodyPassage:true,matchType:'keyword',retrievedAt:new Date().toISOString()};
                if(length&&offset+length<=snippet.length)hit.bodyAnchor={start:offset,length};
                hintHits.push({hit,score:h.score});
              }
              const positions=holder.positions??=new Map();
              let index=positions.get(safeKey);
              if(!index){
                index=prepareBodyPositions(content);
                if(!index)continue;
                // FIFO eviction: never grow the storage with query cardinality.
                // We still authorize, read the current file and check its actual
                // digest every call, even when a positions table is available.
                while(positions.size && (positions.size>=128 || (holder.positionBytes??0)+index.weight>12*1024*1024)){
                  const oldest=positions.keys().next().value!;
                  holder.positionBytes=(holder.positionBytes??0)-positions.get(oldest)!.weight;
                  positions.delete(oldest);
                }
                positions.set(safeKey,index);
                holder.positionBytes=(holder.positionBytes??0)+index.weight;
              }
              for (const row of rankBodyWindows(fileSites, content, candidates.terms,index)) {
                // Short routines are a single unit of reasoning: include all
                // branches, including the return/catch that follows the match.
                // Larger methods use a bounded halo around the matched lines.
                const whole=row.site.end-row.site.start<90 && textLines.slice(row.site.start-1,row.site.end).join('\n').length<4000;
                const start=whole ? row.site.start : Math.max(row.site.start,row.start-8);
                const end=whole ? row.site.end : Math.min(row.site.end,row.end+9);
                const make=(a:number,b:number):SearchResult|undefined=>{
                  const snippet=textLines.slice(a-1,b).join('\n');
                  if(!isSafeBehaviorWindow(snippet) || Buffer.byteLength(snippet)>5000)return;
                  return {path:file,lines:a+'-'+b,content:snippet,relevanceScore:0.98,matchType:'keyword',retrievedAt:new Date().toISOString(),bodyPassage:true};
                };
                const hit=make(start,end);
                if(!hit)continue;
                // The validated span remains relative to this exact string
                // when the consumer has a smaller per-file token budget.
                const bestLine=row.anchorLine;
                if(textLines[bestLine-1]?.trim()){
                  const at=textLines.slice(start-1,bestLine-1).reduce((n,l)=>n+l.length+1,0);
                  const text=textLines[bestLine-1];
                  hit.bodyAnchor={start:at+text.length-text.trimStart().length,length:Math.max(1,text.trim().length)};
                }
                const rowLength=row.site.end-row.site.start;
                let companion:SearchResult|undefined;
                if(rowLength>75 && rowLength<=240){
                  // The entry guard and publication/return boundary are often
                  // separated. Attach a disjoint range from the same owner.
                  const late=start-row.site.start>rowLength*.5;
                  const a=late?row.site.start:row.site.end-53, b=late?row.site.start+43:row.site.end;
                  if(b<start || a>end) companion=make(a,b);
                }
                const refs=new Set((hit.content.match(/\b[A-Za-z_$][\w$]{4,}\b/g)??[]).filter(x=>/[a-z][A-Z]|_/.test(x)));
                choices.push({score:row.score,terms:row.terms,site:row.site,owner:row.site.path+':'+row.site.start,hit,refs,companion});
              }
            } catch { options?.signal?.throwIfAborted(); }
          }
          // MMR: allow multiple non-overlapping regions in a large file, but
          // prefer independently grounded evidence about a different facet.
          const seenText=new Set<string>(), seenRegions=new Map<string,Array<[number,number]>>(), seenRefs=new Set<string>();
          const refFiles=new Map<string,Set<string>>();
          for(const c of choices)for(const r of c.refs){let f=refFiles.get(r);if(!f){f=new Set();refFiles.set(r,f);}f.add(c.hit.path);}
          let companion:SearchResult|undefined;
          const facetHits:SearchResult[]=[], facetSites:Array<typeof sites[number]>=[];
          for(const f of facets){
            const rank=(c:typeof choices[number])=>{
              const names=new Set(behaviorConcepts(definitionConcepts(c.site.name)));
              const all=new Set(behaviorConcepts(definitionConcepts(c.hit.content)));
              const raw=f.map(t=>({t,w:candidates.terms.find(v=>v.term===t)?.weight??1}));
              const den=raw.reduce((a,t)=>a+t.w,0);
              return raw.reduce((a,{t,w})=>a+w*(Number(all.has(t))+.95*Number(names.has(t))),0)/den + .22*c.score;
            };
            const winner=choices.map(c=>({c,score:rank(c)})).sort((a,b)=>b.score-a.score)[0];
            if(winner && winner.score>.9){facetHits.push(winner.c.hit);facetSites.push(winner.c.site);}
          }
          const decision=facets.length?undefined:base.find(r=>r.decisionPassage);
          const linkedHits:SearchResult[]=[];
          const makeLink=(ref:ReturnType<typeof linkedCallSites>[number]):SearchResult|undefined=>{
            const data=docs.get(ref.path)!;const content=data.lines.slice(ref.start-1,ref.end).join('\n');
            if(!isSafeBehaviorWindow(content) || Buffer.byteLength(content)>5000)return;
            const at=data.lines.slice(ref.start-1,ref.line-1).reduce((n,l)=>n+l.length+1,0)+data.lines[ref.line-1].indexOf(ref.name);
            if(at<0||content.slice(at,at+ref.name.length)!==ref.name)return;
            return {path:ref.path,lines:ref.start+'-'+ref.end,content,relevanceScore:.69,bodyPassage:true,
              bodyAnchor:{start:at,length:ref.name.length},matchType:'keyword',retrievedAt:new Date().toISOString()};
          };
          if(facetSites.length){
            for(const fs of facetSites){
              const data=docs.get(fs.path);if(!data)continue;
              const paired=pairedMethodCalls(data,fs,query).map(makeLink).filter((r):r is SearchResult=>!!r);
              if(paired.length===2){linkedHits.push(...paired);break;}
            }
          }
          if(/^where\b/i.test(query) || facetSites.length){
            const coord=Number(decision?.lines?.split('-')[0]), src=decision&&docs.get(decision.path);
            const primary=src?.sites.filter(s=>['function','method'].includes(s.kind)&&s.start<=coord&&s.end>=coord).sort((a,b)=>(a.end-a.start)-(b.end-b.start))[0];
            const seeds=primary?[primary]:facetSites.length?facetSites:[...choices].sort((a,b)=>b.score-a.score).slice(0,18).map(c=>c.site);
            const g=store.getGraph();
            if(g){
              const unique=[...new Map(seeds.map(s=>[s.path+':'+s.start,s])).values()].slice(0,5);
              const links=unique.flatMap(s=>linkedCallSites(g,s,docs,query)).sort((a,b)=>b.score-a.score||a.start-b.start);
              for(const ref of links){const hit=makeLink(ref);if(hit){linkedHits.push(hit);break;}}
            }
          }
          const connected=connectedEnabled&&holder.relations && !dedicatedDecision ? composeConnectedEvidence(holder.relations,docs,candidates.terms,
            [...choices].sort((a,b)=>b.score-a.score),base,topK,holder.compositionSyntax??=newEvidenceSyntaxCache()) : [];
          const conditional=failureOutcomes(docs,query).map(makeLink).filter((r):r is SearchResult=>!!r);
          const seenTerms=new Set<string>(), owners=new Set<string>(), fileCounts=new Map<string,number>();
          for(let rank=0;rank<6 && choices.length;rank++) {
            const score=(c:typeof choices[number])=> {
              let bridge=0;
              for(const ref of c.refs)if(seenRefs.has(ref) && (refFiles.get(ref)?.size??0)>1)bridge+=1/(refFiles.get(ref)!.size);
              return c.score*(1+(fileCounts.has(c.hit.path)?0:Math.min(.58,bridge*.22)))*(1 + .12*c.terms.filter(t=>!seenTerms.has(t)).length/Math.max(1,c.terms.length))
              / (1+.14*(fileCounts.get(c.hit.path)??0)+.35*Number(owners.has(c.owner)));
            };
            choices.sort((a,b)=>score(b)-score(a) || a.hit.path.localeCompare(b.hit.path));
            const selected=choices.shift()!;
            const [a,b]=selected.hit.lines!.split('-').map(Number), priorRegions=seenRegions.get(selected.hit.path)??[];
            if (seenText.has(selected.hit.content) || priorRegions.some(([x,y])=>Math.max(0,Math.min(b,y)-Math.max(a,x)+1)>.65*Math.min(b-a+1,y-x+1)) || (fileCounts.get(selected.hit.path)??0)>=2){rank--;continue;}
            if(!rank)companion=selected.companion;
            selected.refs.forEach(r=>seenRefs.add(r));seenText.add(selected.hit.content);priorRegions.push([a,b]);seenRegions.set(selected.hit.path,priorRegions);
            for(const t of selected.terms)seenTerms.add(t);
            owners.add(selected.owner);fileCounts.set(selected.hit.path,(fileCounts.get(selected.hit.path)??0)+1);
            selected.hit.relevanceScore=selected.score/(.65+selected.score);
            behaviorHits.push(selected.hit);
          }
          if(facetHits.length)behaviorHits.unshift(...facetHits);
          if(linkedHits.length)behaviorHits.unshift(...linkedHits);
          if(conditional.length){
            // Keep the unchecked/backend selection and the actual recovery
            // routine; don't fill all five slots with health/reporting wrappers.
            const chooser=behaviorHits.find(r=>/\bif\s*\([^)]{2,240}\)\s*\{?\s*[\w.]+\.(?:push|add|append)\s*\(/.test(r.content) && !/health|status|diagnostic/i.test(r.path));
            behaviorHits.splice(1,0,...conditional,...(chooser?[chooser]:[]));
          }
          if(connected.length>=2){
            // A connected cluster is complementary evidence, not a license to
            // replace independently useful implementations (including disjoint
            // decisions in the same file). Promote a cluster only when it
            // supplies a source file missing from the requested coverage, and
            // retain the strongest prior regions within the same result cap.
            const earlier=behaviorHits.slice();
            const firstPaths=new Set([...new Set(earlier.slice(0,topK).map(h=>h.path))].slice(0,options?.fileLimit??topK));
            const guards=earlier.slice(0,Math.min(8,topK)).filter(h=>containsGuardEffect(h.content));
            const strongPrior=[...linkedHits,...conditional,...guards];
            const overlaps=(h:SearchResult,prior:SearchResult)=>{
              if(prior.path!==h.path)return false;
              const [a,b]=(h.lines??'').split('-').map(Number);
              const [x,y]=(prior.lines??'').split('-').map(Number);
              return Math.min(b,y)-Math.max(a,x)+1>=Math.min(b-a+1,y-x+1)*.5;
            };
            const sharesVerifiedRole=connected.some(h=>strongPrior.some(prior=>overlaps(h,prior)));
            const independentGuards=guards.filter(g=>!connected.some(h=>overlaps(h,g)));
            // An unrelated structural cluster must not outrank a previously
            // established, verified decision/exception/caller proof merely
            // because its file would be the sixth in the original results.
            const addsPath=connected.some(h=>!firstPaths.has(h.path))&&
              (!strongPrior.length||sharesVerifiedRole)&&independentGuards.length+connected.length<=topK;
            const keep=Math.min(Math.max(2,independentGuards.length),Math.max(0,topK-connected.length),
              Math.max(0,(options?.fileLimit??topK)-new Set(connected.map(h=>h.path)).size));
            const prefix:SearchResult[]=[];
            for(const row of [...independentGuards,...earlier]){
              if(prefix.length>=keep)break;
              if(!prefix.includes(row)&&(!prefix.some(h=>h.path===row.path)||independentGuards.includes(row)))prefix.push(row);
            }
            // A lexical filler and a second nearly identical result must not
            // consume the slot reserved for the last linked implementation.
            const selected=addsPath?[...prefix,...connected,...earlier.filter(h=>!prefix.includes(h))]:[...earlier,...connected];
            if(addsPath)promotedEvidenceCount=Math.min(topK,prefix.length+connected.length);
            behaviorHits.length=0;
            for(const row of selected){
              const [a,b]=(row.lines??'').split('-').map(Number);
              const covered=behaviorHits.findIndex(h=>{
                if(h.path!==row.path)return false;
                const [x,y]=(h.lines??'').split('-').map(Number);
                return a>=x&&b<=y;
              });
              if(covered>=0)continue;
              const contained=behaviorHits.findIndex(h=>{
                if(h.path!==row.path)return false;
                const [x,y]=(h.lines??'').split('-').map(Number);
                return x>=a&&y<=b;
              });
              // Preserve the earlier rank, but wider verified source can add
              // the adjacent condition/effect. Partial/disjoint overlap is
              // kept rather than treating one range as proof of the other.
              if(contained>=0){
                behaviorHits[contained]={...row,relevanceScore:Math.max(row.relevanceScore??0,behaviorHits[contained].relevanceScore??0)};
              }else{
                behaviorHits.push(row);
              }
            }
          }
          if(hintHits.length){
            const nominated:SearchResult[]=[];
            for(const {hit} of hintHits.sort((a,b)=>b.score-a.score)){
              if(nominated.some(r=>r.path===hit.path))continue;
              const [a,b]=(hit.lines??'').split('-').map(Number);
              if(behaviorHits.some(r=>{const [x,y]=(r.lines??'').split('-').map(Number);return r.path===hit.path&&a>=x&&b<=y;}))continue;
              nominated.push(hit);if(nominated.length>=2)break;
            }
            // The optional direct-passage lane repairs missing lexical
            // anchors without displacing established linked/exception/guard
            // proof. It contributes a bounded pair ahead of weak fillers.
            if(nominated.length){
              const priorProof=connected.length||linkedHits.length||conditional.length||behaviorHits.slice(0,2).some(h=>containsGuardEffect(h.content));
              const position=priorProof?Math.min(Math.max(3,promotedEvidenceCount),behaviorHits.length):Math.min(1,behaviorHits.length);
              behaviorHits.splice(position,0,...nominated);
              promotedEvidenceCount=Math.max(promotedEvidenceCount,Math.min(topK,position+nominated.length));
            }
          }
          if(companion&&!facets.length&&!behaviorHits.some(r=>r.path===companion!.path && r.lines===companion!.lines)){
            companion.relevanceScore=(behaviorHits[0]?.relevanceScore??0)*.92; behaviorHits.splice(3,0,companion);
          }
        }
      }
      // Don't scan and parse unrelated declaration snippets before a body
      // search; only fall back to verified declarations when no body survived.
      if (!behaviorHits.length && !dedicatedDecision) {
        for (const site of sites) {
          const item = await inspect(site.path, site);
          if (item) {
            hits.push(item.hit); paths.add(site.path);
            if (hits.length >= wanted) break;
          }
        }
      }
      // When identifier/path concepts are insufficient, use a bounded second
      // local keyword window with only meaningful terms and verify definitions
      // in its strongest files. No whole-repository reread or external model.
      if (!('exact' in plan) && !plan.shortLabel && !behaviorHits.length && !dedicatedDecision && hits.length < wanted && plan.concepts.length >= 3 && verified()) {
        const originalDiagnostics = this.getLastSearchDiagnostics();
        try {
          const secondary = await this.keywordFallbackSearch(plan.concepts.join(' '), 18, {
            ...options, bypassCache: false,
          });
          const extra = [];
          for (const result of secondary) {
            if (!catalog.byPath.has(result.path)) continue;
            const item = await inspect(result.path);
            if (item && item.score >= 0.65) extra.push(item);
          }
          extra.sort((a,b) => b.score - a.score || a.hit.path.localeCompare(b.hit.path));
          for (const item of extra) {
            if (hits.length >= wanted) break;
            item.hit.relevanceScore = 0.9 - hits.length * 0.04;
            hits.push(item.hit); paths.add(item.hit.path);
          }
        } finally {
          this.setLastSearchDiagnostics(originalDiagnostics);
        }
      }
      options?.signal?.throwIfAborted();
      const after = store.getSnapshot();
      if (!verified() || definitionGraphProof(after, this.indexStatus.currentGenerationFingerprint,
          this.indexStatus.indexedGenerationFingerprint) !== proof ||
          after.manifest_generation_fingerprint !== snapshot.manifest_generation_fingerprint ||
          after.source_fingerprint !== snapshot.source_fingerprint || after.updated_at !== snapshot.updated_at ||
          after.graph_status !== 'ready' || after.degraded_reason) return accessCurrent() ? base : [];
      if (behaviorHits.length) {
        const combined: SearchResult[] = [], seen = new Set<string>();
        const append = (r: SearchResult) => {
          const k = r.path+'\0'+r.lines;
          if (!seen.has(k)) { seen.add(k); combined.push(r); }
        };
        // Keep an already verified dedicated decision first. Otherwise body
        // intervals should outrank isolated headings for behavioral questions.
        const decision = questionFacets(query).length?undefined:base.find(r=>r.decisionPassage);
        // Keep independent, already retrieved evidence in the answer rather
        // than suppressing an entire source whenever a body matched.
        const fromBase=base.find(r=>!behaviorHits.some(h=>h.path===r.path)&&!['docs','tests','artifacts','scripts','evals'].includes(r.path.split('/')[0]) &&
          /\.(?:[cm]?[jt]sx?|rs|go|py|java|kt|cs|c|cpp|h)$/i.test(r.path));
        const windowSize=Math.max(questionFacets(query).length?5:4,promotedEvidenceCount);
        const merged=[...(decision?[decision]:[]),...behaviorHits.slice(0,windowSize),...(fromBase?[fromBase]:[]),...behaviorHits.slice(windowSize),...hits,...base];
        // The experimental lanes share the existing output budget. Normalize
        // overlaps across all contributing routes, then refill distinct files.
        // Default and opt-in dedicated decision routes remain unchanged.
        if(!dedicatedDecision&&(connectedEnabled||envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false)))
          return selectDiverseEvidence(merged,verifiedEvidenceDocs,topK);
        for(const r of merged){
          const [a,b]=(r.lines??'').split('-').map(Number);
          if(combined.some(h=>{const [x,y]=(h.lines??'').split('-').map(Number);
            return r.path===h.path && a>=x && b<=y;}))continue;
          append(r);
        }
        return combined.slice(0,topK);
      }
      if (!hits.length) return base;
      return [...hits, ...alternates, ...base.filter(r => !paths.has(r.path))].slice(0, topK);
    } catch {
      options?.signal?.throwIfAborted();
      return accessCurrent() ? base : [];
    }
  }

  /**
   * Deterministic local retrieval path for internal callers that should not depend on provider output format.
   */
  async localKeywordSearch(
    query: string,
    topK: number = 10,
    options?: {
      bypassCache?: boolean;
      includePaths?: string[];
      excludePaths?: string[];
      signal?: AbortSignal;
    }
  ): Promise<SearchResult[]> {
    const accessCurrent = this.captureLookupAccessScope();
    if (!accessCurrent()) return [];
    const results = await this.keywordFallbackSearch(query, topK, {
      bypassCache: options?.bypassCache,
      includePaths: options?.includePaths,
      excludePaths: options?.excludePaths,
      signal: options?.signal,
    });
    const rescued = await this.rescueExactGraphDefinition(query, results, topK, options);
    return accessCurrent() ? rescued : [];
  }

  /**
   * Deterministic symbol-first navigation path for identifier-style lookups.
   * This intentionally bypasses semantic providers and relies on local exact/symbol-aware ranking.
   */
  async symbolSearch(
    symbol: string,
    topK: number = 10,
    options?: { bypassCache?: boolean; includePaths?: string[]; excludePaths?: string[] }
  ): Promise<SearchResult[]> {
    const trimmedSymbol = symbol.trim();
    this.setLastSymbolNavigationDiagnostics(null);
    if (!trimmedSymbol) {
      return [];
    }

    const scopeCurrent = this.captureRestrictedSymbolScope();
    if (!scopeCurrent()) return [];
    const graphState = await this.getGraphNavigationSnapshot();
    if (!scopeCurrent()) return [];
    let stale = false;
    if (graphState.payload) {
      const scope = normalizePathScopeInput({
        includePaths: options?.includePaths,
        excludePaths: options?.excludePaths,
      });
      const matchingSymbols = graphState.payload.symbols
        .filter((candidate) => {
          if (!matchesNormalizedPathScope(candidate.path, scope)) {
            return false;
          }
          if (candidate.name === trimmedSymbol) {
            return true;
          }
          if (candidate.name.toLowerCase() === trimmedSymbol.toLowerCase()) {
            return true;
          }
          return candidate.name.includes(trimmedSymbol);
        })
        .map((candidate) => ({
          symbol: candidate,
          definition: this.findDefinitionRecordForSymbol(graphState.payload!, candidate.id),
        }))
        .filter((candidate) => candidate.definition)
        .sort((left, right) => {
          const leftExact = left.symbol.name === trimmedSymbol ? 2 : left.symbol.name.toLowerCase() === trimmedSymbol.toLowerCase() ? 1 : 0;
          const rightExact = right.symbol.name === trimmedSymbol ? 2 : right.symbol.name.toLowerCase() === trimmedSymbol.toLowerCase() ? 1 : 0;
          if (rightExact !== leftExact) return rightExact - leftExact;
          const leftScore = this.scoreGraphPath(left.symbol.path) - left.symbol.start_line / 50;
          const rightScore = this.scoreGraphPath(right.symbol.path) - right.symbol.start_line / 50;
          if (rightScore !== leftScore) return rightScore - leftScore;
          return left.symbol.path.localeCompare(right.symbol.path);
        });

      if (matchingSymbols.length > 0) {
        const limited = matchingSymbols.slice(0, Math.max(1, Math.min(50, Math.floor(topK))));
        const scored = limited.map((entry, index) => {
          const exactness = entry.symbol.name === trimmedSymbol ? 40 : entry.symbol.name.toLowerCase() === trimmedSymbol.toLowerCase() ? 20 : 10;
          return {
            entry,
            score: Math.max(1, 100 + exactness + this.scoreGraphPath(entry.symbol.path) - entry.symbol.start_line / 50 - index),
          };
        });
        const maxScore = Math.max(...scored.map((entry) => entry.score));
        const snippets = await this.liveGraphSnippets(graphState.payload, scored.map(({ entry }) => ({
          path: entry.symbol.path, name: entry.symbol.name,
          line: entry.definition!.start_line, end: entry.definition!.end_line,
        })));
        if (snippets && scopeCurrent() && graphState.isCurrent?.() !== false) {
          this.setLastSymbolNavigationDiagnostics(
            this.buildSymbolNavigationDiagnostics('symbol_search', 'graph', graphState, null)
          );
          return scored.map(({ entry, score }, index) => ({
            path: this.normalizeGraphPath(entry.symbol.path),
            content: snippets[index].snippet,
            lines: `${entry.definition!.start_line}-${entry.definition!.end_line}`,
            relevanceScore: maxScore > 0 ? Math.max(0, Math.min(1, score / maxScore)) : 0,
            matchType: 'keyword' as const,
            retrievedAt: new Date().toISOString(),
            chunkId: `${this.normalizeGraphPath(entry.symbol.path)}#graph-symbol-${entry.definition!.start_line}`,
          }));
        }
        stale = true;
      }
    }

    const fallbackReason = stale ? 'graph_stale' : graphState.payload
      ? (scopeApplied({ includePaths: options?.includePaths, excludePaths: options?.excludePaths }) ? 'graph_scope_filtered' : 'graph_symbol_not_found')
      : graphState.fallbackReason;
    const results = await this.symbolFallback(trimmedSymbol, topK, options, stale);
    this.setLastSymbolNavigationDiagnostics(
      this.buildSymbolNavigationDiagnostics('symbol_search', 'heuristic_fallback', graphState, fallbackReason)
    );
    return scopeCurrent() ? results : [];
  }

  /**
   * Deterministic local reference lookup for known identifiers.
   * Returns non-declaration usages only, keeping navigation focused on call sites and consumers.
   */
  async symbolReferencesSearch(
    symbol: string,
    topK: number = 10,
    options?: { bypassCache?: boolean; includePaths?: string[]; excludePaths?: string[] }
  ): Promise<SearchResult[]> {
    const trimmedSymbol = symbol.trim();
    this.setLastSymbolNavigationDiagnostics(null);
    if (!trimmedSymbol) {
      return [];
    }

    const scopeCurrent = this.captureRestrictedSymbolScope();
    if (!scopeCurrent()) return [];
    const graphState = await this.getGraphNavigationSnapshot();
    if (!scopeCurrent()) return [];
    let stale = false;
    if (graphState.payload) {
      const scope = normalizePathScopeInput({
        includePaths: options?.includePaths,
        excludePaths: options?.excludePaths,
      });
      const definitionBySymbolId = new Map(
        graphState.payload.definitions.map((definition) => [definition.symbol_id, definition] as const)
      );
      const referenceCandidates = graphState.payload.references
        .filter((reference) =>
          reference.symbol_name === trimmedSymbol
          && matchesNormalizedPathScope(reference.path, scope)
          && !(
            reference.symbol_id
            && reference.source_symbol_id === reference.symbol_id
            && reference.line === (definitionBySymbolId.get(reference.symbol_id)?.start_line ?? -1)
          )
        )
        .map((reference) => {
          const definition = reference.symbol_id ? definitionBySymbolId.get(reference.symbol_id) ?? null : null;
          let score = 60 + reference.confidence * 20 + this.scoreGraphPath(reference.path);
          if (reference.source_symbol_id) score += 10;
          if (definition && definition.path !== reference.path) score += 12;
          return { reference, score };
        })
        .sort((left, right) => right.score - left.score || left.reference.path.localeCompare(right.reference.path) || left.reference.line - right.reference.line)
        .slice(0, Math.max(1, Math.min(50, Math.floor(topK))));

      if (referenceCandidates.length > 0) {
        const maxScore = Math.max(...referenceCandidates.map((entry) => entry.score));
        const snippets = await this.liveGraphSnippets(graphState.payload, referenceCandidates.map(({ reference }) => ({
          path: reference.path, name: reference.symbol_name, line: reference.line,
        })));
        if (snippets && scopeCurrent() && graphState.isCurrent?.() !== false) {
          this.setLastSymbolNavigationDiagnostics(
            this.buildSymbolNavigationDiagnostics('symbol_references', 'graph', graphState, null)
          );
          return referenceCandidates.map(({ reference, score }, index) => ({
            path: this.normalizeGraphPath(reference.path),
            content: snippets[index].snippet,
            lines: `${snippets[index].startLine}-${snippets[index].endLine}`,
            relevanceScore: maxScore > 0 ? Math.max(0, Math.min(1, score / maxScore)) : 0,
            matchType: 'keyword' as const,
            retrievedAt: new Date().toISOString(),
            chunkId: `${this.normalizeGraphPath(reference.path)}#graph-ref-L${reference.line}`,
          }));
        }
        stale = true;
      }
    }

    const fallbackReason = stale ? 'graph_stale' : graphState.payload ? 'graph_reference_not_found' : graphState.fallbackReason;
    const candidateLimit = Math.min(Math.max(topK * 12, 60), 200);
    const keywordCandidates = await this.symbolFallback(trimmedSymbol, candidateLimit, options, stale);
    if (!stale && keywordCandidates.length === 0) return [];
    const symbolPattern = buildSymbolUsagePattern(trimmedSymbol);
    const retrievedAt = new Date().toISOString();
    const candidates: Array<SearchResult & { __score: number }> = [];
    const seenPaths = new Set<string>();

    for (const keywordCandidate of keywordCandidates) {
      if (!scopeCurrent()) return [];
      const filePath = keywordCandidate.path;
      if (seenPaths.has(filePath)) {
        continue;
      }
      seenPaths.add(filePath);

      let content: string;
      try {
        content = await this.getFile(filePath);
      } catch {
        continue;
      }

      const lines = content.split(/\r?\n/);
      let firstReferenceLineIndex = -1;
      let hitCount = 0;

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!symbolPattern.test(line)) {
          continue;
        }
        if (isDeclarationLikeSymbolLine(line, trimmedSymbol) && !(stale && isStandaloneSymbolCall(lines, index, trimmedSymbol))) {
          continue;
        }
        if (firstReferenceLineIndex === -1) {
          firstReferenceLineIndex = index;
        }
        hitCount += 1;
      }

      if (firstReferenceLineIndex === -1) {
        continue;
      }

      const snippet = buildSymbolReferenceSnippet(content, firstReferenceLineIndex);
      const normalizedPath = filePath.replace(/\\/g, '/');
      let score = hitCount * 10 + Math.round((keywordCandidate.relevanceScore ?? keywordCandidate.score ?? 0) * 20);
      if (normalizedPath.startsWith('src/')) score += 12;
      if (normalizedPath.startsWith('tests/') || normalizedPath.startsWith('test/')) score += 6;
      if (/\/__tests__\//.test(normalizedPath)) score += 3;

      candidates.push({
        path: normalizedPath,
        content: snippet.snippet,
        lines: `${snippet.startLine}-${snippet.endLine}`,
        relevanceScore: undefined,
        matchType: 'keyword',
        retrievedAt,
        chunkId: `${normalizedPath}#ref-L${firstReferenceLineIndex + 1}`,
        __score: score,
      });
    }

    if (candidates.length === 0) {
      this.setLastSymbolNavigationDiagnostics(
        this.buildSymbolNavigationDiagnostics(
          'symbol_references',
          'heuristic_fallback',
          graphState,
          fallbackReason
        )
      );
      return [];
    }

    const maxScore = Math.max(...candidates.map((candidate) => candidate.__score));
    const results = candidates
      .sort((a, b) => b.__score - a.__score || a.path.localeCompare(b.path))
      .slice(0, Math.max(1, Math.min(50, Math.floor(topK))))
      .map(({ __score, ...result }) => ({
        ...result,
        relevanceScore: maxScore > 0 ? Math.max(0, Math.min(1, __score / maxScore)) : 0,
      }));
    this.setLastSymbolNavigationDiagnostics(
      this.buildSymbolNavigationDiagnostics(
        'symbol_references',
        'heuristic_fallback',
        graphState,
        fallbackReason
      )
    );
    return scopeCurrent() ? results : [];
  }

  /**
   * Deterministic single-result symbol definition lookup.
   * Returns the single best canonical declaration site for a known identifier.
   */
  async symbolDefinition(
    symbol: string,
    options?: { bypassCache?: boolean; includePaths?: string[]; excludePaths?: string[]; languageHint?: string }
  ): Promise<SymbolDefinitionResult> {
    const trimmedSymbol = symbol.trim();
    this.setLastSymbolNavigationDiagnostics(null);
    if (!trimmedSymbol) {
      return { found: false, symbol: trimmedSymbol };
    }

    const scopeCurrent = this.captureRestrictedSymbolScope();
    if (!scopeCurrent()) return { found: false, symbol: trimmedSymbol };
    const graphState = await this.getGraphNavigationSnapshot();
    if (!scopeCurrent()) return { found: false, symbol: trimmedSymbol };
    let stale = false;
    if (graphState.payload) {
      const scope = normalizePathScopeInput({
        includePaths: options?.includePaths,
        excludePaths: options?.excludePaths,
      });
      const definitionCandidates = graphState.payload.symbols
        .filter((candidate) =>
          candidate.name === trimmedSymbol
          && matchesNormalizedPathScope(candidate.path, scope)
        )
        .map((candidate) => ({
          symbol: candidate,
          definition: this.findDefinitionRecordForSymbol(graphState.payload!, candidate.id),
        }))
        .filter((candidate) => candidate.definition)
        .map((candidate) => {
          let score = 100;
          if (candidate.symbol.name === trimmedSymbol) score += 50;
          if (candidate.symbol.kind !== 'unknown') score += 40;
          score += this.scoreGraphPath(candidate.symbol.path);
          score -= Math.min(15, candidate.symbol.start_line / 50);
          return { ...candidate, score };
        })
        .sort((left, right) =>
          right.score - left.score
          || left.symbol.path.localeCompare(right.symbol.path)
          || left.symbol.start_line - right.symbol.start_line
        );

      if (definitionCandidates.length > 0) {
        const best = definitionCandidates[0]!;
        const snippets = await this.liveGraphSnippets(graphState.payload, [{
          path: best.symbol.path, name: best.symbol.name, line: best.definition!.start_line, end: best.definition!.end_line,
        }]);
        if (snippets && scopeCurrent() && graphState.isCurrent?.() !== false) {
          const metadata = this.buildSymbolNavigationDiagnostics('symbol_definition', 'graph', graphState, null);
          this.setLastSymbolNavigationDiagnostics(metadata);
          return {
            found: true,
            symbol: trimmedSymbol,
            file: this.normalizeGraphPath(best.symbol.path),
            line: best.definition!.start_line,
            column: 1,
            kind: classifySymbolDefinitionKind(snippets[0].snippet, trimmedSymbol) || 'unknown',
            snippet: snippets[0].snippet,
            score: Math.round(best.score * 100) / 100,
            metadata,
          };
        }
        stale = true;
      }
    }

    const fallbackReason = stale ? 'graph_stale' : graphState.payload ? 'graph_definition_not_found' : graphState.fallbackReason;
    const candidateLimit = 200;
    const keywordCandidates = await this.symbolFallback(trimmedSymbol, candidateLimit, options, stale);
    if (keywordCandidates.length === 0) {
      const metadata = this.buildSymbolNavigationDiagnostics(
        'symbol_definition',
        'heuristic_fallback',
        graphState,
        fallbackReason
      );
      this.setLastSymbolNavigationDiagnostics(metadata);
      return { found: false, symbol: trimmedSymbol, metadata };
    }

    const symbolPattern = buildSymbolUsagePattern(trimmedSymbol);

    type DeclarationCandidate = {
      path: string;
      lineIndex: number;
      column: number;
      kind: SymbolDefinitionKind;
      exactCase: boolean;
      isImport: boolean;
      snippet: string;
      snippetStart: number;
      snippetEnd: number;
    };
    const declarations: DeclarationCandidate[] = [];
    const seenPaths = new Set<string>();

    for (const keywordCandidate of keywordCandidates) {
      if (!scopeCurrent()) return { found: false, symbol: trimmedSymbol };
      const filePath = keywordCandidate.path;
      if (seenPaths.has(filePath)) {
        continue;
      }
      seenPaths.add(filePath);

      let content: string;
      try {
        content = await this.getFile(filePath);
      } catch {
        continue;
      }

      const lines = content.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!symbolPattern.test(line)) {
          continue;
        }
        if (!isDeclarationLikeSymbolLine(line, trimmedSymbol)) {
          continue;
        }

        const trimmedLine = line.trim();
        const isImport = /^import\b/.test(trimmedLine);
        if (stale) {
          // The old declaration vanished. A quoted signature, comment,
          // import or bare invocation must not become its replacement.
          const header = extractDeclarationMetadata(trimmedLine);
          const method = /^(?:(?:async|get|set)\s+)?\*?([\w$]+)\s*\(/.exec(trimmedLine)?.[1];
          if (header.symbolName !== trimmedSymbol && method !== trimmedSymbol) continue;
          if ((header.symbolKind === 'method' || method === trimmedSymbol) &&
              !/\)\s*(?::[^;{}]*)?\s*\{/.test(trimmedLine)) continue;
        }
        const exactCase = line.includes(trimmedSymbol);
        const kind = isImport ? 'unknown' : classifySymbolDefinitionKind(line, trimmedSymbol);
        const columnIndex = line.indexOf(trimmedSymbol);
        const snippet = buildSymbolReferenceSnippet(content, index);
        const normalizedPath = filePath.replace(/\\/g, '/');

        declarations.push({
          path: normalizedPath,
          lineIndex: index,
          column: columnIndex >= 0 ? columnIndex + 1 : 1,
          kind,
          exactCase,
          isImport,
          snippet: snippet.snippet,
          snippetStart: snippet.startLine,
          snippetEnd: snippet.endLine,
        });
        break;
      }
    }

    if (declarations.length === 0) {
      const metadata = this.buildSymbolNavigationDiagnostics(
        'symbol_definition',
        'heuristic_fallback',
        graphState,
        fallbackReason
      );
      this.setLastSymbolNavigationDiagnostics(metadata);
      return { found: false, symbol: trimmedSymbol, metadata };
    }

    const scoreFor = (candidate: DeclarationCandidate): number => {
      let score = 0;
      if (!candidate.isImport && candidate.kind !== 'unknown') score += 100;
      if (candidate.exactCase) score += 50;
      const normalized = candidate.path;
      if (normalized.startsWith('src/')) score += 30;
      if (normalized.startsWith('tests/') || normalized.startsWith('test/')) score -= 10;
      if (/\/__tests__\//.test(normalized)) score -= 5;
      if (normalized.includes('node_modules/')) score -= 50;
      score -= Math.min(20, normalized.length / 8);
      score -= Math.min(15, candidate.lineIndex / 50);
      return score;
    };

    const ranked = declarations
      .map((candidate) => ({ candidate, score: scoreFor(candidate) }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const aSrc = a.candidate.path.startsWith('src/') ? 0 : 1;
        const bSrc = b.candidate.path.startsWith('src/') ? 0 : 1;
        if (aSrc !== bSrc) return aSrc - bSrc;
        if (a.candidate.path.length !== b.candidate.path.length) {
          return a.candidate.path.length - b.candidate.path.length;
        }
        if (a.candidate.lineIndex !== b.candidate.lineIndex) {
          return a.candidate.lineIndex - b.candidate.lineIndex;
        }
        return a.candidate.path.localeCompare(b.candidate.path);
      });

    if (!scopeCurrent()) return { found: false, symbol: trimmedSymbol };
    const best = ranked[0];
    const metadata = this.buildSymbolNavigationDiagnostics(
      'symbol_definition',
      'heuristic_fallback',
      graphState,
      fallbackReason
    );
    this.setLastSymbolNavigationDiagnostics(metadata);
    return {
      found: true,
      symbol: trimmedSymbol,
      file: best.candidate.path,
      line: best.candidate.lineIndex + 1,
      column: best.candidate.column,
      kind: best.candidate.kind,
      snippet: best.candidate.snippet,
      score: Math.round(best.score * 100) / 100,
      metadata,
    };
  }

  private async searchResultsForLookupIntent(
    lookup: LookupIntentResolution,
    scope?: NormalizedPathScope,
    options?: { bypassCache?: boolean }
  ): Promise<LookupRouteAttempt> {
    const bypassCache = options?.bypassCache === true;
    if (!lookup.symbol || lookup.intent === 'discovery') {
      return {
        results: [],
        selectedRoute: 'semantic_fallback',
        symbolHit: false,
        declarationHit: false,
        parserSource: null,
        parserProvenance: [],
        downgradeReason: null,
        fallbackReason: 'lookup_route_error',
        oversizedFileOutcome: null,
      };
    }

    if (lookup.intent === 'references') {
      const references = await this.symbolReferencesSearch(lookup.symbol, 10, {
        bypassCache,
        includePaths: scope?.includePaths,
        excludePaths: scope?.excludePaths,
      });
      return references.length > 0
        ? {
            results: references,
            selectedRoute: 'lookup_references',
            symbolHit: true,
            declarationHit: false,
            parserSource: null,
            parserProvenance: [],
            downgradeReason: null,
            fallbackReason: null,
            oversizedFileOutcome: null,
          }
        : {
            results: [],
            selectedRoute: 'semantic_fallback',
            symbolHit: false,
            declarationHit: false,
            parserSource: null,
            parserProvenance: [],
            downgradeReason: null,
            fallbackReason: 'lookup_symbol_not_found',
            oversizedFileOutcome: null,
          };
    }

    const definition = await this.symbolDefinition(lookup.symbol, {
      bypassCache,
      includePaths: scope?.includePaths,
      excludePaths: scope?.excludePaths,
    });
    if (!definition.found) {
      return {
        results: [],
        selectedRoute: 'semantic_fallback',
        symbolHit: false,
        declarationHit: false,
        parserSource: null,
        parserProvenance: [],
        downgradeReason: null,
        fallbackReason: 'lookup_symbol_not_found',
        oversizedFileOutcome: null,
      };
    }

    const hydrated = await this.hydrateDefinitionSearchResult(definition, {
      requireBody: lookup.intent === 'body',
    });
    if (!hydrated.result) {
      return {
        results: [],
        selectedRoute: 'semantic_fallback',
        symbolHit: true,
        declarationHit: false,
        parserSource: hydrated.parserSource,
        parserProvenance: hydrated.parserProvenance,
        downgradeReason: hydrated.downgradeReason,
        fallbackReason: lookup.intent === 'body' ? 'lookup_body_unavailable' : 'lookup_route_error',
        oversizedFileOutcome: null,
      };
    }

    return {
      results: [hydrated.result],
      selectedRoute: lookup.intent === 'body' ? 'lookup_body' : 'lookup_definition',
      symbolHit: true,
      declarationHit: hydrated.declarationHit,
      parserSource: hydrated.parserSource,
      parserProvenance: hydrated.parserProvenance,
      downgradeReason: hydrated.downgradeReason,
      fallbackReason: null,
      oversizedFileOutcome: null,
    };
  }

  private async hydrateDefinitionSearchResult(
    definition: Extract<SymbolDefinitionResult, { found: true }>,
    options?: { requireBody?: boolean }
  ): Promise<HydratedDefinitionSearchResult> {
    const normalizedPath = definition.file.replace(/\\/g, '/');

    try {
      const content = await this.getFile(normalizedPath);
      const { chunk: declarationChunk, parserProvenance } = this.findDeclarationChunkForSymbol(
        content,
        normalizedPath,
        definition.symbol,
        definition.line
      );
      if (declarationChunk && (!options?.requireBody || this.chunkContainsBody(declarationChunk))) {
        const hydrated = this.clampDeclarationChunk(declarationChunk);
        return {
          result: {
            path: normalizedPath,
            content: hydrated.content,
            lines: hydrated.lines,
            relevanceScore: 1,
            matchType: 'keyword',
            retrievedAt: new Date().toISOString(),
            chunkId: declarationChunk.chunkId,
          },
          declarationHit: true,
          parserSource: declarationChunk.parserSource ?? null,
          parserProvenance,
          downgradeReason: null,
        };
      }

      if (options?.requireBody) {
        return {
          result: null,
          declarationHit: false,
          parserSource: declarationChunk?.parserSource ?? null,
          parserProvenance,
          downgradeReason: null,
        };
      }
    } catch {
      // Fall back to the deterministic definition snippet below.
    }

    if (options?.requireBody) {
      return {
        result: null,
        declarationHit: false,
        parserSource: null,
        parserProvenance: [],
        downgradeReason: null,
      };
    }

    const lineCount = definition.snippet.split(/\r?\n/).length;
    const endLine = Math.max(definition.line, definition.line + lineCount - 1);
    return {
      result: {
        path: normalizedPath,
        content: definition.snippet,
        lines: `${definition.line}-${endLine}`,
        relevanceScore: 1,
        matchType: 'keyword',
        retrievedAt: new Date().toISOString(),
        chunkId: `${normalizedPath}#def-L${definition.line}`,
      },
      declarationHit: true,
      parserSource: null,
      parserProvenance: [],
      downgradeReason: 'definition_snippet',
    };
  }

  private findDeclarationChunkForSymbol(
    content: string,
    filePath: string,
    symbol: string,
    line: number
  ): { chunk: ChunkRecord | null; parserProvenance: string[] } {
    const normalizedPath = filePath.replace(/\\/g, '/');
    const parsers = [
      featureEnabled('retrieval_tree_sitter_v1') ? createTreeSitterChunkParser() : null,
      createHeuristicChunkParser(),
    ].filter(Boolean) as Array<{ id: string; parse: (source: string, options: { path: string }) => ChunkRecord[] }>;
    const parserProvenance = parsers.map((parser) => parser.id);

    for (const parser of parsers) {
      const chunks = parser.parse(content, { path: normalizedPath });
      const declarationChunks = chunks.filter((chunk) => chunk.kind === 'declaration');
      const exactWithLine = declarationChunks.find((chunk) =>
        chunk.symbolName === symbol && line >= chunk.startLine && line <= chunk.endLine
      );
      if (exactWithLine) {
        return { chunk: exactWithLine, parserProvenance };
      }

      const exact = declarationChunks.find((chunk) => chunk.symbolName === symbol);
      if (exact) {
        return { chunk: exact, parserProvenance };
      }

      const lineMatch = declarationChunks.find((chunk) => line >= chunk.startLine && line <= chunk.endLine);
      if (lineMatch) {
        return { chunk: lineMatch, parserProvenance };
      }
    }

    return { chunk: null, parserProvenance };
  }

  private chunkContainsBody(chunk: ChunkRecord): boolean {
    const lines = chunk.content.split(/\r?\n/).map((line) => line.trim());
    const trimmed = chunk.content.trim();
    if (lines.length <= 1) {
      return /=>|=[^=]|\{.*\}/.test(trimmed);
    }

    return lines.slice(1).some((line) => line.length > 0 && !/^[)}\]};,]+$/.test(line));
  }

  private clampDeclarationChunk(chunk: ChunkRecord): { content: string; lines: string } {
    let snippetLines = chunk.content.split(/\r?\n/);
    let truncated = false;

    if (snippetLines.length > MAX_HYDRATED_DECLARATION_LINES) {
      snippetLines = snippetLines.slice(0, MAX_HYDRATED_DECLARATION_LINES);
      truncated = true;
    }

    let snippetContent = snippetLines.join('\n').trimEnd();
    while (snippetContent.length > MAX_HYDRATED_DECLARATION_CHARS && snippetLines.length > 1) {
      snippetLines = snippetLines.slice(0, -1);
      snippetContent = snippetLines.join('\n').trimEnd();
      truncated = true;
    }

    if (truncated) {
      snippetContent = `${snippetContent}\n... [truncated: declaration body exceeds limit]`;
    }

    const endLine = Math.max(chunk.startLine, chunk.startLine + snippetLines.length - 1);
    return {
      content: snippetContent,
      lines: `${chunk.startLine}-${endLine}`,
    };
  }

  /**
   * Deterministic call-graph navigation for known function/method symbols.
   * Returns callers (call-sites) and/or callees (identifiers invoked inside the body)
   * based on local heuristics. Callee extraction supports brace-language bodies (TS/JS/Java/Go/C#);
   * non-brace languages (e.g., Python) yield empty callee bodies in v1.
   */
  async callRelationships(
    symbol: string,
    options?: {
      direction?: CallRelationshipDirection;
      topK?: number;
      bypassCache?: boolean;
      includePaths?: string[];
      excludePaths?: string[];
      languageHint?: string;
      declarationFile?: string;
      declarationLine?: number;
      declarationColumn?: number;
    }
  ): Promise<CallRelationshipsResult> {
    const trimmedSymbol = symbol.trim();
    const direction: CallRelationshipDirection = options?.direction ?? 'both';
    const topK = Math.max(1, Math.min(100, Math.floor(options?.topK ?? 20)));

    const empty: CallRelationshipsResult = {
      symbol: trimmedSymbol,
      callers: [],
      callees: [],
      metadata: {
        symbol: trimmedSymbol,
        direction,
        totalCallers: 0,
        totalCallees: 0,
      },
    };
    this.setLastSymbolNavigationDiagnostics(null);

    if (!trimmedSymbol) {
      return empty;
    }

    const lookupCurrent = this.captureLookupAccessScope();
    const scopeCurrent = this.captureRestrictedSymbolScope();
    const accessCurrent = () => lookupCurrent() && scopeCurrent();
    if (!accessCurrent()) return empty;
    const coverage = (callers: CallRelationshipsCallerEntry[], callees: CallRelationshipsCalleeEntry[], syntax: boolean) => ({
      direct_scope: syntax ? 'bound_named_and_typed_member_calls' : 'bounded_fallback_candidates',
      complete: false as const,
      possibly_truncated: callers.length >= topK || callees.length >= topK,
      distinct_caller_owners: direction !== 'callees' && callers.every(row => row.callerKey !== undefined)
        ? new Set(callers.map(row => JSON.stringify([row.file, row.callerKey]))).size : null,
      unresolved_and_external_excluded: syntax,
    });
    const graphState = await this.getGraphNavigationSnapshot();
    if (!accessCurrent()) return empty;
    let fallbackReason: SymbolNavigationFallbackReason = graphState.fallbackReason;
    const graph = graphState.payload;
    const anchor = options?.declarationFile !== undefined;
    const targetReceipt = (state: 'selected' | 'ambiguous' | 'not_found', rows: CallDeclaration[], bounded: boolean) =>
      ({ state, candidates: rows.slice(0, 16), bounded: bounded || rows.length > 16 });
    const emptyTarget = (state: 'ambiguous' | 'not_found', rows: CallDeclaration[], bounded: boolean, backend: SymbolNavigationBackend) => {
      if (!accessCurrent()) return empty;
      const reason = state === 'ambiguous' ? 'ambiguous_call_target' : 'graph_definition_not_found';
      const diag = this.buildSymbolNavigationDiagnostics('call_relationships', backend, graphState, reason);
      this.setLastSymbolNavigationDiagnostics(diag);
      return { ...empty, metadata: { ...empty.metadata, resolutionBackend:backend, graphStatus:diag.graph_status,
        graphDegradedReason:diag.graph_degraded_reason, fallbackReason:diag.fallback_reason,
        targetResolution:targetReceipt(state, rows, bounded), coverage:{...coverage([], [], false), direct_scope:'no_target_selected', distinct_caller_owners:null} } };
    };
    if (graph) {
      const scope = normalizePathScopeInput(options);
      const definitions = graph.symbols.filter(row => row.name === trimmedSymbol && matchesNormalizedPathScope(row.path, scope) &&
        (row.callable || row.kind === 'method' || row.start_column === undefined) &&
        matchesDeclaration({file:row.path,line:row.start_line,column:row.start_column},options));
      const candidates = definitions.map(r => ({file:r.path,line:r.start_line,column:r.start_column}));
      if (definitions.length > 1) {
        // Never disclose a persisted name/path without the same live scope and content proof as an edge.
        const sites = definitions.slice(0, 16).map(r => ({path:r.path, name:r.name, line:r.start_line}));
        if (await this.liveGraphSnippets(graph,sites) && graphState.isCurrent?.() !== false) return emptyTarget('ambiguous', candidates, false, 'graph');
      }
      const target = definitions.length === 1 ? definitions[0] : undefined;
      const syntaxDefinition = !!target && target.start_column !== undefined;
      // Ambiguous/stale/absent anchored targets fall through to live resolution.
      const canSelect = definitions.length < 2 && (!anchor || !!target);
      const incoming = !canSelect || direction === 'callees' ? [] : this.selectGraphCallers(graph, trimmedSymbol, topK, scope, target);
      const outgoing = !canSelect || direction === 'callers' ? [] : this.selectGraphCallees(graph, trimmedSymbol, topK, scope, target);
      // A syntax-backed definition has an explicit empty direct-callee result
      // rather than switching to an inconsistent raw-text built-in scan.
      // Incoming absence still uses a bounded live scan; verifying only the
      // definition cannot prove another file did not acquire a new call.
      if (incoming.length || outgoing.length || (syntaxDefinition && direction === 'callees')) {
        const edges = [...incoming, ...outgoing].map(entry => entry.edge);
        const proof = edges.length ? await this.liveCallSnippets(graph, edges, scope)
          : syntaxDefinition && await this.liveGraphSnippets(graph, [{path: definitions[0].path,
              name: definitions[0].name, line: definitions[0].start_line, end: definitions[0].end_line}])
            ? [] : 'graph_stale';
        if (Array.isArray(proof) && graphState.isCurrent?.() !== false) {
          const callers = incoming.map(({ file, line, score, callerSymbol, edge }, i) => ({
            file, line, snippet: proof[i].snippet, score, callerSymbol, column: edge.column, callerKey: edge.owner_identity,
          }));
          const callees = outgoing.map(({ file, line, score, calleeSymbol, edge }, i) => ({
            file, line, snippet: proof[incoming.length + i].snippet, score, calleeSymbol, column: edge.column,
          }));
          const syntax = (syntaxDefinition || edges.length > 0) && edges.every(edge => edge.syntax === true);
          const partial = !syntax || definitions.length !== 1 || graph.files.some(row => row.call_analysis === 'partial');
          const metadata = this.buildSymbolNavigationDiagnostics('call_relationships', 'graph', graphState, partial ? 'graph_partial' : null);
          if (!accessCurrent()) return empty;
          if (metadata.backend !== 'graph') return empty;
          this.setLastSymbolNavigationDiagnostics(metadata);
          return {
            symbol: trimmedSymbol,
            callers,
            callees,
            metadata: {
              symbol: trimmedSymbol,
              direction,
              totalCallers: callers.length,
              totalCallees: callees.length,
              resolutionBackend: metadata.backend,
              fallbackReason: metadata.fallback_reason,
              graphStatus: metadata.graph_status,
              graphDegradedReason: metadata.graph_degraded_reason,
              targetResolution: target ? targetReceipt('selected', candidates, false) : undefined,
              coverage: coverage(callers, callees, syntax),
            },
          };
        }
        fallbackReason = Array.isArray(proof) ? 'graph_rebuild_required' : proof;
      } else {
        fallbackReason = 'graph_call_edge_not_found';
      }
    }

    if (graph && await this.canProveAbsentSymbol(trimmedSymbol,options,graphState)) {
      return emptyTarget('not_found',[],false,'graph');
    }

    let callers: CallRelationshipsCallerEntry[] = [];
    let callees: CallRelationshipsCalleeEntry[] = [];

    // Bind all TS-family fallback edges against one live declaration. A bounded
    // hit list is not proof of repo-wide uniqueness, so report its coverage.
    const candidateLimit = Math.min(Math.max(topK * 12, 60), 200);
    const hits = await this.symbolFallback(trimmedSymbol, candidateLimit, options, !!graph);
    const files: NamedCallFile[] = [];
    for (const file of new Set(hits.map(r => r.path.replace(/\\/g,'/')))) {
      if (!scopeCurrent()) return empty;
      if (!supportsTypeScriptGraph(file)) continue;
      try {
        const content = await this.getFile(file);
        const syntax = analyzeTypeScriptGraph(file, content);
        if (syntax.complete) files.push(summarizeLiveCalls(file,content,syntax,trimmedSymbol));
      } catch { /* Ignore a candidate removed or denied since discovery. */ }
    }
    const live = selectLiveCalls(files, options, topK);
    const candidates = live.candidates;
    if (candidates.length > 1) return emptyTarget('ambiguous',candidates,true,'heuristic_fallback');
    if (!candidates.length && anchor) return emptyTarget('not_found',[],true,'heuristic_fallback');
    if (candidates.length === 1) {
      if (direction !== 'callees') callers = live.callers;
      if (direction !== 'callers') callees = live.callees;
    } else {
      // Non-TS or unavailable target (e.g. only callers are in the request
      // scope): preserve the explicitly heuristic, incomplete observation.
      if (direction !== 'callees') callers = await this.computeCallers(trimmedSymbol, topK, options, !!graph, hits, scopeCurrent);
      if (direction !== 'callers') callees = await this.computeCallees(trimmedSymbol, topK, options, scopeCurrent);
    }

    const metadata = this.buildSymbolNavigationDiagnostics(
      'call_relationships', 'heuristic_fallback', graphState, fallbackReason
    );
    if (!accessCurrent()) return empty;
    this.setLastSymbolNavigationDiagnostics(metadata);
    return {
      symbol: trimmedSymbol,
      callers,
      callees,
      metadata: {
        symbol: trimmedSymbol,
        direction,
        totalCallers: callers.length,
        totalCallees: callees.length,
        resolutionBackend: metadata.backend,
        fallbackReason: metadata.fallback_reason,
        graphStatus: metadata.graph_status,
        graphDegradedReason: metadata.graph_degraded_reason,
        targetResolution: candidates.length ? targetReceipt('selected',candidates,true) : undefined,
        coverage: coverage(callers, callees, false),
      },
    };
  }

  // Only the ranked window and its target declarations need proof. Graph
  // v1 gives same-file calls an ID. For unbound imports, accept only an
  // unambiguous named declaration in the directly imported relative module.
  private async liveCallSnippets(
    graph: GraphPayloadFile, edges: GraphPayloadFile['call_edges'], scope: NormalizedPathScope
  ): Promise<ReturnType<typeof buildSymbolReferenceSnippet>[] | 'graph_partial' | 'graph_scope_filtered' | 'graph_stale'> {
    const targets = new Map<string, GraphPayloadFile['symbols'][number]>();
    const key = (file: string, name: string) => JSON.stringify([file, name]);
    const localIds = new Set(edges.flatMap(edge => edge.target_symbol_id ? [edge.target_symbol_id] : []));
    const local = new Map<string, GraphPayloadFile['symbols'][number]>();
    const named = new Map<string, GraphPayloadFile['symbols'][number] | null>();
    const aliases = new Set(edges.filter(edge => !edge.target_symbol_id).map(edge => key(edge.path, edge.target_symbol_name)));
    const imports = new Map<string, string | null>();
    const importedNames = new Set<string>();
    if (aliases.size) {
      for (const item of graph.imports) {
        if (!item.local_name || !item.imported_name || !/^\.\.?\/./.test(item.source)) continue;
        const alias = key(item.path, item.local_name);
        if (!aliases.has(alias)) continue;
        // TypeScript projects often spell the eventual .js extension in imports.
        const module = path.posix.join(path.posix.dirname(item.path), item.source).replace(/\.[cm]?[jt]sx?$/, '');
        imports.set(alias, imports.has(alias) ? null : key(module, item.imported_name));
        importedNames.add(item.imported_name);
      }
    }
    for (const symbol of graph.symbols) {
      if (localIds.has(symbol.id)) local.set(symbol.id, symbol);
      if (!importedNames.has(symbol.name) || !supportsTypeScriptGraph(symbol.path)) continue;
      if (symbol.start_column !== undefined && (!symbol.exported || !symbol.callable)) continue;
      const id = key(symbol.path.replace(/\.[cm]?[jt]sx?$/, ''), symbol.name);
      named.set(id, named.has(id) ? null : symbol);
    }
    for (const edge of edges) {
      const target = edge.target_symbol_id
        ? local.get(edge.target_symbol_id)
        : named.get(imports.get(key(edge.path, edge.target_symbol_name)) ?? '');
      if (!target) return 'graph_partial';
      if (!matchesNormalizedPathScope(target.path, scope)) return 'graph_scope_filtered';
      targets.set(target.id, target);
    }
    return await this.liveGraphSnippets(graph, [
      ...edges.map(edge => ({ path: edge.path, name: edge.target_symbol_name, line: edge.line })),
      ...Array.from(targets.values(), target => ({
        path: target.path, name: target.name, line: target.start_line, end: target.end_line,
      })),
    ]) ?? 'graph_stale';
  }

  private selectGraphCallers(
    payload: GraphPayloadFile,
    trimmedSymbol: string,
    topK: number,
    scope: NormalizedPathScope,
    target?: GraphPayloadFile['symbols'][number]
  ) {
    const symbolIds = new Set(
      payload.symbols
        .filter((candidate) => candidate.name === trimmedSymbol)
        .map((candidate) => candidate.id)
    );
    const symbolById = new Map(payload.symbols.map((candidate) => [candidate.id, candidate] as const));
    const targetImports = target ? payload.imports.filter(i => i.imported_name === target.name) : [];
    const candidates = payload.call_edges
      .filter((edge) =>
        matchesNormalizedPathScope(edge.path, scope)
        && (!target || edgeMatchesGraphTarget(edge, target, targetImports))
        && ((edge.syntax && edge.target_imported_name !== undefined
          ? edge.target_imported_name === trimmedSymbol
          : edge.target_symbol_name === trimmedSymbol) || (edge.target_symbol_id !== null && symbolIds.has(edge.target_symbol_id)))
      )
      .sort((left, right) =>
        right.confidence - left.confidence
        || this.scoreGraphPath(right.path) - this.scoreGraphPath(left.path)
        || left.path.localeCompare(right.path)
        || left.line - right.line
      )
      .slice(0, Math.max(1, Math.min(200, topK * 6)));

    return candidates.map(edge => {
      const sourceSymbol = edge.source_symbol_id ? symbolById.get(edge.source_symbol_id) ?? null : null;
      const score = 70 + edge.confidence * 20 + this.scoreGraphPath(edge.path) + (sourceSymbol ? 10 : 0);
      return {
        file: this.normalizeGraphPath(edge.path),
        line: edge.line,
        edge,
        score: Math.round(score * 100) / 100,
        callerSymbol: ownerLabel(sourceSymbol?.name, edge.owner_identity),
        __score: score,
      };
    }).sort((left, right) => right.__score - left.__score || left.file.localeCompare(right.file) || left.line - right.line)
      .slice(0, topK)
      .map(({ __score, ...entry }) => entry);
  }

  private selectGraphCallees(
    payload: GraphPayloadFile,
    trimmedSymbol: string,
    topK: number,
    scope: NormalizedPathScope,
    target?: GraphPayloadFile['symbols'][number]
  ) {
    const sourceCandidates = target ? [] : payload.symbols
      .filter((candidate) => candidate.name === trimmedSymbol && matchesNormalizedPathScope(candidate.path, scope))
      .map((candidate) => ({
        symbol: candidate,
        definition: this.findDefinitionRecordForSymbol(payload, candidate.id),
      }))
      .filter((candidate) => candidate.definition)
      .sort((left, right) =>
        this.scoreGraphPath(right.symbol.path) - this.scoreGraphPath(left.symbol.path)
        || left.symbol.start_line - right.symbol.start_line
      );

    const source = target ?? sourceCandidates[0]?.symbol;
    if (!source) {
      return [];
    }

    const candidates = payload.call_edges
      .filter((edge) => edge.source_symbol_id === source.id && matchesNormalizedPathScope(edge.path, scope))
      .sort((left, right) =>
        right.confidence - left.confidence
        || left.line - right.line
        || left.target_symbol_name.localeCompare(right.target_symbol_name)
      )
      .slice(0, Math.max(1, Math.min(200, topK * 6)));

    return candidates.map(edge => {
      const score = 50 + edge.confidence * 20;
      return {
        file: this.normalizeGraphPath(edge.path),
        line: edge.line,
        edge,
        score: Math.round(score * 100) / 100,
        calleeSymbol: edge.target_imported_name ?? edge.target_symbol_name,
        __score: score,
      };
    }).sort((left, right) =>
      right.__score - left.__score
      || left.calleeSymbol.localeCompare(right.calleeSymbol)
      || left.line - right.line
    )
      .slice(0, topK)
      .map(({ __score, ...entry }) => entry);
  }

  private async computeCallers(
    trimmedSymbol: string,
    topK: number,
    options: (PathScopeInput & { bypassCache?: boolean }) | undefined,
    verifyLive: boolean,
    hits?: SearchResult[],
    accessCurrent: () => boolean = () => true
  ): Promise<CallRelationshipsCallerEntry[]> {
    const candidateLimit = Math.min(Math.max(topK * 12, 60), 200);
    const keywordCandidates = hits ?? await this.symbolFallback(trimmedSymbol, candidateLimit, options, verifyLive);
    if (keywordCandidates.length === 0) return [];

    const callSitePattern = buildCallSitePattern(trimmedSymbol);
    const seenPaths = new Set<string>();
    type CallerCandidate = CallRelationshipsCallerEntry & { __score: number };
    const out: CallerCandidate[] = [];

    for (const keywordCandidate of keywordCandidates) {
      if (!accessCurrent()) return [];
      const filePath = keywordCandidate.path;
      if (seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);

      let content: string;
      try {
        content = await this.getFile(filePath);
      } catch {
        continue;
      }

      const normalizedPath = filePath.replace(/\\/g, '/');
      if (supportsTypeScriptGraph(filePath)) {
        const syntax = analyzeTypeScriptGraph(filePath, content);
        if (!syntax.complete) continue;
        for (const call of syntax.calls) {
          if ((call.imported?.imported ?? call.name) !== trimmedSymbol) continue;
          const score = 50 + (normalizedPath.startsWith('src/') ? 30 : 0);
          out.push({ file: normalizedPath, line: call.line, column: call.column, callerKey: call.ownerIdentity,
            callerSymbol: ownerLabel(call.ownerName, call.ownerIdentity), snippet: buildSymbolReferenceSnippet(content, call.line - 1).snippet, score, __score: score });
        }
        continue;
      }
      const lines = content.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!callSitePattern.test(line)) continue;
        if (isDeclarationLikeSymbolLine(line, trimmedSymbol) && !(verifyLive && isStandaloneSymbolCall(lines, index, trimmedSymbol))) continue;

        const snippet = buildSymbolReferenceSnippet(content, index);
        const enclosing = findEnclosingDeclaration(lines, index - 1);

        let score = 0;
        if (normalizedPath.startsWith('src/')) score += 30;
        if (normalizedPath.startsWith('tests/') || normalizedPath.startsWith('test/')) score -= 10;
        if (/\/__tests__\//.test(normalizedPath)) score -= 5;
        if (normalizedPath.includes('node_modules/')) score -= 50;
        if (line.includes(trimmedSymbol)) score += 50;
        score -= Math.min(20, normalizedPath.length / 8);

        const entry: CallerCandidate = {
          file: normalizedPath,
          line: index + 1,
          snippet: snippet.snippet,
          score: Math.round(score * 100) / 100,
          __score: score,
        };
        if (enclosing) entry.callerSymbol = enclosing;
        out.push(entry);
      }
    }

    return out
      .sort((a, b) => b.__score - a.__score || a.file.localeCompare(b.file) || a.line - b.line)
      .slice(0, topK)
      .map(({ __score, ...entry }) => entry);
  }

  private async computeCallees(
    trimmedSymbol: string,
    topK: number,
    options?: { bypassCache?: boolean; includePaths?: string[]; excludePaths?: string[]; languageHint?: string },
    accessCurrent: () => boolean = () => true
  ): Promise<CallRelationshipsCalleeEntry[]> {
    const definition = await this.symbolDefinition(trimmedSymbol, {
      bypassCache: options?.bypassCache,
      includePaths: options?.includePaths,
      excludePaths: options?.excludePaths,
      languageHint: options?.languageHint,
    });
    if (!definition.found || !accessCurrent()) return [];

    let content: string;
    try {
      content = await this.getFile(definition.file);
    } catch {
      return [];
    }
    if (supportsTypeScriptGraph(definition.file)) {
      const syntax = analyzeTypeScriptGraph(definition.file, content);
      if (!syntax.complete) return [];
      const row = syntax.symbols.find(item => item.name === trimmedSymbol && item.line === definition.line);
      if (!row) return [];
      return syntax.calls.filter(call => call.ownerKey === row.key).slice(0, topK).map(call => ({
        file: definition.file, line: call.line, column: call.column,
        calleeSymbol: call.imported?.imported ?? call.name,
        snippet: buildSymbolReferenceSnippet(content, call.line - 1).snippet, score: 60,
      }));
    }
    const lines = content.split(/\r?\n/);
    const definitionLineIndex = Math.max(0, definition.line - 1);
    const body = extractFunctionBody(lines, definitionLineIndex);
    if (!body) return [];

    const identifiers = extractCalleeIdentifiers(body.bodyText, trimmedSymbol);
    if (identifiers.length === 0) return [];

    const normalizedPath = definition.file.replace(/\\/g, '/');
    const callees: Array<CallRelationshipsCalleeEntry & { __score: number }> = identifiers.map((info) => {
      const absoluteLineIndex = body.bodyStartLineIndex + info.lineOffset;
      const snippet = buildSymbolReferenceSnippet(content, absoluteLineIndex);
      const score = info.count * 10;
      return {
        file: normalizedPath,
        line: absoluteLineIndex + 1,
        snippet: snippet.snippet,
        score: Math.round(score * 100) / 100,
        calleeSymbol: info.identifier,
        __score: score,
      };
    });

    return callees
      .sort(
        (a, b) =>
          b.__score - a.__score ||
          a.calleeSymbol.localeCompare(b.calleeSymbol) ||
          a.line - b.line
      )
      .slice(0, topK)
      .map(({ __score, ...entry }) => entry);
  }

  private getConfiguredShadowCompareState(): { enabled: boolean; sampleRate: number } {
    return getConfiguredShadowCompareState();
  }

  private maybeRunRetrievalShadowCompare(query: string, topK: number, primaryResults: SearchResult[]): void {
    const shadowCompare = this.getConfiguredShadowCompareState();
    if (!shouldRunShadowCompare({
      shadowCompareEnabled: shadowCompare.enabled,
      shadowSampleRate: shadowCompare.sampleRate,
    })) {
      return;
    }

    setImmediate(() => {
      void this.runRetrievalShadowCompare(query, topK, primaryResults, shadowCompare.sampleRate);
    });
  }

  private buildContextRoutingShadowCompareReceipt(
    primaryRoute: ContextRoutingDiagnostics['selectedRoute'],
    primaryResults: SearchResult[],
    shadowResults: SearchResult[],
    sampleRate: number
  ): ContextRoutingShadowCompareReceipt {
    const primaryPaths = new Set(primaryResults.map((result) => result.path));
    const shadowPaths = new Set(shadowResults.map((result) => result.path));
    let overlapCount = 0;
    for (const candidate of primaryPaths) {
      if (shadowPaths.has(candidate)) {
        overlapCount += 1;
      }
    }

    const top1Overlap = primaryResults.length > 0
      && shadowResults.length > 0
      && primaryResults[0]!.path === shadowResults[0]!.path;

    return {
      enabled: true,
      executed: true,
      sampleRate,
      primaryRoute,
      shadowRoute: 'semantic_discovery',
      primaryResultCount: primaryResults.length,
      shadowResultCount: shadowResults.length,
      overlapCount,
      top1Overlap,
      misrouteDetected: primaryResults.length > 0 && shadowResults.length > 0 && !top1Overlap,
    };
  }

  private async maybeBuildLookupRoutingShadowCompareReceipt(
    query: string,
    topK: number,
    primaryRoute: ContextRoutingDiagnostics['selectedRoute'],
    primaryResults: SearchResult[],
    normalizedScope: NormalizedPathScope | undefined,
    bypassCache: boolean,
    priority: ContextOptions['priority']
  ): Promise<ContextRoutingShadowCompareReceipt | undefined> {
    const shadowCompare = this.getConfiguredShadowCompareState();
    if (!shadowCompare.enabled) {
      return undefined;
    }

    if (!shouldRunShadowCompare({
      shadowCompareEnabled: shadowCompare.enabled,
      shadowSampleRate: shadowCompare.sampleRate,
    })) {
      return {
        enabled: true,
        executed: false,
        sampleRate: shadowCompare.sampleRate,
        primaryRoute,
        shadowRoute: 'semantic_discovery',
        primaryResultCount: primaryResults.length,
        shadowResultCount: 0,
        overlapCount: 0,
        top1Overlap: false,
        misrouteDetected: false,
      };
    }

    const semanticSearch = (q: string, k: number) =>
      bypassCache
        ? this.semanticSearch(q, k, { bypassCache: true, priority, ...normalizedScope })
        : this.semanticSearch(q, k, { priority, ...normalizedScope });

    const previousDiagnostics = this.getLastSearchDiagnostics();
    try {
      const shadowResults = await semanticSearch(query, topK);
      return this.buildContextRoutingShadowCompareReceipt(
        primaryRoute,
        primaryResults,
        shadowResults,
        shadowCompare.sampleRate
      );
    } catch {
      return {
        enabled: true,
        executed: false,
        sampleRate: shadowCompare.sampleRate,
        primaryRoute,
        shadowRoute: 'semantic_discovery',
        primaryResultCount: primaryResults.length,
        shadowResultCount: 0,
        overlapCount: 0,
        top1Overlap: false,
        misrouteDetected: false,
      };
    } finally {
      this.setLastSearchDiagnostics(previousDiagnostics);
    }
  }

  private async runRetrievalShadowCompare(
    query: string,
    topK: number,
    primaryResults: SearchResult[],
    sampleRate: number
  ): Promise<void> {
    const previousDiagnostics = this.getLastSearchDiagnostics();
    try {
      const shadowResults = await this.keywordFallbackSearch(query, topK);
      const primaryPaths = new Set(primaryResults.map((result) => result.path));
      const shadowPaths = new Set(shadowResults.map((result) => result.path));
      let overlap = 0;
      for (const candidate of primaryPaths) {
        if (shadowPaths.has(candidate)) {
          overlap += 1;
        }
      }

      console.error(
        formatScopedLog(
          `[retrieval_shadow_compare] provider=${this.getActiveRetrievalProviderId()} sample_rate=${sampleRate.toFixed(2)} ` +
          `queryLength=${query.length} topK=${topK} primary=${primaryResults.length} shadow=${shadowResults.length} overlap=${overlap}`
        )
      );
    } catch {
      // Shadow compare is best-effort only and must not affect primary retrieval.
    } finally {
      this.setLastSearchDiagnostics(previousDiagnostics);
    }
  }

  /**
   * Perform AI-powered search + ask using the active provider.
   *
   * @param searchQuery - Semantic query to guide provider context.
   * @param prompt - Optional prompt to send to the provider.
   * @returns Provider response text.
   * @throws Error if provider invocation fails or authentication is invalid.
   */
  async searchAndAsk(
    searchQuery: string,
    prompt?: string,
    options?: { timeoutMs?: number; priority?: SearchAndAskPriority; signal?: AbortSignal }
  ): Promise<string> {
    return this.runtimeAccess.searchAndAsk({
      searchQuery,
      prompt,
      timeoutMs: options?.timeoutMs,
      priority: options?.priority,
      signal: options?.signal,
      searchQueues: this.searchQueues,
    });
  }

  /**
   * A bounded exact-name rescue only for an otherwise empty fast/native lookup.
   * The graph is a path hint, not a source or a proof of correct/unique ranking.
   */
  private async rescueExactPathHints(name: string, topK: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const current = this.indexStatus.currentGenerationFingerprint;
    const verified = () => this.lookupPolicyVerified === true && this.canUseSavedRetrievalIndexes() &&
      !this.indexStatus.isStale && Boolean(current) &&
      current === this.indexStatus.currentGenerationFingerprint && current === this.indexStatus.indexedGenerationFingerprint;
    if (!exactPathHintRescueEnabled() || !Number.isInteger(topK) || topK < 1 || topK > 50 || !/^[A-Za-z_$][A-Za-z0-9_$]{2,79}$/.test(name) || !/[a-z][A-Z]|_[A-Za-z]|\d/.test(name) ||
        !verified() || !this.isLocalNativeRetrievalProvider() || this.isLexicalSqliteSearchEnabled() ||
        this.isChunkAwareExactSearchEnabled()) return [];
    signal?.throwIfAborted();
    const accessCurrent = this.captureLookupAccessScope();
    try {
      const hintedPaths = await readExactSymbolPathHints(this.workspacePath, name, signal);
      if (!hintedPaths.length || !accessCurrent() || !verified()) return [];
      const store = this.getIndexStateStore();
      if (!store) return [];
      const loaded = store.loadWithMetadata({ forUpdate: true });
      const indexed = this.indexStateForActiveProvider(loaded).files;
      if (!loaded.revision || current !== computeIndexGenerationFingerprint(indexed)) return [];
      const { rules, allowed } = this.symbolReadScope();
      const hits: SearchResult[] = [];
      const escaped = name.replace(/\$/g, '\\$');
      const exact = new RegExp('(?<![\\p{L}\\p{N}\\p{M}_$])' + escaped + '(?![\\p{L}\\p{N}\\p{M}_$])', 'u');
      for (const file of hintedPaths) {
        signal?.throwIfAborted();
        if (!accessCurrent() || !verified()) return [];
        try {
          if (!Object.hasOwn(indexed, file) || !this.isLookupPathAllowed(file) ||
              file.replace(/\\/g, '/').toLowerCase().startsWith('artifacts/') ||
              !allowed(file) || !(await checkPathEligibility(this.workspacePath, file, rules)).eligible) continue;
          const content = await this.getFile(file);
          if (this.hashContent(content) !== indexed[file].hash || scanContentForSecrets(content).contentHasSecrets) continue;
          const match = exact.exec(content);
          if (!match) continue;
          const start = Math.max(0, match.index - 200);
          const end = Math.min(content.length, match.index + name.length + 400);
          // Preserve the matched name and its actual source bounds. Avoid split surrogate pairs.
          const lo = /[\uDC00-\uDFFF]/.test(content[start]) ? start + 1 : start;
          const hi = /[\uD800-\uDBFF]/.test(content[end - 1]) ? end - 1 : end;
          const snippet = content.slice(lo, hi);
          const startLine = content.slice(0, lo).split('\n').length;
          hits.push({
            path: file.replace(/\\/g, '/'), content: snippet,
            lines: startLine + '-' + (startLine + snippet.split('\n').length - 1),
            relevanceScore: 0.8, matchType: 'keyword', retrievedAt: new Date().toISOString(),
          });
          if (hits.length >= topK) break;
        } catch {
          // An inaccessible/unverifiable candidate is not evidence.
        }
      }
      signal?.throwIfAborted();
      return accessCurrent() && verified() && store === this.getIndexStateStore() && store.revision() === loaded.revision
        ? this.filterSearchResultsByScope(hits) : [];
    } catch {
      signal?.throwIfAborted();
      return [];
    }
  }


  /**
   * Fallback retrieval path when semantic formatting changes and no structured snippets can be parsed.
   * This performs a bounded keyword scan across indexable files to preserve tool usability.
   */
  private async keywordFallbackSearch(
    query: string,
    topK: number,
    options?: {
      bypassCache?: boolean;
      includePaths?: string[];
      excludePaths?: string[];
      signal?: AbortSignal;
      liveSymbolFiles?: string[];
      liveSymbolScopeCurrent?: () => boolean;
    }
  ): Promise<SearchResult[]> {
    if (!this.isLookupPolicyCurrent()) return [];
    const liveOnly = !this.canUseSavedRetrievalIndexes();
    const bypassCache = options?.bypassCache === true || liveOnly;
    const normalizedScope = this.normalizePathScopeOptions(options);
    const watchScope = watchedScope(this);
    const commitRevision = this.commitCacheEnabled ? this.handlerMemoRevision : undefined;
    const commitCurrent = () => commitRevision === undefined || this.handlerMemoRevision === commitRevision;
    const baseKey = this.getKeywordFallbackSearchCacheKey(query, topK, normalizedScope);
    const questionScope = !normalizedScope && topK <= 10 && this.getQuestionMemoScope(query);
    const cacheKey = questionScope ? JSON.stringify([baseKey, questionScope]) : baseKey;
    if (!bypassCache) {
      const cached = this.getCachedKeywordFallbackSearch(cacheKey);
      if (cached) {
        this.cacheHits++;
        return this.filterSearchResultsByScope(cached, normalizedScope);
      }

      const inFlightRequest = this.keywordFallbackSearchInFlight.get(cacheKey);
      if (
        inFlightRequest &&
        inFlightRequest.generation === this.keywordFallbackSearchCacheGeneration &&
        inFlightRequest.commitRevision === commitRevision &&
        !inFlightRequest.signal?.aborted
      ) {
        inFlightRequest.shouldCache = inFlightRequest.shouldCache || !bypassCache;
        this.cacheHits++;
        return this.filterSearchResultsByScope(await inFlightRequest.promise, normalizedScope);
      }
    }

    const rawQuery = query.trim();
    const includeArtifacts = /\binclude:artifacts\b/i.test(rawQuery);
    const includeDocs = /\binclude:docs\b/i.test(rawQuery);
    const includeJson = /\binclude:json\b/i.test(rawQuery);
    const cleanedQuery = rawQuery.replace(/\binclude:(artifacts|docs|json)\b/gi, ' ').trim();
    const normalizedQuery = cleanedQuery.toLowerCase();
    if (!normalizedQuery) return [];

    const stopwords = new Set(['and', 'the', 'for', 'with', 'from', 'that', 'this', 'where']);
    const queryTokens = Array.from(
      new Set(
        normalizedQuery
          .split(/[^a-z0-9_./-]+/i)
          .map((token) => token.trim())
          .filter((token) => token.length >= 3 && !stopwords.has(token))
      )
    );
    if (queryTokens.length === 0) return [];

    const symbolTokens = Array.from(
      new Set(
        cleanedQuery
          .split(/[^A-Za-z0-9_./-]+/g)
          .map((token) => token.trim())
          .filter((token) => token.length >= 3 && (/[A-Z_]/.test(token) || token.length >= 12))
          .map((token) => token.toLowerCase())
      )
    );

    const identifierLikeToken = cleanedQuery
      .split(/[^A-Za-z0-9_./-]+/g)
      .map((token) => token.trim())
      .filter(Boolean)
      .some((token) => /[A-Z_]/.test(token) || token.length >= 12);
    const codeIntent = /\b(function|class|interface|test|factory|provider|handler|module|api|implementation|code|file)\b/i.test(cleanedQuery)
      || identifierLikeToken;
    const opsEvidenceIntent = /\b(benchmark|report|receipt|metrics?|snapshot|artifact|baseline|json)\b/i.test(cleanedQuery);
    const pureCodeIntent = codeIntent && !opsEvidenceIntent;
    const shouldBlendChunkSearch = !liveOnly && identifierLikeToken && this.isChunkAwareExactSearchEnabled();
    const rerankKeywordFallbackResults = (results: SearchResult[]): SearchResult[] => {
      if (results.length <= 1) {
        return results;
      }
      return scoreLexicalCandidates(results, {
        query: cleanedQuery,
        queryVariant: cleanedQuery,
        variantIndex: 0,
        variantWeight: 1,
      })
        .map((result) => ({
          path: result.path,
          content: result.content,
          score: result.score,
          lines: result.lines,
          relevanceScore: result.relevanceScore,
          matchType: result.matchType,
          retrievedAt: result.retrievedAt,
          chunkId: result.chunkId,
        }))
        .slice(0, topK);
    };
    const mergeKeywordFallbackResults = (
      primary: SearchResult[],
      secondary: SearchResult[]
    ): SearchResult[] => {
      const merged = new Map<string, SearchResult>();
      for (const result of [...primary, ...secondary]) {
        const key = `${result.path}::${result.chunkId ?? ''}::${result.lines ?? ''}`;
        if (!merged.has(key)) {
          merged.set(key, result);
        }
      }
      return rerankKeywordFallbackResults(Array.from(merged.values()));
    };
    // Both indexed helpers rank globally. If a scope removes some of that window,
    // preserve the remaining snippets and let the bounded, scope-first scan refill it.
    let rejectedIndexedHits = 0;
    let retainedIndexedHits: SearchResult[] = [];
    let triedChunkSearch = false;
    const filterIndexedHits = (hits: SearchResult[]): SearchResult[] => {
      const scoped = this.filterSearchResultsByScope(hits, normalizedScope);
      rejectedIndexedHits += hits.length - scoped.length;
      return scoped;
    };
    const needsScopeRefill = (hits: SearchResult[]): boolean =>
      Boolean(normalizedScope && rejectedIndexedHits > 0 && hits.length < topK && !options?.signal?.aborted);

    const runChunkSearch = async (): Promise<SearchResult[]> => {
      triedChunkSearch = true;
      const chunkSearchEngine = this.getChunkSearchEngine();
      if (!chunkSearchEngine) {
        return [];
      }
      const generation = this.indexStatus.currentGenerationFingerprint;
      const verifyChunk = generation != null && generation !== this.chunkSearchVerifiedGeneration;
      const chunkResults = await chunkSearchEngine.search(rawQuery, topK, {
        bypassCache: bypassCache || verifyChunk,
        workspacePath: this.workspacePath,
        includeArtifacts,
        includeDocs,
        includeJson,
        queryTokens,
        symbolTokens,
        codeIntent,
        opsEvidenceIntent,
        normalizedQuery,
      });
      if (generation && generation === this.indexStatus.currentGenerationFingerprint &&
          chunkSearchEngine === this.chunkSearchEngine) this.chunkSearchVerifiedGeneration = generation;
      return filterIndexedHits(chunkResults);
    };

    if (!liveOnly && !options?.liveSymbolFiles && this.isLexicalSqliteSearchEnabled()) {
      const lexicalSearchEngine = this.getLexicalSqliteSearchEngine();
      if (lexicalSearchEngine) {
        try {
          const generation = this.indexStatus.currentGenerationFingerprint;
          // A shared initialized helper may predate a peer's index publication.
          // Reconcile once per observed generation before trusting it.
          if (generation && generation !== this.lexicalSearchVerifiedGeneration &&
              typeof lexicalSearchEngine.refresh === 'function') {
            await lexicalSearchEngine.refresh();
            if (generation === this.indexStatus.currentGenerationFingerprint &&
                lexicalSearchEngine === this.lexicalSqliteSearchEngine) this.lexicalSearchVerifiedGeneration = generation;
          }
          const indexStatePath = path.join(this.workspacePath, '.context-engine-index-state.json');
          const sqliteIndexPath = path.join(this.workspacePath, '.context-engine-lexical-index.sqlite');
          const lexicalResults = await lexicalSearchEngine.search(rawQuery, topK, {
            bypassCache,
            workspacePath: this.workspacePath,
            indexStatePath,
            sqliteIndexPath,
            includeArtifacts,
            includeDocs,
            includeJson,
            queryTokens,
            symbolTokens,
            codeIntent,
            opsEvidenceIntent,
            normalizedQuery,
          });
          const scopedLexicalResults = filterIndexedHits(lexicalResults);
          if (scopedLexicalResults.length > 0) {
            let ranked = scopedLexicalResults;
            const filterTags = ['scope:lexical'];
            let candidateCount = lexicalResults.length;
            if (shouldBlendChunkSearch) {
              try {
                const chunkResults = await runChunkSearch();
                if (chunkResults.length > 0) {
                  ranked = mergeKeywordFallbackResults(chunkResults, scopedLexicalResults);
                  candidateCount += chunkResults.length;
                  filterTags.push('scope:chunk');
                }
              } catch (error) {
                if (process.env.CE_DEBUG_SEARCH === 'true') {
                  console.error('[chunkSearch] Helper search failed during lexical blend, keeping SQLite results:', error);
                }
              }
            }
            if (shouldBlendChunkSearch && ranked === scopedLexicalResults) {
              ranked = rerankKeywordFallbackResults(ranked);
            }
            this.setLastSearchDiagnostics({
              filters_applied: normalizedScope ? filterTags : [],
              filtered_paths_count: Math.max(0, candidateCount - ranked.length),
              second_pass_used: false,
            });
            if (!needsScopeRefill(ranked)) return ranked;
            retainedIndexedHits = ranked;
          }
        } catch (error) {
          if (process.env.CE_DEBUG_SEARCH === 'true') {
            console.error('[lexicalSearch] SQLite helper search failed, falling back to chunk/file scan:', error);
          }
        }
      }
    }

    if (!liveOnly && !options?.liveSymbolFiles && !triedChunkSearch && retainedIndexedHits.length === 0 && this.isChunkAwareExactSearchEnabled()) {
      try {
        const scopedChunkResults = await runChunkSearch();
        if (scopedChunkResults.length > 0) {
          this.setLastSearchDiagnostics({
            filters_applied: normalizedScope ? ['scope:chunk'] : [],
            filtered_paths_count: 0,
            second_pass_used: false,
          });
          const ranked = shouldBlendChunkSearch ? rerankKeywordFallbackResults(scopedChunkResults) : scopedChunkResults;
          if (!needsScopeRefill(ranked)) return ranked;
          retainedIndexedHits = ranked;
        }
      } catch (error) {
        if (process.env.CE_DEBUG_SEARCH === 'true') {
          console.error('[chunkSearch] Helper search failed, falling back to file scan:', error);
        }
      }
    }

    // One-pass passage scoring: never reinterpret explicit filters, refill
    // a scoped search differently, or change optional indexed backends.
    const question = this.freshnessQuestions && !normalizedScope && topK <= 10
      && !this.indexStatus.isStale && this.indexStatus.status === 'idle'
      && this.indexStatus.currentGenerationFingerprint
      && this.indexStatus.currentGenerationFingerprint === this.indexStatus.indexedGenerationFingerprint
      ? parseFreshnessQuestion(rawQuery) ?? (this.questionPassages ? parseQuestion(rawQuery, this.questionActions) : undefined)
      : undefined;
    const evidence = this.questionEvidence && !normalizedScope && !options?.liveSymbolFiles && !question
      ? parseQuestionEvidence(rawQuery) : undefined;
    const computeKeywordFallbackSearch = async (): Promise<SearchResult[]> => {
      const allFiles = options?.liveSymbolFiles?.filter(file => this.isLookupPathAllowed(file)) ?? await this.getCachedFallbackFiles({ ...options, bypassCache });
      const scopedFiles = this.filterPathsByScope(allFiles, normalizedScope);
      let files = scopedFiles;
      if (retainedIndexedHits.length) {
        // Different helpers can emit different chunk IDs for the same file.
        // Keep existing snippets and don't spend the refill budget re-reading them.
        const pathKey = (file: string): string => {
          const normalized = file.replace(/\\/g, '/');
          return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
        };
        const retainedPaths = new Set(retainedIndexedHits.map((hit) => pathKey(hit.path)));
        files = scopedFiles.filter((file) => !retainedPaths.has(pathKey(file)));
      }
      if (files.length === 0) return [];
      const filtersApplied: string[] = rejectedIndexedHits > 0 ? ['scope:refill'] : [];
      const scopeFilteredPathsCount = Math.max(0, allFiles.length - scopedFiles.length);
      if (normalizedScope?.includePaths?.length) filtersApplied.push('scope:include_paths');
      if (normalizedScope?.excludePaths?.length) filtersApplied.push('scope:exclude_paths');
      if (pureCodeIntent && !includeArtifacts) filtersApplied.push('exclude:artifacts');
      if (codeIntent && !includeDocs) filtersApplied.push('deprioritize:docs');
      if (codeIntent && !includeJson) filtersApplied.push('deprioritize:json');

      const runPass = async (allowHardExclusions: boolean): Promise<{
        rankedResults: Array<SearchResult & { __score: number }>;
        filteredPathsCount: number;
      }> => {
        let filteredPathsCount = 0;
        const ranked = files
          .map((filePath) => {
            const normalizedPath = filePath.replace(/\\/g, '/').toLowerCase();
            if (allowHardExclusions && pureCodeIntent && !includeArtifacts && normalizedPath.startsWith('artifacts/')) {
              filteredPathsCount += 1;
              return null;
            }

            if (question) return { filePath, score: questionPathScore(question, normalizedPath) };
            const lowerPath = filePath.toLowerCase();
            let score = 0;
            const named = evidence ? hasQuestionBasename(evidence, filePath) : false;
            if (named) score += 12;
            if (lowerPath.includes(normalizedQuery)) score += 8;
            for (const token of queryTokens) {
              if (lowerPath.includes(token)) score += 2;
            }
            if (codeIntent) {
              if (normalizedPath.startsWith('src/') || normalizedPath.startsWith('test/') || normalizedPath.startsWith('tests/')) {
                score += 8;
              }
              if (/\/__tests__\//.test(normalizedPath)) {
                score += 4;
              }
              if (!includeDocs && /^(docs|benchmark|bench|tmp|coverage|dist|build)\//.test(normalizedPath)) {
                score -= 8;
              }
              if (!includeJson && normalizedPath.endsWith('.json')) {
                score -= 5;
              } else if (!includeDocs && normalizedPath.endsWith('.md')) {
                score -= 3;
              }
            }
            return { filePath, score, named };
          })
          .filter(candidate => candidate !== null)
          .sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath));

        const scanLimit = Math.min(
          Math.max(topK * 30, 120),
          ranked.length
        );
        const window = ranked.slice(0, scanLimit);
        // The relaxed pass only admits previously excluded artifacts. Every
        // other file in this window was read on the first pass.
        const candidates = question && !allowHardExclusions
          ? window.filter(item => /^artifacts[\\/]/i.test(item.filePath)) : window;
        const retrievedAt = new Date().toISOString();
        const scoredResults: Array<SearchResult & { __score: number }> = [];
        // Experimental secondary nomination lane from the *same* already
        // authorized fallback reads. Never inflate the incumbent scan cap
        // or replace its output. The body composer must reread selected
        // paths and verify digest/scope. No source retained across queries.
        const generation = this.indexStatus.currentGenerationFingerprint;
        const accessCurrent = this.captureLookupAccessScope();
        const scopedBehavior = envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false) &&
          !question && !evidence?.literal && !evidence?.clamp && !normalizedScope && !options?.liveSymbolFiles &&
          !includeArtifacts && !includeDocs && !includeJson && !retainedIndexedHits.length
          && Boolean(verifiedPassageQueryTerms(rawQuery));
        const current = () => this.lookupPolicyVerified===true && this.canUseSavedRetrievalIndexes() &&
          this.isLocalNativeRetrievalProvider() && !this.indexStatus.isStale && Boolean(generation) &&
          generation===this.indexStatus.currentGenerationFingerprint && generation===this.indexStatus.indexedGenerationFingerprint &&
          accessCurrent() && options?.signal?.aborted!==true;
        let passage:undefined|{
          hashes:Map<string,string>; sources:VerifiedPassageSource[];
          store:JsonIndexStateStore; revision:string; policy:string; allowed:(p:string)=>boolean;
        };
        if (allowHardExclusions && scopedBehavior && topK>=3 &&
            current()) {
          try {
            const store=this.getIndexStateStore();
            const loaded=store?.loadWithMetadata({forUpdate:true});
            if(store&&loaded?.revision){
              const indexed=this.indexStateForActiveProvider(loaded).files;
              if(computeIndexGenerationFingerprint(indexed)===generation){
                const {rules,allowed}=this.symbolReadScope();
                const paths=new Set(candidates.slice(0,96).map(c=>c.filePath.replace(/\\/g,'/')));
                const hashes=new Map<string,string>();
                for(const [p,f] of Object.entries(indexed)) {
                  const normal=p.replace(/\\/g,'/');
                  if(paths.has(normal)&&allowed(normal)&&!isProtectedSourcePath(normal)&&!isApprovedMemoryStatePath(normal)&&
                    /\.(?:[cm]?[jt]sx?|py|go|rs|java|cs)$/i.test(normal))hashes.set(normal,f.hash);
                }
                if(hashes.size)passage={hashes,sources:[],store,revision:loaded.revision,policy:rules.ruleFingerprint,allowed};
              }
            }
          } catch { /* optional candidate lane declines when proof is unavailable */ }
        }

        const scoreCandidate = async (
          candidate: { filePath: string; score: number; named?: boolean }
        ): Promise<(SearchResult & { __score: number }) | null> => {
          try {
            if (options?.liveSymbolScopeCurrent?.() === false) return null;
            const content = await this.getFallbackSearchFileContent(candidate.filePath, bypassCache, options?.signal);
            if (content === null || options?.liveSymbolScopeCurrent?.() === false) return null;
            const p=candidate.filePath.replace(/\\/g,'/');
            if(passage)try{
              if(passage.hashes.has(p)&&current()&&content.length<=128*1024&&Buffer.byteLength(content)<=128*1024&&
                  passage.allowed(p)&&this.isLookupPathAllowed(p)&&this.hashContent(content)===passage.hashes.get(p)){
                passage.sources.push({path:p,source:content,chunks:createHeuristicChunkParser().parse(content,{path:p})});
              }
            }catch{ /* leave the incumbent route untouched */ }
            if (question) {
              const passage = questionPassage(question, candidate.filePath.replace(/\\/g, '/'), content);
              return passage ? { ...passage, questionPassage: true, matchType: 'keyword', retrievedAt } : null;
            }
            const lowerContent = content.toLowerCase();
            let matchIndex = lowerContent.indexOf(normalizedQuery);
            if (matchIndex === -1) {
              for (const token of queryTokens) {
                const idx = lowerContent.indexOf(token);
                if (idx !== -1) {
                  matchIndex = idx;
                  break;
                }
              }
            }
            const anchor = evidence ? questionEvidenceOffset(evidence, candidate.filePath, content) : -1;
            if (anchor >= 0) matchIndex = anchor;
            else if (matchIndex >= 0) matchIndex = lowercaseIndexToSourceOffset(content, lowerContent, matchIndex);
            else if (candidate.named) matchIndex = content.search(/\S/);
            if (matchIndex === -1) return null;

            const snippet = sliceKeywordSourceWindow(content, matchIndex - 200, matchIndex + 400);
            if (!snippet) return null;

            const normalizedPath = candidate.filePath.replace(/\\/g, '/').toLowerCase();
            let finalScore = candidate.score + (anchor >= 0 || candidate.named ? 12 : 0);
            const hasFactoryIntent = queryTokens.includes('factory');
            const hasProviderIntent = queryTokens.includes('provider');
            const hasTestIntent = queryTokens.includes('test') || queryTokens.includes('tests');
            if (lowerContent.includes(normalizedQuery)) {
              finalScore += 16;
            }
            for (const token of queryTokens) {
              if (lowerContent.includes(token)) {
                finalScore += 2;
              }
            }
            let symbolHitCount = 0;
            for (const symbol of symbolTokens) {
              if (lowerContent.includes(symbol)) {
                finalScore += 28;
                symbolHitCount += 1;
              }
              if (normalizedPath.includes(symbol)) {
                finalScore += 16;
              }
            }
            if (codeIntent) {
              if (symbolHitCount > 0) {
                finalScore += 70 * symbolHitCount;
              }
              if (/\/ai\/providers\//.test(normalizedPath)) {
                finalScore += 14;
              }
              if (/\/factory\.(ts|tsx|js|jsx)$/.test(normalizedPath)) {
                finalScore += hasFactoryIntent ? 70 : 30;
              }
              if (/\/factory\.test\.(ts|tsx|js|jsx)$/.test(normalizedPath)) {
                finalScore += hasFactoryIntent ? 65 : 25;
                if (hasTestIntent) {
                  finalScore += 30;
                }
              }
              if (hasProviderIntent && /\/providers\//.test(normalizedPath)) {
                finalScore += 18;
              }
            }

            return {
              path: candidate.filePath.replace(/\\/g, '/'),
              ...snippet,
              relevanceScore: undefined,
              matchType: 'keyword',
              retrievedAt,
              __score: finalScore,
            };
          } catch {
            // Skip files that cannot be read in fallback mode.
            return null;
          }
        };

        const concurrency = Math.max(1, Math.min(FALLBACK_SEARCH_READ_CONCURRENCY, candidates.length));
        for (let index = 0; index < candidates.length; index += concurrency) {
          const batch = candidates.slice(index, index + concurrency);
          const batchResults = await Promise.all(batch.map((candidate) => scoreCandidate(candidate)));
          for (const result of batchResults) {
            if (result) {
              scoredResults.push(result);
            }
          }
        }
        const rankedResults=scoredResults
          .sort((a,b)=>b.__score-a.__score||a.path.localeCompare(b.path)).slice(0,topK);
        if(passage && rankedResults.length && current()){
          try{
            const now=()=>current()&&this.getIndexStateStore()===passage!.store&&
              passage!.store.revision()===passage!.revision&&this.symbolReadScope().rules.ruleFingerprint===passage!.policy;
            if(now()){
              // Sorting removes asynchronous batch completion order as a
              // source of tie instability. Each source is capped at 128 KiB.
              passage.sources.sort((a,b)=>a.path.localeCompare(b.path));
              const permit=(p:string)=>passage!.hashes.has(p)&&passage!.allowed(p)&&this.isLookupPathAllowed(p);
              const index=buildVerifiedPassageLexicalIndex(passage.sources,passage.hashes,permit);
              if(index && now()){
                const nomination=nominateVerifiedPassages(index,rawQuery,passage.hashes,permit,6);
                if(now()&&nomination.anchors.length)attachVerifiedPassageHints(rankedResults[0],nomination.anchors);
              }
            }
          }catch{/* optional optimization; incumbent output stays intact */}
          finally{passage.sources.length=0;}
        }
        return {rankedResults,filteredPathsCount};
      };

      const firstPass = await runPass(true);
      let rankedResults = firstPass.rankedResults;
      let secondPassUsed = false;
      let filteredPathsCount = firstPass.filteredPathsCount + scopeFilteredPathsCount;

      if (rankedResults.length === 0 && firstPass.filteredPathsCount > 0) {
        secondPassUsed = true;
        const secondPass = await runPass(false);
        rankedResults = secondPass.rankedResults;
        filteredPathsCount += secondPass.filteredPathsCount;
      }

      this.setLastSearchDiagnostics({
        filters_applied: filtersApplied,
        filtered_paths_count: filteredPathsCount,
        second_pass_used: secondPassUsed,
      });

      if (rankedResults.length === 0) {
        return !normalizedScope && !liveOnly && !options?.liveSymbolFiles &&
          !includeArtifacts && !includeDocs && !includeJson &&
          scopedFiles.length > Math.max(topK * 30, 120)
          ? this.rescueExactPathHints(cleanedQuery, topK, options?.signal) : [];
      }

      const maxScore = Math.max(...rankedResults.map((item) => item.__score));
      const minScore = Math.min(...rankedResults.map((item) => item.__score));
      const scoreRange = Math.max(1, maxScore - minScore);

      return rankedResults.map(({ __score, ...result }) => ({
        ...result,
        relevanceScore: Math.max(0, Math.min(1, 0.4 + (0.6 * (__score - minScore)) / scoreRange)),
      }));
    };

    const currentGeneration = this.keywordFallbackSearchCacheGeneration;
    const sharedRequest: KeywordFallbackSearchInFlightRequest = {
      generation: currentGeneration,
      commitRevision,
      signal: options?.signal,
      shouldCache: !bypassCache,
      promise: Promise.resolve().then(async () => {
        let fileResults: SearchResult[];
        try {
          fileResults = await computeKeywordFallbackSearch();
        } catch (error) {
          // A best-effort refill must not discard indexed evidence or cache a transient failure.
          if (retainedIndexedHits.length) return retainedIndexedHits;
          throw error;
        }
        const rankedResults = this.filterSearchResultsByScope(
          retainedIndexedHits.length ? [...retainedIndexedHits, ...fileResults].slice(0, topK) : fileResults,
          normalizedScope,
        );
        if (
          sharedRequest.generation === this.keywordFallbackSearchCacheGeneration && commitCurrent() &&
          watchScope === watchedScope(this) &&
          sharedRequest.shouldCache &&
          options?.signal?.aborted !== true
        ) {
          this.setCachedKeywordFallbackSearch(cacheKey, rankedResults);
        }
        return rankedResults;
      }),
    };
    if (!bypassCache && commitCurrent()) {
      this.keywordFallbackSearchInFlight.set(cacheKey, sharedRequest);
    }

    try {
      return await sharedRequest.promise;
    } finally {
      if (this.keywordFallbackSearchInFlight.get(cacheKey) === sharedRequest) {
        this.keywordFallbackSearchInFlight.delete(cacheKey);
      }
    }
  }

  private parseFormattedResults(formattedResults: string, topK: number): SearchResult[] {
    return parseFormattedSemanticResults(formattedResults, topK);
  }

  // ==========================================================================
  // File Operations with Security
  // ==========================================================================

  /**
   * Validate file path to prevent path traversal attacks
   */
  private validateFilePath(filePath: string): string {
    // Normalize the path
    const normalized = path.normalize(filePath);

    // Reject absolute paths (must be relative to workspace)
    if (path.isAbsolute(normalized)) {
      throw new Error(`Invalid path: absolute paths not allowed. Use paths relative to workspace.`);
    }

    // Reject path traversal attempts
    if (normalized.startsWith('..') || normalized.includes(`..${path.sep}`)) {
      throw new Error(`Invalid path: path traversal not allowed.`);
    }

    // Build full path safely
    const fullPath = path.resolve(this.workspacePath, normalized);

    assertPathInsideWorkspace(path.resolve(this.workspacePath), fullPath);

    if (this.rootsManager?.isEnforcementActive() && !this.rootsManager.isAbsolutePathAllowed(fullPath)) {
      throw new Error(`Invalid path: path is outside client-provided roots.`);
    }

    return fullPath;
  }

  /**
   * Get file contents with security checks
   */
  // Native realpath avoids Node's JavaScript walk of every path component
  // (particularly expensive on Windows). Capture the root once per operation,
  // but resolve every actual file and revalidate the root before publication.
  private captureSourceReadScope(): { root: string; privacy: string } {
    return { root: fs.realpathSync.native(this.workspacePath), privacy: protectedPathFingerprint() };
  }

  private assertSourceReadScope(scope: { root: string; privacy: string }): void {
    if (scope.privacy !== protectedPathFingerprint() || path.relative(scope.root, fs.realpathSync.native(this.workspacePath))) {
      throw new Error('Workspace identity or protected paths changed during source reads.');
    }
  }

  private resolveReadableSourcePath(filePath: string, scope?: { root: string; privacy: string }, regularPath = false): string {
    const fullPath = this.validateFilePath(filePath);
    const check = (relative: string) => {
      if (isPrivatePlanStorePath(relative)) throw new Error('Private plan storage is not source code. Use the plan tools.');
      if (isProtectedSourcePath(relative)) throw new Error('Path is protected by workspace read policy.');
    };
    const relative = path.relative(this.workspacePath, fullPath);
    check(relative);
    const root = scope?.root ?? fs.realpathSync.native(this.workspacePath);
    if (scope && scope.privacy !== protectedPathFingerprint()) throw new Error('Protected paths changed during source reads.');
    let real: string;
    try { real = fs.realpathSync.native(fullPath); } catch (error) {
      if (['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new Error(`File not found: ${filePath}`);
      throw error;
    }
    assertPathInsideWorkspace(root, real);
    check(path.relative(root, real));
    // Source discovery never indexes links. A path replaced by a symlink or
    // junction between the directory walk and read must not become eligible.
    if (regularPath && path.relative(path.resolve(root, relative), real)) throw new Error('Indexable path is not a regular workspace path.');
    return real;
  }

  async getFile(filePath: string): Promise<string> {
    const safeFullPath = this.resolveReadableSourcePath(filePath);
    // Check file size
    const stats = fs.statSync(safeFullPath);
    if (!stats.isFile()) throw new Error('Requested path is not a regular file.');
    if (stats.size > MAX_FILE_SIZE) {
      throw new Error(`File too large: ${filePath} (${(stats.size / 1024 / 1024).toFixed(2)}MB > ${MAX_FILE_SIZE / 1024 / 1024}MB limit)`);
    }

    return fs.readFileSync(safeFullPath, 'utf-8');
  }

  // ==========================================================================
  // Token Estimation Utilities
  // ==========================================================================

  /**
   * Estimate token count for a string (conservative estimate)
   */
  private estimateTokens(text: string): number {
    return estimateEvidenceTokens(text);
  }

  /**
   * Detect the type of code in a snippet
   */
  private detectCodeType(content: string): string {
    const trimmed = content.trim();

    // Common patterns
    if (/^(export\s+)?(async\s+)?function\s+\w+/.test(trimmed)) return 'function';
    if (/^(export\s+)?(abstract\s+)?class\s+\w+/.test(trimmed)) return 'class';
    if (/^(export\s+)?interface\s+\w+/.test(trimmed)) return 'interface';
    if (/^(export\s+)?type\s+\w+/.test(trimmed)) return 'type';
    if (/^(export\s+)?const\s+\w+/.test(trimmed)) return 'constant';
    if (/^import\s+/.test(trimmed)) return 'import';
    if (/^(export\s+)?enum\s+\w+/.test(trimmed)) return 'enum';
    if (/^\s*\/\*\*/.test(trimmed)) return 'documentation';
    if (/^(describe|it|test)\s*\(/.test(trimmed)) return 'test';

    return 'code';
  }

  /**
   * Generate a summary for a file based on its path and content patterns
   */
  private generateFileSummary(filePath: string, snippets: SnippetInfo[]): string {
    const ext = path.extname(filePath);
    const basename = path.basename(filePath, ext);
    const dirname = path.dirname(filePath);

    // Analyze code types in snippets
    const codeTypes = snippets.map(s => s.codeType).filter(Boolean);
    const uniqueTypes = [...new Set(codeTypes)];

    // Generate contextual summary
    let summary = '';

    // Infer purpose from path
    if (dirname.includes('test') || basename.includes('.test') || basename.includes('.spec')) {
      summary = `Test file for ${basename.replace(/\.(test|spec)$/, '')}`;
    } else if (dirname.includes('types') || basename.includes('types')) {
      summary = 'Type definitions';
    } else if (dirname.includes('utils') || basename.includes('util')) {
      summary = 'Utility functions';
    } else if (dirname.includes('components')) {
      summary = `UI component: ${basename}`;
    } else if (dirname.includes('hooks')) {
      summary = `React hook: ${basename}`;
    } else if (dirname.includes('api') || dirname.includes('routes')) {
      summary = `API endpoint: ${basename}`;
    } else if (basename === 'index') {
      summary = `Entry point for ${dirname}`;
    } else {
      summary = `${basename} module`;
    }

    // Add code type info
    if (uniqueTypes.length > 0) {
      summary += ` (contains: ${uniqueTypes.slice(0, 3).join(', ')})`;
    }

    return summary;
  }

  // ==========================================================================
  // Enhanced Prompt Context Engine
  // ==========================================================================

  /**
   * Find related files based on imports and references
   */
  private async findRelatedFiles(filePath: string, existingPaths: Set<string>): Promise<string[]> {
    try {
      const scopeCurrent = this.captureRestrictedSymbolScope();
      if (!scopeCurrent()) return [];
      const rules = watchedPolicy(this)?.rules;
      const localPatterns = !rules && !this.canAccessWorkspaceGit() ? this.readIgnorePatterns(true) : undefined;
      if (!rules && !localPatterns) this.loadIgnorePatterns();
      const allowed = async (file: string) => scopeCurrent() &&
        this.isDiscoveryRootAllowed(path.dirname(path.join(this.workspacePath, file)), rules, localPatterns) &&
        (rules ? (await checkPathEligibility(this.workspacePath, file, rules)).eligible
          : !this.shouldIgnorePath(file, false, undefined, localPatterns));
      if (!(await allowed(filePath))) return [];
      const content = await this.getFile(filePath);
      const relatedFiles: string[] = [];

      // Extract imports (TypeScript/JavaScript)
      const importRegex = /(?:import|from)\s+['"]([^'"]+)['"]/g;
      let match;
      while ((match = importRegex.exec(content)) !== null) {
        const importPath = match[1];
        // Skip node_modules imports
        if (!importPath.startsWith('.')) continue;

        // Resolve the import path
        const dir = path.dirname(filePath);
        let resolvedPath = path.join(dir, importPath);

        // Try common extensions
        const extensions = ['.ts', '.tsx', '.js', '.jsx', ''];
        for (const ext of extensions) {
          const testPath = resolvedPath + ext;
          // A repeated import resolved to this path already; do not try a sibling extension.
          if (relatedFiles.includes(testPath)) break;
          if (!existingPaths.has(testPath)) {
            try {
              if (!(await allowed(testPath))) continue;
              await this.getFile(testPath);
              relatedFiles.push(testPath);
              if (relatedFiles.length === 3) return scopeCurrent() ? relatedFiles : [];
              break;
            } catch {
              // File doesn't exist with this extension
            }
          }
        }
      }

      return scopeCurrent() ? relatedFiles.slice(0, 3) : []; // Limit related files
    } catch {
      return [];
    }
  }

  /** Keep approved memory state out of both source and context-bundle caches. */
  hasApprovedMemoryState(): boolean {
    return hasApprovedMemoryState(this.workspacePath);
  }

  private assertApprovedMemoryAccess(relativePath: string): void {
    if (!APPROVED_MEMORY_PATHS.includes(relativePath) || this.rootsManager?.isRefreshPending?.() ||
        this.rootsManager?.isRelativePathAllowed(relativePath) === false || !this.isLookupPolicyCurrent()) {
      throw new Error('Approved memory category unavailable under the current workspace policy.');
    }
    // The explicit memory lane bypasses only the built-in hidden/own-state
    // discovery exclusion, never an actual ignore rule. Legacy matching is
    // additionally required where that is the active discovery policy.
    const policy = watchedPolicy(this);
    const rules = policy?.readRules() ?? compileIgnoreRules({ workspacePath: this.workspacePath }, 'strict');
    const legacy = policy ? undefined : this.readIgnorePatterns(true);
    if (rules.matchesIgnoreRule(APPROVED_MEMORY_DIR, 'directory') || rules.matchesIgnoreRule(relativePath, 'file') ||
        (legacy && (this.shouldIgnorePath(APPROVED_MEMORY_DIR, true, undefined, legacy) ||
          this.shouldIgnorePath(relativePath, false, undefined, legacy)))) {
      throw new Error('Approved memory category unavailable under the current workspace policy.');
    }
  }

  readApprovedMemoryFile(relativePath: string, options: { strict?: boolean } = {}): ApprovedMemoryFile | undefined {
    try {
      this.assertApprovedMemoryAccess(relativePath);
      const data = readApprovedMemoryFile(this.workspacePath, relativePath);
      this.assertApprovedMemoryAccess(relativePath);
      return data;
    } catch {
      if (options.strict) throw new Error('Approved memory category unavailable under the current workspace policy or file safety limits.');
      return undefined;
    }
  }

  appendApprovedMemoryFile(relativePath: string, header: string, entry: string): void {
    this.assertApprovedMemoryAccess(relativePath);
    appendApprovedMemoryFile(this.workspacePath, relativePath, header, entry);
  }

  private parseMetadataListField(rawValue?: string): string[] | undefined {
    if (!rawValue) return undefined;
    const entries = rawValue
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    return entries.length > 0 ? entries : undefined;
  }

  private parseMemoryEntry(result: SearchResult): MemoryEntry {
    const lines = result.content.split('\n');
    const metadata = new Map<string, string>();
    let title: string | undefined;

    for (const line of lines) {
      const headingMatch = /^###\s+\[[^\]]+\]\s+(.+)$/.exec(line.trim());
      if (headingMatch) {
        title = headingMatch[1].trim();
      }
      const metadataMatch = /^-\s+\[meta\]\s+([a-z_]+)\s*:\s*(.+)$/iu.exec(line.trim());
      if (metadataMatch) {
        const key = metadataMatch[1].toLowerCase();
        const value = metadataMatch[2].trim();
        if (key === 'priority') {
          if (metadata.get(key) !== 'archive') metadata.set(key, value.toLowerCase());
        } else metadata.set(key, value);
      }
    }

    const fileName = path.basename(result.path, '.md');
    return {
      category: fileName,
      content: result.content,
      relevanceScore: result.relevanceScore || 0.5,
      title,
      subtype: metadata.get('subtype'),
      priority: metadata.get('priority') as MemoryPriority | undefined,
      tags: this.parseMetadataListField(metadata.get('tags')),
      source: metadata.get('source'),
      linkedFiles: this.parseMetadataListField(metadata.get('linked_files')),
      linkedPlans: this.parseMetadataListField(metadata.get('linked_plans')),
      evidence: metadata.get('evidence'),
      owner: metadata.get('owner'),
      createdAt: metadata.get('created_at'),
      updatedAt: metadata.get('updated_at'),
    };
  }

  private calculateMemoryRankScore(memory: MemoryEntry): number {
    const base = memory.relevanceScore || 0.5;
    let score = base;

    if (memory.priority === 'critical') score += 0.12;
    else if (memory.priority === 'helpful') score += 0.06;
    else if (memory.priority === 'archive') score -= 0.04;

    if (memory.category === 'decisions') score += 0.06;
    if (memory.category === 'preferences') score += 0.03;

    if (memory.subtype === 'review_finding' || memory.subtype === 'failed_attempt') {
      score += 0.04;
    } else if (memory.subtype === 'incident' || memory.subtype === 'plan_note') {
      score += 0.02;
    }

    const updatedAt = memory.updatedAt || memory.createdAt;
    if (updatedAt) {
      const ageDays = Math.floor((Date.now() - Date.parse(updatedAt)) / (1000 * 60 * 60 * 24));
      if (!Number.isNaN(ageDays) && ageDays >= 0) {
        if (ageDays <= 14) score += 0.08;
        else if (ageDays <= 60) score += 0.04;
        else if (ageDays <= 180) score += 0.02;
      }
    }

    return Math.min(1, Math.max(0, score));
  }

  private buildStartupMemoryPack(memories: MemoryEntry[], limit: number): MemoryEntry[] {
    const startupCandidates = memories
      .filter((memory) => memory.priority === 'critical' || memory.category === 'decisions' || memory.category === 'preferences')
      .sort((a, b) => (b.rankScore || 0) - (a.rankScore || 0))
      .slice(0, limit)
      .map((memory) => ({ ...memory, startupPack: true }));
    return startupCandidates;
  }

  /**
   * Retrieve relevant memories from .memories/ directory
   * Approved memories are matched locally, independently of the source index.
   */
  private getRelevantMemories(
    query: string,
    maxMemories: number = 5,
    options: { includeArchive?: boolean } = {}
  ): MemoryRetrievalResult {
    if (!this.hasApprovedMemoryState()) return { selected: [], candidateCount: 0, startupPackCount: 0 };
    const memories: MemoryEntry[] = [];
    try {
      // Use literal exact matches and normalized overlapping terms, not a
      // provider or source-index query. Never select a nonmatching entry solely
      // because of its priority, and do not rank metadata dates as query terms.
      const normalize = (value: string) => value.toLowerCase().normalize('NFKC');
      const terms = (value: string) => new Set(normalize(value).match(/[\p{L}\p{N}_]+/gu)?.filter(
        term => term.length >= 3 && !['the','and','for','what','where','when','how','are','was','with','from','this','that','memory','memories','test','context'].includes(term)
      ) ?? []);
      const queryTerms = terms(query);
      const queryText = normalize(query).trim();
      for (const relativePath of APPROVED_MEMORY_PATHS) {
        const data = this.readApprovedMemoryFile(relativePath);
        if (!data) continue;
        for (const content of splitApprovedMemoryEntries(data.content)) {
          const memory = this.parseMemoryEntry({ path: relativePath, content });
          const searchText = normalize([memory.title, ...memory.tags ?? [], content.replace(/^\s*-\s+\[meta\].*$/gmu, '')].filter(Boolean).join(' '));
          const foundTerms = terms(searchText);
          const overlap = [...queryTerms].filter(term => foundTerms.has(term)).length;
          const exact = queryText.length >= 3 && searchText.includes(queryText);
          if (!exact && !overlap) continue;
          memory.relevanceScore = exact ? 1 : Math.min(0.95, 0.35 + 0.6 * overlap / Math.max(1, queryTerms.size));
          memory.rankScore = this.calculateMemoryRankScore(memory);
          memories.push(memory);
        }
      }

      // Hard-exclude archive-priority memories from default selection (non-destructive:
      // the underlying files are untouched, and list_memories / includeArchive still
      // provide explicit access to archived entries).
      const defaultMemories = filterDefaultMemories(memories, options);

      const uniqueMemories = new Map<string, MemoryEntry>();
      for (const memory of defaultMemories) {
        const key = `${memory.category}:${memory.title || ''}:${memory.content.slice(0, 160)}`;
        if (!uniqueMemories.has(key)) {
          uniqueMemories.set(key, memory);
        }
      }

      const ranked = Array.from(uniqueMemories.values())
        .sort((a, b) => (b.rankScore || 0) - (a.rankScore || 0));
      const startupPack = this.buildStartupMemoryPack(ranked, Math.min(2, maxMemories));
      const selected: MemoryEntry[] = [];
      const selectedKeys = new Set<string>();
      for (const startupMemory of startupPack) {
        const key = `${startupMemory.category}:${startupMemory.title || ''}:${startupMemory.content.slice(0, 160)}`;
        selectedKeys.add(key);
        selected.push(startupMemory);
      }
      for (const memory of ranked) {
        if (selected.length >= maxMemories) break;
        const key = `${memory.category}:${memory.title || ''}:${memory.content.slice(0, 160)}`;
        if (selectedKeys.has(key)) continue;
        selected.push(memory);
      }

      return {
        selected,
        candidateCount: ranked.length,
        startupPackCount: startupPack.length,
      };
    } catch (error) {
      console.error('[getRelevantMemories] Approved memory retrieval unavailable.');
    }

    return { selected: [], candidateCount: 0, startupPackCount: 0 };
  }

  private getRelevantDraftMemories(sessionId: string, maxMemories: number = 3): MemoryRetrievalResult {
    if (!featureEnabled('memory_draft_retrieval_v1')) {
      return { selected: [], candidateCount: 0, startupPackCount: 0 };
    }

    const store = new MemorySuggestionStore(this.workspacePath);
    const ranked = store
      .listDrafts(sessionId)
      .filter((draft) => draft.state === 'drafted' || draft.state === 'batched' || draft.state === 'reviewed' || draft.state === 'snoozed')
      .map((draft) => {
        const memory: MemoryEntry = {
          category: draft.category,
          content: draft.content,
          relevanceScore: draft.confidence,
          ...(draft.title ? { title: draft.title } : {}),
          ...(draft.metadata.subtype ? { subtype: draft.metadata.subtype } : {}),
          ...(draft.metadata.priority ? { priority: draft.metadata.priority } : {}),
          ...(draft.metadata.tags ? { tags: draft.metadata.tags } : {}),
          ...(draft.metadata.source ? { source: draft.metadata.source } : {}),
          ...(draft.metadata.linked_files ? { linkedFiles: draft.metadata.linked_files } : {}),
          ...(draft.metadata.linked_plans ? { linkedPlans: draft.metadata.linked_plans } : {}),
          ...(draft.metadata.evidence ? { evidence: draft.metadata.evidence } : {}),
          ...(draft.metadata.owner ? { owner: draft.metadata.owner } : {}),
          ...(draft.metadata.created_at ? { createdAt: draft.metadata.created_at } : {}),
          ...(draft.metadata.updated_at ? { updatedAt: draft.metadata.updated_at } : {}),
        };
        memory.rankScore = this.calculateMemoryRankScore(memory) + Math.min(0.2, draft.confidence * 0.2);
        return memory;
      })
      .sort((a, b) => (b.rankScore || 0) - (a.rankScore || 0));

    return {
      selected: ranked.slice(0, maxMemories),
      candidateCount: ranked.length,
      startupPackCount: 0,
    };
  }

  /**
   * Get enhanced context bundle for prompt enhancement
   * This is the primary method for Layer 2 - Context Service
   */
  async getContextForPrompt(query: string, options?: ContextOptions): Promise<ContextBundle>;
  async getContextForPrompt(query: string, maxFiles?: number): Promise<ContextBundle>;
  async getContextForPrompt(
    query: string,
    optionsOrMaxFiles?: ContextOptions | number
  ): Promise<ContextBundle> {
    const startTime = Date.now();
    const accessCurrent = this.captureLookupAccessScope();
    // Context can include memory, related-file names and summary text as
    // well as search hits. Refuse before accessing those on an unverified policy.
    if (!accessCurrent()) throw new Error('Lookup access is unavailable; retry after workspace rules are verified.');

    // Parse options
    const options: ContextOptions = typeof optionsOrMaxFiles === 'number'
      ? { maxFiles: optionsOrMaxFiles }
      : optionsOrMaxFiles || {};

    const {
      maxFiles = 5,
      tokenBudget = DEFAULT_TOKEN_BUDGET,
      includeRelated = true,
      minRelevance = 0.3,
      includeSummaries = true,
      includeMemories = true,
      includeDraftMemories = false,
      draftSessionId,
      bypassCache = false,
      preferLocalSearch = false,
      priority = 'interactive',
      includePaths,
      excludePaths,
      externalSources,
    } = options;
    const normalizedScope = this.normalizePathScopeOptions({ includePaths, excludePaths });
    const serializedExternalSources = serializeExternalSourcesForCache(externalSources);

    const watchScope = watchedScope(this);
    const normalizedCacheOptions = {
      snippetSelectionVersion: 6,
      connectedEvidenceV2: envBool('CE_RETRIEVAL_CONNECTED_EVIDENCE_V2',false),
      verifiedPassageLexical: envBool('CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL',false),
      definitionEvidenceSelection: this.definitionEvidence,
      questionEvidenceSelection: this.questionEvidence,
      exactPathHints: exactPathHintRescueEnabled(),
      watchScope,
      sourceBudgetVersion: 1,
      preferLocalSearch,
      maxFiles,
      tokenBudget,
      includeRelated,
      minRelevance,
      includeSummaries,
      includeMemories,
      includeDraftMemories,
      draftSessionId,
      includePaths: normalizedScope?.includePaths,
      excludePaths: normalizedScope?.excludePaths,
      externalSources: serializedExternalSources,
      externalGroundingVersion: externalSources?.length ? EXTERNAL_GROUNDING_PROVIDER_VERSION : undefined,
    };

    const generation = this.semanticSearchCacheGeneration;
    const commitRevision = this.commitCacheEnabled ? this.handlerMemoRevision : undefined;
    const diskNamespace = this.commitCacheEnabled ? reactiveCommitNamespace(this.currentCommitHash) : '';
    const indexFingerprint = bypassCache ? null : this.getResultCacheFingerprint(query);
    const connectorSignals = this.canAccessWorkspaceGit() ? await this.connectorRegistry.collectSignals(this.workspacePath) : [];
    const connectorFingerprint = indexFingerprint ? buildConnectorFingerprint(connectorSignals) : null;
    const stillCurrent = () => generation === this.semanticSearchCacheGeneration &&
      (commitRevision === undefined || commitRevision === this.handlerMemoRevision) &&
      watchScope === watchedScope(this) && accessCurrent();
    const memoryCacheSafe = () => !includeDraftMemories && (!includeMemories || !this.hasApprovedMemoryState());
    const persistentCacheKey = indexFingerprint && stillCurrent() && memoryCacheSafe()
      ? `${diskNamespace}${indexFingerprint}:${connectorFingerprint}:context-approved-v2:${query}:${JSON.stringify(normalizedCacheOptions)}`
      : null;

    if (!bypassCache) {
      if (persistentCacheKey) {
        const persistent = this.getPersistentContextBundle(persistentCacheKey);
        if (persistent && !persistent.memories?.length && memoryCacheSafe() && accessCurrent()) {
          incCounter(
            'context_engine_get_context_for_prompt_total',
            { cache: 'persistent' },
            1,
            'Total getContextForPrompt calls (labeled by cache path).'
          );
          observeDurationMs(
            'context_engine_get_context_for_prompt_duration_seconds',
            { cache: 'persistent' },
            Date.now() - startTime,
            { help: 'getContextForPrompt end-to-end duration in seconds (includes cache hits).' }
          );
          return persistent;
        }
      }
    }

    const semanticSearch = (q: string, k: number) =>
      bypassCache
        ? this.semanticSearch(q, k, { bypassCache: true, priority, ...normalizedScope })
        : this.semanticSearch(q, k, { priority, ...normalizedScope });

    const useLocalKeywordSearchFirst = preferLocalSearch || isOperationalDocsQuery(query);
    // Dedicated decision evidence is intentionally bounded to 10. Overfetch
    // for file grouping must not silently disable that lane for the same
    // question (maxFiles=5 previously requested 15 search hits).
    const acquisitionWidth=this.freshnessQuestions && !normalizedScope && maxFiles<=10 && parseFreshnessQuestion(query)
      ? Math.min(10,maxFiles*3) : maxFiles*3;
    const runDefaultSearch = () => (
      useLocalKeywordSearchFirst
        ? this.localKeywordSearch(query, acquisitionWidth, { ...normalizedScope, bypassCache })
            .then(results => (results.length > 0 ? results : semanticSearch(query, acquisitionWidth)))
            .catch(() => semanticSearch(query, acquisitionWidth))
        : semanticSearch(query, acquisitionWidth)
    );
    const explicitLookup = this.canUseSavedRetrievalIndexes() && featureEnabled('retrieval_declaration_routing_v1')
      ? resolveLookupIntent(query)
      : { intent: 'discovery' as const };
    const searchPlanPromise = (async (): Promise<{ results: SearchResult[]; routingDiagnostics?: ContextRoutingDiagnostics }> => {
      if (!this.canUseSavedRetrievalIndexes() || !featureEnabled('retrieval_declaration_routing_v1')) {
        return { results: await runDefaultSearch() };
      }

      if (explicitLookup.intent === 'discovery') {
        return {
          results: await runDefaultSearch(),
          routingDiagnostics: {
            selectedIntent: 'discovery',
            selectedRoute: 'semantic_discovery',
            symbol: null,
            symbolHit: false,
            declarationHit: false,
            parserSource: null,
            parserProvenance: [],
            downgradeReason: null,
            fallbackReason: null,
            oversizedFileOutcome: null,
          },
        };
      }

      try {
        const lookupAttempt = await this.searchResultsForLookupIntent(explicitLookup, normalizedScope, { bypassCache });
        if (lookupAttempt.results.length > 0) {
          const shadowCompare = await this.maybeBuildLookupRoutingShadowCompareReceipt(
            query,
            maxFiles * 3,
            lookupAttempt.selectedRoute,
            lookupAttempt.results,
            normalizedScope,
            bypassCache,
            priority
          );
          return {
            results: lookupAttempt.results,
            routingDiagnostics: {
              selectedIntent: explicitLookup.intent,
              selectedRoute: lookupAttempt.selectedRoute,
              symbol: explicitLookup.symbol ?? null,
              symbolHit: lookupAttempt.symbolHit,
              declarationHit: lookupAttempt.declarationHit,
              parserSource: lookupAttempt.parserSource,
              parserProvenance: [...lookupAttempt.parserProvenance],
              downgradeReason: lookupAttempt.downgradeReason,
              fallbackReason: lookupAttempt.fallbackReason,
              oversizedFileOutcome: lookupAttempt.oversizedFileOutcome,
              ...(shadowCompare ? { shadowCompare } : {}),
            },
          };
        }

        return {
          results: await runDefaultSearch(),
          routingDiagnostics: {
            selectedIntent: explicitLookup.intent,
            selectedRoute: 'semantic_fallback',
            symbol: explicitLookup.symbol ?? null,
            symbolHit: lookupAttempt.symbolHit,
            declarationHit: lookupAttempt.declarationHit,
            parserSource: lookupAttempt.parserSource,
            parserProvenance: [...lookupAttempt.parserProvenance],
            downgradeReason: lookupAttempt.downgradeReason,
            fallbackReason: lookupAttempt.fallbackReason,
            oversizedFileOutcome: lookupAttempt.oversizedFileOutcome,
          },
        };
      } catch {
        return {
          results: await runDefaultSearch(),
          routingDiagnostics: {
            selectedIntent: explicitLookup.intent,
            selectedRoute: 'semantic_fallback',
            symbol: explicitLookup.symbol ?? null,
            symbolHit: false,
            declarationHit: false,
            parserSource: null,
            parserProvenance: [],
            downgradeReason: null,
            fallbackReason: 'lookup_route_error',
            oversizedFileOutcome: null,
          },
        };
      }
    })();

    const { results: rankedSearchResults, routingDiagnostics } = await searchPlanPromise;
    const searchResults = await this.prioritizeDefinitionEvidence(query, rankedSearchResults, maxFiles * 3,
      { ...normalizedScope, fileLimit: maxFiles });

    // Filter by minimum relevance
    const relevantResults = this.filterSearchResultsByScope(searchResults, normalizedScope).filter(
      r => (r.relevanceScore || 0) >= minRelevance
    );

    // Deduplicate and group by file path
    const fileMap = new Map<string, SearchResult[]>();
    for (const result of relevantResults) {
      if (!fileMap.has(result.path)) {
        fileMap.set(result.path, []);
      }
      fileMap.get(result.path)!.push(result);
    }

    // Calculate file-level relevance (max of snippet relevances)
    const fileRelevance = new Map<string, number>();
    for (const [filePath, results] of fileMap) {
      const maxRelevance = Math.max(...results.map(r => r.relevanceScore || 0));
      fileRelevance.set(filePath, maxRelevance);
    }

    // Sort files by relevance and take top files
    const definitionOrder = new Map<string, number>();
    for (const result of searchResults) if ((result.definitionPassage || result.bodyPassage || result.decisionPassage) && !definitionOrder.has(result.path))
      definitionOrder.set(result.path, definitionOrder.size);
    const sortedFiles = Array.from(fileMap.entries())
      .sort((a, b) => {
        const d = (definitionOrder.get(a[0]) ?? Number.MAX_SAFE_INTEGER) -
          (definitionOrder.get(b[0]) ?? Number.MAX_SAFE_INTEGER);
        return d || (fileRelevance.get(b[0]) || 0) - (fileRelevance.get(a[0]) || 0);
      })
      .slice(0, maxFiles);

    // Track token usage
    let truncated = false;
    const truncationReasons = new Set<ContextTruncationReason>();
    const existingPaths = new Set(sortedFiles.map(([p]) => p));

    if (!accessCurrent()) throw new Error('Lookup policy changed; retry after the source rules are verified.');
    const memoryRetrieval = includeMemories ? this.getRelevantMemories(query, 5)
      : { selected: [], candidateCount: 0, startupPackCount: 0 };
    const draftMemoryRetrieval = includeDraftMemories && draftSessionId
      ? this.getRelevantDraftMemories(draftSessionId, 3)
      : { selected: [], candidateCount: 0, startupPackCount: 0 };
    const availableMemories = [...memoryRetrieval.selected, ...draftMemoryRetrieval.selected];
    const selectMemories = (limit: number) => {
      const memories: MemoryEntry[] = [];
      let memoryTokens = 0;
      for (const memory of availableMemories) {
        const cost = this.estimateTokens(JSON.stringify(memory));
        if (memoryTokens + cost <= limit) { memories.push(memory); memoryTokens += cost; }
      }
      return { memories, memoryTokens };
    };
    // Reserve only actual selected memories (up to 1/4) before sizing code.
    // Otherwise a single high-value file filling the code budget could be
    // evicted wholesale by even one short approved memory.
    let { memories, memoryTokens } = selectMemories(sortedFiles.length ? Math.floor(tokenBudget / 4) : tokenBudget);
    const queryTerms = evidenceQueryTerms(query);
    const evidencePlan = this.questionEvidence && !normalizedScope ? parseQuestionEvidence(query) : undefined;
    const selectedSources = selectBudgetedSources(
      sortedFiles.map(([, results]) => results), tokenBudget - memoryTokens,
      result => this.estimateTokens(result.content),
      (result, allowance) => {
        const definition = result.definitionPassage;
        // Body offsets refer only to this authorized contiguous result, never
        // a filename, a different companion passage, or an inferred line.
        const body = result.bodyPassage === true ? result.bodyAnchor : undefined;
        const validBody = body && Number.isSafeInteger(body.start) && Number.isSafeInteger(body.length)
          && body.start >= 0 && body.length > 0 && body.start + body.length <= result.content.length
          && !/[\r\n]/.test(result.content.slice(body.start, body.start + body.length)) ? body : undefined;
        const anchor = definition && result.content.slice(definition.offset, definition.offset + definition.symbol.length) === definition.symbol
          ? { start: definition.offset, length: definition.symbol.length }
          : validBody ?? (evidencePlan ? questionEvidenceAnchor(evidencePlan, result.path, result.content) : undefined);
        return selectEvidenceSlices(result.content, result.lines, allowance, queryTerms, anchor);
      },
      text => this.estimateTokens(text),
    );

    // =========================================================================
    // PARALLELIZATION: Process all files concurrently using Promise.all
    // This replaces the sequential for-loop with parallel file processing,
    // significantly reducing context retrieval time (estimated 2-4 seconds saved)
    // =========================================================================

    /**
     * Process a single file's context (snippets, related files, summary)
     * This function is designed to run in parallel for multiple files
     */
    const processFileContext = async (
      filePath: string,
      sources: typeof selectedSources[number]
    ): Promise<FileContext | null> => {
      // Build snippets with smart extraction
      const snippets: SnippetInfo[] = [];
      let fileTokens = 0;

      for (const { item: result, slices, truncated: clipped } of sources) {
        if (clipped) {
          truncated = true;
          truncationReasons.add('token_budget');
        }
        for (const slice of slices) {
          const tokenCount = this.estimateTokens(slice.text);
          snippets.push({
            ...slice,
            relevance: result.relevanceScore || 0,
            tokenCount,
            codeType: this.detectCodeType(slice.text),
          });
          fileTokens += tokenCount;
        }
      }

      // Skip files with no snippets
      if (snippets.length === 0) {
        return null;
      }

      // Find related files in parallel (if enabled)
      // Note: Each file's related files are found independently
      const relatedFilesPromise = includeRelated
        ? this.findRelatedFiles(filePath, existingPaths)
        : Promise.resolve(undefined);

      // Generate file summary (CPU-bound, runs immediately)
      const summary = includeSummaries
        ? this.generateFileSummary(filePath, snippets)
        : '';

      // Wait for related files (I/O-bound operation)
      const relatedFiles = await relatedFilesPromise;
      const scopedRelatedFiles = relatedFiles
        ? this.filterPathsByScope(relatedFiles, normalizedScope).filter(file => this.isLookupPathAllowed(file))
        : relatedFiles;

      return {
        path: filePath,
        extension: path.extname(filePath),
        summary,
        relevance: fileRelevance.get(filePath) || 0,
        definitionPriority: definitionOrder.get(filePath),
        tokenCount: fileTokens,
        snippets,
        relatedFiles: scopedRelatedFiles?.length ? scopedRelatedFiles : undefined,
        selectionRationale: `Top relevance ${(fileRelevance.get(filePath) || 0).toFixed(2)} with ${snippets.length} snippet(s)` +
          (summary ? `; ${summary}` : ''),
      };
    };

    // Process all files in parallel
    const fileContextResults = await Promise.all(
      sortedFiles.map(([filePath], i) => processFileContext(filePath, selectedSources[i]))
    );

    // Filter out null results and collect valid file contexts
    const files: FileContext[] = fileContextResults.filter(
      (fc): fc is FileContext => fc !== null
    );

    // Calculate total tokens after parallel processing
    let totalTokens = files.reduce((sum, f) => sum + f.tokenCount, 0);

    // Check if we exceeded the budget (mark as truncated)
    if (totalTokens > tokenBudget) {
      truncated = true;
      truncationReasons.add('token_budget');
      // Trim files to fit budget (keeping highest relevance first - already sorted)
      totalTokens = 0;
      const trimmedFiles: FileContext[] = [];
      for (const file of files) {
        if (totalTokens + file.tokenCount <= tokenBudget) {
          trimmedFiles.push(file);
          totalTokens += file.tokenCount;
        } else {
          break;
        }
      }
      files.length = 0;
      files.push(...trimmedFiles);
    }

    // Update existing paths with related files discovered during parallel processing
    for (const file of files) {
      if (file.relatedFiles) {
        file.relatedFiles.forEach(p => existingPaths.add(p));
      }
    }

    const externalGrounding = await fetchExternalGrounding(externalSources);
    if (!accessCurrent()) throw new Error('Lookup policy changed; retry after the source rules are verified.');

    if (!files.length && sortedFiles.length) ({ memories, memoryTokens } = selectMemories(tokenBudget));
    if (memories.length < availableMemories.length) { truncated = true; truncationReasons.add('token_budget'); }
    while (files.length && totalTokens + memoryTokens > tokenBudget) {
      totalTokens -= files.pop()!.tokenCount;
      truncated = true;
      truncationReasons.add('token_budget');
    }
    totalTokens += memoryTokens;
    const includedStartupMemories = memories.filter(memory => memory.startupPack).length;
    const includedDraftMemories = memories.filter(memory => draftMemoryRetrieval.selected.includes(memory)).length;

    // Generate intelligent hints
    const hints = this.generateContextHints(query, files, searchResults.length);

    // Add memory hint if memories were found
    if (memories.length > 0) {
      const categories = [...new Set(memories.map(m => m.category))];
      hints.push(`Memories: ${memories.length} relevant entries from ${categories.join(', ')}`);
      if (includedStartupMemories > 0) {
        hints.push(`Startup memory pack: ${includedStartupMemories} high-priority entries`);
      }
      if (includedDraftMemories > 0) {
        hints.push(`Draft memories: ${includedDraftMemories} session-scoped suggestion(s) from ${draftSessionId}`);
      }
    }

    if (connectorSignals.length > 0) {
      for (const signal of connectorSignals) {
        hints.push(formatConnectorHint(signal));
      }
    }

    // Build context summary
    const summary = this.generateContextSummary(query, files);

    const searchTimeMs = Date.now() - startTime;

    if (!accessCurrent()) throw new Error('Lookup policy changed; retry after the source rules are verified.');

    const bundle: ContextBundle = {
      summary,
      query,
      files,
      hints,
      dependencyMap: includeRelated
        ? Object.fromEntries(
            files
              .filter((file) => (file.relatedFiles?.length ?? 0) > 0)
              .map((file) => [file.path, file.relatedFiles ?? []])
          )
        : undefined,
      memories: memories.length > 0 ? memories : undefined,
      externalReferences: externalGrounding.references.length > 0 ? externalGrounding.references : undefined,
      metadata: {
        totalFiles: files.length,
        totalSnippets: files.reduce((sum, f) => sum + f.snippets.length, 0),
        totalTokens,
        tokenBudget,
        truncated: truncated || externalGrounding.truncated,
        ...(truncationReasons.size > 0 || externalGrounding.truncated
          ? {
              truncationReasons: [
                ...truncationReasons,
                ...(externalGrounding.truncated ? ['external_grounding' as const] : []),
              ],
            }
          : {}),
        searchTimeMs,
        memoriesIncluded: memories.length,
        memoryCandidates: memoryRetrieval.candidateCount,
        memoriesStartupPackIncluded: includedStartupMemories,
        draftMemoriesIncluded: includedDraftMemories,
        draftMemoryCandidates: draftMemoryRetrieval.candidateCount,
        ...(externalSources?.length
          ? {
              externalSourcesRequested: externalSources.length,
              externalSourcesUsed: externalGrounding.references.length,
            }
          : {}),
        ...(externalGrounding.warnings.length > 0
          ? { externalWarnings: externalGrounding.warnings }
          : {}),
        ...(routingDiagnostics
          ? { routingDiagnostics }
          : {}),
      },
    };

    if (!bypassCache && persistentCacheKey && stillCurrent() && memoryCacheSafe() && !bundle.memories?.length) {
      this.setPersistentContextBundle(persistentCacheKey, bundle);
    }
    incCounter(
      'context_engine_get_context_for_prompt_total',
      { cache: 'miss' },
      1,
      'Total getContextForPrompt calls (labeled by cache path).'
    );
    observeDurationMs(
      'context_engine_get_context_for_prompt_duration_seconds',
      { cache: 'miss' },
      Date.now() - startTime,
      { help: 'getContextForPrompt end-to-end duration in seconds (includes cache hits).' }
    );
    return bundle;
  }

  /**
   * Generate intelligent hints based on the context
   */
  private generateContextHints(
    query: string,
    files: FileContext[],
    totalResults: number
  ): string[] {
    const hints: string[] = [];

    // File type distribution
    const extensions = new Map<string, number>();
    for (const file of files) {
      const ext = file.extension || 'unknown';
      extensions.set(ext, (extensions.get(ext) || 0) + 1);
    }
    if (extensions.size > 0) {
      const extList = Array.from(extensions.entries())
        .map(([ext, count]) => `${ext} (${count})`)
        .join(', ');
      hints.push(`File types: ${extList}`);
    }

    // Code type distribution
    const codeTypes = new Map<string, number>();
    for (const file of files) {
      for (const snippet of file.snippets) {
        if (snippet.codeType) {
          codeTypes.set(snippet.codeType, (codeTypes.get(snippet.codeType) || 0) + 1);
        }
      }
    }
    if (codeTypes.size > 0) {
      const typeList = Array.from(codeTypes.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([type, count]) => `${type} (${count})`)
        .join(', ');
      hints.push(`Code patterns: ${typeList}`);
    }

    // Related files hint
    const relatedFiles = files.flatMap(f => f.relatedFiles || []);
    if (relatedFiles.length > 0) {
      hints.push(`Related files to consider: ${relatedFiles.slice(0, 3).join(', ')}`);
    }

    // Coverage hint
    if (totalResults > files.length) {
      hints.push(`Showing ${files.length} of ${totalResults} matching files`);
    }

    // High relevance hint
    const highRelevanceFiles = files.filter(f => f.relevance > 0.7);
    if (highRelevanceFiles.length > 0) {
      hints.push(`Highly relevant: ${highRelevanceFiles.map(f => path.basename(f.path)).join(', ')}`);
    }

    return hints;
  }

  /**
   * Generate a high-level summary of the context
   */
  private generateContextSummary(query: string, files: FileContext[]): string {
    if (files.length === 0) {
      return `No relevant code found for: "${query}"`;
    }

    // Get the most common directory
    const dirs = files.map(f => path.dirname(f.path));
    const dirCounts = new Map<string, number>();
    for (const dir of dirs) {
      dirCounts.set(dir, (dirCounts.get(dir) || 0) + 1);
    }
    const topDir = Array.from(dirCounts.entries())
      .sort((a, b) => b[1] - a[1])[0]?.[0] || '';

    // Get the dominant code types
    const allCodeTypes = files.flatMap(f => f.snippets.map(s => s.codeType)).filter(Boolean);
    const dominantType = allCodeTypes.length > 0
      ? allCodeTypes.sort((a, b) =>
        allCodeTypes.filter(t => t === b).length - allCodeTypes.filter(t => t === a).length
      )[0]
      : 'code';

    return `Context for "${query}": ${files.length} files from ${topDir || 'multiple directories'}, primarily containing ${dominantType} definitions`;
  }
}
