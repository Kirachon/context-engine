// Candidates, not proof a test runner will discover or execute the file.
export const TEST_SEARCH_GLOBS = [
  '**/{__tests__,test,tests,spec}/**', '**/*.{test,spec}.*',
  '**/*_test.{go,py}', '**/test_*.py', '**/*_spec.rb',
  '**/*Test.php', '**/*Test.java', '**/*Tests.cs',
];
const TEST_PATH_PATTERN = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$|_spec\.rb$/i;
const TEST_CODE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|php|java|kt|kts|scala|cs|fs|fsx|swift|dart|sh|bash|bats|ps1|pl|t|r|exs?|erl|clj[cs]?|cpp|cxx|cc|c|h)$/i;
const TEST_DATA_DIRECTORY = /(?:^|\/)(?:__fixtures__|fixtures|testdata|__snapshots__)(?:\/|$)/i;
const XUNIT_FILE = /(?:Test\.(?:php|java)|Tests\.cs)$/;

export type TestDiscoveryStrategy =
  | 'symbol_reference'
  | 'caller_test_file'
  | 'callee_test_file'
  | 'naming_convention'
  | 'same_folder'
  | 'mirror_tests_folder';

export type TestCandidateConfidence = 'high' | 'medium' | 'low';

export type TestCandidate = {
  path: string;
  strategy: TestDiscoveryStrategy;
  confidence: TestCandidateConfidence;
  reason: string;
  evidence?: 'source_checked_graph' | 'navigation_match' | 'name_only';
  related_source?: string;
};

export type RuntimeImpactRole = 'definition' | 'reference' | 'caller' | 'callee';

export type RuntimeImpactEntry = {
  path: string;
  role: RuntimeImpactRole;
  roles?: RuntimeImpactRole[];
  source_checked_roles?: RuntimeImpactRole[];
  symbol?: string;
};

export type ImpactRisk = {
  code: string;
  severity: 'low' | 'medium' | 'high';
  message: string;
};

export type RecommendedValidation = {
  kind: 'test_command' | 'smoke_check';
  command?: string;
  description: string;
};

type SymbolDefinitionResult =
  | { found: false; symbol: string }
  | {
      found: true;
      symbol: string;
      file: string;
      line: number;
      kind: string;
    };

type ReferenceLike = { path: string; chunkId?: string };
type CallerLike = { file: string; callerSymbol?: string };
type CalleeLike = { file: string; calleeSymbol: string };

const CONFIDENCE_RANK: Record<TestCandidateConfidence, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

export function normalizeAnalysisPath(pathValue: string): string {
  return pathValue.replace(/\\/g, '/').trim();
}

export function isTestPath(pathValue: string): boolean {
  const path = normalizeAnalysisPath(pathValue);
  return TEST_CODE_EXTENSION.test(path) && !TEST_DATA_DIRECTORY.test(path)
    && (TEST_PATH_PATTERN.test(path) || XUNIT_FILE.test(path));
}

function basenameWithoutExtension(pathValue: string): string {
  const normalized = normalizeAnalysisPath(pathValue);
  const base = normalized.split('/').pop() ?? normalized;
  return base.replace(/\.[^.]+$/, '');
}

function directoryOf(pathValue: string): string {
  const normalized = normalizeAnalysisPath(pathValue);
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(0, index) : '';
}

function extensionOf(pathValue: string): string {
  const normalized = normalizeAnalysisPath(pathValue);
  const match = normalized.match(/(\.[^./]+)$/);
  return match?.[1] ?? '.ts';
}

