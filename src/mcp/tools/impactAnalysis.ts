import {
  buildImpactAnalysisEnrichment, isTestPath, TEST_SEARCH_GLOBS,
  type ImpactRisk,
  type RecommendedValidation,
  type RuntimeImpactEntry,
  type TestCandidate,
} from '../../analysis/testDiscovery.js';
import { matchesNormalizedPathScope } from '../tooling/pathScope.js';
import { impactAnalysisOutputSchema } from '../schemas/convertedToolOutputSchemas.js';
import { ContextServiceClient } from '../serviceClient.js';
import type { ContextEngineToolResult } from '../types/toolResult.js';
import { okResult } from '../utils/resultBuilder.js';
import {
  buildMultiSymbolDegradedSummary,
  getSymbolNavigationDiagnostics,
  type SymbolNavigationDiagnostics,
} from '../tooling/symbolNavigationDiagnostics.js';
import {
  validateBoolean,
  validateFiniteNumberInRange,
  validatePathScopeGlobs,
  validateTrimmedNonEmptyString,
} from '../tooling/validation.js';

export interface ImpactAnalysisArgs {
  symbol: string;
  top_k?: number;
  bypass_cache?: boolean;
  expand_tests?: boolean;
  include_paths?: string[];
  exclude_paths?: string[];
  workspacePath?: string;
  language_hint?: string;
}

type SearchResult = {
  path: string;
  chunkId?: string;
};

type SymbolDefinitionResult =
  | { found: false; symbol: string; metadata?: SymbolNavigationDiagnostics | null }
  | {
      found: true;
      symbol: string;
      file: string;
      line: number;
      kind: string;
      metadata?: SymbolNavigationDiagnostics | null;
    };

type CallRelationshipsResult = {
  metadata?: {
    resolutionBackend?: string;
    graphStatus?: string;
    fallbackReason?: string | null;
    graphDegradedReason?: string | null;
    targetResolution?: {state:'selected'|'ambiguous'|'not_found';candidates:Array<{file:string;line:number;column?:number}>;bounded:boolean};
    coverage?: { direct_scope: string; complete: false; possibly_truncated: boolean; distinct_caller_owners: number | null; unresolved_and_external_excluded: boolean };
  };
  callers: Array<{ file: string; line: number; snippet: string; score: number; callerSymbol?: string }>;
  callees: Array<{ file: string; line: number; snippet: string; score: number; calleeSymbol: string }>;
};

export type ImpactAnalysisStructuredContent = {
  symbol: string;
  definition: SymbolDefinitionResult;
  impact_summary: {
    direct_reference_count: number;
    direct_caller_count: number;
    direct_callee_count: number;
    impacted_file_count: number;
    impacted_files: string[];
    risk_level: 'low' | 'medium' | 'high' | 'not_assessed';
    risk_score: number | null;
    risk_reasons: string[];
  };
  impact_surface: {
    references: SearchResult[];
    callers: CallRelationshipsResult['callers'];
    callees: CallRelationshipsResult['callees'];
  };
  test_candidates: TestCandidate[];
  runtime_impact: RuntimeImpactEntry[];
  risks: ImpactRisk[];
  recommended_validation: RecommendedValidation[];
  metadata: Record<string, unknown> & {
    requested_top_k: number;
    graph_backed_operations: number;
    heuristic_operations: number;
    degraded: boolean;
    degraded_reasons: string[];
    diagnostics: {
      symbol_definition: SymbolNavigationDiagnostics | null;
      symbol_references: SymbolNavigationDiagnostics | null;
      call_relationships: SymbolNavigationDiagnostics | null;
    };
    analysis_scope: 'direct_definition_references_and_call_edges_only';
    transitive: false;
    deterministic: true;
  };
};

function buildImpactFiles(
  definition: SymbolDefinitionResult,
  references: SearchResult[],
  callers: CallRelationshipsResult['callers'],
  callees: CallRelationshipsResult['callees']
): string[] {
  const files = new Set<string>();
  if (definition.found) {
    files.add(definition.file);
  }
  for (const reference of references) {
    files.add(reference.path);
  }
  for (const caller of callers) {
    files.add(caller.file);
  }
  for (const callee of callees) {
    files.add(callee.file);
  }
  return [...files].sort((left, right) => left.localeCompare(right));
}

