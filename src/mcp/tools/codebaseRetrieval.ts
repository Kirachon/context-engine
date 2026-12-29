import { sliceCodePointBounded } from '../../internal/retrieval/keywordSourceWindow.js';
/**
 * Layer 3: MCP Interface Layer - Codebase Retrieval Tool
 *
 * PRIMARY tool for semantic codebase searches.
 * Returns JSON (not markdown) for programmatic consumption.
 */

import { ContextServiceClient } from '../serviceClient.js';
import { internalRetrieveCode } from '../../internal/handlers/retrieval.js';
import { internalIndexStatus, localRetrievalStatus } from '../../internal/handlers/utilities.js';
import { featureEnabled } from '../../config/features.js';
import type { RankingDiagnostics } from '../../internal/handlers/types.js';
import { codebaseRetrievalOutputSchema } from '../schemas/convertedToolOutputSchemas.js';
import type { ContextEngineToolResult } from '../types/toolResult.js';
import { okResult } from '../utils/resultBuilder.js';
import { getIndexFreshnessWarning } from '../tooling/indexFreshness.js';
import {
  buildPathFilterDiagnostics,
  deriveRetrievalFallbackState,
  type PathFilterDiagnostics,
  type RetrievalFallbackReason,
} from '../tooling/pathFilterReceipts.js';
import {
  validateFiniteNumberInRange,
  validateMaxLength,
  validateOneOf,
  validatePathScopeGlobs,
  validateTrimmedNonEmptyString,
} from '../tooling/validation.js';

export { codebaseRetrievalOutputSchema } from '../schemas/convertedToolOutputSchemas.js';

export interface CodebaseRetrievalArgs {
  query: string;
  top_k?: number;
  response_version?: 'v1' | 'v2';
  compact?: boolean;
  profile?: 'fast' | 'balanced' | 'rich';
  include_paths?: string[];
  exclude_paths?: string[];
}

export interface CodebaseRetrievalResult {
  file: string;
  content?: string;
  preview?: string;
  score: number;
  lines?: string;
  reason: string;
  trace?: {
    match_type: 'semantic' | 'keyword' | 'hybrid' | 'lexical' | 'dense';
    source_stage: 'semantic' | 'keyword' | 'hybrid' | 'lexical' | 'dense';
    query_variant?: string;
    variant_index?: number;
  };
  provenance?: {
    graph_status: 'ready' | 'empty' | 'degraded' | 'stale' | 'rebuild_required' | 'unavailable';
    graph_degraded_reason?: string | null;
    seed_symbols: string[];
    neighbor_paths: string[];
    selection_basis: string[];
  };
  explainability?: {
    selected_because: string[];
    score_breakdown: {
      base_score: number;
      graph_score: number;
      combined_score: number;
      semantic_score?: number;
      lexical_score?: number;
      dense_score?: number;
      fused_score?: number;
    };
    graph_signals?: Array<{
      kind: string;
      value: string;
      weight: number;
    }>;
  };
}

export interface CodebaseRetrievalOutput {
  results: CodebaseRetrievalResult[];
  metadata: {
    workspace: string;
    lastIndexed: string | null;
    queryTimeMs: number;
    totalResults: number;
    indexStatus?: {
      status: 'idle' | 'indexing' | 'error';
      fileCount: number;
      isStale: boolean;
      lastError?: string;
    };
    freshnessWarning?: string;
    /** Legacy filter labels (compatibility). */
    filtersApplied: string[];
    filteredPathsCount: number;
    secondPassUsed: boolean;
    /**
     * R5 — path-filter receipts. Separate from retrieval fallback so ordinary
     * path filters never inflate fallback ratios used for gating.
     */
    path_filters?: PathFilterDiagnostics | null;
    responseVersion?: 'v2';
    providerResolution?: string;
    query_mode?: 'semantic' | 'keyword' | 'hybrid';
    hybrid_components?: Array<'semantic' | 'keyword' | 'dense'>;
    quality_guard_state?: 'enabled' | 'disabled';
    fallback_state?: 'active' | 'inactive';
    /** R5 — reason enum derived only from retrieval outcome. */
    fallback_reason?: RetrievalFallbackReason;
    ranking_diagnostics?: RankingDiagnostics;
  };
}

