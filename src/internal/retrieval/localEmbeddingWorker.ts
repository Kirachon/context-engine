import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { snapshotVerifiedLocalModel, type VerifiedLocalModelDescriptor } from './localEmbeddingModel.js';
import type { FeatureExtractionPipeline } from './transformersShared.js';

// Use a dedicated process, not process-global changes to model loading
// policy. The CPU-only native runtime sees checked local files, no hub cache,
// and a fetch implementation which rejects every request (not just HF).
const workerSource = String.raw`
const workerData = JSON.parse(process.argv[1]);
process.on('disconnect', () => process.exit(0));
globalThis.fetch = async () => { throw new Error('Network access is disabled for local embedding.'); };
try {
  const transformers = await import(workerData.moduleUrl);
  const { env, pipeline } = transformers.default?.pipeline ? transformers.default : transformers;
  Object.assign(env, {
    allowLocalModels: true, allowRemoteModels: false, useFS: true,
    useFSCache: false, useBrowserCache: false, useCustomCache: false, customCache: null,
  });
  const extractor = await pipeline('feature-extraction', workerData.directory, {
    device: 'cpu', dtype: workerData.dtype, local_files_only: true, use_external_data_format: false,
    session_options: { executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1 }
  });
  process.send({ ready: true });
  process.on('message', async ({ id, input, options }) => {
    try {
      const output = await extractor(input, options);
      process.send({ id, rows: output.tolist() });
    } catch {
      process.send({ id, failed: true });
    }
  });
} catch {
  process.send({ failed: true });
}
`;
const TIMEOUT_MS = 120_000;

export interface LocalEmbeddingPipeline extends FeatureExtractionPipeline {
  isAvailable(): boolean;
  dispose(): void;
}
interface ActiveWorker {
  identity: string;
  promise: Promise<LocalEmbeddingPipeline>;
  dispose?: () => void;
}
let active: ActiveWorker | undefined;

/** One live strict CPU runtime per process. Reconfiguration/disable/reset
 * invalidates old handles rather than accumulating native model sessions. */
export function retainLocalEmbeddingWorker(identity?: string): void {
  if (active && active.identity !== identity) {
    const old = active;
    active = undefined;
    old.dispose?.();
  }
}

export function buildLocalEmbeddingPipeline(model: VerifiedLocalModelDescriptor): Promise<LocalEmbeddingPipeline> {
  if (active?.identity === model.cacheIdentity) return active.promise;
  // Verify stale descriptor proof before disturbing the current live worker.
  const snapshot = snapshotVerifiedLocalModel(model);
  retainLocalEmbeddingWorker(model.cacheIdentity);
  const owner: ActiveWorker = {
    identity: model.cacheIdentity,
    promise: Promise.resolve(undefined as never),
  };
  active = owner;
  owner.promise = launchLocalWorker(model, snapshot, owner).catch(error => {
    if (active === owner) active = undefined;
    throw error;
  });
  return owner.promise;
}

async function launchLocalWorker(
  model: VerifiedLocalModelDescriptor, snapshot: { directory: string; dispose(): void }, owner: ActiveWorker
): Promise<LocalEmbeddingPipeline> {
  let worker: ChildProcess;
  try {
    const moduleUrl = typeof import.meta.resolve === 'function'
      ? import.meta.resolve('@huggingface/transformers')
      : pathToFileURL(createRequire(import.meta.url).resolve('@huggingface/transformers')).href;
    worker = spawn(process.execPath, ['--input-type=module', '-e', workerSource,
      JSON.stringify({ moduleUrl, directory: snapshot.directory, dtype: model.dtype })], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      windowsHide: true,
      // Only local paths and loader-required platform variables; no service
      // tokens, HF credentials or inherited Node preloads in this process.
      env: Object.fromEntries(Object.entries(process.env)
        .filter(([name, value]) => /^(PATH|HOME|USERPROFILE|TEMP|TMP|TMPDIR|SYSTEMROOT|WINDIR|LANG|LC_ALL)$/i.test(name) && value !== undefined)),
    });
  } catch (error) { snapshot.dispose(); throw error; }

  let dead = false;
  let nextId = 0;
  const pending = new Map<number, { resolve: (rows: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const failure = () => new Error('Verified local embedding worker failed or timed out.');
  const terminate = () => {
    if (dead) return;
    dead = true;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(failure()); }
    pending.clear();
    if (active === owner) active = undefined;
    // Closing IPC also makes the child exit if the parent dies unexpectedly.
    if (worker.connected) worker.disconnect();
    if (worker.exitCode === null) worker.kill('SIGTERM');
  };
  owner.dispose = terminate;
  worker.on('error', terminate);
  worker.on('exit', terminate);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(failure()); terminate(); }, TIMEOUT_MS);
      worker.once('message', (message: { ready?: boolean }) => {
        clearTimeout(timer);
        if (message.ready) resolve();
        else reject(failure());
      });
      worker.once('error', () => { clearTimeout(timer); reject(failure()); });
      worker.once('exit', () => { clearTimeout(timer); reject(failure()); });
    });
  } catch (error) { terminate(); throw error; }
  finally {
    try { snapshot.dispose(); }
    catch (error) { terminate(); throw error; }
  }

  worker.on('message', (message: { id?: number; failed?: boolean; rows?: unknown }) => {
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (!pending.size) { worker.unref(); worker.channel?.unref(); }
    if (message.failed) { entry.reject(failure()); terminate(); }
    else entry.resolve(message.rows);
  });
  worker.unref();
  worker.channel?.unref();
  const extractor: FeatureExtractionPipeline = (input, options) => {
    if (dead) return Promise.reject(failure());
    worker.ref();
    worker.channel?.ref();
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(terminate, TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try { worker.send({ id, input, options }, error => { if (error) terminate(); }); }
      catch { terminate(); }
    });
  };
  return Object.assign(extractor, { isAvailable: () => !dead, dispose: terminate });
}
