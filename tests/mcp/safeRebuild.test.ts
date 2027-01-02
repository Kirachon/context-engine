import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { JsonIndexStateStore, hashIndexStateContent } from '../../src/mcp/indexStateStore.js';
import { withIndexLifecyclePublication } from '../../src/mcp/indexPublicationGuard.js';
import { handleGetFile } from '../../src/mcp/tools/file.js';
import { handleIndexWorkspace } from '../../src/mcp/tools/index.js';
import { handleCodebaseRetrieval } from '../../src/mcp/tools/codebaseRetrieval.js';
import { handleClearIndex, handleReindexWorkspace } from '../../src/mcp/tools/lifecycle.js';
import { createTaskManager, executeIndexingTask } from '../../src/mcp/tasks/taskManager.js';

describe('safe local full rebuild publication', () => {
  const flags = { ...FEATURE_FLAGS };
  const savedEnv = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  const fixtureParent = fs.realpathSync(os.tmpdir());
  let root: string;
  let client: ContextServiceClient;
  let indexPath: string;
  let original: Buffer;
  const pathsOnDisk = () => Object.keys(JSON.parse(fs.readFileSync(indexPath, 'utf-8')).files).sort();

  beforeEach(async () => {
    Object.assign(FEATURE_FLAGS, { index_state_store: true, skip_unchanged_indexing: true });
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    root = fs.mkdtempSync(path.join(fixtureParent, 'ce-safe-rebuild-'));
    fs.writeFileSync(path.join(root, 'first.ts'), 'export const BaselineValue = true;\n');
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    indexPath = path.join(root, '.context-engine-index-state.json');
    original = fs.readFileSync(indexPath);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, flags);
    if (savedEnv === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = savedEnv;
    if (root && fs.existsSync(root)) {
      const work = fs.realpathSync(root);
      if (path.dirname(work) !== fixtureParent || !path.basename(work).startsWith('ce-safe-rebuild-')) {
        throw new Error('Unexpected fixture location');
      }
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  it.each([false, true])('skips the redundant full preflight before index_workspace (force=%s)', async force => {
    const restarted = new ContextServiceClient(root);
    const subject = restarted as any;
    const scan = jest.spyOn(subject, 'refreshCorpusFreshness');
    const old = path.join(root, 'first.ts');
    const mtime = fs.statSync(old).mtime;
    const replacement = 'export const ChangedValue1 = true;\n';
    fs.writeFileSync(old, replacement);
    fs.utimesSync(old, mtime, mtime);
    expect(JSON.parse(await handleIndexWorkspace({ force }, restarted))).toMatchObject({ success: true });
    expect(scan).not.toHaveBeenCalled();
    expect(new JsonIndexStateStore(root).load().files['first.ts'].hash).toBe(hashIndexStateContent(replacement));
    expect(restarted.getIndexStatus().isStale).toBe(false);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('keeps a cold build from inheriting another client’s old search result', async () => {
    const query = { query: 'BaselineValue', top_k: 3 };
    expect((await handleCodebaseRetrieval(query, client)).structuredContent?.results[0]?.content).toContain('true');
    const restarted = new ContextServiceClient(root);
    const file = path.join(root, 'first.ts');
    const mtime = fs.statSync(file).mtime;
    fs.writeFileSync(file, 'export const BaselineValue = null;\n');
    fs.utimesSync(file, mtime, mtime);
    const subject = restarted as any;
    const read = subject.readFileContentsAsync.bind(restarted);
    let during: unknown;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      during = (await handleCodebaseRetrieval(query, restarted)).structuredContent?.results[0]?.content;
      return read(...args);
    });
    expect(JSON.parse(await handleIndexWorkspace({ force: true }, restarted))).toMatchObject({ success: true });
    expect(during).toContain('null');
  });

  it.each(['abort', 'read failure'])('drops an answer from a failed first build after deleting the last file (%s)', async failure => {
    expect(JSON.parse(await handleClearIndex({}, client))).toMatchObject({ success: true });
    const restarted = new ContextServiceClient(root);
    const query = { query: 'BaselineValue', top_k: 3 };
    const file = path.join(root, 'first.ts');
    const controller = new AbortController();
    const subject = restarted as any;
    let during: unknown;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async () => {
      during = (await handleCodebaseRetrieval(query, restarted)).structuredContent?.results[0]?.content;
      fs.unlinkSync(file);
      if (failure === 'abort') controller.abort();
      return { content: null, outcome: 'read_error', skipReason: 'read_error' };
    });
    const attempt = handleIndexWorkspace({ force: true }, restarted, controller.signal);
    if (failure === 'abort') await expect(attempt).rejects.toThrow(/abort/i);
    else expect(JSON.parse(await attempt)).toMatchObject({ success: false });
    expect(during).toContain('true');
    expect(restarted.getIndexStatus().currentGenerationFingerprint).toBeNull();
    for (let i = 0; i < 2; i++) {
      const result = await handleCodebaseRetrieval(query, restarted);
      expect(result.structuredContent?.results).toEqual([]);
    }
  });

  it('keeps warmed search results current when queried during indexing', async () => {
    const query = { query: 'BaselineValue', top_k: 3 };
    const find = () => handleCodebaseRetrieval(query, client);
    const before = await find();
    expect(before.structuredContent?.results[0]?.content).toContain('true');
    await find();
    const file = path.join(root, 'first.ts');
    const mtime = fs.statSync(file).mtime;
    fs.writeFileSync(file, 'export const BaselineValue = null;\n');
    fs.utimesSync(file, mtime, mtime);
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    let receipt: unknown;
    let during: Awaited<ReturnType<typeof find>> | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      receipt = JSON.parse(await handleIndexWorkspace({}, client));
      during = await find();
      return read(...args);
    });
    expect(JSON.parse(await handleIndexWorkspace({ force: true }, client))).toMatchObject({ success: true });
    expect(receipt).toMatchObject({
      success: true,
      message: 'Indexing already in progress',
      freshness: 'indexing',
      freshness_message: 'Indexing is currently in progress; results may be incomplete.',
    });
    expect(during?.structuredContent?.results[0]?.content).toContain('null');
  });

  it.each([true, false])('orders a clear after an in-flight first build (store=%s)', async persisted => {
    // Start without a saved revision. A revision check alone cannot see a
    // clear that ran while both the old index and its marker were absent.
    await client.clearIndex();
    FEATURE_FLAGS.index_state_store = persisted;
    FEATURE_FLAGS.skip_unchanged_indexing = persisted;
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    let clearing: Promise<string> | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const result = await read(...args);
      clearing = handleClearIndex({}, client);
      await new Promise<void>(resolve => setImmediate(resolve));
      return result;
    });
    const rebuild = JSON.parse(await handleReindexWorkspace({}, client));
    expect(rebuild.success).toBe(true);
    expect(clearing).toBeDefined();
    expect(JSON.parse(await clearing!)).toMatchObject({ success: true, freshness: 'unindexed' });
    for (const name of ['index-state.json', 'index-fingerprint.json', 'context-state.json', 'graph-index.json']) {
      expect(fs.existsSync(path.join(root, '.context-engine-' + name))).toBe(false);
    }
    expect(new ContextServiceClient(root).getIndexStatus()).toMatchObject({
      status: 'idle', fileCount: 0, lastIndexed: null, isStale: true,
    });
  });

  it('serializes a watcher edit arriving during a rebuild without a spurious conflict', async () => {
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    const next = 'export const BaselineValue = false;\n';
    let edit: Promise<unknown> | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const result = await read(...args);
      fs.writeFileSync(path.join(root, 'first.ts'), next);
      edit = client.applyWorkspaceChanges([{ type: 'change', path: 'first.ts' }]).catch(error => error);
      // Let any competing writer run before the original read completes.
      await new Promise<void>(resolve => setImmediate(resolve));
      return result;
    });
    const rebuild = await client.indexWorkspace({ force: true });
    expect(edit).toBeDefined();
    expect(await edit).toBeUndefined();
    expect(rebuild.errors).toEqual([]);
    expect(client.getIndexStatus()).toMatchObject({ status: 'idle', isStale: false });
    expect(new JsonIndexStateStore(root).load().files['first.ts'].hash).toBe(hashIndexStateContent(next));
  });

  it('does not scan or commit a cancelled queued rebuild and accepts later work', async () => {
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    const controller = new AbortController();
    let cancelled: Promise<unknown> | undefined;
    const reader = jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      cancelled = client.indexWorkspace({ force: true, signal: controller.signal }).catch(error => error);
      controller.abort();
      return read(...args);
    });
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    expect(await cancelled).toMatchObject({ name: 'AbortError' });
    expect(reader).toHaveBeenCalledTimes(1);
    expect(client.getIndexStatus()).toMatchObject({ status: 'idle', isStale: false });
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
  });

  it.each([true, false])('reports an incomplete clear, then recovers on retry (store=%s)', async persisted => {
    if (!persisted) {
      await client.clearIndex();
      FEATURE_FLAGS.index_state_store = false;
      FEATURE_FLAGS.skip_unchanged_indexing = false;
      expect((await client.indexWorkspace()).errors).toEqual([]);
    }
    const target = persisted ? indexPath : path.join(root, '.context-engine-context-state.json');
    // A non-removable entry gives a deterministic unlink failure on Windows
    // and POSIX without relying on a particular user's file permissions.
    fs.renameSync(target, target + '.held');
    fs.mkdirSync(target);
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const result = JSON.parse(await handleClearIndex({}, client));
    expect(result).toMatchObject({ success: false, freshness: 'error', index_status: 'error', is_stale: true });
    expect(result.message).toMatch(/incomplete|failed/i);
    expect(result.last_error).not.toContain(root);
    expect(log.mock.calls.flat().join(' ')).not.toContain(root);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(path.join(root, '.context-engine-index-fingerprint.json'))).toBe(false);
    expect(client.getIndexStatus().status).toBe('error');
    fs.rmdirSync(target);
    fs.renameSync(target + '.held', target);
    expect(JSON.parse(await handleClearIndex({}, client))).toMatchObject({
      success: true, freshness: 'unindexed', index_status: 'idle', last_error: null,
    });
    expect(fs.existsSync(target)).toBe(false);
    expect(client.getIndexStatus()).toMatchObject({ status: 'idle', fileCount: 0, lastIndexed: null });
    log.mockRestore();
  });

  it('does not certify a clear while a legacy marker is still readable', async () => {
    const legacy = path.join(root, '.augment-context-state.json');
    fs.writeFileSync(legacy, '{}');
    expect(JSON.parse(await handleClearIndex({}, client))).toMatchObject({
      success: false, freshness: 'error', index_status: 'error',
    });
    // The clear must not expand its deletion set to unseen legacy files.
    expect(fs.readFileSync(legacy, 'utf8')).toBe('{}');
    expect(JSON.parse(await handleClearIndex({}, client))).toMatchObject({ success: true, last_error: null });
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it('keeps a failed graph clear visible to SDK clients and permits a retry', async () => {
    const access = (client as any).graphAccess;
    jest.spyOn(access, 'clearArtifacts').mockRejectedValueOnce(new Error('fixture graph busy'));
    await expect(client.clearIndex()).rejects.toThrow(/clear.*incomplete/i);
    expect(client.getIndexStatus()).toMatchObject({ status: 'error', isStale: true });
    expect(fs.existsSync(path.join(root, '.context-engine-graph-index.json'))).toBe(true);
    await client.clearIndex();
    expect(client.getIndexStatus()).toMatchObject({ status: 'idle', lastError: undefined, lastIndexed: null });
    expect(fs.existsSync(path.join(root, '.context-engine-graph-index.json'))).toBe(false);
  });

  it('keeps the old bytes while a forced engine rebuild runs, then replaces them', async () => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export const ReplacementValue = true;\n');
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    let observed: Buffer | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementation(async (...args: unknown[]) => {
      if (!observed && fs.existsSync(indexPath)) observed = fs.readFileSync(indexPath);
      return read(...args);
    });
    const result = JSON.parse(await handleIndexWorkspace({ force: true }, client));
    expect(observed).toEqual(original);
    expect(result).toMatchObject({ success: true, indexed: 2, unchanged_skipped: 0, errors: [] });
    expect(pathsOnDisk()).toEqual(['first.ts', 'new.ts']);
  });

  it('retains the last good generation and returns a failure when a source read fails', async () => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export const ReplacementValue = true;\n');
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementation(async (...args: unknown[]) =>
      args[0] === 'new.ts' ? { content: null, outcome: 'read_error', skipReason: 'read_error' } : read(...args));
    const result = JSON.parse(await handleReindexWorkspace({}, client));
    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(fs.readFileSync(indexPath)).toEqual(original);
    expect(pathsOnDisk()).toEqual(['first.ts']);
  });

  it.each([
    { code: 'EIO', persisted: true },
    { code: 'ENOENT', persisted: true },
    { code: 'EIO', persisted: false },
  ])('does not publish a partial directory walk ($code, store=$persisted)', async ({ code, persisted }) => {
    FEATURE_FLAGS.index_state_store = persisted;
    const nested = path.join(root, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'second.ts'), 'export const nestedValue = 2;\n');
    expect((await client.indexWorkspace({ force: true })).indexed).toBe(2);
    const artifacts = () => fs.readdirSync(root).sort()
      .filter(name => name.startsWith('.context-engine-') && fs.statSync(path.join(root, name)).isFile())
      .map(name => [name, fs.readFileSync(path.join(root, name), 'utf8')]);
    const before = artifacts();
    const list = fs.promises.readdir;
    const fault = jest.spyOn(fs.promises, 'readdir').mockImplementation((...args) => {
      if (args[0] === nested) {
        return Promise.reject(Object.assign(new Error('temporary listing failure'), { code }));
      }
      return Reflect.apply(list, fs.promises, args);
    });
    const failed = await client.indexWorkspace({ force: true });
    expect(failed.errors).toEqual([expect.stringMatching(/could not list every directory/i)]);
    expect(failed.indexed).toBe(0);
    expect(artifacts()).toEqual(before);
    expect(client.getIndexStatus().status).toBe('error');
    // A search may use the reachable part of a workspace. Only publication
    // of a new, supposedly complete generation must fail.
    client.clearCache();
    const hits = await client.localKeywordSearch('BaselineValue', 5, { bypassCache: true });
    expect(hits.map(hit => hit.path)).toContain('first.ts');
    fault.mockRestore();
    expect(await client.indexWorkspace({ force: true })).toMatchObject({ errors: [], indexed: 2 });
    const rebuilt = client.getIndexStatus();
    expect(rebuilt.isStale).toBe(!persisted);
    if (!persisted) expect(rebuilt.freshnessCheckIncomplete).toBe(true);
  });

  it('does not classify a failed status scan as an observed deletion', async () => {
    const nested = path.join(root, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'second.ts'), 'export const nestedValue = 2;\n');
    await client.indexWorkspace();
    const healthy = client.getIndexStatus();
    expect(healthy.isStale).toBe(false);
    const subject = client as any;
    const walk = subject.discoverFilesSync.bind(client);
    const fault = jest.spyOn(subject, 'discoverFilesSync').mockImplementation((...args: unknown[]) => {
      if (args[0] === nested) throw new Error('temporary listing failure');
      return walk(...args);
    });
    const status = client.getIndexStatus();
    expect(status).toMatchObject({
      isStale: true, freshnessCheckIncomplete: true, currentGenerationFingerprint: null,
      indexedGenerationFingerprint: healthy.indexedGenerationFingerprint,
    });
    expect(status.staleCauses ?? []).toEqual([]);
    fault.mockRestore();
    expect(client.getIndexStatus().isStale).toBe(false);
    expect(client.getIndexStatus().freshnessCheckIncomplete).toBeUndefined();
    fs.unlinkSync(path.join(nested, 'second.ts'));
    fs.rmdirSync(nested);
    expect(client.getIndexStatus().staleCauses).toContain('files_deleted');
    expect((await client.indexWorkspace({ force: true })).indexed).toBe(1);
    expect(pathsOnDisk()).toEqual(['first.ts']);
  });

  it('retains the existing state if the replacement cannot be published', async () => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export const ReplacementValue = true;\n');
    const revision = JsonIndexStateStore.prototype.revision;
    let reads = 0;
    jest.spyOn(JsonIndexStateStore.prototype, 'revision').mockImplementation(function (this: JsonIndexStateStore) {
      if (++reads === 2) throw new Error('fixture publish denied');
      return revision.call(this);
    });
    const result = JSON.parse(await handleReindexWorkspace({}, client));
    expect(result.success).toBe(false);
    expect(result.errors).toEqual(['fixture publish denied']);
    expect(fs.readFileSync(indexPath)).toEqual(original);
    expect(fs.readdirSync(root).filter(name => name.startsWith('.context-engine-index-state.json.') && name.endsWith('.tmp'))).toEqual([]);
  });

  it('does not replace an index generation committed by another writer during the scan', async () => {
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    const store = new JsonIndexStateStore(root);
    let newer: Buffer | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementation(async (...args: unknown[]) => {
      if (!newer) {
        const live = store.load();
        store.save({ ...live, version: live.version + 1 }, { throwOnError: true });
        newer = fs.readFileSync(indexPath);
      }
      return read(...args);
    });
    const result = JSON.parse(await handleReindexWorkspace({}, client));
    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('Index changed during the rebuild');
    expect(newer).toBeDefined();
    expect(fs.readFileSync(indexPath)).toEqual(newer);
    expect(fs.readdirSync(root).filter(name => name.startsWith('.context-engine-index-state.json.') && name.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps live claims outside both freshness enumeration and direct source reads', async () => {
    const initial = client.getIndexStatus();
    await withIndexLifecyclePublication(root, async () => {
      const dir = '.context-engine-index-claims';
      const [activeClaim] = fs.readdirSync(path.join(root, dir));
      expect(activeClaim).toBeTruthy();
      const source = dir + '/' + activeClaim;
      await expect(handleGetFile({ path: source }, client)).rejects.toThrow(/protected/i);
      const status = new ContextServiceClient(root).getIndexStatus();
      expect(status.currentGenerationFingerprint).toBe(initial.currentGenerationFingerprint);
      expect(status.isStale).toBe(false);
      expect(await (client as any).discoverWorkspaceFiles()).not.toContain(source);
    });
  });

  it('does not let clear_index remove any saved artifact while another publisher is active', async () => {
    await withIndexLifecyclePublication(root, async () => {
      const other = new ContextServiceClient(root);
      const initial = other.getIndexStatus();
      await expect(other.clearIndex()).rejects.toThrow(/publication is busy/i);
      expect(other.getIndexStatus()).toMatchObject({ status: initial.status, fileCount: initial.fileCount });
      expect(fs.readFileSync(indexPath)).toEqual(original);
      expect(new ContextServiceClient(root).getIndexStatus().fileCount).toBe(1);
    });
    await new ContextServiceClient(root).clearIndex();
    expect(fs.existsSync(indexPath)).toBe(false);
  });

  it('does not replace a newer marker-only generation if publication occurs during a scan', async () => {
    Object.assign(FEATURE_FLAGS, { index_state_store: false });
    const subject = client as any;
    const marker = subject.getStateFilePath();
    const originalRead = subject.readFileContentsAsync.bind(client);
    let first = true;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementation(async (...args: unknown[]) => {
      if (first) {
        first = false;
        expect((await new ContextServiceClient(root).indexWorkspace({ force: true })).errors).toEqual([]);
      }
      return originalRead(...args);
    });
    const result = JSON.parse(await handleReindexWorkspace({}, client));
    expect(result.success).toBe(false);
    expect(result.errors[0]).toMatch(/index changed/i);
    expect(JSON.parse(fs.readFileSync(marker, 'utf8')).fileCount).toBe(1);
  });

  it('reports a committed generation when the awaited graph stage throws, with a repairable status', async () => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export const ReplacementValue = true;\n');
    const graph = jest.spyOn(client as any, 'refreshGraphStore').mockRejectedValueOnce(new Error('fixture graph failure'));
    const response = JSON.parse(await handleReindexWorkspace({}, client));
    expect(response).toMatchObject({ success: false, indexed: 2, index_status: 'error' });
    expect(response.message).toMatch(/published.*finalization/i);
    expect(response.errors[0]).toMatch(/published.*graph refresh/i);
    expect(pathsOnDisk()).toEqual(['first.ts', 'new.ts']);
    expect(new ContextServiceClient(root).getIndexStatus().fileCount).toBe(2);
    expect(client.getIndexStatus().fileCount).toBe(2);
    graph.mockRestore();
    expect(JSON.parse(await handleReindexWorkspace({}, client))).toMatchObject({ success: true, index_status: 'idle' });
  });

  it.each([['.context-engine-context-state.json', 'state marker'], ['.context-engine-index-fingerprint.json', 'cache fingerprint']])
  ('reports a committed generation on a real failed ancillary rename (%s)', async (file, step) => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export const ReplacementValue = true;\n');
    const target = path.join(root, file);
    const priorBytes = fs.readFileSync(target);
    fs.renameSync(target, target + '.held');
    fs.mkdirSync(target);
    try {
      const response = JSON.parse(await handleReindexWorkspace({}, client));
      expect(response).toMatchObject({ success: false, indexed: 2, index_status: 'error' });
      expect(response.message).toMatch(/published.*finalization/i);
      expect(response.errors[0]).toContain(step);
      expect(pathsOnDisk()).toEqual(['first.ts', 'new.ts']);
      expect(fs.readFileSync(target + '.held')).toEqual(priorBytes);
      expect(fs.readdirSync(root).filter(name => name.startsWith('.context-engine-index-state.json.'))).toEqual([]);
    } finally {
      fs.rmdirSync(target);
      fs.renameSync(target + '.held', target);
    }
    expect(JSON.parse(await handleReindexWorkspace({}, client))).toMatchObject({ success: true, index_status: 'idle' });
  });

  it('preserves a committed generation when cancelled during postcommit finalization', async () => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export const ReplacementValue = true;\n');
    const manager = createTaskManager();
    const task = manager.createTask({ kind: 'reindex_workspace' });
    const graph = (client as any).refreshGraphStore.bind(client);
    jest.spyOn(client as any, 'refreshGraphStore').mockImplementation(async (...args: unknown[]) => {
      manager.cancelTask(task.id);
      await graph(...args);
    });
    const taskResult = await executeIndexingTask(task.id, client, { reindex: true }, manager);
    expect(taskResult?.status).toBe('cancelled');
    expect(taskResult?.progress.message).toMatch(/cancelled after.*published/i);
    expect(pathsOnDisk()).toEqual(['first.ts', 'new.ts']);
  });

  it('does not publish if a background rebuild is cancelled during a read', async () => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export const ReplacementValue = true;\n');
    const manager = createTaskManager();
    const task = manager.createTask({ kind: 'reindex_workspace' });
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementation(async (...args: unknown[]) => {
      const outcome = await read(...args);
      manager.cancelTask(task.id);
      return outcome;
    });
    const result = await executeIndexingTask(task.id, client, { reindex: true }, manager);
    expect(result?.status).toBe('cancelled');
    expect(fs.readFileSync(indexPath)).toEqual(original);
    const baseline = JSON.parse(original.toString());
    for (const c of [client, new ContextServiceClient(root)]) {
      const status = c.getIndexStatus();
      expect(status.indexedGenerationFingerprint).toBe(baseline.generation_fingerprint);
      expect(status.isStale).toBe(true); // New file is visible, not published.
    }
    expect(Object.keys(new JsonIndexStateStore(root).load().files)).toEqual(['first.ts']);
  });
});
