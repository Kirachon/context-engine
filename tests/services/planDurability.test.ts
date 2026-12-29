import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { EnhancedPlanOutput } from '../../src/mcp/types/planning.js';
import { PlanPersistenceService } from '../../src/mcp/services/planPersistenceService.js';
import { PlanHistoryService } from '../../src/mcp/services/planHistoryService.js';
import {
  handleCompleteStep, handleDeletePlan, handleRequestApproval, handleRespondApproval,
  handleSavePlan, handleStartStep, handleViewProgress, initializePlanManagementServices,
  readPersistedPlanState,
} from '../../src/mcp/tools/planManagement.js';
import { composeSharedHandoffPayload } from '../../src/mcp/handoff/sharedCore.js';

const plan = (id = 'fictional_plan', goal = 'Fictional verification', version = 1): EnhancedPlanOutput => ({
  id, goal, version, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  scope: { included: [], excluded: [], assumptions: [], constraints: [] },
  mvp_features: [], nice_to_have_features: [], architecture: { notes: '', patterns_used: [], diagrams: [] },
  risks: [], milestones: [],
  steps: [1, 2].map(number => ({
    step_number: number, id: `step-${number}`, title: `Fictional step ${number}`, description: 'Synthetic work only',
    files_to_modify: [], files_to_create: [], files_to_delete: [],
    depends_on: number === 2 ? [1] : [], blocks: number === 1 ? [2] : [], can_parallel_with: [],
    priority: 'high' as const, estimated_effort: '1h', acceptance_criteria: [],
  })),
  dependency_graph: { nodes: [], edges: [], critical_path: [], parallel_groups: [], execution_order: [1, 2] },
  testing_strategy: { unit: '', integration: '', coverage_target: '' },
  acceptance_criteria: [], confidence_score: 0.8, questions_for_clarification: [], context_files: [], codebase_insights: [],
});
function parse(output: string) { return JSON.parse(output); }

