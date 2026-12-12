import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { InternalLRUCache } from '../../../src/internal/cache/InternalLRUCache.js';
import { internalContextBundle } from '../../../src/internal/handlers/context.js';
import { getInternalCache, setInternalCache } from '../../../src/internal/handlers/performance.js';
import { internalRetrieveCode } from '../../../src/internal/handlers/retrieval.js';
import { RootsManager } from '../../../src/mcp/roots/rootsManager.js';
import { ContextServiceClient } from '../../../src/mcp/serviceClient.js';

// Use real cache lifecycle and roots, with deterministic providers so lower
// caches cannot accidentally make an internal memo test pass.
function fixture(workspace = process.cwd()) {
  const client = new ContextServiceClient(workspace);
  const load = jest.fn<() => Promise<string>>();
  jest.spyOn(client, 'getContextForPrompt').mockImplementation(async query => ({
    query, summary: await load(), files: [], hints: [],
    metadata: { totalFiles: 0, totalSnippets: 0, totalTokens: 0, tokenBudget: 10, truncated: false, searchTimeMs: 0 },
  }));
  jest.spyOn(client, 'semanticSearch').mockImplementation(async () => [
    { path: 'example.ts', content: await load(), relevanceScore: 1 },
  ]);
  return { client, load };
}

const previousCache = getInternalCache();
const query = 'memo probe';

describe.each(['context', 'retrieval'])('%s handler memo isolation', (handler) => {
  async function read(client: ContextServiceClient, bypassCache = false) {
    if (handler === 'context') {
      return (await internalContextBundle(query, client, { bypassCache })).summary;
    }
    const result = await internalRetrieveCode(query, client, {
      bypassCache, enableExpansion: false, enableLexical: false, enableDense: false, enableRerank: false,
    });
    return result.results[0]?.content;
  }

  beforeEach(() => {
    setInternalCache(new InternalLRUCache({ maxEntries: 20, defaultTtlMs: 0 }));
  });

  afterEach(() => {
    setInternalCache(previousCache);
    jest.restoreAllMocks();
  });

  it('isolates different workspaces and clients sharing a workspace; clearing one preserves its peer', async () => {
    const a = fixture();
    const b = fixture(path.resolve('src'));
    const peer = fixture();
    a.load.mockResolvedValueOnce('first').mockResolvedValue('updated');
    b.load.mockResolvedValue('other');
    peer.load.mockResolvedValue('peer');
    expect(await read(a.client)).toBe('first');
    expect(await read(b.client)).toBe('other');
    expect(await read(peer.client)).toBe('peer');
    expect(await read(a.client)).toBe('first');
    a.client.clearCache();
    expect(await read(a.client)).toBe('updated');
    expect(await read(peer.client)).toBe('peer');
    expect(peer.load).toHaveBeenCalledTimes(1);
  });

  it('tracks live roots on the same manager, including unrestricted versus deny-all', async () => {
    const { client, load } = fixture();
    const manager = new RootsManager(process.cwd());
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });
    client.setRootsManager(manager);
    load.mockResolvedValueOnce('unrestricted').mockResolvedValueOnce('none')
      .mockResolvedValueOnce('src').mockResolvedValueOnce('tests').mockResolvedValue('detached');
    expect(await read(client)).toBe('unrestricted');
    manager.updateRoots([]);
    expect(await read(client)).toBe('none');
    for (const folder of ['src', 'tests']) {
      manager.updateRoots([{ uri: pathToFileURL(path.resolve(folder)).href }]);
      expect(manager.getAllowedRootsForPolicy()).toHaveLength(1);
      expect(await read(client)).toBe(folder);
      expect(await read(client)).toBe(folder);
    }
    client.setRootsManager(null);
    expect(await read(client)).toBe('detached');
  });

  it.each(['clear', 'roots'])('does not publish a late result after %s', async change => {
    const { client, load } = fixture();
    const manager = new RootsManager(process.cwd());
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });
    client.setRootsManager(manager);
    const writes = jest.spyOn(getInternalCache(), 'set');
    let release!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { release = resolve; });
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    load.mockImplementationOnce(() => { started(); return delayed; }).mockResolvedValue('fresh');
    const old = read(client);
    await pending;
    if (change === 'clear') client.clearCache();
    else manager.updateRoots([]);
    expect(await read(client)).toBe('fresh');
    release('old');
    expect(await old).toBe('old');
    expect(await read(client)).toBe('fresh');
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('bypasses both the read and write without evicting a normal hit', async () => {
    const { client, load } = fixture();
    load.mockResolvedValueOnce('warm').mockResolvedValue('bypassed');
    expect(await read(client)).toBe('warm');
    const get = jest.spyOn(getInternalCache(), 'get');
    const set = jest.spyOn(getInternalCache(), 'set');
    expect(await read(client, true)).toBe('bypassed');
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(await read(client)).toBe('warm');
  });

  it('retires a memo filled while a watcher delete was refreshing the index', async () => {
    const { client, load } = fixture();
    client['getIndexStateStore'] = () => null;
    client['isLexicalSqliteSearchEnabled'] = () => true;
    let during: string | undefined;
    client['getLexicalSqliteSearchEngine'] = () => ({
      search: async () => [],
      applyWorkspaceChanges: async () => {
        during = await read(client);
      },
    });
    load.mockResolvedValueOnce('before').mockResolvedValueOnce('during').mockResolvedValue('after');
    expect(await read(client)).toBe('before');
    await client.applyWorkspaceChanges([{ type: 'unlink', path: 'sample.ts' }]);
    expect(during).toBe('during');
    expect(await read(client)).toBe('after');
  });

  it('drops a warm memo whenever an incompatible chunk index is discarded', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-memo-discard-'));
    try {
      const { client, load } = fixture(workspace);
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      load.mockResolvedValueOnce('old').mockResolvedValueOnce('new').mockResolvedValue('latest');
      expect(await read(client)).toBe('old');
      for (const expected of ['new', 'latest']) {
        client['handleIncompatibleChunkIndex']({
          reason: 'chunking_config', chunkIndexPath: path.join(workspace, '.context-engine-chunk-index.json'),
        });
        expect(await read(client)).toBe(expected);
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('does not reuse results across active commit changes or invalidation', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, REACTIVE_COMMIT_CACHE: 'true' });
    const { client, load } = fixture();
    load.mockResolvedValueOnce('a').mockResolvedValueOnce('b').mockResolvedValueOnce('new b').mockResolvedValue('off');
    client.enableCommitCache('aaaaaaaaaaaa');
    expect(await read(client)).toBe('a');
    client.enableCommitCache('bbbbbbbbbbbb');
    expect(await read(client)).toBe('b');
    client.invalidateCommitCache('bbbbbbbbbbbb');
    expect(await read(client)).toBe('new b');
    client.disableCommitCache();
    expect(await read(client)).toBe('off');
  });
});
