import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openWatchedPolicy, watchedScope } from '../../src/internal/discovery/watchedPolicy.js';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { JsonIndexStateStore, hashIndexStateContent } from '../../src/mcp/indexStateStore.js';
import { ContextEngineMCPServer } from '../../src/mcp/server.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';

describe('local incremental index publication', () => {
  const flags = { ...FEATURE_FLAGS };
  const tmp = fs.realpathSync(os.tmpdir());
  const env = { CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1', CE_WATCHER_POLICY_REFRESH: 'false', CE_SKIP_UNCHANGED_INCREMENTAL_BATCH: 'false' };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  let root: string;
  let client: ContextServiceClient;
  let store: JsonIndexStateStore;
  const file = (name: string) => path.join(root, name);
  const write = (name: string, body: string) => fs.writeFileSync(file(name), body);
  const artifacts = () => fs.readdirSync(root).filter(name => name.startsWith('.context-engine-') && fs.statSync(file(name)).isFile())
    .sort().map(name => [name, fs.readFileSync(file(name), 'utf8')]);
  const first = 'export const first = 2;\n';
  const second = 'export const second = 2;\n';

  beforeEach(async () => {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, { index_state_store: true });
    root = fs.mkdtempSync(path.join(tmp, 'ce-inc-publish-'));
    write('a.ts', 'export const first = 1;\n');
    write('b.ts', 'export const second = 1;\n');
    client = new ContextServiceClient(root);
    store = new JsonIndexStateStore(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, flags);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root && path.dirname(fs.realpathSync(root)) === tmp && path.basename(root).startsWith('ce-inc-publish-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const enableNoopTrial = async () => {
    process.env.CE_SKIP_UNCHANGED_INCREMENTAL_BATCH = 'true';
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, skip_unchanged_indexing: true, hash_normalize_eol: false,
      rollout_kill_switch: false, retrieval_request_memo_v2: false, retrieval_hybrid_v1: false,
      retrieval_chunk_search_v1: false, retrieval_sqlite_fts5_v1: false, retrieval_lancedb_v1: false,
    });
    // Rebuild once with the exact same feature flags used by the trial.
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  };

  it('skips a verified all-identical batch without rewriting artifacts or claiming a new index', async () => {
    await enableNoopTrial();
    const before = artifacts();
    const lastIndexed = client.getIndexStatus().lastIndexed;
    const graph = jest.spyOn(client as any, 'refreshGraphStore');
    const result = await client.indexFiles(['a.ts', 'b.ts', 'a.ts']);
    expect(result).toMatchObject({ indexed: 0, skipped: 2, unchangedSkipped: 2, errors: [], fileOutcomes: { unchanged: 2 } });
    expect(artifacts()).toEqual(before);
    expect(graph).not.toHaveBeenCalled();
    expect(client.getIndexStatus().lastIndexed).toEqual(lastIndexed);
  });

  it('does not skip a same-size/time edit or a mixed changed/unchanged batch', async () => {
    await enableNoopTrial();
    const original = fs.statSync(file('a.ts'));
    const version = store.load().version;
    write('a.ts', first);
    fs.utimesSync(file('a.ts'), original.atime, original.mtime);
    const result = await client.indexFiles(['a.ts', 'b.ts']);
    expect(result.indexed).toBe(2);
    expect(store.load().version).toBe(version + 1);
    expect(store.load().files['a.ts'].hash).toBe(hashIndexStateContent(first));
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('rejects an all-identical trial if a peer publishes while reading', async () => {
    await enableNoopTrial();
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    const peer = new ContextServiceClient(root);
    let updated: ReturnType<typeof artifacts> | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const result = await read(...args);
      write('b.ts', second);
      expect((await peer.indexFiles(['b.ts'])).errors).toEqual([]);
      updated = artifacts();
      return result;
    });
    await expect(client.indexFiles(['a.ts'])).rejects.toThrow(/index changed|source identity changed/i);
    expect(artifacts()).toEqual(updated);
  });

  it('rejects no-op publication after an ignore change during the read', async () => {
    await enableNoopTrial();
    const before = artifacts();
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const result = await read(...args);
      write('.contextignore', 'a.ts\n');
      return result;
    });
    await expect(client.indexFiles(['a.ts'])).rejects.toThrow(/access changed|source identity changed/i);
    expect(artifacts()).toEqual(before);
  });

  (path.sep === '/' ? it : it.skip)('refuses a symlink substituted for formerly indexed regular text', async () => {
    await enableNoopTrial();
    const before = artifacts();
    const bytes = fs.readFileSync(file('a.ts'));
    fs.unlinkSync(file('a.ts'));
    fs.writeFileSync(file('target.ts'), bytes);
    fs.symlinkSync(file('target.ts'), file('a.ts'));
    await expect(client.indexFiles(['a.ts'])).rejects.toThrow(/regular paths/i);
    expect(artifacts()).toEqual(before);
  });

  it('keeps ordinary behavior when opt-in is disabled or EOL normalization is active', async () => {
    await enableNoopTrial();
    process.env.CE_SKIP_UNCHANGED_INCREMENTAL_BATCH = 'false';
    const version = store.load().version;
    expect((await client.indexFiles(['a.ts'])).indexed).toBe(1);
    expect(store.load().version).toBe(version + 1);
    process.env.CE_SKIP_UNCHANGED_INCREMENTAL_BATCH = 'true';
    FEATURE_FLAGS.hash_normalize_eol = true;
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    client.getIndexStatus();
    expect((await client.indexFiles(['a.ts'])).indexed).toBe(1);
  });

  it('serializes overlapping updates on one client, without losing either change', async () => {
    write('a.ts', first);
    write('b.ts', second);
    const version = store.load().version;
    const results = await Promise.all([client.indexFiles(['a.ts']), client.indexFiles(['b.ts'])]);
    expect(results.map(r => r.errors)).toEqual([[], []]);
    const current = store.load();
    expect(current.version).toBe(version + 2);
    expect(current.files['a.ts'].hash).toBe(hashIndexStateContent(first));
    expect(current.files['b.ts'].hash).toBe(hashIndexStateContent(second));
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('serializes an unlink arriving during an upsert on the same client', async () => {
    write('a.ts', first);
    const version = store.load().version;
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    let unlink: Promise<void> | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const result = await read(...args);
      fs.unlinkSync(file('b.ts'));
      unlink = client.applyWorkspaceChanges([{ type: 'unlink', path: 'b.ts' }]);
      return result;
    });
    await client.applyWorkspaceChanges([{ type: 'change', path: 'a.ts' }]);
    expect(unlink).toBeDefined();
    await unlink;
    const current = store.load();
    expect(current.version).toBe(version + 2);
    expect(Object.keys(current.files)).toEqual(['a.ts']);
    expect(current.files['a.ts'].hash).toBe(hashIndexStateContent(first));
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('stages unlinks and upserts together until the entire mixed batch can be published', async () => {
    const before = artifacts();
    const version = store.load().version;
    fs.unlinkSync(file('b.ts'));
    fs.unlinkSync(file('a.ts'));
    const batch = [{ type: 'unlink' as const, path: 'b.ts' }, { type: 'change' as const, path: 'a.ts' }];
    await expect(client.applyWorkspaceChanges(batch)).rejects.toThrow(/read/i);
    expect(artifacts()).toEqual(before);
    write('a.ts', first);
    await client.applyWorkspaceChanges(batch);
    const current = store.load();
    expect(current.version).toBe(version + 1);
    expect(Object.keys(current.files)).toEqual(['a.ts']);
    expect(current.files['a.ts'].hash).toBe(hashIndexStateContent(first));
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it.each([true, false])('evicts deleted search results even when the batch fails (store=%s)', async (persisted) => {
    FEATURE_FLAGS.index_state_store = persisted;
    const search = async () => (await client.localKeywordSearch('second')).map(hit => hit.path);
    expect(await search()).toEqual(['b.ts']);
    const before = artifacts();
    fs.unlinkSync(file('b.ts'));
    fs.unlinkSync(file('a.ts'));
    await expect(client.applyWorkspaceChanges([
      { type: 'unlink', path: 'b.ts' }, { type: 'change', path: 'a.ts' },
    ])).rejects.toThrow(/read/i);
    expect(artifacts()).toEqual(before);
    expect(await search()).toEqual([]);
  });

  it('preserves a different client’s commit made during an asynchronous read, then accepts a retry', async () => {
    const peer = new ContextServiceClient(root);
    write('a.ts', first);
    write('b.ts', second);
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    let newer: ReturnType<typeof artifacts> | undefined;
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const result = await read(...args);
      expect((await peer.indexFiles(['b.ts'])).errors).toEqual([]);
      newer = artifacts();
      return result;
    });
    await expect(client.indexFiles(['a.ts'])).rejects.toThrow(/index changed/i);
    expect(artifacts()).toEqual(newer);
    expect(store.load().files['b.ts'].hash).toBe(hashIndexStateContent(second));
    expect((await client.indexFiles(['a.ts'])).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('never treats an unreadable upsert as an unlink or publishes the rest of its batch', async () => {
    const before = artifacts();
    write('a.ts', first);
    fs.unlinkSync(file('b.ts'));
    await expect(client.indexFiles(['a.ts', 'b.ts'])).rejects.toThrow(/read/i);
    expect(artifacts()).toEqual(before);
    await client.applyWorkspaceChanges([{ type: 'unlink', path: 'b.ts' }, { type: 'change', path: 'a.ts' }]);
    expect(Object.keys(store.load().files)).toEqual(['a.ts']);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it.each(['change', 'unlink'] as const)('does not finalize a failed %s publication', async (type) => {
    if (type === 'change') write('a.ts', first);
    else fs.unlinkSync(file('a.ts'));
    const before = artifacts();
    const revision = JsonIndexStateStore.prototype.revision;
    jest.spyOn(JsonIndexStateStore.prototype, 'revision').mockImplementation(function (this: JsonIndexStateStore) {
      if (fs.readdirSync(root).some(name => name.startsWith('.context-engine-index-state.json.') && name.endsWith('.tmp'))) {
        throw new Error('staged publication unavailable');
      }
      return revision.call(this);
    });
    await expect(client.applyWorkspaceChanges([{ type, path: 'a.ts' }])).rejects.toThrow('staged publication unavailable');
    expect(artifacts()).toEqual(before);
  });

  it('does not replace an unreadable index with a single-file snapshot', async () => {
    write('.context-engine-index-state.json', '{"files":');
    const before = artifacts();
    await expect(client.indexFiles(['a.ts'])).rejects.toThrow(/index state/i);
    expect(artifacts()).toEqual(before);
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    expect(Object.keys(store.load().files).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('reports a marker failure when there is no state store', async () => {
    FEATURE_FLAGS.index_state_store = false;
    const marker = file('.context-engine-context-state.json');
    fs.unlinkSync(marker);
    fs.mkdirSync(marker);
    const before = artifacts();
    await expect(client.indexFiles(['a.ts'])).rejects.toThrow();
    expect(artifacts()).toEqual(before);
  });

  it('does not advance a watched revision until its primary marker is published', async () => {
    process.env.CE_WATCHER_POLICY_REFRESH = 'true';
    Object.assign(FEATURE_FLAGS, {
      index_state_store: false, rollout_kill_switch: false, retrieval_sqlite_fts5_v1: false,
      retrieval_chunk_search_v1: false, retrieval_lancedb_v1: false, retrieval_hybrid_v1: false,
    });
    const registration = openWatchedPolicy(client);
    try {
      const scope = watchedScope(client);
      expect(scope).toBeDefined();
      const marker = file('.context-engine-context-state.json');
      fs.unlinkSync(marker);
      fs.mkdirSync(marker);
      write('a.ts', first);
      await expect(client.indexFiles(['a.ts'])).rejects.toThrow();
      expect(watchedScope(client)).toBe(scope);
      fs.rmdirSync(marker);
      expect((await client.indexFiles(['a.ts'])).errors).toEqual([]);
      expect(watchedScope(client)).not.toBe(scope);
    } finally {
      registration?.release();
    }
  });

  (path.sep === '/' ? it : it.skip)('does not collapse a literal POSIX backslash into another file', async () => {
    const literal = 'src\\entry.ts';
    const nested = 'src/entry.ts';
    fs.mkdirSync(file('src'));
    write(literal, first);
    write(nested, second);
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    expect(store.load().files[literal].hash).toBe(hashIndexStateContent(first));
    expect(store.load().files[nested].hash).toBe(hashIndexStateContent(second));
    write(literal, 'export const first = 3;\n');
    expect(client.getIndexStatus().staleCauses).toContain('content_changed');
    await client.applyWorkspaceChanges([{ type: 'change', path: literal }]);
    expect(client.getIndexStatus().isStale).toBe(false);
    fs.unlinkSync(file(literal));
    await client.applyWorkspaceChanges([{ type: 'unlink', path: literal }]);
    expect(store.load().files[literal]).toBeUndefined();
    expect(store.load().files[nested].hash).toBe(hashIndexStateContent(second));
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('contains a failed watcher update and processes the next batch', async () => {
    const server = new ContextEngineMCPServer(root, 'ce-inc-watch-test', { enableWatcher: false });
    try {
      const watcher = server as unknown as { onWatcherBatch(changes: { type: 'change'; path: string }[]): Promise<void> };
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      const active = server.getServiceClient();
      const events = [{ type: 'change' as const, path: 'a.ts' }];
      fs.unlinkSync(file('a.ts'));
      await expect(watcher.onWatcherBatch(events)).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Incremental indexing failed'), expect.any(Error));
      expect(store.load().files['a.ts']).toBeDefined();
      write('a.ts', first);
      await watcher.onWatcherBatch(events);
      expect(store.load().files['a.ts'].hash).toBe(hashIndexStateContent(first));
      expect(active.getIndexStatus().isStale).toBe(false);
    } finally {
      await server.shutdown('test');
    }
  });
});