export type CodebaseRetrievalStructuredContent = CodebaseRetrievalOutput & Record<string, unknown>;

type RetrievalProfile = 'fast' | 'balanced' | 'rich';

type RetrievalProfileSettings = {
  perQueryMultiplier: number;
  maxVariants: number;
  maxOutputLengthPerResult: number;
  enableExpansion: boolean;
};

type RetrievalSignalSummary = {
  queryMode: 'semantic' | 'keyword' | 'hybrid';
  hybridComponents: Array<'semantic' | 'keyword' | 'dense'>;
  qualityGuardState: 'enabled' | 'disabled';
  fallbackState: 'active' | 'inactive';
  fallbackReason: RetrievalFallbackReason;
};

type InternalRetrievalSignalMetadata = {
  queryMode?: 'semantic' | 'keyword' | 'hybrid';
  hybridComponents?: Array<'semantic' | 'keyword' | 'dense'>;
  qualityGuardState?: 'enabled' | 'disabled';
  fallbackState?: 'active' | 'inactive';
};

type TraceCandidate = {
  matchType?: string;
  retrievalSource?: string;
  queryVariant?: string;
  variantIndex?: number;
  provenance?: {
    graphStatus?: string;
    graphDegradedReason?: string | null;
    seedSymbols?: string[];
    neighborPaths?: string[];
    selectionBasis?: string[];
  };
  explainability?: {
    selectedBecause?: string[];
    scoreBreakdown?: {
      baseScore?: number;
      graphScore?: number;
      combinedScore?: number;
      semanticScore?: number;
      lexicalScore?: number;
      denseScore?: number;
      fusedScore?: number;
    };
    graphSignals?: Array<{
      kind?: string;
      value?: string;
      weight?: number;
    }>;
  };
};

type TraceStage = 'semantic' | 'keyword' | 'hybrid' | 'lexical' | 'dense';

type TraceEnvelope = {
  source_stage: TraceStage;
  match_type: TraceStage;
  query_variant?: string;
  variant_index?: number;
};

const RETRIEVAL_PROFILE_MAP: Record<RetrievalProfile, RetrievalProfileSettings> = {
  fast: {
    perQueryMultiplier: 1,
    maxVariants: 1,
    maxOutputLengthPerResult: 2000,
    enableExpansion: false,
  },
  balanced: {
    perQueryMultiplier: 2,
    maxVariants: 4,
    maxOutputLengthPerResult: 3000,
    enableExpansion: true,
  },
  rich: {
    perQueryMultiplier: 3,
    maxVariants: 6,
    maxOutputLengthPerResult: 4000,
    enableExpansion: true,
  },
};

type PathFilterDiagnosticsInput = {
  filtersApplied?: string[];
  filteredPathsCount?: number;
  secondPassUsed?: boolean;
};

type RawPathFilterDiagnostics = {
  filters_applied?: string[];
  filtered_paths_count?: number;
  second_pass_used?: boolean;
  filtersApplied?: string[];
  filteredPathsCount?: number;
  secondPassUsed?: boolean;
};

function getPathFilterDiagnostics(serviceClient: ContextServiceClient): PathFilterDiagnosticsInput | null {
  const maybeClient = serviceClient as unknown as {
    getLastSearchDiagnostics?: () => unknown;
    getLastFallbackDiagnostics?: () => unknown;
  };
  const searchDiagnosticsGetter = maybeClient.getLastSearchDiagnostics;
  const fallbackDiagnosticsGetter = maybeClient.getLastFallbackDiagnostics;
  const diagnostics = (
    typeof searchDiagnosticsGetter === 'function'
      ? searchDiagnosticsGetter.call(maybeClient)
      : typeof fallbackDiagnosticsGetter === 'function'
        ? fallbackDiagnosticsGetter.call(maybeClient)
        : null
  ) as RawPathFilterDiagnostics | null | undefined;
  if (!diagnostics) {
    return null;
  }
  return {
    filtersApplied: diagnostics.filters_applied ?? diagnostics.filtersApplied,
    filteredPathsCount: diagnostics.filtered_paths_count ?? diagnostics.filteredPathsCount,
    secondPassUsed: diagnostics.second_pass_used ?? diagnostics.secondPassUsed,
  };
}