/** Naming ideas for callers that explicitly want hypotheses; these are not files observed in the workspace. */
export function deriveNamingConventionCandidates(sourcePath: string): TestCandidate[] {
  const normalized = normalizeAnalysisPath(sourcePath);
  if (isTestPath(normalized)) {
    return [];
  }

  const directory = directoryOf(normalized);
  const basename = basenameWithoutExtension(normalized);
  const extension = extensionOf(normalized);
  const candidates: TestCandidate[] = [];

  const sameFolderPatterns = [
    [directory, `${basename}.test${extension}`].filter(Boolean).join('/'),
    [directory, `${basename}.spec${extension}`].filter(Boolean).join('/'),
    [directory, '__tests__', `${basename}.test${extension}`].filter(Boolean).join('/'),
    [directory, '__tests__', `${basename}.spec${extension}`].filter(Boolean).join('/'),
  ];

  for (const pathValue of sameFolderPatterns) {
    candidates.push({
      path: pathValue,
      strategy: pathValue.includes('/__tests__/') ? 'same_folder' : 'naming_convention',
      confidence: 'low',
      evidence: 'name_only',
      reason: `Naming convention sibling for ${normalized}`,
      related_source: normalized,
    });
  }

  if (normalized.startsWith('src/')) {
    const relative = normalized.slice('src/'.length);
    const relativeBasename = basenameWithoutExtension(relative);
    const relativeDirectory = directoryOf(relative);
    const mirrorBase = relativeDirectory.length > 0 ? `${relativeDirectory}/${relativeBasename}` : relativeBasename;
    for (const testsRoot of ['tests', 'test']) {
      candidates.push({
        path: `${testsRoot}/${mirrorBase}.test${extension}`,
        strategy: 'mirror_tests_folder',
        confidence: 'low',
        evidence: 'name_only',
        reason: `Mirrored ${testsRoot}/ layout for ${normalized}`,
        related_source: normalized,
      });
      candidates.push({
        path: `${testsRoot}/${mirrorBase}.spec${extension}`,
        strategy: 'mirror_tests_folder',
        confidence: 'low',
        evidence: 'name_only',
        reason: `Mirrored ${testsRoot}/ layout for ${normalized}`,
        related_source: normalized,
      });
    }
  }

  return candidates;
}

function upsertCandidate(
  candidates: Map<string, TestCandidate>,
  candidate: TestCandidate
): void {
  const normalizedPath = normalizeAnalysisPath(candidate.path);
  const existing = candidates.get(normalizedPath);
  if (!existing) {
    candidates.set(normalizedPath, { ...candidate, path: normalizedPath });
    return;
  }

  const existingRank = CONFIDENCE_RANK[existing.confidence];
  const incomingRank = CONFIDENCE_RANK[candidate.confidence];
  if (incomingRank > existingRank) {
    candidates.set(normalizedPath, { ...candidate, path: normalizedPath });
    return;
  }

  if (incomingRank === existingRank && candidate.reason.localeCompare(existing.reason) < 0) {
    candidates.set(normalizedPath, { ...candidate, path: normalizedPath });
  }
}

// Only result-owned receipts distinguish a checked graph site from lexical fallback.
function graphCheckedReference(reference: ReferenceLike): boolean {
  const marker = `${reference.path}#graph-ref-L`;
  return reference.chunkId?.startsWith(marker) === true && /^[1-9]\d*$/.test(reference.chunkId.slice(marker.length));
}

export function discoverTestCandidates(params: {
  symbol: string;
  definition: SymbolDefinitionResult;
  references: ReferenceLike[];
  callers: CallerLike[];
  callees: CalleeLike[];
  graphCallSites?: boolean;
}): TestCandidate[] {
  const candidates = new Map<string, TestCandidate>();

  for (const reference of params.references) {
    if (!isTestPath(reference.path)) {
      continue;
    }
    const graph = graphCheckedReference(reference);
    upsertCandidate(candidates, {
      path: reference.path,
      strategy: 'symbol_reference',
      confidence: graph ? 'high' : 'medium',
      evidence: graph ? 'source_checked_graph' : 'navigation_match',
      reason: `Symbol name ${params.symbol} occurs in a test-like file`,
    });
  }

  for (const caller of params.callers) {
    if (!isTestPath(caller.file)) {
      continue;
    }
    upsertCandidate(candidates, {
      path: caller.file,
      strategy: 'caller_test_file',
      confidence: params.graphCallSites ? 'high' : 'medium',
      evidence: params.graphCallSites ? 'source_checked_graph' : 'navigation_match',
      reason: caller.callerSymbol
        ? `Caller ${caller.callerSymbol} is defined in test file`
        : `Direct caller site is in test file`,
    });
  }

  for (const callee of params.callees) {
    if (!isTestPath(callee.file)) {
      continue;
    }
    upsertCandidate(candidates, {
      path: callee.file,
      strategy: 'callee_test_file',
      confidence: 'medium',
      evidence: params.graphCallSites ? 'source_checked_graph' : 'navigation_match',
      reason: `Call to ${callee.calleeSymbol} observed in test file (call site, not callee definition)`,
    });
  }

  return [...candidates.values()].sort((left, right) => {
    const confidenceDelta = CONFIDENCE_RANK[right.confidence] - CONFIDENCE_RANK[left.confidence];
    if (confidenceDelta !== 0) {
      return confidenceDelta;
    }
    return left.path.localeCompare(right.path);
  });
}