describe('durable plan state and workspace isolation', () => {
  let parent: string; let workspace: string;
  const indexPath = () => path.join(workspace, '.context-engine-plans', 'plans-index.json');
  function index() { return JSON.parse(fs.readFileSync(indexPath(), 'utf8')); }
  function writeIndex(value: unknown) { fs.writeFileSync(indexPath(), JSON.stringify(value)); }
  beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-fictional-plan-durability-'));
    workspace = path.join(parent, 'workspace');
    fs.mkdirSync(workspace);
    initializePlanManagementServices(workspace);
  });
  afterEach(() => fs.rmSync(parent, { recursive: true, force: true }));

  it('does not lose acknowledged writes across warm instances or acknowledge duplicate IDs twice', async () => {
    const a = new PlanPersistenceService(workspace);
    const b = new PlanPersistenceService(workspace);
    await Promise.all([a.listPlans(), b.listPlans()]);
    const distinct = await Promise.all([a.savePlan(plan('first')), b.savePlan(plan('second'))]);
    expect(distinct.every(result => result.success)).toBe(true);
    expect((await new PlanPersistenceService(workspace).listPlans()).map(entry => entry.id).sort()).toEqual(['first', 'second']);
    const contested = await Promise.all([a.savePlan(plan('same', 'A')), b.savePlan(plan('same', 'B'))]);
    expect(contested.filter(result => result.success)).toHaveLength(1);
    const stored = await new PlanPersistenceService(workspace).loadPlan('same');
    expect(stored?.goal).toBe(contested[0].success ? 'A' : 'B');
  });

  it('rejects filename aliases and records generated IDs in their payload', async () => {
    const service = new PlanPersistenceService(workspace);
    expect((await service.savePlan(plan('id/one', 'first'))).success).toBe(true);
    expect((await service.savePlan(plan('id_one', 'second'))).success).toBe(false);
    expect((await service.savePlan(plan('ID_ONE', 'third'))).success).toBe(false);
    expect((await service.loadPlan('id/one'))?.goal).toBe('first');
    const result = await service.savePlan({ goal: 'Generated fictional ID' } as EnhancedPlanOutput);
    expect(result.success).toBe(true);
    expect((await service.loadPlan(result.plan_id!))?.id).toBe(result.plan_id);
    expect(result.file_path).toMatch(/--rev-[0-9a-f-]{36}\.plan\.json$/);
    expect(fs.existsSync(result.file_path!)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(result.file_path!).mode & 0o777).toBe(0o600);
      expect(fs.statSync(indexPath()).mode & 0o777).toBe(0o600);
    }
  });

  it('preserves corrupt/missing indexes and existing payloads instead of replacing them', async () => {
    const service = new PlanPersistenceService(workspace);
    const saved = await service.savePlan(plan());
    const raw = fs.readFileSync(saved.file_path!);
    fs.writeFileSync(indexPath(), '{incomplete JSON');
    const failed = await service.savePlan(plan('new'));
    expect(failed.success).toBe(false);
    expect(fs.readFileSync(indexPath(), 'utf8')).toBe('{incomplete JSON');
    expect(fs.readFileSync(saved.file_path!)).toEqual(raw);
    await expect(service.listPlans()).rejects.toThrow(/corrupt|unreadable/i);
    fs.unlinkSync(indexPath());
    expect((await service.savePlan(plan('new'))).success).toBe(false);
    expect(fs.existsSync(indexPath())).toBe(false);
    expect(fs.readFileSync(saved.file_path!)).toEqual(raw);
  });

  it('never follows a forged index path to a fictional file outside its workspace', async () => {
    const service = new PlanPersistenceService(workspace);
    const saved = await service.savePlan(plan('owned', 'inside'));
    const outside = path.join(parent, 'outside.plan.json');
    fs.writeFileSync(outside, JSON.stringify(plan('outside', 'sentinel')));
    const original = fs.readFileSync(outside);
    const tampered = index();
    tampered.plans[0].file_path = outside;
    writeIndex(tampered);
    expect(await service.loadPlan('owned')).toBeNull();
    expect((await service.deletePlan('owned')).success).toBe(false);
    expect(fs.readFileSync(outside)).toEqual(original);
    expect(fs.existsSync(saved.file_path!)).toBe(true);
  });

  (process.platform === 'win32' ? it.skip : it)('rejects symlinked plan stores and payloads rather than crossing the workspace boundary', async () => {
    const outside = path.join(parent, 'outside-dir');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(workspace, '.context-engine-plans'), 'dir');
    const service = new PlanPersistenceService(workspace);
    expect((await service.savePlan(plan())).success).toBe(false);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(path.join(workspace, '.context-engine-plans'));
    const saved = await service.savePlan(plan());
    const sentinel = path.join(outside, 'sentinel.json');
    fs.writeFileSync(sentinel, JSON.stringify(plan('sentinel')));
    const bytes = fs.readFileSync(sentinel);
    fs.unlinkSync(saved.file_path!);
    fs.symlinkSync(sentinel, saved.file_path!);
    expect(await service.loadPlan('fictional_plan')).toBeNull();
    expect((await service.deletePlan('fictional_plan')).success).toBe(false);
    expect(fs.readFileSync(sentinel)).toEqual(bytes);
  });

  it('loads legacy fixed filenames after a workspace relocation without reading an old absolute path', async () => {
    const directory = path.join(workspace, '.augment-plans');
    fs.mkdirSync(directory);
    const legacyPlan = plan('legacy');
    const file = path.join(directory, 'legacy.plan.json');
    fs.writeFileSync(file, JSON.stringify(legacyPlan));
    fs.writeFileSync(path.join(directory, 'plans-index.json'), JSON.stringify({
      version: 1, last_updated: legacyPlan.updated_at,
      plans: [{ id: 'legacy', name: 'Legacy', goal: legacyPlan.goal, status: 'ready', version: 1,
        file_path: 'D:\\old-workspace\\.augment-plans\\legacy.plan.json',
        created_at: legacyPlan.created_at, updated_at: legacyPlan.updated_at, step_count: 2 }],
    }));
    const service = new PlanPersistenceService(workspace);
    expect(await service.loadPlan('legacy')).toEqual(legacyPlan);
    expect((await service.getPlanMetadata('legacy'))?.file_path).toBe(file);
    const updated = await service.savePlan(plan('legacy', 'Relocated update', 2), { overwrite: true });
    expect(updated.success).toBe(true);
    expect((await service.loadPlan('legacy'))?.goal).toBe('Relocated update');
  });

  it('preserves history versions across service restarts and refuses corrupt history', () => {
    new PlanHistoryService(workspace).recordVersion(plan('history', 'version 1', 1), 'created', 'v1');
    new PlanHistoryService(workspace).recordVersion(plan('history', 'version 2', 2), 'modified', 'v2');
    const history = new PlanHistoryService(workspace);
    expect(history.getHistory('history', { include_plans: true })?.versions.map(version => version.version)).toEqual([1, 2]);
    const file = path.join(workspace, '.context-engine-plans', 'history', 'history.history.json');
    fs.writeFileSync(file, '{bad history');
    expect(() => new PlanHistoryService(workspace).recordVersion(plan('history', 'version 3', 3), 'modified', 'v3')).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{bad history');
  });

  it('does not attach orphan history to a recreated ID or guess between duplicate numbered versions', async () => {
    const history = new PlanHistoryService(workspace);
    history.recordVersion(plan('orphan', 'preserved old lifecycle'), 'created', 'old');
    expect((await new PlanPersistenceService(workspace).savePlan(plan('orphan', 'new lifecycle'))).success).toBe(false);
    expect(history.getHistory('orphan', { include_plans: true })?.versions[0].plan.goal).toBe('preserved old lifecycle');
    history.recordVersion(plan('orphan', 'distinct version payload'), 'modified', 'new');
    expect(() => history.getVersion('orphan', 1)).toThrow(/ambiguous/i);
  });

  it('recovers acknowledged progress, notes and pending approvals after reinitialization; stale IDs/runs cannot update a replacement', async () => {
    const saved = parse(await handleSavePlan({ plan: JSON.stringify(plan()) }));
    expect(saved.success).toBe(true);
    const started = parse(await handleStartStep({ plan_id: 'fictional_plan', step_number: 1 }));
    const run = started.run_id;
    expect(typeof run).toBe('string');
    const completed = parse(await handleCompleteStep({ plan_id: 'fictional_plan', step_number: 1,
      expected_run_id: run, notes: 'Fictional verified step', files_modified: ['src/fictional.ts'] }));
    expect(completed.progress.percentage).toBe(50);
    const pending = parse(await handleRequestApproval({ plan_id: 'fictional_plan', step_numbers: [2] }));
    const request = pending.request.id;
    initializePlanManagementServices(workspace);
    const progress = parse(await handleViewProgress({ plan_id: 'fictional_plan' }));
    expect(progress.run_id).toBe(run);
    expect(progress.progress.percentage).toBe(50);
    expect(progress).toMatchObject({ ready_steps: [], approval_hold: true, dependency_ready_steps: [2],
      progress: { ready_steps: 0, approval_blocked_steps: 1 } });
    const guarded = parse(await handleViewProgress({ plan_id: 'fictional_plan', expected_run_id: run }));
    expect(guarded).toMatchObject({ ready_steps: [], dependency_ready_steps: [2], checkpoint: { approval_hold: true } });
    const restored = await readPersistedPlanState('fictional_plan');
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error('Expected recoverable state');
    expect(restored.state.pending_approvals.map(value => value.id)).toEqual([request]);
    const handoff = composeSharedHandoffPayload({ planState: restored.state, approvedMemories: [], recentReviewFindings: [] });
    expect(handoff.completed_steps[0].completion_notes).toBe('Fictional verified step');
    expect(handoff.completed_steps[0].files_modified).toEqual(['src/fictional.ts']);
    expect(handoff.current_step?.step_number).toBe(2);
    expect(handoff.next_actions).toEqual([expect.stringContaining('Review pending approval')]);
    expect(parse(await handleRespondApproval({ request_id: request, action: 'approve' })).success).toBe(true);
    const stale = parse(await handleRequestApproval({ plan_id: 'fictional_plan' })).request.id;
    expect(parse(await handleSavePlan({ plan: JSON.stringify(plan()), overwrite: true })).success).toBe(true);
    expect(parse(await handleRespondApproval({ request_id: stale, action: 'approve' })).success).toBe(false);
    const replacement = parse(await handleStartStep({ plan_id: 'fictional_plan', step_number: 1 }));
    expect(replacement.run_id).not.toBe(run);
    await expect(handleCompleteStep({ plan_id: 'fictional_plan', step_number: 1, expected_run_id: run })).rejects.toThrow(/run changed/i);
    expect(parse(await handleViewProgress({ plan_id: 'fictional_plan' })).progress.completed_steps).toBe(0);
    expect(parse(await handleDeletePlan({ plan_id: 'fictional_plan' })).success).toBe(true);
    expect(parse(await handleSavePlan({ plan: JSON.stringify(plan()) })).success).toBe(true);
    expect(parse(await handleRespondApproval({ request_id: request, action: 'approve' })).success).toBe(false);
  });

  it('fails closed when progress digest/revision or legacy execution status cannot be verified', async () => {
    await handleSavePlan({ plan: JSON.stringify(plan()) });
    await handleStartStep({ plan_id: 'fictional_plan', step_number: 1 });
    const corrupt = index();
    corrupt.plans[0].runtime.execution.steps[0].notes = 'Unverified edit to saved state';
    writeIndex(corrupt);
    expect(await new PlanPersistenceService(workspace).loadPlan('fictional_plan')).not.toBeNull();
    await expect(handleViewProgress({ plan_id: 'fictional_plan' })).rejects.toThrow(/do not match/i);
    expect((await readPersistedPlanState('fictional_plan')).ok).toBe(false);
    delete corrupt.plans[0].runtime;
    corrupt.plans[0].status = 'executing';
    writeIndex(corrupt);
    await expect(handleStartStep({ plan_id: 'fictional_plan', step_number: 2 })).rejects.toThrow(/unavailable/i);
    expect((await readPersistedPlanState('fictional_plan')).ok).toBe(false);
  });

  it('loads a copied plan but refuses progress and approvals from another workspace', async () => {
    await handleSavePlan({ plan: JSON.stringify(plan()) });
    await handleStartStep({ plan_id: 'fictional_plan', step_number: 1 });
    const other = path.join(parent, 'other-workspace');
    fs.mkdirSync(other);
    fs.cpSync(path.join(workspace, '.context-engine-plans'), path.join(other, '.context-engine-plans'), { recursive: true });
    const service = new PlanPersistenceService(other);
    expect((await service.loadPlan('fictional_plan'))?.id).toBe('fictional_plan');
    await expect(service.getRuntimeSnapshot('fictional_plan')).rejects.toThrow(/do not match/i);
  });

  it('keeps other independent ready steps visible after a step is completed', async () => {
    const parallel = plan();
    parallel.steps[1].depends_on = [];
    await handleSavePlan({ plan: JSON.stringify(parallel) });
    const started = parse(await handleStartStep({ plan_id: parallel.id, step_number: 1 }));
    await handleCompleteStep({ plan_id: parallel.id, step_number: 1, expected_run_id: started.run_id });
    initializePlanManagementServices(workspace);
    const progress = parse(await handleViewProgress({ plan_id: parallel.id }));
    expect(progress.ready_steps).toEqual([2]);
    expect(progress.progress.completed_steps).toBe(1);
  });

  it('does not suggest completed or blocked work as an active step', async () => {
    await handleSavePlan({ plan: JSON.stringify(plan()) });
    await handleStartStep({ plan_id: 'fictional_plan', step_number: 1 });
    await handleCompleteStep({ plan_id: 'fictional_plan', step_number: 1 });
    await handleStartStep({ plan_id: 'fictional_plan', step_number: 2 });
    await handleCompleteStep({ plan_id: 'fictional_plan', step_number: 2 });
    const restored = await readPersistedPlanState('fictional_plan');
    if (!restored.ok) throw new Error('Expected completed state');
    const handoff = composeSharedHandoffPayload({ planState: restored.state, approvedMemories: [], recentReviewFindings: [] });
    expect(handoff.completed_steps).toHaveLength(2);
    expect(handoff.current_step).toBeNull();
    expect(handoff.next_actions).toEqual([]);
    const blocked = composeSharedHandoffPayload({
      planState: { ...restored.state, execution: { ...restored.state.execution, status: 'executing',
        steps: restored.state.execution.steps.map(step => ({ ...step, status: 'blocked' })), ready_steps: [], current_steps: [], blocked_steps: [1, 2] } },
      approvedMemories: [], recentReviewFindings: [],
    });
    expect(blocked.current_step).toBeNull();
    expect(blocked.next_actions).toEqual([expect.stringContaining('No ready step')]);
  });
});