function classifyImpactRisk(params: {
  definitionFound: boolean;
  referenceCount: number;
  callerCount: number;
  calleeCount: number;
  impactedFileCount: number;
}): { level: 'low' | 'medium' | 'high'; reasons: string[]; score: number } {
  const score =
    (params.definitionFound ? 2 : 0)
    + params.referenceCount
    + (params.callerCount * 2)
    + params.calleeCount
    + Math.min(params.impactedFileCount, 10);
  const reasons: string[] = [];

  if (params.callerCount >= 8) {
    reasons.push('many_direct_callers');
  }
  if (params.referenceCount >= 15) {
    reasons.push('many_references');
  }
  if (params.impactedFileCount >= 10) {
    reasons.push('broad_file_surface');
  }
  if (params.calleeCount >= 8) {
    reasons.push('many_direct_callees');
  }

  if (score >= 28) {
    return { level: 'high', reasons, score };
  }
  if (score >= 12) {
    return { level: 'medium', reasons, score };
  }
  return { level: 'low', reasons, score };
}

export function buildImpactAnalysisStructuredContent(params: {
  symbol: string;
  topK: number;
  definition: SymbolDefinitionResult;
  references: SearchResult[];
  relationships: CallRelationshipsResult;
  definitionDiagnostics: SymbolNavigationDiagnostics | null;
  referenceDiagnostics: SymbolNavigationDiagnostics | null;
  supplementalTestReferences?: SearchResult[];
  testLookup?: 'not_needed' | 'disabled' | 'narrow_include_preserved' | 'performed';
  relationshipDiagnostics: SymbolNavigationDiagnostics | null;
}): ImpactAnalysisStructuredContent {
  const impactedFiles = buildImpactFiles(
    params.definition,
    params.references,
    params.relationships.callers,
    params.relationships.callees
  );
  const risk = classifyImpactRisk({
    definitionFound: params.definition.found,
    referenceCount: params.references.length,
    callerCount: params.relationships.callers.length,
    calleeCount: params.relationships.callees.length,
    impactedFileCount: impactedFiles.length,
  });
  const degraded = buildMultiSymbolDegradedSummary([
    params.definitionDiagnostics,
    params.referenceDiagnostics,
    params.relationshipDiagnostics,
  ]);
  // Missing receipts must not be interpreted as three successful operations.
  if ([params.definitionDiagnostics, params.referenceDiagnostics, params.relationshipDiagnostics].includes(null)) {
    degraded.degraded = true;
    degraded.degraded_reasons.push('missing_navigation_receipt');
  }
  const relationshipReceipt = params.relationships.metadata;
  const definitionReceipt = params.definition.metadata;
  const enrichment = buildImpactAnalysisEnrichment({
    symbol: params.symbol,
    definition: params.definition,
    references: params.references,
    supplementalTestReferences: params.supplementalTestReferences,
    graphDefinition: definitionReceipt?.backend === 'graph' && definitionReceipt.graph_status === 'ready'
      && !definitionReceipt.fallback_reason && !definitionReceipt.graph_degraded_reason,
    graphCallSites: relationshipReceipt?.resolutionBackend === 'graph'
      && relationshipReceipt.graphStatus === 'ready' && !relationshipReceipt.fallbackReason
      && !relationshipReceipt.graphDegradedReason,
    callers: params.relationships.callers,
    callees: params.relationships.callees,
    riskLevel: risk.level,
    riskReasons: risk.reasons,
    degraded: degraded.degraded,
    degradedReasons: degraded.degraded_reasons,
  });

  return {
    symbol: params.symbol,
    definition: params.definition,
    impact_summary: {
      direct_reference_count: params.references.length,
      direct_caller_count: params.relationships.callers.length,
      direct_callee_count: params.relationships.callees.length,
      impacted_file_count: impactedFiles.length,
      impacted_files: impactedFiles,
      risk_level: risk.level,
      risk_score: risk.score,
      risk_reasons: risk.reasons,
    },
    impact_surface: {
      references: params.references,
      callers: params.relationships.callers,
      callees: params.relationships.callees,
    },
    test_candidates: enrichment.test_candidates,
    runtime_impact: enrichment.runtime_impact,
    risks: enrichment.risks,
    recommended_validation: enrichment.recommended_validation,
    metadata: {
      requested_top_k: params.topK,
      graph_backed_operations: degraded.graph_backed_operations,
      heuristic_operations: degraded.heuristic_operations,
      degraded: degraded.degraded,
      degraded_reasons: degraded.degraded_reasons,
      diagnostics: {
        symbol_definition: params.definitionDiagnostics,
        symbol_references: params.referenceDiagnostics,
        call_relationships: params.relationshipDiagnostics,
      },
      test_reference_lookup: params.testLookup ?? 'not_needed',
      risk_may_underestimate_due_to_omissions: true,
      risk_may_overestimate_due_to_ambiguous_references: true,
      risk_score_scope: 'observed_evidence_not_a_complete_change_risk_estimate',
      direct_caller_count_means: 'observed_call_sites_not_distinct_owners',
      distinct_direct_caller_owners: relationshipReceipt?.coverage?.distinct_caller_owners ?? null,
      call_coverage: relationshipReceipt?.coverage ?? { complete: false, direct_scope: 'unknown' },
      coverage_limitations: 'Direct bound calls only; dynamic dispatch, unresolved imports, external and built-in calls, scope and top-k may omit impact. Risk is based only on returned evidence.',
      diagnostics_attribution: 'aggregate_navigation_receipts_are_best_effort_on_shared_clients;_candidate_evidence_uses_result_owned_receipts',
      test_candidates_are: 'observed_name_or_call_matches_not_proof_of_test_coverage',
      symbol_identity: 'name_based_matches_may_refer_to_different_same_named_declarations',
      reference_limit_reached: params.references.length >= Math.min(50, params.topK),
      analysis_scope: 'direct_definition_references_and_call_edges_only',
      transitive: false,
      deterministic: true,
    },
  };
}