export function buildRuntimeImpact(params: {
  definition: SymbolDefinitionResult;
  graphDefinition?: boolean;
  graphCallSites?: boolean;
  references: ReferenceLike[];
  callers: CallerLike[];
  callees: CalleeLike[];
}): RuntimeImpactEntry[] {
  const entries = new Map<string, RuntimeImpactEntry>();

  const upsert = (pathValue: string, role: RuntimeImpactRole, checked: boolean, symbol?: string) => {
    const normalized = normalizeAnalysisPath(pathValue);
    if (isTestPath(normalized)) {
      return;
    }
    const existing = entries.get(normalized);
    if (existing) {
      if (checked && !existing.source_checked_roles?.includes(role)) (existing.source_checked_roles ??= []).push(role);
      if (existing.role !== role && !existing.roles?.includes(role)) {
        (existing.roles ??= [existing.role]).push(role);
      }
      return;
    }
    entries.set(normalized, {
      path: normalized,
      role,
      ...(checked ? { source_checked_roles: [role] } : {}),
      ...(symbol ? { symbol } : {}),
    });
  };

  if (params.definition.found) {
    upsert(params.definition.file, 'definition', !!params.graphDefinition, params.definition.symbol);
  }

  for (const reference of params.references) {
    upsert(reference.path, 'reference', graphCheckedReference(reference));
  }
  for (const caller of params.callers) {
    upsert(caller.file, 'caller', !!params.graphCallSites, caller.callerSymbol);
  }
  for (const callee of params.callees) {
    upsert(callee.file, 'callee', !!params.graphCallSites, callee.calleeSymbol);
  }

  return [...entries.values()].sort((left, right) => left.path.localeCompare(right.path));
}

const RISK_REASON_MESSAGES: Record<string, string> = {
  many_direct_callers: 'Many direct callers increase regression risk across call sites.',
  many_references: 'Many direct references suggest a widely used symbol.',
  broad_file_surface: 'Changes may touch a broad set of runtime files.',
  many_direct_callees: 'Many direct callees increase downstream behavior risk.',
};

