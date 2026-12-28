/** Compatibility reader for our pre-main local bookmark checkpoint format.
 * Never trust legacy approval authority. Convert only verified unheld progress.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { EnhancedPlanOutput, PersistedPlanMetadata, PlanExecutionState } from '../types/planning.js';
import { readPlanFile } from './planStoreSafety.js';

export interface LegacyCheckpointFields {
  checkpoint?: unknown;
  checkpoint_digest?: unknown;
  pending_approval_count?: unknown;
  approval_hold?: unknown;
}
export type LegacyRecord = PersistedPlanMetadata & LegacyCheckpointFields;
const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => new Error('Legacy bookmark progress is missing, inconsistent, or from another workspace/branch. Preserve the old store and review it in the previous build.');
const held = () => new Error('Legacy bookmark has pending or previously held approval state. Use the previous build to review and resolve it; old approval authority is not transferred.');
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function hasLegacyCheckpoint(record: LegacyCheckpointFields): boolean {
  return ['checkpoint', 'checkpoint_digest', 'pending_approval_count', 'approval_hold'].some(key =>
    Object.prototype.hasOwnProperty.call(record, key));
}
function gitHead(root: string): string | null {
  for (let dir = root; ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    const entry = fs.lstatSync(git, { throwIfNoEntry: false });
    if (entry) {
      if (entry.isSymbolicLink()) throw invalid();
      if (entry.isDirectory()) {
        const headFile = path.join(git, 'HEAD');
        if (dir !== root && !fs.lstatSync(headFile, { throwIfNoEntry: false })) return null;
        const head = readPlanFile(headFile).trim();
        if (/^(?:ref: refs\/heads\/\S+|[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return head;
      } else if (entry.isFile()) {
        // Worktree/submodule: Git resolves the metadata; do not follow the raw pointer.
        const env = { ...process.env };
        for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_PREFIX']) delete env[key];
        const run = (args: string[]) => spawnSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: 2000, windowsHide: true });
        const branch = run(['symbolic-ref', '--quiet', 'HEAD']);
        if (branch.status === 0 && /^refs\/heads\/\S+$/.test(branch.stdout.trim())) return 'ref: ' + branch.stdout.trim();
        if (branch.status === 1) {
          const commit = run(['rev-parse', '--verify', 'HEAD']);
          if (commit.status === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit.stdout.trim())) return commit.stdout.trim();
        }
      }
      throw invalid();
    }
    if (path.dirname(dir) === dir) return null;
  }
}
export function legacyCheckpointScope(workspace: string): string {
  const root = fs.realpathSync.native(workspace);
  return digest([process.platform === 'win32' ? root.toLowerCase() : root, gitHead(root)]);
}
export interface VerifiedLegacyCheckpoint {
  revision: string;
  execution?: PlanExecutionState;
}
export function readLegacyCheckpoint(record: LegacyRecord, plan: EnhancedPlanOutput, workspace: string): VerifiedLegacyCheckpoint {
  const c = record.checkpoint;
  if (!object(c) || c.schema_version !== 1 || typeof c.revision !== 'string' || !UUID.test(c.revision) ||
      typeof c.scope !== 'string' || !HASH.test(c.scope) || c.scope !== legacyCheckpointScope(workspace) ||
      typeof c.plan_hash !== 'string' || c.plan_hash !== digest(plan) ||
      record.checkpoint_digest !== digest([record.id, record.version, record.status, c]) ||
      plan.id !== record.id || (plan.version || 1) !== record.version ||
      !Array.isArray(c.pending_approvals) || c.pending_approvals.length !== (record.pending_approval_count ?? 0) ||
      c.approval_hold !== record.approval_hold || Buffer.byteLength(JSON.stringify(c)) > 1024 * 1024) throw invalid();
  // Do not transfer previous approval authority, including unresolved holds.
  if (c.pending_approvals.length || c.approval_hold !== undefined || record.status === 'approved') throw held();
  if (c.execution === undefined) {
    if (record.status !== 'ready') throw invalid();
    return { revision: c.revision };
  }
  if (!object(c.execution) || c.execution.plan_id !== record.id || c.execution.plan_version !== record.version ||
      c.execution.status !== record.status || !Array.isArray(c.execution.steps) ||
      c.execution.steps.length !== (plan.steps || []).length) throw invalid();
  return { revision: c.revision, execution: c.execution as unknown as PlanExecutionState };
}
/** Legacy writers used an index lock directory, not .plans.lock. Coordinate the
 * transition without reclaiming a lock whose ownership cannot be verified. */
export function withLegacyIndexLock<T>(directory: string, operation: () => T): T {
  const lock = path.join(directory, 'plans-index.json.lock');
  const token = path.join(lock, process.pid + '-' + randomUUID());
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Legacy bookmark writer may be active. Stop old servers and verify the existing lock before retrying.');
    throw error;
  }
  const ownerDir = fs.lstatSync(lock);
  try {
    fs.writeFileSync(token, '', { flag: 'wx', mode: 0o600 });
    return operation();
  } finally {
    const current = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (current?.isDirectory() && !current.isSymbolicLink() && current.dev === ownerDir.dev && current.ino === ownerDir.ino) {
      // Remove only our own token and empty directory, never another writer's files.
      if (fs.lstatSync(token, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(token);
      try { fs.rmdirSync(lock); } catch { /* fail closed if unexpected contents remain */ }
    }
  }
}