function summarizeRetrievalSignals(
  results: Array<{ matchType?: string; retrievalSource?: string }>,
  metadata?: InternalRetrievalSignalMetadata,
  rankingDiagnostics?: RankingDiagnostics | null,
  providerFailed = false
): RetrievalSignalSummary {
  const components = new Set<'semantic' | 'keyword' | 'dense'>();

  for (const result of results) {
    const source = (result.retrievalSource ?? result.matchType ?? '').toLowerCase();
    if (source === 'hybrid') {
      components.add('semantic');
      components.add('keyword');
      continue;
    }
    if (source === 'semantic') components.add('semantic');
    if (source === 'keyword' || source === 'lexical') components.add('keyword');
    if (source === 'dense') components.add('dense');
  }

  if (components.size === 0) {
    components.add('semantic');
  }

  const computedQueryMode: RetrievalSignalSummary['queryMode'] =
    components.has('semantic') && (components.has('keyword') || components.has('dense'))
      ? 'hybrid'
      : components.has('keyword')
        ? 'keyword'
        : 'semantic';

  // R5 — fallback is derived only from retrieval outcome / ranking diagnostics.
  // Path filters must never activate fallback_state.
  const fallback = deriveRetrievalFallbackState({
    retrievalFallbackState: metadata?.fallbackState,
    rankingFallbackState: rankingDiagnostics?.fallbackState,
    rankingFallbackReason: rankingDiagnostics?.fallbackReason,
    providerFailed,
  });

  return {
    queryMode: metadata?.queryMode ?? computedQueryMode,
    hybridComponents: metadata?.hybridComponents ?? Array.from(components.values()),
    qualityGuardState: metadata?.qualityGuardState ?? (featureEnabled('retrieval_quality_guard_v1') ? 'enabled' : 'disabled'),
    fallbackState: fallback.fallback_state,
    fallbackReason: fallback.fallback_reason,
  };
}

function normalizeTraceStage(rawStage: string | undefined): TraceStage {
  const sourceStage = (rawStage ?? 'semantic').toLowerCase();
  return sourceStage === 'keyword' ||
    sourceStage === 'hybrid' ||
    sourceStage === 'lexical' ||
    sourceStage === 'dense'
    ? sourceStage
    : 'semantic';
}

function buildTraceEnvelope(traceCandidate: TraceCandidate): TraceEnvelope {
  const stage = normalizeTraceStage(traceCandidate.retrievalSource ?? traceCandidate.matchType);
  const trace: TraceEnvelope = {
    source_stage: stage,
    match_type: stage,
  };

  if (traceCandidate.queryVariant && traceCandidate.queryVariant.trim().length > 0) {
    trace.query_variant = traceCandidate.queryVariant.trim();
  }
  if (typeof traceCandidate.variantIndex === 'number' && Number.isFinite(traceCandidate.variantIndex)) {
    trace.variant_index = traceCandidate.variantIndex;
  }

  return trace;
}

function buildProvenanceEnvelope(traceCandidate: TraceCandidate): CodebaseRetrievalResult['provenance'] | undefined {
  const provenance = traceCandidate.provenance;
  if (!provenance) {
    return undefined;
  }
  return {
    graph_status: (
      provenance.graphStatus === 'ready'
      || provenance.graphStatus === 'empty'
      || provenance.graphStatus === 'degraded'
      || provenance.graphStatus === 'stale'
      || provenance.graphStatus === 'rebuild_required'
      || provenance.graphStatus === 'unavailable'
    )
      ? provenance.graphStatus
      : 'unavailable',
    graph_degraded_reason: provenance.graphDegradedReason ?? null,
    seed_symbols: provenance.seedSymbols ?? [],
    neighbor_paths: provenance.neighborPaths ?? [],
    selection_basis: provenance.selectionBasis ?? [],
  };
}

