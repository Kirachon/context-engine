import { readApprovedMemoryFile, splitApprovedMemoryEntries, type ApprovedMemoryFile } from '../approvedMemoryFiles.js';
import { compileIgnoreRules } from '../../internal/discovery/ignoreCompiler.js';
import { scanContentForSecrets } from '../../security/secretScanner.js';

import type { CompletePlanState, EnhancedPlanStep, StepExecutionState } from '../types/planning.js';
import {
  readPersistedPlanState,
  type PersistedPlanStateReadReason,
  type PersistedPlanStateReadResult,
} from '../tools/planManagement.js';
import { filterDefaultMemories } from '../memoryQuarantine.js';

const MEMORIES_DIR = '.memories';
const CATEGORY_FILES = {
  preferences: 'preferences.md',
  decisions: 'decisions.md',
  facts: 'facts.md',
} as const;

type MemoryCategory = keyof typeof CATEGORY_FILES;
type MemoryPriority = 'critical' | 'helpful' | 'archive';

export type HandoffReasonCode = PersistedPlanStateReadReason | 'findings_unavailable';

export interface HandoffMemoryRecord {
  category: MemoryCategory;
  content: string;
  title?: string;
  subtype?: string;
  priority?: MemoryPriority;
  tags?: string[];
  source?: string;
  linked_files?: string[];
  linked_plans?: string[];
  evidence?: string;
  owner?: string;
  created_at?: string;
  updated_at?: string;
  rank_score: number;
  relative_path: string;
  entry_index: number;
}

export interface HandoffStepSummary {
  step_number: number;
  title: string;
  description: string;
  acceptance_criteria: string[];
  linked_files: string[];
  completion_notes?: string;
  files_modified?: string[];
}

export interface SharedHandoffPayload {
  objective: string;
  scope_in: string[];
  scope_out: string[];
  constraints: string[];
  current_step: HandoffStepSummary | null;
  completed_steps: HandoffStepSummary[];
  unresolved_risks: string[];
  linked_files: string[];
  approved_memories: HandoffMemoryRecord[];
  recent_review_findings: HandoffMemoryRecord[];
  next_actions: string[];
}

export type ApprovedMemoriesReadResult = {
  ok: true;
  memories: HandoffMemoryRecord[];
  unavailable?: boolean;
};

export type ReviewFindingsReadResult =
  | {
    ok: true;
    findings: HandoffMemoryRecord[];
  }
  | {
    ok: false;
    reason: 'findings_unavailable';
    findings: [];
    message: string;
  };

function parseMetadataListField(rawValue?: string): string[] | undefined {
  if (!rawValue) return undefined;
  const entries = rawValue
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return entries.length > 0 ? entries : undefined;
}