export function buildImpactRisks(params: {
  symbol: string;
  definitionFound: boolean;
  riskLevel: 'low' | 'medium' | 'high';
  riskReasons: string[];
  runtimeImpact: RuntimeImpactEntry[];
  testCandidates: TestCandidate[];
  degraded: boolean;
  degradedReasons: string[];
}): ImpactRisk[] {
  const risks: ImpactRisk[] = [];

  if (!params.definitionFound) {
    risks.push({
      code: 'definition_not_found',
      severity: 'medium',
      message: `Could not locate a canonical definition for ${params.symbol}; impact surface may be incomplete.`,
    });
  }

  for (const reason of params.riskReasons) {
    risks.push({
      code: reason,
      severity: params.riskLevel === 'high' ? 'high' : params.riskLevel === 'medium' ? 'medium' : 'low',
      message: RISK_REASON_MESSAGES[reason] ?? `Impact classifier flagged ${reason.replace(/_/g, ' ')}.`,
    });
  }

  if (params.degraded) {
    risks.push({
      code: 'graph_degraded',
      severity: 'medium',
      message: params.degradedReasons.length > 0
        ? `Graph-backed navigation degraded: ${params.degradedReasons.join(', ')}.`
        : 'Graph-backed navigation degraded; impact surface may rely on heuristics.',
    });
  }

  const sourceCheckedTests = params.testCandidates.filter((candidate) => candidate.evidence === 'source_checked_graph');
  if (params.runtimeImpact.length > 0 && sourceCheckedTests.length === 0) {
    risks.push({
      code: 'test_coverage_gap',
      severity: params.riskLevel === 'high' ? 'high' : 'medium',
      message: 'No source-checked graph test matches were returned. This is not proof that tests or coverage are absent.',
    });
  }

  if (params.runtimeImpact.some(entry => entry.roles?.includes('caller') && entry.roles.includes('callee'))) {
    risks.push({
      code: 'shared_runtime_module',
      severity: 'medium',
      message: 'The same runtime file appears in both incoming and outgoing call sites; inspect both roles.',
    });
  }

  return risks.sort((left, right) => {
    const severityRank = { high: 3, medium: 2, low: 1 };
    const severityDelta = severityRank[right.severity] - severityRank[left.severity];
    if (severityDelta !== 0) {
      return severityDelta;
    }
    return left.code.localeCompare(right.code);
  });
}

export function buildRecommendedValidation(params: {
  symbol: string;
  testCandidates: TestCandidate[];
  runtimeImpact: RuntimeImpactEntry[];
  riskLevel: 'low' | 'medium' | 'high';
}): RecommendedValidation[] {
  const recommendations: RecommendedValidation[] = [];
  // Never turn repository paths or arbitrary identifiers into shell commands.
  // Neither a test runner nor a passing test is established by navigation.
  if (params.testCandidates.length) {
    recommendations.push({
      kind: 'smoke_check',
      description: 'Inspect the listed test candidates and run the applicable tests with the project’s documented runner. Name matches do not prove coverage.',
    });
  }

  if (params.riskLevel === 'high') {
    recommendations.push({
      kind: 'smoke_check',
      description: `Smoke-check integrations touching ${params.symbol} because impact risk is high.`,
    });
  }

  if (recommendations.length === 0) {
    recommendations.push({
      kind: 'smoke_check',
      description: `Run the project test suite after editing ${params.symbol}.`,
    });
  }

  return recommendations;
}

export function buildImpactAnalysisEnrichment(params: {
  symbol: string;
  definition: SymbolDefinitionResult;
  references: ReferenceLike[];
  supplementalTestReferences?: ReferenceLike[];
  graphCallSites?: boolean;
  graphDefinition?: boolean;
  callers: CallerLike[];
  callees: CalleeLike[];
  riskLevel: 'low' | 'medium' | 'high';
  riskReasons: string[];
  degraded: boolean;
  degradedReasons: string[];
}): {
  test_candidates: TestCandidate[];
  runtime_impact: RuntimeImpactEntry[];
  risks: ImpactRisk[];
  recommended_validation: RecommendedValidation[];
} {
  const testCandidates = discoverTestCandidates({
    ...params, references: [...params.references, ...(params.supplementalTestReferences ?? [])],
  });
  const runtimeImpact = buildRuntimeImpact(params);
  const risks = buildImpactRisks({
    symbol: params.symbol,
    definitionFound: params.definition.found,
    riskLevel: params.riskLevel,
    riskReasons: params.riskReasons,
    runtimeImpact,
    testCandidates,
    degraded: params.degraded,
    degradedReasons: params.degradedReasons,
  });
  const recommendedValidation = buildRecommendedValidation({
    symbol: params.symbol,
    testCandidates,
    runtimeImpact,
    riskLevel: params.riskLevel,
  });

  return {
    test_candidates: testCandidates,
    runtime_impact: runtimeImpact,
    risks,
    recommended_validation: recommendedValidation,
  };
}