function buildExplainabilityEnvelope(traceCandidate: TraceCandidate): CodebaseRetrievalResult['explainability'] | undefined {
  const explainability = traceCandidate.explainability;
  if (!explainability?.scoreBreakdown) {
    return undefined;
  }
  return {
    selected_because: explainability.selectedBecause ?? [],
    score_breakdown: {
      base_score: explainability.scoreBreakdown.baseScore ?? 0,
      graph_score: explainability.scoreBreakdown.graphScore ?? 0,
      combined_score: explainability.scoreBreakdown.combinedScore ?? 0,
      ...(explainability.scoreBreakdown.semanticScore !== undefined
        ? { semantic_score: explainability.scoreBreakdown.semanticScore }
        : {}),
      ...(explainability.scoreBreakdown.lexicalScore !== undefined
        ? { lexical_score: explainability.scoreBreakdown.lexicalScore }
        : {}),
      ...(explainability.scoreBreakdown.denseScore !== undefined
        ? { dense_score: explainability.scoreBreakdown.denseScore }
        : {}),
      ...(explainability.scoreBreakdown.fusedScore !== undefined
        ? { fused_score: explainability.scoreBreakdown.fusedScore }
        : {}),
    },
    ...(explainability.graphSignals?.length
      ? {
          graph_signals: explainability.graphSignals.map((signal) => ({
            kind: signal.kind ?? 'unknown',
            value: signal.value ?? '',
            weight: typeof signal.weight === 'number' ? signal.weight : 0,
          })),
        }
      : {}),
  };
}

export function buildCodebaseRetrievalStructuredContent(params: {
  normalizedQuery: string;
  searchResults: Array<{
    path: string;
    content: string;
    lines?: string;
    relevanceScore?: number;
    matchType?: string;
    retrievalSource?: string;
    queryVariant?: string;
    variantIndex?: number;
    provenance?: TraceCandidate['provenance'];
    explainability?: TraceCandidate['explainability'];
  }>;
  useV2: boolean;
  useCompactPreview: boolean;
  queryTimeMs: number;
  pathFilterDiagnostics: PathFilterDiagnosticsInput | null;
  signalSummary: RetrievalSignalSummary;
  status: ReturnType<typeof internalIndexStatus>;
  freshnessWarning: string | null;
  rankingDiagnostics?: RankingDiagnostics;
  providerResolution?: string;
}): CodebaseRetrievalStructuredContent {
  const {
    normalizedQuery,
    searchResults,
    useV2,
    useCompactPreview,
    queryTimeMs,
    pathFilterDiagnostics,
    signalSummary,
    status,
    freshnessWarning,
    rankingDiagnostics,
    providerResolution,
  } = params;

  const results: CodebaseRetrievalResult[] = searchResults.map((r) => {
    const traceCandidate = r as unknown as TraceCandidate;
    const trace = buildTraceEnvelope(traceCandidate);
    // A keyword fallback may have travelled through the semantic provider stage.
    const matchType = trace.match_type !== 'hybrid' && r.matchType === 'keyword'
      ? 'keyword'
      : trace.match_type;
    const matchLabel = {
      keyword: 'Keyword match',
      lexical: 'Keyword match',
      hybrid: 'Hybrid match',
      semantic: 'Semantic match',
      dense: 'Semantic match',
    }[matchType];
    const snippet = useCompactPreview
      ? { preview: sliceCodePointBounded(r.content, 0, 240) }
      : { content: r.content };
    return {
      file: r.path,
      ...snippet,
      score: r.relevanceScore || 0,
      lines: r.lines,
      reason: `${matchLabel} for: "${normalizedQuery}"`,
      trace,
      provenance: buildProvenanceEnvelope(traceCandidate),
      explainability: buildExplainabilityEnvelope(traceCandidate),
    };
  });

  const pathFilters = buildPathFilterDiagnostics(pathFilterDiagnostics);

  return {
    results,
    metadata: {
      workspace: status.workspace,
      lastIndexed: status.lastIndexed,
      queryTimeMs,
      totalResults: results.length,
      indexStatus: {
        status: status.status,
        fileCount: status.fileCount,
        isStale: status.isStale,
        lastError: status.lastError,
      },
      freshnessWarning: freshnessWarning ?? undefined,
      filtersApplied: pathFilterDiagnostics?.filtersApplied ?? [],
      filteredPathsCount: pathFilterDiagnostics?.filteredPathsCount ?? 0,
      secondPassUsed: pathFilterDiagnostics?.secondPassUsed ?? false,
      path_filters: pathFilters,
      ...(useV2 ? { responseVersion: 'v2' as const } : {}),
      ...(providerResolution ? { providerResolution } : {}),
      query_mode: signalSummary.queryMode,
      hybrid_components: signalSummary.hybridComponents,
      quality_guard_state: signalSummary.qualityGuardState,
      fallback_state: signalSummary.fallbackState,
      fallback_reason: signalSummary.fallbackReason,
      ranking_diagnostics: rankingDiagnostics,
    },
  };
}

