import { traceSymbolOutputSchema } from '../schemas/convertedToolOutputSchemas.js';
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

export interface TraceSymbolArgs {
  symbol: string;
  top_k?: number;
  bypass_cache?: boolean;
  include_paths?: string[];
  exclude_paths?: string[];
  workspacePath?: string;
  language_hint?: string;
}

type SearchResult = {
  path: string;
  content: string;
  lines?: string;
  relevanceScore?: number;
  matchType?: string;
  chunkId?: string;
};

type SymbolDefinitionResult =
  | { found: false; symbol: string; metadata?: SymbolNavigationDiagnostics | null }
  | {
      found: true;
      symbol: string;
      file: string;
      line: number;
      column?: number;
      kind: string;
      snippet: string;
      score: number;
      metadata?: SymbolNavigationDiagnostics | null;
    };

type CallRelationshipsResult = {
  callers: Array<{ file: string; line: number; snippet: string; score: number; callerSymbol?: string }>;
  callees: Array<{ file: string; line: number; snippet: string; score: number; calleeSymbol: string }>;
};

export type TraceSymbolStructuredContent = {
  symbol: string;
  definition: SymbolDefinitionResult;
  references: SearchResult[];
  callers: CallRelationshipsResult['callers'];
  callees: CallRelationshipsResult['callees'];
  trace_summary: {
    definition_found: boolean;
    reference_count: number;
    caller_count: number;
    callee_count: number;
    touched_files: string[];
  };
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
    deterministic: true;
  };
};

function buildTouchedFiles(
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

export function buildTraceSymbolStructuredContent(params: {
  symbol: string;
  topK: number;
  definition: SymbolDefinitionResult;
  references: SearchResult[];
  relationships: CallRelationshipsResult;
  definitionDiagnostics: SymbolNavigationDiagnostics | null;
  referenceDiagnostics: SymbolNavigationDiagnostics | null;
  relationshipDiagnostics: SymbolNavigationDiagnostics | null;
}): TraceSymbolStructuredContent {
  const degraded = buildMultiSymbolDegradedSummary([
    params.definitionDiagnostics,
    params.referenceDiagnostics,
    params.relationshipDiagnostics,
  ]);
  const touchedFiles = buildTouchedFiles(
    params.definition,
    params.references,
    params.relationships.callers,
    params.relationships.callees
  );

  return {
    symbol: params.symbol,
    definition: params.definition,
    references: params.references,
    callers: params.relationships.callers,
    callees: params.relationships.callees,
    trace_summary: {
      definition_found: params.definition.found,
      reference_count: params.references.length,
      caller_count: params.relationships.callers.length,
      callee_count: params.relationships.callees.length,
      touched_files: touchedFiles,
    },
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
      analysis_scope: 'direct_definition_references_and_call_edges_only',
      deterministic: true,
    },
  };
}

export function formatTraceSymbolText(content: TraceSymbolStructuredContent): string {
  return JSON.stringify(content, null, 2);
}

export async function handleTraceSymbol(
  args: TraceSymbolArgs,
  serviceClient: ContextServiceClient
): Promise<ContextEngineToolResult<TraceSymbolStructuredContent>> {
  const symbol = validateTrimmedNonEmptyString(args.symbol, 'symbol');
  validateFiniteNumberInRange(args.top_k, 1, 100, 'invalid top_k');
  validateBoolean(args.bypass_cache, 'invalid bypass_cache');
  const topK = args.top_k ?? 20;
  const bypassCache = args.bypass_cache ?? false;
  const includePaths = args.include_paths ? validatePathScopeGlobs(args.include_paths, 'include_paths') : undefined;
  const excludePaths = args.exclude_paths ? validatePathScopeGlobs(args.exclude_paths, 'exclude_paths') : undefined;

  // Each navigation call fences its own scope, but a trace combines results
  // from multiple calls. Do not publish an earlier definition after the
  // caller's workspace grant was revoked during a later stage.
  const accessCurrent = serviceClient.captureLookupAccessScope?.();
  const checkScope = () => {
    if (accessCurrent?.() === false) {
      throw new Error('Workspace scope changed during symbol trace. Retry with the current scope.');
    }
  };
  checkScope();
  const definition = await serviceClient.symbolDefinition(symbol, {
    bypassCache,
    includePaths,
    excludePaths,
    languageHint: args.language_hint,
  }) as SymbolDefinitionResult;
  const definitionDiagnostics = getSymbolNavigationDiagnostics(serviceClient);
  checkScope();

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
  checkScope();
  const targetState = (relationships as {metadata?: {targetResolution?: {state:string}}}).metadata?.targetResolution?.state;
  if (targetState === 'not_found' || (!definition.found && !references.length && !relationships.callers.length && !relationships.callees.length)) {
    throw new Error('No verified symbol target in the allowed candidate scope; cannot assess its impact or trace.');
  }
  if (targetState === 'ambiguous') {
    throw new Error('Ambiguous symbol: retry with include_paths narrowed to one declaration, or use call_relationships with declaration_file.');
  }
  const relationshipDiagnostics = getSymbolNavigationDiagnostics(serviceClient);

  const structured = buildTraceSymbolStructuredContent({
    symbol,
    topK,
    definition,
    references,
    relationships,
    definitionDiagnostics,
    referenceDiagnostics,
    relationshipDiagnostics,
  });

  checkScope();
  return okResult(formatTraceSymbolText(structured), structured);
}

export const traceSymbolTool = {
  name: 'trace_symbol',
  description: `Trace a known symbol across its canonical definition, non-declaration
references, and direct call edges.

This tool composes the graph-backed symbol navigation surfaces into one
deterministic response and makes degraded-mode behavior explicit per stage.`,
  inputSchema: {
    type: 'object',
    properties: {
      symbol: {
        type: 'string',
        description: 'Identifier to trace across definition, references, callers, and callees.',
      },
      top_k: {
        type: 'integer',
        description: 'Maximum references/callers/callees to include per section (1-100). Defaults to 20.',
        minimum: 1,
        maximum: 100,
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
  outputSchema: traceSymbolOutputSchema,
};
