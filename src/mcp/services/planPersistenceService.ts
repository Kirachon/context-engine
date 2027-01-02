/** Workspace-local durable plan data. The atomic index is the commit point. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type {
  ApprovalRequest, EnhancedPlanOutput, PersistedPlanMetadata, PlanExecutionState,
  SavePlanOptions, ListPlansOptions, PersistenceResult, PlanStatus,
} from '../types/planning.js';
import {
  assertPlanDirectory, atomicPlanWrite, readPlanFile, safePlanFileExists, withPlanStoreLock,
} from './planStoreSafety.js';

import { hasLegacyCheckpoint, readLegacyCheckpoint, withLegacyIndexLock, type LegacyCheckpointFields } from './legacyPlanCheckpoint.js';

const DEFAULT_PLANS_DIR = '.context-engine-plans';
const LEGACY_PLANS_DIR = '.augment-plans';
const PLAN_FILE_EXTENSION = '.plan.json';
const INDEX_FILE = 'plans-index.json';
const PLAN_STATUSES = new Set<PlanStatus>(['generating', 'needs_clarification', 'ready', 'approved', 'executing', 'completed', 'failed']);
const STEP_STATUSES = new Set(['pending', 'ready', 'in_progress', 'completed', 'failed', 'skipped', 'blocked']);
const APPROVAL_STATUSES = new Set(['pending', 'approved', 'rejected', 'modification_requested']);

export interface StoredPlanRuntime {
  schema: 1;
  workspace_key: string;
  revision: string;
  run_id: string;
  plan_digest: string;
  execution?: PlanExecutionState;
  approvals: ApprovalRequest[];
}
interface StoredPlanMetadata extends PersistedPlanMetadata, LegacyCheckpointFields {
  storage_revision?: string;
  runtime?: StoredPlanRuntime;
  runtime_digest?: string;
}
interface PlansIndex {
  version: number;
  plans: StoredPlanMetadata[];
  last_updated: string;
}
export interface PlanRuntimeSnapshot {
  plan: EnhancedPlanOutput;
  metadata: PersistedPlanMetadata;
  runtime: StoredPlanRuntime | null;
}
export interface PlanRuntimeMutation<T> {
  value: T;
  commit: boolean;
  status?: PlanStatus;
}
type RuntimeMutation<T> = (snapshot: Omit<PlanRuntimeSnapshot, 'runtime'> & { runtime: StoredPlanRuntime }) => PlanRuntimeMutation<T>;

function safeId(id: string): string { return id.replace(/[^a-zA-Z0-9_-]/g, '_'); }
function aliasKey(id: string): string { return safeId(id).toLowerCase(); }
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
function validId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0 && id.length <= 180;
}
function filenameFor(record: StoredPlanMetadata): string {
  // Always reconstruct the path from the explicitly selected workspace. Absolute legacy
  // paths (including Windows paths moved to Linux) are only used for their basename.
  if (typeof record.file_path !== 'string') throw new Error('Invalid plan index file reference.');
  const name = record.file_path.split(/[\\/]/).at(-1) ?? '';
  const fixed = `${safeId(record.id)}${PLAN_FILE_EXTENSION}`;
  const revisionName = uuid(record.storage_revision)
    ? `${safeId(record.id)}--rev-${record.storage_revision}${PLAN_FILE_EXTENSION}` : '';
  if (name !== fixed && name !== revisionName) throw new Error('Invalid plan index file reference; preserve the store for recovery.');
  return name;
}
function isRuntimeSafe(runtime: StoredPlanRuntime, record: StoredPlanMetadata, plan: EnhancedPlanOutput,
  workspaceKey: string, planDigest: string): boolean {
  if (!object(runtime) || runtime.schema !== 1 || runtime.workspace_key !== workspaceKey ||
      !uuid(runtime.revision) || runtime.revision !== record.storage_revision || !uuid(runtime.run_id) ||
      runtime.plan_digest !== planDigest || !Array.isArray(runtime.approvals)) return false;
  const requestIds = new Set<string>();
  for (const approval of runtime.approvals) {
    if (!object(approval) || typeof approval.id !== 'string' || requestIds.has(approval.id) ||
        approval.plan_id !== plan.id || !APPROVAL_STATUSES.has(approval.status) ||
        !['full_plan', 'step', 'step_group'].includes(approval.type) ||
        typeof approval.summary !== 'string' || typeof approval.details !== 'string' ||
        !Array.isArray(approval.affected_files) || approval.affected_files.some(file => typeof file !== 'string') ||
        !Array.isArray(approval.risks) || approval.risks.some(risk => typeof risk !== 'string') ||
        typeof approval.created_at !== 'string') return false;
    requestIds.add(approval.id);
  }
  const execution = runtime.execution;
  if (execution === undefined) {
    return record.status === 'ready' || (record.status === 'approved' &&
      runtime.approvals.some(approval => approval.type === 'full_plan' && approval.status === 'approved'));
  }
  if (!object(execution) || execution.plan_id !== plan.id || execution.plan_version !== (plan.version || 1) ||
      !PLAN_STATUSES.has(execution.status) || execution.status !== record.status || !Array.isArray(execution.steps)) return false;
  const expected = Array.isArray(plan.steps) ? plan.steps : [];
  if (execution.steps.length !== expected.length) return false;
  const seen = new Set<number>();
  for (const step of execution.steps) {
    const definition = expected.find(item => (item.step_number || 0) === step.step_number);
    if (!object(step) || !definition || !Number.isSafeInteger(step.step_number) || seen.has(step.step_number) ||
        step.step_id !== (definition.id || `step_${definition.step_number || 'unknown'}`) ||
        !STEP_STATUSES.has(step.status) || !Number.isSafeInteger(step.retry_count) || step.retry_count < 0 ||
        (step.notes !== undefined && typeof step.notes !== 'string') ||
        (step.files_modified !== undefined && (!Array.isArray(step.files_modified) || step.files_modified.some(file => typeof file !== 'string')))) return false;
    seen.add(step.step_number);
  }
  return [execution.current_steps, execution.ready_steps, execution.blocked_steps].every(values =>
    Array.isArray(values) && values.every(number => seen.has(number)) && new Set(values).size === values.length);
}

// The old writer explicitly maintained readiness arrays. Refuse inconsistent or
// dependency-violating progress rather than silently repairing or inventing it.
function legacyExecutionConsistent(state: PlanExecutionState, plan: EnhancedPlanOutput): boolean {
  const steps = new Map(state.steps.map(step => [step.step_number, step]));
  const same = (numbers: number[], status: string) => {
    const expected = state.steps.filter(step => step.status === status).map(step => step.step_number);
    return numbers.length === expected.length && numbers.every(number => expected.includes(number));
  };
  if (!same(state.current_steps, 'in_progress') || !same(state.ready_steps, 'ready') ||
      state.blocked_steps.length !== state.steps.filter(step => step.status === 'blocked' || step.status === 'pending').length ||
      !state.blocked_steps.every(number => ['blocked', 'pending'].includes(steps.get(number)?.status || ''))) return false;
  for (const step of state.steps) {
    if (!['ready', 'in_progress', 'completed'].includes(step.status)) continue;
    const def = plan.steps.find(item => item.step_number === step.step_number);
    if (!def || (def.depends_on !== undefined && !Array.isArray(def.depends_on))) return false;
    if (!(def.depends_on || []).every(number => {
      const predecessor = steps.get(number);
      return predecessor?.status === 'completed' || predecessor?.status === 'skipped';
    })) return false;
  }
  if (state.status === 'completed' && !state.steps.every(step => step.status === 'completed' || step.status === 'skipped')) return false;
  return true;
}

export class PlanPersistenceService {
  private readonly workspace: string;
  private readonly plansDir: string;
  private readonly legacyPlansDir: string;
  private readonly indexPath: string;

  constructor(workspaceRoot: string, plansDir?: string) {
    this.workspace = path.resolve(workspaceRoot);
    this.plansDir = path.resolve(this.workspace, plansDir || DEFAULT_PLANS_DIR);
    this.legacyPlansDir = path.join(this.workspace, LEGACY_PLANS_DIR);
    this.indexPath = path.join(this.plansDir, INDEX_FILE);
  }

  private workspaceKey(): string {
    const real = fs.realpathSync(this.workspace);
    return digest(process.platform === 'win32' ? real.toLowerCase() : real);
  }
  private ensureDirectory(): void {
    assertPlanDirectory(this.workspace, this.plansDir, true);
  }
  private loadIndex(): PlansIndex {
    const preferred = assertPlanDirectory(this.workspace, this.plansDir) && safePlanFileExists(this.indexPath);
    const legacyPath = path.join(this.legacyPlansDir, INDEX_FILE);
    const legacy = !preferred && assertPlanDirectory(this.workspace, this.legacyPlansDir) && safePlanFileExists(legacyPath);
    if (!preferred && !legacy) {
      // A missing index with existing payloads is interrupted/unavailable data, not an empty store.
      for (const dir of [this.plansDir, this.legacyPlansDir]) {
        if (assertPlanDirectory(this.workspace, dir) && fs.readdirSync(dir).some(name => name.endsWith(PLAN_FILE_EXTENSION))) {
          throw new Error('Plan index missing while saved plan files exist. Preserve the store for recovery.');
        }
      }
      return { version: 1, plans: [], last_updated: new Date().toISOString() };
    }
    let value: unknown;
    try { value = JSON.parse(readPlanFile(preferred ? this.indexPath : legacyPath)); }
    catch { throw new Error('Plan index is corrupt or unreadable. Preserve existing files for recovery.'); }
    if (!object(value) || value.version !== 1 || !Array.isArray(value.plans)) {
      throw new Error('Unsupported or corrupt plan index. Preserve existing files for recovery.');
    }
    const ids = new Set<string>(), aliases = new Set<string>();
    for (const entry of value.plans) {
      if (!object(entry) || typeof entry.id !== 'string' || !entry.id.trim() || !PLAN_STATUSES.has(entry.status as PlanStatus) ||
          ids.has(entry.id) || aliases.has(aliasKey(entry.id)) ||
          (entry.storage_revision !== undefined && !uuid(entry.storage_revision))) {
        throw new Error('Corrupt or ambiguous plan index. Preserve existing files for recovery.');
      }
      filenameFor(entry as unknown as StoredPlanMetadata);
      ids.add(entry.id);
      aliases.add(aliasKey(entry.id));
    }
    return value as unknown as PlansIndex;
  }
  private saveIndex(index: PlansIndex): void {
    this.ensureDirectory();
    atomicPlanWrite(this.indexPath, JSON.stringify({ ...index, last_updated: new Date().toISOString() }, null, 2));
  }
  private resolvePayload(record: StoredPlanMetadata): string | null {
    const filename = filenameFor(record);
    for (const dir of [this.plansDir, this.legacyPlansDir]) {
      if (assertPlanDirectory(this.workspace, dir)) {
        const file = path.join(dir, filename);
        if (safePlanFileExists(file)) return file;
      }
    }
    return null;
  }
  private loadPayload(record: StoredPlanMetadata): { plan: EnhancedPlanOutput; file: string; digest: string } {
    const file = this.resolvePayload(record);
    if (!file) throw new Error('Persisted plan payload unavailable. Preserve existing files for recovery.');
    const raw = readPlanFile(file);
    const parsed: unknown = JSON.parse(raw);
    if (!object(parsed) || (parsed.id !== undefined && parsed.id !== record.id)) {
      throw new Error('Persisted plan identity does not match its index record.');
    }
    // Older saves with a generated metadata ID did not insert it into the JSON payload.
    return { plan: { ...parsed, id: record.id } as unknown as EnhancedPlanOutput, file, digest: digest(raw) };
  }
  private metadata(record: StoredPlanMetadata): PersistedPlanMetadata {
    // Public metadata is an allowlist, not a spread of untrusted/private index fields.
    return {
      id: record.id, name: record.name, goal: record.goal, status: record.status, version: record.version,
      file_path: this.resolvePayload(record) ?? path.join(this.plansDir, filenameFor(record)),
      created_at: record.created_at, updated_at: record.updated_at, step_count: record.step_count,
      ...(Array.isArray(record.tags) && record.tags.every(tag => typeof tag === 'string') ? { tags: record.tags } : {}),
    };
  }
  /** Some older local builds wrote separate files in .context-engine/plan-checkpoints.
   * A directory's presence is not proof that any particular file belongs to this
   * plan. Never infer progress, ownership, or approval authority from a filename.
   * Leave unknown records intact for the matching historical reader. A current
   * revision, or an explicitly pinned embedded legacy format, is distinguishable.
   */
  private assertNoUnboundStandaloneState(record: StoredPlanMetadata): void {
    // A dangling runtime field or digest is not a revision. Treat such an
    // unbound partial record as ambiguous too. loadIndex validates all revisions.
    if (record.storage_revision !== undefined || hasLegacyCheckpoint(record)) return;
    const dir = path.join(this.workspace, '.context-engine', 'plan-checkpoints');
    if (!assertPlanDirectory(this.workspace, dir)) return;
    // Look only for the existence of an entry. Do not enumerate, open, parse,
    // log, or expose private checkpoint files.
    const entries = fs.opendirSync(dir);
    try {
      if (!entries.readSync()) return;
    } finally { entries.closeSync(); }
    throw new Error('An older standalone checkpoint store exists, but its link to this plan cannot be verified. ' +
      'Progress and approvals were not restored. Keep the original plan, checkpoint and receipts unchanged. ' +
      'Use the matching historical reader on a copy, or supply its format for compatibility review. ' +
      'Use a new plan ID for unrelated work; do not resave this bookmark.');
  }
  private runtimeSnapshot(record: StoredPlanMetadata, allowCreate: boolean): PlanRuntimeSnapshot {
    this.assertNoUnboundStandaloneState(record);
    const payload = this.loadPayload(record);
    const key = this.workspaceKey();
    let runtime = record.runtime ?? null;
    if (hasLegacyCheckpoint(record)) {
      if (runtime || record.runtime_digest !== undefined || record.storage_revision !== undefined) {
        throw new Error('Mixed legacy and current bookmark formats; preserve the store for manual recovery.');
      }
      const legacy = readLegacyCheckpoint(record, payload.plan, this.workspace);
      runtime = {
        schema: 1, workspace_key: key, revision: legacy.revision, run_id: legacy.revision,
        plan_digest: payload.digest,
        execution: legacy.execution ? JSON.parse(JSON.stringify(legacy.execution)) as PlanExecutionState : undefined, approvals: [],
      };
      // Legacy provisional identity becomes durable only after a successful new write.
      if (!isRuntimeSafe(runtime, { ...record, storage_revision: legacy.revision }, payload.plan, key, payload.digest) ||
          (runtime.execution && !legacyExecutionConsistent(runtime.execution, payload.plan))) {
        throw new Error('Legacy bookmark execution is inconsistent; preserve it for review.');
      }
      return { plan: payload.plan, metadata: this.metadata(record), runtime };
    }
    if (runtime) {
      if (record.runtime_digest !== digest(JSON.stringify(runtime)) || !isRuntimeSafe(runtime, record, payload.plan, key, payload.digest)) {
        throw new Error('Saved plan progress or approvals do not match this workspace and plan revision; review the saved plan before starting a new run.');
      }
    } else if (record.status !== 'ready') {
      throw new Error('Saved execution/approval state is unavailable for this older plan; review it and explicitly save a new revision before continuing.');
    } else if (allowCreate) {
      runtime = {
        schema: 1, workspace_key: key, revision: record.storage_revision ?? randomUUID(),
        run_id: randomUUID(), plan_digest: payload.digest, approvals: [],
      };
    }
    return { plan: payload.plan, metadata: this.metadata(record), runtime };
  }
  private withLock<T>(operation: (index: PlansIndex) => T): Promise<T> {
    this.ensureDirectory();
    return withPlanStoreLock(this.plansDir, () => {
      const index = this.loadIndex();
      if (index.plans.some(hasLegacyCheckpoint) || fs.lstatSync(path.join(this.plansDir, INDEX_FILE + '.lock'), { throwIfNoEntry: false })) {
        // Lock old writer protocol too, then re-read after both locks are held.
        return withLegacyIndexLock(this.plansDir, () => operation(this.loadIndex()));
      }
      return operation(index);
    });
  }
  /** Compatibility method: reads are deliberately never served from a stale in-memory index. */
  clearCache(): void { /* No cached index. */ }

  async savePlan(plan: EnhancedPlanOutput, options: SavePlanOptions = {},
    recordHistory?: (saved: EnhancedPlanOutput) => void, expectedCurrentPath?: string): Promise<PersistenceResult> {
    let planId = plan?.id;
    try {
      if (!object(plan)) throw new Error('Plan must be a JSON object.');
      return await this.withLock(index => {
        if (!planId) {
          let candidate = Date.now();
          do { planId = `plan_${candidate++}`; }
          while (index.plans.some(entry => aliasKey(entry.id) === aliasKey(planId!)));
        }
        if (!validId(planId)) throw new Error('Plan ID must be a non-empty string of at most 180 characters.');
        const id = planId;
        const existingIdx = index.plans.findIndex(entry => entry.id === id);
        if (index.plans.some(entry => entry.id !== id && aliasKey(entry.id) === aliasKey(id))) {
          throw new Error('Plan ID collides with an existing plan filename. Choose a distinct ID.');
        }
        if (existingIdx >= 0 && !options.overwrite) {
          return { success: false, error: `Plan with ID ${id} already exists. Use overwrite: true to replace.`, plan_id: id };
        }
        const oldRecord = existingIdx >= 0 ? index.plans[existingIdx] : undefined;
        if (oldRecord) this.assertNoUnboundStandaloneState(oldRecord);
        if (oldRecord && hasLegacyCheckpoint(oldRecord)) throw new Error('Legacy bookmark must be recovered before replacing it; preserve the old progress.');
        if (!oldRecord) {
          // A failed prior deletion or crash may leave history behind. Do not attach
          // that older lifecycle's versions to a newly created plan with the same ID.
          for (const dir of [this.plansDir, this.legacyPlansDir]) {
            const historyDir = path.join(dir, 'history');
            if (assertPlanDirectory(this.workspace, historyDir) &&
                safePlanFileExists(path.join(historyDir, `${safeId(id)}.history.json`))) {
              throw new Error('Version history exists without a matching saved plan. Preserve it and choose a distinct plan ID.');
            }
          }
        }
        if (expectedCurrentPath !== undefined && (!oldRecord || this.metadata(oldRecord).file_path !== expectedCurrentPath)) {
          throw new Error('Plan revision changed while preparing the update; reload it before retrying.');
        }
        // Validate the referenced old payload before replacing it, rather than losing corrupt/foreign data.
        const oldPayload = oldRecord ? this.loadPayload(oldRecord) : null;
        const revision = randomUUID();
        const file = path.join(this.plansDir, `${safeId(id)}--rev-${revision}${PLAN_FILE_EXTENSION}`);
        const saved = { ...plan, id };
        const metadata: StoredPlanMetadata = {
          id, name: options.name || this.generatePlanName(plan.goal),
          goal: plan.goal || 'No goal specified', status: 'ready', version: plan.version || 1,
          file_path: file, created_at: oldRecord?.created_at ?? new Date().toISOString(),
          updated_at: new Date().toISOString(), step_count: plan.steps?.length || 0,
          tags: options.tags, storage_revision: revision,
        };
        atomicPlanWrite(file, JSON.stringify(saved, null, 2));
        try {
          if (existingIdx >= 0) index.plans[existingIdx] = metadata;
          else index.plans.push(metadata);
          this.saveIndex(index);
        } catch (error) {
          // Only remove the unique payload just created by this failed operation.
          if (safePlanFileExists(file)) fs.unlinkSync(file);
          throw error;
        }
        if (recordHistory) {
          try { recordHistory(saved); }
          catch { return { success: false, error: 'Plan saved, but version history could not be recorded. Review the saved plan before retrying; the prior payload was retained.', plan_id: id, file_path: file }; }
        }
        // The new immutable payload is authoritative. Clean up only a verified prior payload.
        if (oldPayload && oldPayload.file !== file) {
          try { fs.unlinkSync(oldPayload.file); }
          catch { console.error('[PlanPersistenceService] New plan saved; prior local payload cleanup could not finish.'); }
        }
        return { success: true, plan_id: id, file_path: file };
      });
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error), plan_id: planId || `plan_${Date.now()}` };
    }
  }

  async loadPlan(planId: string): Promise<EnhancedPlanOutput | null> {
    try {
      const record = this.loadIndex().plans.find(entry => entry.id === planId);
      return record ? this.loadPayload(record).plan : null;
    } catch { return null; }
  }
  async loadPlanByName(name: string): Promise<EnhancedPlanOutput | null> {
    if (!name || typeof name !== 'string') return null;
    const record = this.loadIndex().plans.find(entry => (entry.name || '').toLowerCase() === name.toLowerCase());
    return record ? this.loadPayload(record).plan : null;
  }
  async getRuntimeSnapshot(planId: string): Promise<PlanRuntimeSnapshot | null> {
    const record = this.loadIndex().plans.find(entry => entry.id === planId);
    return record ? this.runtimeSnapshot(record, false) : null;
  }
  private changeRuntime<T>(index: PlansIndex, record: StoredPlanMetadata, mutate: RuntimeMutation<T>): T {
    const snapshot = this.runtimeSnapshot(record, true);
    if (hasLegacyCheckpoint(record) && (record.status === 'completed' || record.status === 'failed')) {
      throw new Error('Terminal legacy bookmark is available for review only; no new action is authorized.');
    }
    const runtime = snapshot.runtime!;
    const result = mutate({ ...snapshot, runtime });
    if (result.commit) {
      const legacy = hasLegacyCheckpoint(record);
      const { checkpoint: _checkpoint, checkpoint_digest: _checkpointDigest,
        pending_approval_count: _pending, approval_hold: _hold, ...publicRecord } = record;
      const revised: StoredPlanMetadata = {
        ...publicRecord, storage_revision: runtime.revision, runtime, runtime_digest: digest(JSON.stringify(runtime)),
        status: result.status ?? record.status, updated_at: new Date().toISOString(),
      };
      // Runtime transitions can only commit the same exact plan revision and workspace.
      const payload = this.loadPayload(record);
      if (!isRuntimeSafe(runtime, revised, payload.plan, this.workspaceKey(), payload.digest)) {
        throw new Error('Plan runtime transition failed validation; no progress was saved.');
      }
      if (legacy) {
        // Preserve the exact old index record before publishing its new runtime.
        // It is private and not a .plan.json payload or a source of authority.
        const archiveDir = path.join(this.plansDir, '.legacy-checkpoints');
        assertPlanDirectory(this.workspace, archiveDir, true);
        const ignoreFile = path.join(archiveDir, '.gitignore');
        if (!safePlanFileExists(ignoreFile)) fs.writeFileSync(ignoreFile, '*\n', { flag: 'wx', mode: 0o600 });
        if (readPlanFile(ignoreFile).trim() !== '*') throw new Error('Legacy archive ignore rule is unexpected; preserve the old checkpoint before retrying.');
        const archive = path.join(archiveDir, 'legacy-checkpoint-' + randomUUID() + '.json');
        if (safePlanFileExists(archive)) throw new Error('Legacy checkpoint backup collision.');
        atomicPlanWrite(archive, JSON.stringify({ record, payload_digest: payload.digest }, null, 2));
      }
      index.plans[index.plans.findIndex(entry => entry.id === record.id)] = revised;
      this.saveIndex(index);
    }
    return result.value;
  }
  async mutateRuntime<T>(planId: string, mutate: RuntimeMutation<T>): Promise<T> {
    return this.withLock(index => {
      const record = index.plans.find(entry => entry.id === planId);
      if (!record) throw new Error(`Plan ${planId} not found`);
      return this.changeRuntime(index, record, mutate);
    });
  }
  async mutateApproval<T>(requestId: string, mutate: RuntimeMutation<T>): Promise<T | null> {
    return this.withLock(index => {
      const candidates = index.plans.filter(record => Array.isArray(record.runtime?.approvals) &&
        record.runtime!.approvals.some(request => request?.id === requestId));
      if (candidates.length !== 1) return null;
      return this.changeRuntime(index, candidates[0], mutate);
    });
  }
  async deletePlan(planId: string, deleteHistory?: () => void): Promise<PersistenceResult> {
    try {
      return await this.withLock(index => {
        const existingIdx = index.plans.findIndex(entry => entry.id === planId);
        if (existingIdx < 0) return { success: false, error: `Plan with ID ${planId} not found`, plan_id: planId };
        const record = index.plans[existingIdx];
        this.assertNoUnboundStandaloneState(record);
        if (hasLegacyCheckpoint(record)) throw new Error('Legacy bookmark must be recovered before deleting it; preserve the old progress.');
        const payload = this.loadPayload(record);
        // Validate all candidate legacy/current copies before deleting anything.
        const files = new Set([payload.file]);
        for (const dir of [this.plansDir, this.legacyPlansDir]) {
          if (!assertPlanDirectory(this.workspace, dir)) continue;
          for (const name of [filenameFor(record), `${safeId(record.id)}${PLAN_FILE_EXTENSION}`]) {
            const candidate = path.join(dir, name);
            if (!safePlanFileExists(candidate) || files.has(candidate)) continue;
            const value: unknown = JSON.parse(readPlanFile(candidate));
            if (!object(value) || (value.id !== undefined && value.id !== record.id)) {
              throw new Error('Ambiguous plan payload; refusing to delete another plan.');
            }
            if (value.id === undefined && name !== filenameFor(record)) continue;
            files.add(candidate);
          }
        }
        // Commit the logical delete and state revocation before file cleanup.
        index.plans.splice(existingIdx, 1);
        this.saveIndex(index);
        try {
          for (const file of files) fs.unlinkSync(file);
          deleteHistory?.();
        } catch {
          return { success: false, error: 'Plan deletion recorded, but some local file/history cleanup could not finish.', plan_id: planId, file_path: payload.file };
        }
        return { success: true, plan_id: planId, file_path: payload.file };
      });
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error), plan_id: planId };
    }
  }
  async listPlans(options: ListPlansOptions = {}): Promise<PersistedPlanMetadata[]> {
    let plans = this.loadIndex().plans.map(entry => this.metadata(entry));
    if (options.status) plans = plans.filter(entry => entry.status === options.status);
    if (options.tags?.length) plans = plans.filter(entry => entry.tags?.some(tag => options.tags!.includes(tag)));
    const sortField = options.sort_by || 'updated_at';
    const sortOrder = options.sort_order || 'desc';
    plans.sort((a, b) => {
      const av = sortField === 'name' ? (a.name || '').toLowerCase() : a[sortField] || '';
      const bv = sortField === 'name' ? (b.name || '').toLowerCase() : b[sortField] || '';
      return av < bv ? (sortOrder === 'asc' ? -1 : 1) : av > bv ? (sortOrder === 'asc' ? 1 : -1) : 0;
    });
    return options.limit && options.limit > 0 ? plans.slice(0, options.limit) : plans;
  }
  async getPlanMetadata(planId: string): Promise<PersistedPlanMetadata | null> {
    const record = this.loadIndex().plans.find(entry => entry.id === planId);
    return record ? this.metadata(record) : null;
  }
  async updatePlanStatus(planId: string, status: PlanStatus): Promise<PersistenceResult> {
    try {
      return await this.withLock(index => {
        const record = index.plans.find(entry => entry.id === planId);
        if (!record) return { success: false, error: `Plan with ID ${planId} not found`, plan_id: planId };
        this.assertNoUnboundStandaloneState(record);
        if (hasLegacyCheckpoint(record)) throw new Error('Legacy bookmark must be recovered before changing its status.');
        this.loadPayload(record);
        if (!PLAN_STATUSES.has(status)) throw new Error('Invalid plan status.');
        record.status = status;
        record.updated_at = new Date().toISOString();
        this.saveIndex(index);
        return { success: true, plan_id: planId };
      });
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error), plan_id: planId };
    }
  }
  async planExists(planId: string): Promise<boolean> {
    return this.loadIndex().plans.some(entry => entry.id === planId);
  }
  private generatePlanName(goal: string | undefined | null): string {
    if (!goal || typeof goal !== 'string') return `Plan ${new Date().toISOString().slice(0, 10)}`;
    const cleaned = goal.substring(0, 50).replace(/[^a-zA-Z0-9\s]/g, '').trim();
    return cleaned ? cleaned.split(' ').map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ') : `Plan ${new Date().toISOString().slice(0, 10)}`;
  }
  getPlansDirectory(): string { return this.plansDir; }
}
