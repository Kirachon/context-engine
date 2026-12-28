import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { promises as fs, symlinkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ContextServiceClient as Client } from '../../src/mcp/serviceClient.js';
import type { FileWatcher as Watcher } from '../../src/watcher/FileWatcher.js';

// Load the real request memo and offline provider in this isolated test module.
const env = {
  CONTEXT_ENGINE_OFFLINE_ONLY: '1',
  CE_RETRIEVAL_PROVIDER: 'local_native',
  CE_INTERNAL_REQUEST_CACHE: 'true',
  CE_WATCHER_POLICY_REFRESH: 'true',
  CE_WATCHER_DISCOVERY_MANIFEST_DISABLED: 'false',
  CE_PERSIST_SEARCH_CACHE: 'false',
  CE_PERSIST_CONTEXT_CACHE: 'false',
  CE_PERF_PROFILE: 'default',
  CE_RETRIEVAL_HYBRID_V1: 'false',
  CE_RETRIEVAL_SQLITE_FTS5_V1: 'false',
  CE_RETRIEVAL_CHUNK_SEARCH_V1: 'false',
  CE_RETRIEVAL_LANCEDB_V1: 'false',
  CE_RETRIEVAL_TRANSFORMER_EMBEDDINGS_V1: 'false',
};
const prior = Object.keys(env).map(key => [key, process.env[key]] as const);
Object.assign(process.env, env);
const { FEATURE_FLAGS } = await import('../../src/config/features.js');
const { ContextEngineMCPServer } = await import('../../src/mcp/server.js');
const { ContextServiceClient } = await import('../../src/mcp/serviceClient.js');
const { RootsManager } = await import('../../src/mcp/roots/rootsManager.js');
const { JsonIndexStateStore } = await import('../../src/mcp/indexStateStore.js');
const { handleCodebaseRetrieval } = await import('../../src/mcp/tools/codebaseRetrieval.js');
const { handleSemanticSearch } = await import('../../src/mcp/tools/search.js');
const { FileWatcher } = await import('../../src/watcher/FileWatcher.js');
const { internalContextBundle } = await import('../../src/internal/handlers/context.js');
const originalStore = FEATURE_FLAGS.index_state_store;

const query = 'watchProbeMarker';
const all = ['other/b.ts', 'src/a.ts', 'src/keep.ts'];
const keep = ['src/keep.ts'];
const source = 'export const ' + query + ' = 1;\n';
const sorted = (paths: string[]) => paths.map(p => p.replaceAll('\\', '/')).sort();

async function mcp(client: Client, scope = false) {
  const response = await handleCodebaseRetrieval({
    query, top_k: 10,
    ...(scope ? { include_paths: ['src/**'], exclude_paths: ['src/a.ts'] } : {}),
  }, client);
  expect(response.isError).not.toBe(true);
  return sorted(response.structuredContent!.results.map(row => row.file));
}

async function bypass(client: Client) {
  const response = await handleSemanticSearch({ query, top_k: 10, profile: 'fast', bypass_cache: true }, client);
  expect(response.isError).not.toBe(true);
  return sorted(response.structuredContent!.file_groups.map(group => group.path));
}