export function formatCodebaseRetrievalText(structuredContent: CodebaseRetrievalStructuredContent): string {
  return JSON.stringify(structuredContent, null, 2);
}

export async function handleCodebaseRetrieval(
  args: CodebaseRetrievalArgs,
  serviceClient: ContextServiceClient,
  signal?: AbortSignal
): Promise<ContextEngineToolResult<CodebaseRetrievalStructuredContent>> {
  const startTime = Date.now();
  const {
    query,
    top_k = 10,
    response_version = 'v1',
    compact = false,
    profile,
    include_paths,
    exclude_paths,
  } = args;
  const useV2 = response_version === 'v2';
  const useCompactPreview = useV2 && compact;
  const normalizedQuery = validateTrimmedNonEmptyString(
    query,
    'Invalid query parameter: must be a non-empty string'
  );

  // Validate inputs
  validateMaxLength(normalizedQuery, 1000, 'Query too long: maximum 1000 characters');
  validateFiniteNumberInRange(top_k, 1, 50, 'Invalid top_k parameter: must be a number between 1 and 50');
  if (profile !== undefined) {
    validateOneOf(
      profile,
      ['fast', 'balanced', 'rich'] as const,
      'Invalid profile parameter: must be "fast", "balanced", or "rich"'
    );
  }
  const normalizedIncludePaths = validatePathScopeGlobs(include_paths, 'include_paths');
  const normalizedExcludePaths = validatePathScopeGlobs(exclude_paths, 'exclude_paths');

  const effectiveProfile: RetrievalProfile = profile ?? 'fast';
  const profileSettings = RETRIEVAL_PROFILE_MAP[effectiveProfile];
  const denseEnabled = featureEnabled('retrieval_lancedb_v1') && effectiveProfile !== 'fast';
  const denseWeight = denseEnabled ? (effectiveProfile === 'rich' ? 0.3 : 0.2) : 0;
  const retrievalOptions = {
    topK: top_k,
    perQueryTopK: Math.min(50, top_k * profileSettings.perQueryMultiplier),
    maxVariants: profileSettings.maxVariants,
    maxOutputLength: top_k * profileSettings.maxOutputLengthPerResult,
    enableExpansion: profileSettings.enableExpansion,
    enableDense: denseEnabled,
    denseWeight,
    profile: effectiveProfile,
    rankingMode: featureEnabled('retrieval_ranking_v3')
      ? 'v3' as const
      : featureEnabled('retrieval_ranking_v2')
        ? 'v2' as const
        : 'v1' as const,
    includePaths: normalizedIncludePaths,
    excludePaths: normalizedExcludePaths,
    signal,
  };

  signal?.throwIfAborted();
  const proof = localRetrievalStatus(serviceClient);
  const localStatus = proof && 'pending' in proof ? (await proof.pending)() : proof;
  signal?.throwIfAborted();
  let searchResults: Awaited<ReturnType<typeof internalRetrieveCode>>['results'] = [];
  let rankingDiagnostics: RankingDiagnostics | undefined;
  let retrievalMeta: InternalRetrievalSignalMetadata | undefined;
  let providerFailed = false;

  try {
    const retrieval = await internalRetrieveCode(normalizedQuery, serviceClient, retrievalOptions);
    searchResults = retrieval.results;
    retrievalMeta = retrieval;
    rankingDiagnostics = retrieval.rankingDiagnostics
      ? (retrieval.rankingDiagnostics as RankingDiagnostics)
      : undefined;
  } catch (error) {
    if (signal?.aborted) throw error;
    providerFailed = true;
    searchResults = [];
  }

  signal?.throwIfAborted();
  const status = localStatus ?? internalIndexStatus(serviceClient);
  // Provider/runtime failures may be swallowed into empty results by lower layers;
  // treat an unhealthy index + empty payload as an explicit provider failure receipt.
  if (!providerFailed && searchResults.length === 0 && status.status === 'error') {
    providerFailed = true;
  }

  const pathFilterDiagnostics = getPathFilterDiagnostics(serviceClient);
  const signalSummary = summarizeRetrievalSignals(
    searchResults as Array<{ matchType?: string; retrievalSource?: string }>,
    retrievalMeta,
    rankingDiagnostics,
    providerFailed
  );
  const freshnessWarning = getIndexFreshnessWarning(status);

  const maybeClient = serviceClient as unknown as {
    getActiveRetrievalProviderId?: () => unknown;
  };
  const providerResolution =
    useV2 && typeof maybeClient.getActiveRetrievalProviderId === 'function'
      ? (() => {
          try {
            const value = maybeClient.getActiveRetrievalProviderId?.();
            return typeof value === 'string' ? value : undefined;
          } catch {
            return undefined;
          }
        })()
      : undefined;

  const structuredContent = buildCodebaseRetrievalStructuredContent({
    normalizedQuery,
    searchResults,
    useV2,
    useCompactPreview,
    queryTimeMs: Date.now() - startTime,
    pathFilterDiagnostics,
    signalSummary,
    status,
    freshnessWarning,
    rankingDiagnostics,
    providerResolution,
  });

  return okResult(formatCodebaseRetrievalText(structuredContent), structuredContent);
}