function calculateMemoryRankScore(memory: Omit<HandoffMemoryRecord, 'rank_score'>): number {
  const base = 0.5;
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

  const updatedAt = memory.updated_at || memory.created_at;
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

function compareIsoDateDesc(left?: string, right?: string): number {
  const leftTime = left ? Date.parse(left) : Number.NaN;
  const rightTime = right ? Date.parse(right) : Number.NaN;
  if (Number.isNaN(leftTime) && Number.isNaN(rightTime)) return 0;
  if (Number.isNaN(leftTime)) return 1;
  if (Number.isNaN(rightTime)) return -1;
  return rightTime - leftTime;
}

function compareMemoryRecords(left: HandoffMemoryRecord, right: HandoffMemoryRecord): number {
  return (right.rank_score - left.rank_score)
    || compareIsoDateDesc(left.updated_at || left.created_at, right.updated_at || right.created_at)
    || left.category.localeCompare(right.category)
    || (left.title || '').localeCompare(right.title || '')
    || left.content.localeCompare(right.content);
}

function summarizeStep(step: EnhancedPlanStep, state?: StepExecutionState): HandoffStepSummary {
  const linkedFiles = new Set<string>();
  for (const file of step.files_to_modify ?? []) linkedFiles.add(file.path);
  for (const file of step.files_to_create ?? []) linkedFiles.add(file.path);
  for (const file of step.files_to_delete ?? []) linkedFiles.add(file);

  return {
    step_number: step.step_number,
    title: step.title,
    description: step.description,
    acceptance_criteria: [...(step.acceptance_criteria ?? [])],
    linked_files: [...linkedFiles].sort((left, right) => left.localeCompare(right)),
    ...(state?.notes ? { completion_notes: state.notes } : {}),
    ...(state?.files_modified?.length ? { files_modified: [...state.files_modified] } : {}),
  };
}

function getStepByNumber(planState: CompletePlanState, stepNumber: number): EnhancedPlanStep | undefined {
  return (planState.plan.steps ?? []).find((step) => step.step_number === stepNumber);
}

function collectPlanLinkedFiles(planState: CompletePlanState, approvedMemories: HandoffMemoryRecord[], reviewFindings: HandoffMemoryRecord[]): string[] {
  const linkedFiles = new Set<string>(planState.plan.context_files ?? []);

  for (const step of planState.plan.steps ?? []) {
    for (const file of step.files_to_modify ?? []) linkedFiles.add(file.path);
    for (const file of step.files_to_create ?? []) linkedFiles.add(file.path);
    for (const file of step.files_to_delete ?? []) linkedFiles.add(file);
  }

  for (const memory of [...approvedMemories, ...reviewFindings]) {
    for (const file of memory.linked_files ?? []) {
      linkedFiles.add(file);
    }
  }

  return [...linkedFiles].sort((left, right) => left.localeCompare(right));
}

function eligibleStepNumbers(planState: CompletePlanState, kind: 'current' | 'ready'): number[] {
  if (planState.execution.status === 'completed' || planState.execution.status === 'failed') return [];
  const states = planState.execution.steps ?? [];
  const declared = kind === 'current' ? planState.execution.current_steps ?? [] : planState.execution.ready_steps ?? [];
  const status = kind === 'current' ? 'in_progress' : 'ready';
  return declared.filter(stepNumber => getStepByNumber(planState, stepNumber) &&
    (states.length === 0 || states.some(step => step.step_number === stepNumber && step.status === status)));
}

function buildNextActions(planState: CompletePlanState, currentStep: HandoffStepSummary | null): string[] {
  const actions: string[] = [];
  for (const request of planState.pending_approvals ?? []) {
    if (request.status === 'pending' && actions.length < 3) {
      actions.push(`Review pending approval ${request.id}: ${request.summary}`);
    }
  }
  // Approval requests are advisory workflow records, not tool permissions. Still,
  // the handoff must not recommend starting more work while a review is pending.
  if (actions.length || planState.execution.status === 'completed' || planState.execution.status === 'failed') return actions;
  const current = eligibleStepNumbers(planState, 'current');
  if (currentStep && actions.length < 3) {
    actions.push(`${current.includes(currentStep.step_number) ? 'Continue' : 'Start'} step ${currentStep.step_number}: ${currentStep.title}`);
  }
  for (const number of eligibleStepNumbers(planState, 'ready')) {
    if (actions.length >= 3) break;
    if (currentStep?.step_number === number) continue;
    const step = getStepByNumber(planState, number)!;
    actions.push(`Queue step ${step.step_number}: ${step.title}`);
  }
  if (actions.length === 0 && (planState.execution.steps ?? []).some(step => step.status === 'blocked' || step.status === 'failed' || step.status === 'pending')) {
    actions.push('No ready step is recorded. Review dependencies, failures, or pending work before continuing.');
  }
  return actions;
}

function parsePersistedMemoryFile(category: MemoryCategory, content: string, relativePath: string): HandoffMemoryRecord[] {
  const records: HandoffMemoryRecord[] = [];
  let title: string | undefined;
  let contentLines: string[] = [];
  let metadata = new Map<string, string>();

  const flush = (): void => {
    const text = contentLines.join('\n').trim();
    if (!text) {
      title = undefined;
      contentLines = [];
      metadata = new Map<string, string>();
      return;
    }

    const recordBase: Omit<HandoffMemoryRecord, 'rank_score'> = {
      category,
      content: text,
      ...(title ? { title } : {}),
      ...(metadata.get('subtype') ? { subtype: metadata.get('subtype') } : {}),
      ...(metadata.get('priority') ? { priority: metadata.get('priority') as MemoryPriority } : {}),
      ...(parseMetadataListField(metadata.get('tags')) ? { tags: parseMetadataListField(metadata.get('tags')) } : {}),
      ...(metadata.get('source') ? { source: metadata.get('source') } : {}),
      ...(parseMetadataListField(metadata.get('linked_files')) ? { linked_files: parseMetadataListField(metadata.get('linked_files')) } : {}),
      ...(parseMetadataListField(metadata.get('linked_plans')) ? { linked_plans: parseMetadataListField(metadata.get('linked_plans')) } : {}),
      ...(metadata.get('evidence') ? { evidence: metadata.get('evidence') } : {}),
      ...(metadata.get('owner') ? { owner: metadata.get('owner') } : {}),
      ...(metadata.get('created_at') ? { created_at: metadata.get('created_at') } : {}),
      ...(metadata.get('updated_at') ? { updated_at: metadata.get('updated_at') } : {}),
      relative_path: relativePath,
      entry_index: records.length,
    };

    records.push({
      ...recordBase,
      rank_score: calculateMemoryRankScore(recordBase),
    });

    title = undefined;
    contentLines = [];
    metadata = new Map<string, string>();
  };

  for (const entry of splitApprovedMemoryEntries(content)) {
    for (const rawLine of entry.split(/\r?\n/u)) {
    const line = rawLine.trim();

    const headingMatch = /^###\s+\[[^\]]+\]\s+(.+)$/u.exec(line);
    if (headingMatch) {
      flush();
      title = headingMatch[1]?.trim();
      continue;
    }

    const metadataMatch = /^-\s+\[meta\]\s+([a-z_]+)\s*:\s*(.+)$/iu.exec(line);
    if (metadataMatch) {
      const key = metadataMatch[1]!.toLowerCase();
      const value = metadataMatch[2]!.trim();
      if (key === 'priority') {
        if (metadata.get(key) !== 'archive') metadata.set(key, value.toLowerCase());
      } else metadata.set(key, value);
      continue;
    }

    if (!line) {
      continue;
    }

    if (
      !title
      && contentLines.length === 0
      && metadata.size === 0
      && !line.startsWith('- ')
      && !line.startsWith('* ')
      && !line.startsWith('#')
    ) {
      continue;
    }

    if (line.startsWith('- ')) {
      contentLines.push(line.slice(2).trim());
      continue;
    }

    if (line.startsWith('* ')) {
      contentLines.push(line.slice(2).trim());
      continue;
    }

    contentLines.push(line);
    }
    flush();
  }
  return records;
}

function matchesPlanOrFiles(record: HandoffMemoryRecord, planId?: string, linkedFiles?: string[]): boolean {
  const matchesPlan = planId ? (record.linked_plans ?? []).includes(planId) : false;
  const matchesFiles = linkedFiles && linkedFiles.length > 0
    ? (record.linked_files ?? []).some((file) => linkedFiles.includes(file))
    : false;
  return matchesPlan || matchesFiles;
}

export { readPersistedPlanState };
export type { PersistedPlanStateReadResult, PersistedPlanStateReadReason };

export function readPersistedApprovedMemories(
  workspacePath: string,
  options: { includeArchive?: boolean; readCategory?: (relativePath: string) => ApprovedMemoryFile | undefined } = {}
): ApprovedMemoriesReadResult {
  const memories: HandoffMemoryRecord[] = [];
  let unavailable = false;
  const readCategory = options.readCategory ?? ((relativePath: string) => {
    const rules = compileIgnoreRules({ workspacePath }, 'strict');
    if (rules.matchesIgnoreRule(MEMORIES_DIR, 'directory') || rules.matchesIgnoreRule(relativePath, 'file')) {
      throw new Error('Approved memory category unavailable under current workspace policy.');
    }
    return readApprovedMemoryFile(workspacePath, relativePath);
  });
  for (const [category, fileName] of Object.entries(CATEGORY_FILES) as Array<[MemoryCategory, string]>) {
    const relativePath = `${MEMORIES_DIR}/${fileName}`;
    try {
      const data = readCategory(relativePath);
      if (!data) continue;
      if (scanContentForSecrets(data.content).contentHasSecrets) throw new Error('Approved memory category unavailable.');
      memories.push(...parsePersistedMemoryFile(category, data.content, relativePath));
    } catch {
      if (!options.readCategory) throw new Error('Approved memory category unavailable under current policy or file safety limits.');
      unavailable = true;
    }
  }
  const defaultMemories = filterDefaultMemories(memories, options);
  defaultMemories.sort(compareMemoryRecords);
  return { ok: true, memories: defaultMemories, ...(unavailable ? { unavailable: true } : {}) };
}

export function selectRecentReviewFindings(
  memories: HandoffMemoryRecord[],
  options: { planId?: string; linkedFiles?: string[]; limit?: number } = {}
): HandoffMemoryRecord[] {
  const candidates = memories.filter(memory => memory.subtype === 'review_finding');
  const linkedCandidates = candidates.filter(record => matchesPlanOrFiles(record, options.planId, options.linkedFiles));
  const hasFilters = Boolean(options.planId) || Boolean(options.linkedFiles?.length);
  return [...(hasFilters ? linkedCandidates : candidates)]
    .sort((left, right) =>
      compareIsoDateDesc(left.updated_at || left.created_at, right.updated_at || right.created_at)
      || compareMemoryRecords(left, right))
    .slice(0, options.limit ?? 5);
}

export function readRecentReviewFindings(
  workspacePath: string,
  options: { planId?: string; linkedFiles?: string[]; limit?: number; includeArchive?: boolean } = {}
): ReviewFindingsReadResult {
  try {
    const approved = readPersistedApprovedMemories(workspacePath, { includeArchive: options.includeArchive });
    return { ok: true, findings: selectRecentReviewFindings(approved.memories, options) };
  } catch {
    return {
      ok: false,
      reason: 'findings_unavailable',
      findings: [],
      message: 'Approved memories unavailable under current policy or file safety limits.',
    };
  }
}

export function hasCompleteHandoffScope(planState: CompletePlanState): boolean {
  const scope = planState.plan.scope;
  return Boolean(scope) && [scope?.included, scope?.excluded, scope?.constraints].every(value =>
    Array.isArray(value) && value.every(entry => typeof entry === 'string'));
}

function recordedStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

export function composeSharedHandoffPayload(input: {
  planState: CompletePlanState;
  approvedMemories: HandoffMemoryRecord[];
  recentReviewFindings: HandoffMemoryRecord[];
}): SharedHandoffPayload {
  const completedStepNumbers = new Set(
    (input.planState.execution.steps ?? [])
      .filter((step) => step.status === 'completed')
      .map((step) => step.step_number)
  );

  const completedSteps = [...completedStepNumbers]
    .map((stepNumber) => getStepByNumber(input.planState, stepNumber))
    .filter((step): step is EnhancedPlanStep => Boolean(step))
    .sort((left, right) => left.step_number - right.step_number)
    .map(step => summarizeStep(step, input.planState.execution.steps.find(state => state.step_number === step.step_number)));

  const currentStepNumber = eligibleStepNumbers(input.planState, 'current')[0]
    ?? eligibleStepNumbers(input.planState, 'ready')[0];
  const currentStep = currentStepNumber !== undefined
    ? getStepByNumber(input.planState, currentStepNumber)
    : undefined;
  const currentStepSummary = currentStep ? summarizeStep(currentStep) : null;

  return {
    objective: input.planState.plan.goal,
    scope_in: recordedStrings(input.planState.plan.scope?.included),
    scope_out: recordedStrings(input.planState.plan.scope?.excluded),
    constraints: recordedStrings(input.planState.plan.scope?.constraints),
    current_step: currentStepSummary,
    completed_steps: completedSteps,
    unresolved_risks: (input.planState.plan.risks ?? []).map((risk) => risk.issue),
    linked_files: collectPlanLinkedFiles(input.planState, input.approvedMemories, input.recentReviewFindings),
    approved_memories: input.approvedMemories,
    recent_review_findings: input.recentReviewFindings,
    next_actions: !hasCompleteHandoffScope(input.planState) && !['completed', 'failed'].includes(input.planState.execution.status)
      ? ['Confirm the saved plan scope and constraints before continuing.']
      : buildNextActions(input.planState, currentStepSummary),
  };
}
