import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

export class IndexPublicationBusyError extends Error {
  constructor() { super('Index publication is busy. Retry after the active writer exits.'); }
}
export class IndexPublicationReleaseError extends Error {
  constructor(cause: unknown, readonly priorStepFailed = false) {
    super(priorStepFailed
      ? 'Index operation and publication claim cleanup failed. Check file access or restart the writer before retrying.'
      : 'Index publication claim cleanup failed. Check file access or restart the writer before retrying.', { cause });
  }
}
const claimName = /^([a-f0-9]{32})\.([1-9][0-9]*)\.[a-f0-9-]{36}$/;
const processScope = (() => {
  // Never infer another host/PID namespace's liveness from our own.
  let namespace = '';
  if (process.platform === 'linux') {
    try { namespace = fs.readlinkSync('/proc/self/ns/pid'); }
    catch { namespace = randomUUID(); } // fail closed when checking another process
  }
  return createHash('sha256').update(JSON.stringify([os.hostname(), process.platform, namespace])).digest('hex').slice(0, 32);
})();

function definitelyDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/**
 * Short, non-blocking interprocess guard for a local filesystem. Announce a
 * unique contender *before* listing contenders; keep it until after rename.
 * Two overlapping writers cannot both observe only their own claim. Both may
 * back off. Unlike a shared lock filename, a dead writer's unique claim can
 * be reclaimed without unlinking a newer owner's lock (even with two reapers).
 * An unknown owner or an unsupported/nonlocal filesystem is not a safe lease.
 * Keep the empty container: deleting/recreating it while another writer enters
 * could split writers across distinct directories.
 */
function acquire(workspace: string): { stagingPath: string; release(): void } {
  const dir = path.join(workspace, '.context-engine-index-claims');
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const dirStat = fs.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('Invalid index publication guard directory.');
  const name = processScope + '.' + process.pid + '.' + randomUUID();
  const own = path.join(dir, name);
  const stage = (owner: string) => path.join(workspace, '.context-engine-index-state.json.' + owner + '.tmp');
  // All ownership metadata is in the atomic filename. A crash immediately
  // after creation does not leave a half-written, unrecoverable lock payload.
  fs.closeSync(fs.openSync(own, 'wx', 0o600));
  try {
    for (const candidate of fs.readdirSync(dir)) {
      if (candidate === name) continue;
      const identity = claimName.exec(candidate);
      if (!identity || identity[1] !== processScope || !definitelyDead(Number(identity[2]))) throw new IndexPublicationBusyError();
      // Only a dead, same-host/namespace process can be reclaimed. Never use age.
      // Unlink only this dead owner's single, exact staging file. An old
      // binary's random orphan or another writer's stage isn't ours to delete.
      try { fs.unlinkSync(stage(candidate)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try { fs.unlinkSync(path.join(dir, candidate)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  } catch (error) { fs.unlinkSync(own); throw error; }
  return { stagingPath: stage(name), release: () => {
    try { fs.unlinkSync(own); }
    catch (cause) { throw new IndexPublicationReleaseError(cause); }
  } };
}

// The opaque lease allows the state store to participate in the encompassing
// commit/sidecar/clear transaction without admitting unrelated reentrant calls.
export interface IndexPublicationLease { readonly workspace: string; readonly stagingPath: string }
const active = new WeakSet<IndexPublicationLease>();
export async function withIndexLifecyclePublication<T>(
  workspace: string, commit: (lease: IndexPublicationLease) => Promise<T>
): Promise<T> {
  const { release, stagingPath } = acquire(workspace);
  const lease = Object.freeze({ workspace: path.resolve(workspace), stagingPath });
  active.add(lease);
  let failed = false;
  let operationError: unknown;
  try { return await commit(lease); }
  catch (error) { failed = true; operationError = error; throw error; }
  finally {
    active.delete(lease);
    try { release(); }
    catch (releaseError) {
      if (failed) throw new IndexPublicationReleaseError(new AggregateError([operationError, releaseError]), true);
      throw releaseError;
    }
  }
}

export function withIndexPublicationGuard<T>(
  workspace: string, commit: (stagingPath: string) => T, lease?: IndexPublicationLease
): T {
  if (lease) {
    if (!active.has(lease) || lease.workspace !== path.resolve(workspace)) throw new Error('Invalid index publication lease.');
    return commit(lease.stagingPath);
  }
  const { release, stagingPath } = acquire(workspace);
  let failed = false;
  let operationError: unknown;
  try { return commit(stagingPath); }
  catch (error) { failed = true; operationError = error; throw error; }
  finally {
    try { release(); }
    catch (releaseError) {
      if (failed) throw new IndexPublicationReleaseError(new AggregateError([operationError, releaseError]), true);
      throw releaseError;
    }
  }
}
