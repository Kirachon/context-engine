import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { RootsManager } from '../../src/mcp/roots/rootsManager.js';
import { openWatchedPolicy } from '../../src/internal/discovery/watchedPolicy.js';
import { handleSemanticSearch } from '../../src/mcp/tools/search.js';
import { handleCodebaseRetrieval } from '../../src/mcp/tools/codebaseRetrieval.js';
import { handleGetContext } from '../../src/mcp/tools/context.js';
import { internalContextBundle } from '../../src/internal/handlers/context.js';
import { getInternalCache, setInternalCache } from '../../src/internal/handlers/performance.js';
import { handlerMemoScope } from '../../src/internal/handlers/handlerMemoScope.js';
import { evaluateStartupAutoIndex } from '../../src/mcp/tooling/indexFreshness.js';

describe('local handler memo and verified-source fallback', () => {
  const previousFlags = { ...FEATURE_FLAGS };
  const originalCache = getInternalCache();
  const env = {
    CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1',
    CE_INTERNAL_REQUEST_CACHE: 'true', CE_WATCHER_POLICY_REFRESH: 'false',
  };
  const previousEnv = Object.keys(env).map(key => [key, process.env[key]] as const);
  const tmp = fs.realpathSync(os.tmpdir());
  const query = 'TungstenProbeName';
  const roots: string[] = [];
  let root: string;
  let client: ContextServiceClient;
  const write = (directory: string, name: string, revision: string) => {
    const p = path.join(directory, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'export const ' + query + ' = "' + revision + '";\n');
    return p;
  };
  const makeRoot = () => {
    const next = fs.mkdtempSync(path.join(tmp, 'ce-handler-memo-'));
    roots.push(next);
    return next;
  };
  const build = async (directory: string) => {
    const next = new ContextServiceClient(directory);
    expect((await next.indexWorkspace()).errors).toEqual([]);
    return next;
  };

  beforeEach(async () => {
    Object.assign(process.env, env);
    // The default cache singleton is selected during module initialization.
    // Use one real Map-backed memo across all clients to exercise isolation.
    const memo = new Map<string, unknown>();
    setInternalCache({
      get<T>(key: string) { return memo.get(key) as T | undefined; },
      set<T>(key: string, value: T) { memo.set(key,value); },
    });
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, skip_unchanged_indexing: true, retrieval_request_memo_v2: true,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false, retrieval_lancedb_v1: false,
      retrieval_hybrid_v1: false, retrieval_transformer_embeddings_v1: false,
    });
    root = makeRoot();
    write(root, 'a.ts', 'revision1');
    write(root, 'keep.ts', 'keep_file');
    client = await build(root);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setInternalCache(originalCache);
    Object.assign(FEATURE_FLAGS, previousFlags);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const directory of roots.splice(0)) {
      if (fs.existsSync(directory) && path.dirname(fs.realpathSync(directory)) === tmp &&
          path.basename(directory).startsWith('ce-handler-memo-')) fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('a request arriving after the file has changed inside an in-progress proof starts its own proof', async () => {
    // Same size and file time. The original callers overlap the write; the
    // later caller starts after the write and must never inherit their snapshot.
    const warm = await handleCodebaseRetrieval({query},client);
    expect(JSON.stringify(warm.structuredContent)).toContain('revision1');
    let late!: ReturnType<typeof handleCodebaseRetrieval>;
    const original = client.getIndexStatus.bind(client);
    const scan = jest.spyOn(client, 'getIndexStatus').mockImplementationOnce(() => {
      const before = original();
      const file = path.join(root, 'a.ts'), stamp = fs.statSync(file);
      write(root, 'a.ts', 'revision2'); fs.utimesSync(file, stamp.atime, stamp.mtime);
      late = handleCodebaseRetrieval({query},client);
      return before;
    });
    await Promise.all([handleCodebaseRetrieval({query},client),handleSemanticSearch({query},client)]);
    const actual = JSON.stringify((await late).structuredContent);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(actual).toContain('revision2'); expect(actual).not.toContain('revision1');
  });

  it('shares a live preflight across concurrent tools while preserving their independent output filters', async () => {
    const scan = jest.spyOn(client, 'getIndexStatus');
    const calls = () => Promise.all([
      handleCodebaseRetrieval({ query, include_paths: ['a.ts'] },client),
      handleSemanticSearch({ query, include_paths: ['keep.ts'] },client),
      handleGetContext({ query, exclude_paths: ['a.ts'], include_related:false },client),
    ]);
    const target = path.join(root,'a.ts'), stamp = fs.statSync(target);
    const queue = calls(); write(root,'a.ts','revision2'); fs.utimesSync(target,stamp.atime,stamp.mtime);
    const [ret, sem, ctx] = await queue;
    expect(scan).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(ret.structuredContent)).toContain('revision2');
    expect(JSON.stringify(ret.structuredContent)).not.toContain('revision1');
    expect(JSON.stringify(sem.structuredContent)).toContain('keep_file');
    expect(JSON.stringify(sem.structuredContent)).not.toContain('revision2');
    expect(JSON.stringify(ctx.structuredContent)).not.toContain('revision2');
  });

  it('isolates a cancelled code retrieval from its queued semantic-search peer', async () => {
    const stop = new AbortController(), scan = jest.spyOn(client,'getIndexStatus');
    const both = Promise.allSettled([
      handleCodebaseRetrieval({query},client,stop.signal),
      handleSemanticSearch({query},client),
    ]);
    stop.abort();
    const [aborted,ok] = await both;
    expect(aborted.status).toBe('rejected');
    expect(ok.status).toBe('fulfilled');
    if(ok.status==='fulfilled') expect(JSON.stringify(ok.value.structuredContent)).toContain('revision1');
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('refuses both queued callers when a real roots refresh starts during the shared proof', async () => {
    const manager = new RootsManager(root); manager.configureFromClientCapabilities({});
    client.setRootsManager(manager); expect(client.getIndexStatus().isStale).toBe(false);
    const original = client.getIndexStatus.bind(client);
    const scan = jest.spyOn(client,'getIndexStatus').mockImplementationOnce(() => {
      const snapshot = original();
      manager.configureFromClientCapabilities({roots:{listChanged:true}}); // now pending deny
      return snapshot;
    });
    const both = await Promise.allSettled([handleCodebaseRetrieval({query},client),handleSemanticSearch({query},client)]);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(both.map(r => r.status)).toEqual(['rejected','rejected']);
    expect(JSON.stringify(both)).not.toContain('revision1');
  });

  it('refuses earlier callers when the protected path changes after proof but before delivery', async () => {
    const prev=process.env.CE_PROTECTED_PATHS;
    try {
      const original = client.getIndexStatus.bind(client);
      jest.spyOn(client,'getIndexStatus').mockImplementationOnce(() => {
        const status=original(); process.env.CE_PROTECTED_PATHS=JSON.stringify(['a.ts']); return status;
      });
      const both=await Promise.allSettled([handleCodebaseRetrieval({query},client),handleSemanticSearch({query},client)]);
      expect(both.map(r => r.status)).toEqual(['rejected','rejected']);
      expect(JSON.stringify(both)).not.toContain('revision1');
      const later=await handleCodebaseRetrieval({query},client);
      expect(JSON.stringify(later.structuredContent)).not.toContain('revision1');
    } finally { if (prev===undefined) delete process.env.CE_PROTECTED_PATHS; else process.env.CE_PROTECTED_PATHS=prev; }
  });

  it.each([
    ['semantic', (subject: ContextServiceClient) => handleSemanticSearch({query}, subject)],
    ['retrieval', (subject: ContextServiceClient) => handleCodebaseRetrieval({query}, subject)],
    ['context', (subject: ContextServiceClient) => handleGetContext({query, include_related: false}, subject)],
    ['scoped', (subject: ContextServiceClient) => handleCodebaseRetrieval({query, include_paths: ['a.ts']}, subject)],
  ] as const)('%s returns current ordinary-query snippets after equal-size/mTime edit, deletion, and new ignore rule', async (_kind, tool) => {
    const scan = jest.spyOn(client, 'getIndexStatus');
    const read = async () => { scan.mockClear(); const out=await tool(client); expect(scan).toHaveBeenCalledTimes(1); return JSON.stringify(out.structuredContent); };
    expect(await read()).toContain('revision1');
    expect(await read()).toContain('revision1');
    const target=path.join(root,'a.ts'); const stat=fs.statSync(target);
    write(root,'a.ts','revision2'); fs.utimesSync(target, stat.atime, stat.mtime);
    const edited=await read(); expect(edited).toContain('revision2'); expect(edited).not.toContain('revision1');
    fs.unlinkSync(target); expect(await read()).not.toMatch(/revision[12]/);
    write(root,'a.ts','revision3');
    expect(await read()).toContain('revision3');
    fs.writeFileSync(path.join(root,'.contextignore'),'a.ts\n');
    expect(await read()).not.toContain('revision3');
    const peer = new ContextServiceClient(root);
    expect(JSON.stringify((await tool(peer)).structuredContent)).not.toContain('revision3');
  });

  it('memoizes a verified healthy context only within the same client, not across workspaces', async () => {
    const second=makeRoot(); write(second,'b.ts','workspaceB');
    const peer=await build(second);
    const options={ includeMemories:false, includeRelated:false, minRelevance:0, maxFiles:3 };
    const search=jest.spyOn(client,'getContextForPrompt'); client.getIndexStatus();
    expect(JSON.stringify(await internalContextBundle(query,client,options))).toContain('revision1');
    expect(JSON.stringify(await internalContextBundle(query,client,options))).toContain('revision1');
    expect(search).toHaveBeenCalledTimes(1);
    peer.getIndexStatus(); const other=JSON.stringify(await internalContextBundle(query,peer,options));
    expect(other).toContain('workspaceB'); expect(other).not.toContain('revision1');
  });

  describe('reactive commit invalidation', () => {
    const a = 'aaaaaaaaaaaa1234567890123456789012345678';
    const b = 'bbbbbbbbbbbb1234567890123456789012345678';
    const options = { includeMemories: false, includeRelated: false, minRelevance: 0, maxFiles: 3 };
    const persist = (c: ContextServiceClient) => {
      // Persist only in this test's disposable workspace. Flush explicitly so assertions don't depend on timers.
      jest.spyOn(c as any, 'isPersistentCacheEnabled').mockReturnValue(true);
      jest.spyOn(c as any, 'isPersistentContextCacheEnabled').mockReturnValue(true);
      jest.spyOn(c as any, 'schedulePersistentCacheWrite').mockImplementation(() => {});
      jest.spyOn(c as any, 'schedulePersistentContextCacheWrite').mockImplementation(() => {});
    };
    const flush = (c: ContextServiceClient) => Promise.all([
      c['writePersistentCacheToDisk'](), c['writePersistentContextCacheToDisk'](),
    ]);
    beforeEach(() => {
      jest.replaceProperty(process, 'env', { ...process.env, REACTIVE_COMMIT_CACHE: 'true' });
      client.enableCommitCache(a);
      client.getIndexStatus();
    });

    it('invalidates the active handler memo and scoped/ordinary/question keyword entries, not unrelated commits', async () => {
      const source = jest.spyOn(client, 'getContextForPrompt');
      const warm = () => internalContextBundle(query, client, options);
      await warm(); await warm();
      expect(source).toHaveBeenCalledTimes(1);
      const scope = handlerMemoScope(client);
      const key = client['getKeywordFallbackSearchCacheKey'](query, 2, { includePaths: ['a.ts'] });
      const structured = JSON.stringify([key, 'question-scope']);
      for (const k of [key, structured]) client['setCachedKeywordFallbackSearch'](k, [{path:'a.ts',content:'warm'}]);
      client.invalidateCommitCache(b);
      expect(handlerMemoScope(client)).toBe(scope);
      await warm(); expect(source).toHaveBeenCalledTimes(1);
      expect(client['getCachedKeywordFallbackSearch'](structured)?.[0].content).toBe('warm');
      client.invalidateCommitCache(a.slice(0, 12));
      expect(handlerMemoScope(client)).not.toBe(scope);
      for (const k of [key, structured]) expect(client['getCachedKeywordFallbackSearch'](k)).toBeNull();
      await warm(); expect(source).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])('does not join or republish stale in-flight semantic work (bypass=%s)', async bypassCache => {
      let started!: () => void, release!: () => void;
      const entered = new Promise<void>(done => { started = done; });
      const paused = new Promise<void>(done => { release = done; });
      const result = (content: string) => [{ path: 'a.ts', content }];
      const provider = jest.spyOn(client['retrievalProvider'], 'search')
        .mockImplementationOnce(async () => { started(); await paused; return result('old'); })
        .mockResolvedValue(result('new'));
      const old = client.semanticSearch(query, 1, {bypassCache});
      await entered;
      client.invalidateCommitCache(a);
      const fresh = await client.semanticSearch(query, 1, {bypassCache});
      expect(fresh[0].content).toBe('new');
      release();
      expect((await old)[0].content).toBe('old'); // the original caller keeps its own result
      expect((await client.semanticSearch(query, 1))[0].content).toBe('new');
      expect(provider).toHaveBeenCalledTimes(bypassCache ? 3 : 2);
    });

    it('does not publish a late keyword scan after explicit invalidation', async () => {
      let started!: () => void, release!: () => void;
      const entered = new Promise<void>(done => { started = done; });
      const paused = new Promise<void>(done => { release = done; });
      const scan = jest.spyOn(client as any, 'getCachedFallbackFiles')
        .mockImplementationOnce(async () => { started(); await paused; return ['a.ts']; })
        .mockResolvedValue(['keep.ts']);
      const old = client['keywordFallbackSearch'](query, 1);
      await entered;
      client.invalidateCommitCache(a);
      const fresh = await client['keywordFallbackSearch'](query, 1);
      expect(fresh[0]?.path).toBe('keep.ts');
      release();
      expect((await old)[0]?.path).toBe('a.ts');
      expect((await client['keywordFallbackSearch'](query, 1))[0]?.path).toBe('keep.ts');
      expect(scan).toHaveBeenCalledTimes(2);
    });

    it('does not republish a context bundle that was already building when the active commit was evicted', async () => {
      persist(client);
      let started!: () => void, release!: () => void;
      const entered = new Promise<void>(done => { started = done; });
      const paused = new Promise<void>(done => { release = done; });
      const originalSearch = client.semanticSearch.bind(client);
      jest.spyOn(client, 'semanticSearch').mockImplementationOnce(async (...args) => {
        started(); await paused;
        return originalSearch(...args);
      });
      const writes = jest.spyOn(client as any, 'setPersistentContextBundle');
      const old = client.getContextForPrompt(query, options);
      await entered;
      client.invalidateCommitCache(a);
      await client.getContextForPrompt(query, options);
      expect(writes).toHaveBeenCalledTimes(1);
      release(); await old;
      expect(writes).toHaveBeenCalledTimes(1);
    });

    it('selectively removes search and context disk entries on a cold client while preserving other commit and nonreactive entries', async () => {
      persist(client);
      // The query itself contains the first commit prefix; it is not a namespace.
      const q = query + ' ' + a.slice(0, 12);
      const warm = async () => {
        await client.semanticSearch(q, 2);
        await client.getContextForPrompt(q, options);
      };
      client.disableCommitCache(); await warm();
      const plainSearch = [...client['persistentSearchCache'].keys()];
      const plainContext = [...client['persistentContextCache'].keys()];
      expect(plainSearch.length).toBeGreaterThan(0); expect(plainContext.length).toBeGreaterThan(0);
      client.enableCommitCache(b); await warm();
      const keepSearch = [...client['persistentSearchCache'].keys()];
      const keepContext = [...client['persistentContextCache'].keys()];
      expect(keepSearch.length).toBeGreaterThan(plainSearch.length);
      expect(keepContext.length).toBeGreaterThan(plainContext.length);
      client.enableCommitCache(a); await warm();
      expect(client['persistentSearchCache'].size).toBeGreaterThan(keepSearch.length);
      expect(client['persistentContextCache'].size).toBeGreaterThan(keepContext.length);
      await flush(client);
      const cold = new ContextServiceClient(root); persist(cold);
      expect(cold['persistentCacheLoaded']).toBe(false);
      cold.invalidateCommitCache(a);
      expect([...cold['persistentSearchCache'].keys()]).toEqual(keepSearch);
      expect([...cold['persistentContextCache'].keys()]).toEqual(keepContext);
      await flush(cold);
      const reader = new ContextServiceClient(root); persist(reader);
      reader['loadPersistentCacheIfNeeded'](); reader['loadPersistentContextCacheIfNeeded']();
      expect([...reader['persistentSearchCache'].keys()]).toEqual(keepSearch);
      expect([...reader['persistentContextCache'].keys()]).toEqual(keepContext);
    });
  });

  it('rechecks access before returning a warm handler-memo hit', async () => {
    const memo = new Map<string,unknown>();
    let tighten = false;
    setInternalCache({
      get<T>(key:string) {
        if (tighten) { tighten=false; fs.writeFileSync(path.join(root,'.contextignore'),'a.ts\n'); }
        return memo.get(key) as T|undefined;
      },
      set<T>(key:string,value:T) { memo.set(key,value); },
    });
    expect(JSON.stringify((await handleCodebaseRetrieval({query},client)).structuredContent)).toContain('revision1');
    tighten=true;
    expect(JSON.stringify((await handleCodebaseRetrieval({query},client)).structuredContent)).not.toContain('revision1');
  });

  it('never reuses a handler memo through roots ABA or explicit invalidation', async () => {
    fs.mkdirSync(path.join(root,'left')); fs.mkdirSync(path.join(root,'right'));
    const manager=new RootsManager(root);
    client.setRootsManager(manager); client.getIndexStatus();
    const warm=handlerMemoScope(client); expect(warm).not.toBeNull();
    manager.configureFromClientCapabilities({roots:{listChanged:true}});
    expect(manager.updateRoots([{uri:pathToFileURL(path.join(root,'left')).href}]).accepted).toBe(true);
    expect(handlerMemoScope(client)).toBeNull();
    expect(manager.updateRoots([{uri:pathToFileURL(path.join(root,'right')).href}]).accepted).toBe(true);
    expect(handlerMemoScope(client)).toBeNull();
    manager.configureFromClientCapabilities(undefined); client.getIndexStatus(); expect(handlerMemoScope(client)).not.toBe(warm);
    const current=handlerMemoScope(client); client.clearCache(); expect(handlerMemoScope(client)).not.toBe(current);
  });

  it('fails closed on pending roots without replacing a good watched index', async () => {
    process.env.CE_WATCHER_POLICY_REFRESH = 'true';
    const manager=new RootsManager(root); client.setRootsManager(manager);
    const watcher=openWatchedPolicy(client);
    expect(watcher).toBeDefined();
    try {
      const stateFile=path.join(root,'.context-engine-index-state.json');
      const prior=fs.readFileSync(stateFile,'utf8');
      manager.configureFromClientCapabilities({roots:{listChanged:true}});
      expect(manager.isRefreshPending()).toBe(true);
      const attempted=await client.indexWorkspace({force:true});
      expect(attempted.errors).toEqual([expect.stringMatching(/roots refresh is pending/i)]);
      expect(fs.readFileSync(stateFile,'utf8')).toBe(prior);
      expect(await client.semanticSearch(query)).toEqual([]);
      await expect(internalContextBundle(query,client,{includeMemories:false})).rejects.toThrow(/access is unavailable/i);
      expect(manager.updateRoots([{uri:pathToFileURL(root).href}]).accepted).toBe(true);
      expect((await client.indexWorkspace({force:true})).errors).toEqual([]);
    } finally { watcher?.release(); }
  });

  it('reports marker-only status honestly and retrieves live after restart without opting into heavier indexing', async () => {
    Object.assign(FEATURE_FLAGS,{index_state_store:false,skip_unchanged_indexing:false,retrieval_request_memo_v2:false});
    const markerRoot=makeRoot(); const target=write(markerRoot,'a.ts','revision1');
    const markerClient=await build(markerRoot);
    expect(markerClient.getIndexStatus()).toMatchObject({ fileCount:1, fileCountKnown:true, isStale:true, freshnessCheckIncomplete:true, freshnessCheckUnavailable:'index_state_store_disabled' });
    const first=JSON.stringify((await handleSemanticSearch({query},markerClient)).structuredContent); expect(first).toContain('revision1');
    const stat=fs.statSync(target); write(markerRoot,'a.ts','revision2'); fs.utimesSync(target,stat.atime,stat.mtime);
    expect(JSON.stringify((await handleSemanticSearch({query},markerClient)).structuredContent)).toContain('revision2');
    const cold=new ContextServiceClient(markerRoot); const status=cold.getIndexStatus();
    expect(status).toMatchObject({ fileCount:1, fileCountKnown:true, isStale:true, currentGenerationFingerprint:null });
    expect(evaluateStartupAutoIndex(status).shouldAutoIndex).toBe(false);
    fs.writeFileSync(path.join(markerRoot,'.context-engine-context-state.json'),'{}');
    expect(new ContextServiceClient(markerRoot).getIndexStatus()).toMatchObject({ fileCount:0, fileCountKnown:false, isStale:true });
  });
});