export const codebaseRetrievalTool = {
  name: 'codebase_retrieval',
  description: `Find relevant code in the indexed workspace using a short description of the behavior, feature, or symbol you are looking for. Returns ranked snippets with paths and line ranges. Retrieval may use keywords only or combine signals, depending on configuration and availability.

Use this for discovery (for example, "where are uploads validated?"). For all occurrences of an exact identifier or text string, use exact text search. Read the referenced source to verify details before editing; snippets can be incomplete or out of date. Check index_status if the response reports stale or unavailable data.`,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Natural language description of what you are looking for (e.g., "authentication middleware").',
      },
      top_k: {
        type: 'number',
        description: 'Maximum number of results to return (default: 10, max: 50).',
        default: 10,
      },
      profile: {
        type: 'string',
        enum: ['fast', 'balanced', 'rich'],
        description: 'Optional retrieval profile override. Defaults to "fast" when omitted.',
      },
      response_version: {
        type: 'string',
        enum: ['v1', 'v2'],
        description: 'Response shape version. Default is v1.',
        default: 'v1',
      },
      compact: {
        type: 'boolean',
        description: 'Use compact snippet previews instead of full content (only effective in response_version v2).',
        default: false,
      },
      include_paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional workspace-relative glob filters to include matching paths only.',
      },
      exclude_paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional workspace-relative glob filters to exclude matching paths after include filtering.',
      },
    },
    required: ['query'],
  },
  outputSchema: codebaseRetrievalOutputSchema,
};