describe('watcher: changing only root ignore rules', () => {
  let root: string;
  let server: InstanceType<typeof ContextEngineMCPServer>;
  let watcher: Watcher;
  let active: Client;

  beforeEach(() => {
    FEATURE_FLAGS.index_state_store = true;
    root = mkdtempSync(join(tmpdir(), 'ce-policy-'));
    for (const dir of ['src', 'other', 'dist', '.hidden']) mkdirSync(join(root, dir));
    for (const file of [...all, 'dist/never.ts', '.hidden/never.ts']) writeFileSync(join(root, file), source);
    // Stub only OS event delivery; exercise the actual server filter and batch hook.
    jest.spyOn(FileWatcher.prototype, 'start').mockImplementation(() => {});
    server = new ContextEngineMCPServer(root, 'watcher-test', { enableWatcher: false });
    active = server.getServiceClient();
  });
  afterEach(async () => {
    try { await server.shutdown('test'); } finally {
      jest.restoreAllMocks();
      FEATURE_FLAGS.index_state_store = originalStore;
      rmSync(root, { recursive: true, force: true });
    }
  });
  afterAll(() => {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function start() {
    const owner = server as unknown as {
      initWatcher(workspace: string): Promise<void>;
      fileWatcher: Watcher;
    };
    await owner.initWatcher(root);
    watcher = owner.fileWatcher;
    expect(FileWatcher.prototype.start).toHaveBeenCalledTimes(1);
    await active.indexWorkspace();
  }
  async function emit(event: 'add' | 'change' | 'unlink', control: string) {
    watcher.handleEvent(event, join(root, control));
    // Drains injected events and cancels the debounce timer. No Chokidar handle exists.
    await watcher.stop();
  }
  const indexed = () => sorted(Object.keys(new JsonIndexStateStore(root).load().files).filter(file => file.endsWith('.ts')));

  it.each([
    { control: '.gitignore', persisted: true, srcOnly: false },
    { control: '.gitignore', persisted: false, srcOnly: false },
    { control: '.contextignore', persisted: true, srcOnly: true },
    { control: '.augment-ignore', persisted: true, srcOnly: false },
  ])('reconciles $control on add, negation and unlink (store=$persisted, srcOnly=$srcOnly)', async ({control, persisted, srcOnly}) => {
    FEATURE_FLAGS.index_state_store = persisted;
    const scoped = (client: Client) => {
      if (srcOnly) {
        const manager = new RootsManager(root);
        manager.configureFromClientCapabilities({ roots: { listChanged: true } });
        manager.updateRoots([{ uri: pathToFileURL(join(root, 'src')).href }]);
        client.setRootsManager(manager);
      }
      return client;
    };
    scoped(active);
    await start();
    const peer = scoped(new ContextServiceClient(root));
    const visible = srcOnly ? all.slice(1) : all;
    const read = async () => {
      const fresh = scoped(new ContextServiceClient(root));
      return {
        active: await mcp(active), peer: await mcp(peer), fresh: await mcp(fresh),
        restricted: await mcp(active, true), bypass: await bypass(active),
        peerBypass: await bypass(peer), freshBypass: await bypass(fresh),
        ...(persisted ? { indexed: indexed() } : {}),
      };
    };
    const expected = (files: string[]) => ({
      active: files, peer: files, fresh: files, restricted: files.filter(file => keep.includes(file)),
      bypass: files, peerBypass: files, freshBypass: files, ...(persisted ? { indexed: files } : {}),
    });
    const initial = await read();
    expect(initial).toEqual(expected(visible));
    expect(await read()).toEqual(initial);
    writeFileSync(join(root, control), '*.ts\n');
    await emit('add', control);
    const empty = await read();
    writeFileSync(join(root, control), '*.ts\n!src/keep.ts\n!dist/never.ts\n!.hidden/never.ts\n');
    await emit('change', control);
    const negated = await read();
    rmSync(join(root, control));
    await emit('unlink', control);
    expect({ empty, negated, restored: await read() }).toEqual({
      empty: expected([]), negated: expected(keep), restored: expected(visible),
    });
  });

  it('never widens the last accepted scope on an unreadable rule and accepts a later valid empty result', async () => {
    const control = join(root, '.gitignore');
    writeFileSync(control, 'other/\n');
    await start();
    const before = indexed();
    expect(before).toEqual(all.slice(1));
    expect(await mcp(active)).toEqual(before);
    // A directory is not a readable rule file, even on hosts where chmod is ineffective.
    rmSync(control);
    mkdirSync(control);
    await emit('change', '.gitignore');
    expect(indexed()).toEqual(before);
    expect(await mcp(active)).toEqual([]);
    expect(await bypass(new ContextServiceClient(root))).toEqual([]);
    rmSync(control, { recursive: true });
    writeFileSync(control, '*.ts\n');
    await emit('change', '.gitignore');
    expect(indexed()).toEqual([]);
    expect(await mcp(active)).toEqual([]);
  });

  it('keeps the prior membership on a failed scan and retries the same policy on the next event', async () => {
    await start();
    expect(indexed()).toEqual(all);
    expect(await mcp(active)).toEqual(all);
    writeFileSync(join(root, '.contextignore'), 'other/\n');
    const denied = Object.assign(new Error('synthetic unreadable directory'), { code: 'EACCES' });
    const scan = jest.spyOn(fs, 'readdir').mockRejectedValue(denied);
    try {
      await emit('add', '.contextignore');
      expect(scan).toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
    expect(indexed()).toEqual(all);
    // A known tighter policy must not disclose the previous source set
    // while reconciliation is pending. The persisted index survives.
    expect(await mcp(active)).toEqual([]);
    expect(await bypass(new ContextServiceClient(root))).toEqual([]);
    await emit('change', '.contextignore');
    expect(indexed()).toEqual(all.slice(1));
    expect(await mcp(active)).toEqual(all.slice(1));
  });

  it('leaves a server with no watcher usable for ordinary explicit indexing', async () => {
    await active.indexWorkspace();
    expect(await mcp(active)).toEqual(all);
    expect(FileWatcher.prototype.start).not.toHaveBeenCalled();
  });
  it('does not memoize an intermediate root after an in-flight A → B → A change', async () => {
    await start();
    const manager = active.getRootsManager()!;
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });
    const restrict = (dir: string) => {
      expect(manager.updateRoots([{ uri: pathToFileURL(join(root, dir)).href }]).accepted).toBe(true);
    };
    restrict('src');
    const original = active.getContextForPrompt.bind(active);
    // Switch roots between the handler's cache lookup and publication, not the answers.
    const calls = jest.spyOn(active, 'getContextForPrompt').mockImplementationOnce(async (...args) => {
      restrict('other');
      try { return await original(...args); } finally { restrict('src'); }
    });
    const read = () => internalContextBundle(query, active, {
      includeMemories: false, includeSummaries: false, includeRelated: false, minRelevance: 0, maxFiles: 10,
    });
    await expect(read()).rejects.toThrow(/access changed|policy changed/i);
    expect(sorted((await read()).files.map(file => file.path))).toEqual(['src/a.ts', 'src/keep.ts']);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('skips a direct watched leaf symlink but indexes an ordinary sibling in the same batch', async () => {
    await start();
    try {
      symlinkSync(join(root, 'dist/never.ts'), join(root, 'shadow.ts'), 'file');
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    writeFileSync(join(root, 'fresh.ts'), source);
    const { indexed, skipped } = await active.indexFiles(['shadow.ts', 'fresh.ts']);
    const files = Object.keys(new JsonIndexStateStore(root).load().files);
    expect({ indexed, skipped, fresh: files.includes('fresh.ts'), link: files.includes('shadow.ts') })
      .toEqual({ indexed: 1, skipped: 1, fresh: true, link: false });
  });

  it('drains an in-flight rule refresh before shutdown retires its scope', async () => {
    await start();
    const control = join(root, '.contextignore');
    writeFileSync(control, '*.ts\n!src/keep.ts\n');
    const read = fs.readdir.bind(fs);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    jest.spyOn(fs, 'readdir').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return read(...args);
    });
    watcher.handleEvent('add', control);
    const order: string[] = [];
    const flush = watcher.stop().then(() => { order.push('flush'); });
    try {
      // Fail immediately if the control was dropped instead of starting a scan.
      await Promise.race([started, flush]);
      expect(order).toEqual([]);
      const closing = server.shutdown('during-refresh').then(() => { order.push('closed'); });
      release();
      await Promise.all([flush, closing]);
      expect({ order, files: indexed() }).toEqual({ order: ['flush', 'closed'], files: keep });
    } finally {
      release();
      await flush;
    }
  });
});