export function formatImpactAnalysisText(content: ImpactAnalysisStructuredContent): string {
  return JSON.stringify(content, null, 2);
}

export async function handleImpactAnalysis(
  args: ImpactAnalysisArgs,
  serviceClient: ContextServiceClient
): Promise<ContextEngineToolResult<ImpactAnalysisStructuredContent>> {
  const symbol = validateTrimmedNonEmptyString(args.symbol, 'symbol');
  validateFiniteNumberInRange(args.top_k, 1, 100, 'invalid top_k');
  validateBoolean(args.bypass_cache, 'invalid bypass_cache');
  validateBoolean(args.expand_tests, 'invalid expand_tests');
  const topK = args.top_k ?? 25;
  const bypassCache = args.bypass_cache ?? false;
  const includePaths = args.include_paths ? validatePathScopeGlobs(args.include_paths, 'include_paths') : undefined;
  const excludePaths = args.exclude_paths ? validatePathScopeGlobs(args.exclude_paths, 'exclude_paths') : undefined;

  const accessCurrent = serviceClient.captureLookupAccessScope?.();
  const checkScope = () => {
    if (accessCurrent?.() === false) {
      throw new Error('Workspace scope changed during impact analysis. Retry with the current scope.');
    }
  };
  checkScope();
  const definition = await serviceClient.symbolDefinition(symbol, {
    bypassCache,
    includePaths,
    excludePaths,
    languageHint: args.language_hint,
  }) as SymbolDefinitionResult;
  const definitionDiagnostics = definition.metadata ?? getSymbolNavigationDiagnostics(serviceClient);

  const references = await serviceClient.symbolReferencesSearch(symbol, topK, {
    bypassCache,
    includePaths,
    excludePaths,
  }) as SearchResult[];
  const referenceDiagnostics = getSymbolNavigationDiagnostics(serviceClient);
  checkScope();

  const relationships = await serviceClient.callRelationships(symbol, {
    direction: 'both',
    topK,
    bypassCache,
    includePaths,
    excludePaths,
    languageHint: args.language_hint,
  }) as CallRelationshipsResult;
  const relationshipDiagnostics = getSymbolNavigationDiagnostics(serviceClient);
  checkScope();
  const resolution = relationships.metadata?.targetResolution;
  const noEvidence = !definition.found && !references.length && !relationships.callers.length && !relationships.callees.length;
  if (resolution?.state === 'ambiguous' || resolution?.state === 'not_found' || noEvidence) {
    // Do not attach another same-name declaration's references (or its risk
    // score) to a missing or unresolved target. Keep the response machine-readable.
    const missing = resolution?.state !== 'ambiguous';
    const reason = missing ? 'No verified target within the allowed candidate scope.' :
      'Multiple visible same-named declarations. Narrow include_paths or choose a declaration with call_relationships.';
    const unknown = buildImpactAnalysisStructuredContent({
      symbol, topK, definition:{found:false,symbol}, references:[], relationships:{callers:[],callees:[]},
      definitionDiagnostics, referenceDiagnostics, relationshipDiagnostics,
    });
    unknown.impact_summary.risk_level = 'not_assessed';
    unknown.impact_summary.risk_score = null;
    unknown.impact_summary.risk_reasons = [reason];
    unknown.risks = []; unknown.recommended_validation = [];
    unknown.metadata.degraded = true;
    unknown.metadata.degraded_reasons = [...new Set([...unknown.metadata.degraded_reasons, missing ? 'target_not_found' : 'ambiguous_call_target'])];
    unknown.metadata.target_resolution = resolution ?? {state:'not_found', candidates:[], bounded:true};
    unknown.metadata.symbol_identity = missing ? 'target_not_verified' : 'same_named_declarations_require_disambiguation';
    unknown.metadata.risk_score_scope = 'not_assessed_until_target_verified';
    return okResult(formatImpactAnalysisText(unknown),unknown);
  }

  // If runtime files fill the primary result window, give real tests one
  // bounded search of their own. Never replace a caller's include filters
  // with our broader patterns or discover paths through a separate FS walk.
  let supplementalTestReferences: SearchResult[] = [];
  let testLookup: 'not_needed' | 'disabled' | 'narrow_include_preserved' | 'performed' = 'not_needed';
  if (references.length >= Math.min(50, topK)
      && !references.some(entry => isTestPath(entry.path))
      && !relationships.callers.some(entry => isTestPath(entry.file))
      && !relationships.callees.some(entry => isTestPath(entry.file))) {
    if (args.expand_tests === false) {
      testLookup = 'disabled';
    } else if (includePaths?.length) {
      testLookup = 'narrow_include_preserved';
    } else {
      testLookup = 'performed';
      const limit = Math.min(topK, 8);
      const scope = { includePaths: TEST_SEARCH_GLOBS, excludePaths };
      supplementalTestReferences = (await serviceClient.symbolReferencesSearch(
        symbol, limit, { ...scope, bypassCache },
      )).filter(entry => isTestPath(entry.path) && matchesNormalizedPathScope(entry.path, scope)).slice(0, limit);
    }
  }
  checkScope();

  const structured = buildImpactAnalysisStructuredContent({
    symbol,
    topK,
    definition,
    references,
    relationships,
    definitionDiagnostics,
    supplementalTestReferences, testLookup,
    referenceDiagnostics,
    relationshipDiagnostics,
  });

  return okResult(formatImpactAnalysisText(structured), structured);
}

export const impactAnalysisTool = {
  name: 'impact_analysis',
  description: `Estimate the direct change surface of a known symbol using graph-backed
definition, reference, and call-edge data.

This v1 analysis is intentionally bounded to direct references and call edges so
degraded-mode behavior stays explicit and deterministic.`,
  inputSchema: {
    type: 'object',
    properties: {
      symbol: {
        type: 'string',
        description: 'Identifier whose direct impact surface you want to estimate.',
      },
      top_k: {
        type: 'integer',
        description: 'Maximum references/callers/callees to include per section (1-100). Defaults to 25.',
        minimum: 1,
        maximum: 100,
      },
      expand_tests: {
        type: 'boolean',
        description: 'Look for tests beyond a full reference window. Set false to skip the extra lookup; defaults to true.',
      },
      bypass_cache: {
        type: 'boolean',
        description: 'When true, bypass caches for this call.',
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
      workspacePath: {
        type: 'string',
        description: 'Optional workspace path hint. Present for parity with other navigation tools.',
      },
      language_hint: {
        type: 'string',
        description: 'Optional language hint (currently advisory).',
      },
    },
    required: ['symbol'],
  },
  outputSchema: impactAnalysisOutputSchema,
};
