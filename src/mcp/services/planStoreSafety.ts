/** Contained, atomic filesystem primitives for the local plan store. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function assertPlanDirectory(workspace: string, directory: string, create = false): boolean {
  const root = path.resolve(workspace);
  const relative = path.relative(root, path.resolve(directory));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Plan store directory must be inside the workspace.');
  }
  let current = root;
  if (!fs.statSync(root).isDirectory()) throw new Error('Plan workspace is not a directory.');
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (!missingFile(error)) throw error;
      if (!create) return false;
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Unsafe plan store directory; symbolic links and non-directories are not allowed.');
    }
  }
  return true;
}

export function safePlanFileExists(file: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Unsafe plan store file; expected a regular non-symlink file.');
    return true;
  } catch (error) {
    if (missingFile(error)) return false;
    throw error;
  }
}

export function readPlanFile(file: string): string {
  if (!safePlanFileExists(file)) throw Object.assign(new Error('Plan store file not found.'), { code: 'ENOENT' });
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Unsafe plan store file.');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

export function atomicPlanWrite(file: string, content: string): void {
  // Refuse a symlink destination even though rename would replace rather than follow it.
  safePlanFileExists(file);
  const temp = path.join(path.dirname(file), `.plan-write-${randomUUID()}.tmp`);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    renamed = true;
    // Best-effort directory durability on hosts which support directory fsync.
    if (process.platform !== 'win32') {
      let dirFd: number | undefined;
      try {
        dirFd = fs.openSync(path.dirname(file), 'r');
        fs.fsyncSync(dirFd);
      } catch { /* Not supported on every filesystem; payload was already synced. */ }
      finally { if (dirFd !== undefined) { try { fs.closeSync(dirFd); } catch { /* Already committed. */ } } }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (!renamed && safePlanFileExists(temp)) fs.unlinkSync(temp);
  }
}

interface LockOwner { pid: number; scope: string; token: string; created_at: number }
function processScope(): string {
  // Never infer another PID namespace's liveness from this process's namespace.
  let namespace = '';
  if (process.platform === 'linux') {
    try { namespace = fs.readlinkSync('/proc/self/ns/pid'); }
    catch { namespace = 'unknown-' + process.pid; }
  }
  return `${os.hostname()}:${process.platform}:${namespace}`;
}
function ownerDead(owner: LockOwner): boolean {
  if (!owner || owner.scope !== processScope() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      !Number.isFinite(owner.created_at) || Date.now() - owner.created_at < 1_000) return false;
  try { process.kill(owner.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}
function acquire(lockPath: string): LockOwner | null {
  const owner: LockOwner = { pid: process.pid, scope: processScope(), token: randomUUID(), created_at: Date.now() };
  let fd: number;
  try { fd = fs.openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(owner), 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.unlinkSync(lockPath);
    throw error;
  }
  fs.closeSync(fd);
  return owner;
}
function release(lockPath: string, owner: LockOwner): void {
  if (safePlanFileExists(lockPath)) {
    const current = JSON.parse(readPlanFile(lockPath)) as LockOwner;
    if (current.token !== owner.token) throw new Error('Plan store lock ownership changed; refusing to remove another lock.');
    fs.unlinkSync(lockPath);
  }
}
function recoverAbandonedLock(lockPath: string): void {
  // Serialize reclaimers. A malformed or foreign-owner lock is deliberately left intact.
  let owner: LockOwner;
  try { owner = JSON.parse(readPlanFile(lockPath)) as LockOwner; }
  catch { return; }
  if (!ownerDead(owner)) return;
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaim = acquire(reclaimPath);
  if (!reclaim) return;
  try {
    let current: LockOwner;
    try { current = JSON.parse(readPlanFile(lockPath)) as LockOwner; }
    catch { return; }
    if (current.token === owner.token && ownerDead(current)) fs.unlinkSync(lockPath);
  } finally { release(reclaimPath, reclaim); }
}

export async function withPlanStoreLock<T>(directory: string, operation: () => T): Promise<T> {
  const lockPath = path.join(directory, '.plans.lock');
  const deadline = Date.now() + 3_000;
  while (true) {
    const owner = acquire(lockPath);
    if (owner) {
      try { return await operation(); }
      finally { release(lockPath, owner); }
    }
    recoverAbandonedLock(lockPath);
    if (Date.now() >= deadline) {
      throw new Error('Plan store is busy or its lock owner is unavailable. Retry after the active writer exits; do not delete an unverified lock.');
    }
    await delay(20);
  }
}

/** Short synchronous lock for the legacy synchronous history API. Busy is an explicit error, not an overwrite. */
export function withPlanHistoryLock<T>(directory: string, operation: () => T): T {
  const file = path.join(directory, '.history.lock');
  let owner = acquire(file);
  if (!owner) { recoverAbandonedLock(file); owner = acquire(file); }
  if (!owner) throw new Error('Plan history store is busy; retry after the active writer exits.');
  try { return operation(); }
  finally { release(file, owner); }
}
