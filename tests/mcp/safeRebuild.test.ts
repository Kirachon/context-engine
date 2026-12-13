import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { JsonIndexStateStore } from '../../src/mcp/indexStateStore.js';
import { handleIndexWorkspace } from '../../src/mcp/tools/index.js';
import { handleReindexWorkspace } from '../../src/mcp/tools/lifecycle.js';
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
    expect(client.getIndexStatus().isStale).toBe(false);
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
  });
});
