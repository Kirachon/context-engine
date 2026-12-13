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
