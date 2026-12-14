import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleCodebaseRetrieval } from '../../src/mcp/tools/codebaseRetrieval.js';
import { handleGetContext } from '../../src/mcp/tools/context.js';
import { handleSemanticSearch } from '../../src/mcp/tools/search.js';

describe('observed local corpus changes and result caches', () => {
  const previous = { ...FEATURE_FLAGS };
  const env = { CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1', CE_INTERNAL_REQUEST_CACHE: 'false' };
  const prior = Object.keys(env).map(key => [key, process.env[key]] as const);
  const tmp = fs.realpathSync(os.tmpdir());
  const query = 'TungstenProbeName';
  const context = { maxFiles: 3, includeRelated: false, includeMemories: false };
  let root: string;
  let source: string;
  let client: ContextServiceClient;
  function write(version: number) {
    fs.writeFileSync(source, `export const ${query} = "version${version}";\n`);
  }

  // Jest normally disables persistence. Use real artifacts but flush directly,
  // rather than depending on a debounce timer or modifying the worker ID.
  const enableDisk = (subject: ContextServiceClient) => {
    const cache = subject as any;
    jest.spyOn(cache, 'isPersistentCacheEnabled').mockReturnValue(true);
    jest.spyOn(cache, 'isPersistentContextCacheEnabled').mockReturnValue(true);
    jest.spyOn(cache, 'schedulePersistentCacheWrite').mockImplementation(() => {});
    jest.spyOn(cache, 'schedulePersistentContextCacheWrite').mockImplementation(() => {});
    return cache;
  };

  beforeEach(async () => {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, retrieval_request_memo_v2: false,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false, retrieval_lancedb_v1: false,
    });
    root = fs.mkdtempSync(path.join(tmp, 'ce-result-freshness-'));
    source = path.join(root, 'a.ts');
    write(1);
    fs.writeFileSync(path.join(root, 'keep.ts'), 'export const keep = 42;\n');
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, previous);
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root && path.dirname(fs.realpathSync(root)) === tmp && path.basename(root).startsWith('ce-result-freshness-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['semantic_search', () => handleSemanticSearch({ query }, client)],
    ['codebase_retrieval v1', () => handleCodebaseRetrieval({ query }, client)],
    ['codebase_retrieval v2', () => handleCodebaseRetrieval({ query, response_version: 'v2', compact: true }, client)],
    ['get_context_for_prompt', () => handleGetContext({ query }, client)],
  ] as const)('%s refreshes before the first repeated request, without an extra status scan', async (_, tool) => {
    enableDisk(client);
    const scan = jest.spyOn(client, 'getIndexStatus');
    const walk = jest.spyOn(client as any, 'discoverWorkspaceFilesSync');
    const read = async () => {
      scan.mockClear();
      walk.mockClear();
      const result = await tool();
      expect(scan).toHaveBeenCalledTimes(1);
      expect(walk).toHaveBeenCalledTimes(1);
      return JSON.stringify(result.structuredContent);
    };
    expect(await read()).toContain('version1');
    expect(await read()).toContain('version1'); // warm hit
    const original = fs.statSync(source);
    write(2);
    fs.utimesSync(source, original.atime, original.mtime);
    expect(await read()).toContain('version2');
    fs.unlinkSync(source);
    expect(await read()).not.toMatch(/version[12]/);
    write(3);
    expect(await read()).toContain('version3');
  });

  it('invalidates semantic memory after a peer publishes, even when the index is healthy', async () => {
    const search = () => client.semanticSearch(query, 3);
    expect(JSON.stringify(await search())).toContain('version1');
    const before = client.getCacheStats().hits;
    await search();
    expect(client.getCacheStats().hits).toBeGreaterThan(before);
    write(2);
    const peer = new ContextServiceClient(root);
    expect((await peer.indexFiles(['a.ts'])).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    expect(JSON.stringify(await search())).toContain('version2');
  });

  it('does not restore prior search or context answers from disk after an edit or deletion', async () => {
    const read = async (subject: ContextServiceClient) => [
      JSON.stringify(await subject.semanticSearch(query, 3)),
      JSON.stringify(await subject.getContextForPrompt(query, context)),
    ];
    const cache = enableDisk(client);
    for (const value of await read(client)) expect(value).toContain('version1');
    await cache.writePersistentCacheToDisk();
    await cache.writePersistentContextCacheToDisk();
    const fresh = new ContextServiceClient(root);
    enableDisk(fresh);
    expect(fresh.getIndexStatus().isStale).toBe(false);
    const provider = jest.spyOn((fresh as any).retrievalProvider, 'search');
    for (const value of await read(fresh)) expect(value).toContain('version1');
    expect(provider).not.toHaveBeenCalled();
    write(2);
    const edited = new ContextServiceClient(root);
    enableDisk(edited);
    expect(edited.getIndexStatus().staleCauses).toContain('content_changed');
    for (const value of await read(edited)) expect(value).toContain('version2');
    fs.unlinkSync(source);
    const deleted = new ContextServiceClient(root);
    enableDisk(deleted);
    expect(deleted.getIndexStatus().staleCauses).toContain('files_deleted');
    for (const value of await read(deleted)) expect(value).not.toMatch(/version[12]/);
  });

  it.each(['same', 'peer', 'incomplete'])('does not reuse a late file read on a %s client scan', async reader => {
    const current = reader === 'same' ? client : new ContextServiceClient(root);
    expect(current.getIndexStatus().isStale).toBe(false);
    if (reader === 'incomplete') {
      for (const subject of [client, current]) {
        jest.spyOn(subject as any, 'discoverWorkspaceFilesSync').mockImplementation(() => { throw new Error('read failed'); });
        expect(subject.getIndexStatus().currentGenerationFingerprint).toBeNull();
      }
    }
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const get = client.getFile.bind(client);
    let block = true;
    jest.spyOn(client, 'getFile').mockImplementation(async file => {
      const text = await get(file);
      if (file === 'a.ts' && block) {
        block = false;
        entered();
        await hold;
      }
      return text;
    });
    const first = client.semanticSearch(query, 3);
    await started;
    try {
      write(2);
      expect(current.getIndexStatus().isStale).toBe(true);
      expect(JSON.stringify(await current.semanticSearch(query, 3))).toContain('version2');
    } finally {
      release();
      await first;
    }
    // A different query also exercises the lower, shared file-content cache.
    expect(current.getIndexStatus().isStale).toBe(true);
    expect(JSON.stringify(await current.localKeywordSearch(query + ' export'))).toContain('version2');
    expect(JSON.stringify(await current.semanticSearch(query, 3))).toContain('version2');
  });

  it('does not let a late shared file list hide an addition observed by a peer', async () => {
    const peer = new ContextServiceClient(root);
    expect(peer.getIndexStatus().isStale).toBe(false);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    jest.spyOn(client as any, 'discoverWorkspaceFiles').mockImplementationOnce(async () => {
      entered();
      await hold;
      return ['a.ts', 'keep.ts'];
    });
    const old = client.localKeywordSearch(query);
    await started;
    try {
      fs.writeFileSync(path.join(root, 'new.ts'), 'export const BoronVacancy = 3;\n');
      expect(peer.getIndexStatus().staleCauses).toContain('files_added');
    } finally {
      release();
      await old;
    }
    expect((await peer.localKeywordSearch('BoronVacancy')).map(hit => hit.path)).toContain('new.ts');
  });

  it('does not reuse an unverified result during consecutive incomplete status scans', async () => {
    const search = async () => JSON.stringify(await client.semanticSearch(query));
    expect(await search()).toContain('version1');
    jest.spyOn(client as any, 'discoverWorkspaceFilesSync').mockImplementation(() => { throw new Error('scan failed'); });
    for (const version of [2, 3]) {
      write(version);
      expect(client.getIndexStatus().currentGenerationFingerprint).toBeNull();
      expect(await search()).toContain(`version${version}`);
    }
  });
});
