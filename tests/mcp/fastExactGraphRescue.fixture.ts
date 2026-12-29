import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleSemanticSearch } from '../../src/mcp/tools/search.js';
import { handleGetContext } from '../../src/mcp/tools/context.js';

describe('optional uncached exact graph rescue', () => {
  const flags = { ...FEATURE_FLAGS };
  const env = {
    CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1',
    CE_INTERNAL_REQUEST_CACHE: 'false', CE_WATCHER_POLICY_REFRESH: 'false',
    CE_EXACT_PATH_HINT_RESCUE: 'false', CE_PERF_PROFILE: 'fast', CE_FAST_EXACT_GRAPH_RESCUE: 'false', CE_FAST_EXACT_GRAPH_ASYNC_ONLY: 'false',
  };
  const original = Object.keys(env).map(key => [key, process.env[key]] as const);
  const symbol = 'InvoiceLedgerReconciler';
  let root: string;
  let client: ContextServiceClient;
  const target = 'src/zzz.ts';
  const source = `export class ${symbol} {\n  amount = 42;\n}\n`;
  beforeAll(async () => {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, retrieval_request_memo_v2: false, rollout_kill_switch: false,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false,
      retrieval_lancedb_v1: false, retrieval_hybrid_v1: false, retrieval_tree_sitter_v1: true,
    });
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ce-exact-rescue-'));
    fs.mkdirSync(path.join(root, 'src'));
    for (let i = 0; i < 155; i++) {
      fs.writeFileSync(path.join(root, 'src', `a${String(i).padStart(3, '0')}.ts`), `export function helper${i}() { return ${i}; }\n`);
    }
    fs.writeFileSync(path.join(root, target), source);
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });
  afterAll(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, flags);
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (root && path.basename(root).startsWith('ce-exact-rescue-')) fs.rmSync(root, { recursive: true, force: true });
  });

  it('recovers a declaration beyond the 150-file scan, without hydrating or caching', async () => {
    const options = { bypassCache: true };
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'false';
    expect(await client.localKeywordSearch(symbol, 5, options)).toEqual([]);
    const access = (client as any).graphAccess;
    const store = await access.getStore();
    expect(store.getSnapshot().graph_status).toBe('ready');
    const needlessSidecar = jest.fn(() => null);
    expect(access.peekUniqueExactDefinition('MissingRareName', needlessSidecar)).toBeNull();
    expect(needlessSidecar).not.toHaveBeenCalled();
    const fullGraph = jest.spyOn(store, 'getGraph');
    const hydrate = jest.spyOn(access, 'getStore');
    const reads = jest.spyOn(client as any, 'getFile');
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'true';
    const results = await client.localKeywordSearch(symbol, 5, options);
    expect(results[0]).toMatchObject({ path: target, content: source.trim(), relevanceScore: 1 });
    expect(fullGraph).not.toHaveBeenCalled();
    expect(hydrate).not.toHaveBeenCalled();
    expect(reads.mock.calls.length).toBeLessThanOrEqual(151);
    process.env.CE_FAST_EXACT_GRAPH_ASYNC_ONLY = 'true';
    const asyncResult = await client.localKeywordSearch(symbol, 5, options);
    expect(asyncResult.map(({ path, content }) => [path, content])).toEqual(results.map(({ path, content }) => [path, content]));
    process.env.CE_FAST_EXACT_GRAPH_ASYNC_ONLY = 'false';
    expect(await client.localKeywordSearch(symbol, 5)).toEqual([]);
    process.env.CE_PERF_PROFILE = 'default';
    expect(await client.localKeywordSearch(symbol, 5, options)).toEqual([]);
    process.env.CE_PERF_PROFILE = 'fast';
    const fingerprint = jest.spyOn(client as any, 'getResultCacheFingerprint');
    const search = await handleSemanticSearch({ query: symbol, top_k: 5, bypass_cache: true }, client);
    expect(JSON.stringify(search.structuredContent)).toContain(target);
    const context = await handleGetContext({ query: symbol, max_files: 1, bypass_cache: true, include_related: false }, client);
    expect(JSON.stringify(context.structuredContent)).toContain(target);
    expect(fingerprint).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('fails closed if index metadata is rewritten during the raw proof', async () => {
    const state = path.join(root, '.context-engine-index-state.json');
    const originalState = fs.readFileSync(state, 'utf8');
    // Same length and valid JSON, but different exact bytes.
    const changedState = originalState.replace(/("updated_at"\s*:\s*")([0-9])/, (_, prefix, digit) => prefix + (digit === '9' ? '8' : '9'));
    expect(changedState.length).toBe(originalState.length);
    expect(changedState).not.toBe(originalState);
    const access = (client as any).graphAccess;
    const original = access.peekExactRawHashProof.bind(access);
    const spy = jest.spyOn(access, 'peekExactRawHashProof').mockImplementation((generation: unknown) => {
      const proof = original(generation);
      if (!proof) return null;
      let changed = false;
      return (file: string) => {
        if (!changed) { fs.writeFileSync(state, changedState); changed = true; }
        return proof(file);
      };
    });
    try {
      expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
      expect(spy).toHaveBeenCalled();
    } finally {
      fs.writeFileSync(state, originalState);
      spy.mockRestore();
    }
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('does not displace an existing lexical hit', async () => {
    const file = path.join(root, 'src/a000.ts');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original + '// ' + symbol + '\n');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    const options = { bypassCache: true };
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'false';
    const baseline = await client.localKeywordSearch(symbol, 5, options);
    expect(baseline[0]?.path).toBe('src/a000.ts');
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'true';
    const actual = await client.localKeywordSearch(symbol, 5, options);
    expect(actual.map(({ path, content }) => [path, content])).toEqual(baseline.map(({ path, content }) => [path, content]));
    fs.writeFileSync(file, original);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('does not widen a scoped lookup, return a stale declaration, or use a cold graph', async () => {
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'true';
    expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true, excludePaths: [target] })).toEqual([]);
    const cold = new ContextServiceClient(root);
    expect(cold.getIndexStatus().isStale).toBe(false);
    const hydrate = jest.spyOn((cold as any).graphAccess, 'getStore');
    expect(await cold.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
    expect(hydrate).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(root, target), 'export class DifferentClass {}\n');
    // Even before status is refreshed, validating the source hash rejects the old hit.
    expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(true);
    fs.writeFileSync(path.join(root, target), source);
  });

  it('rejects a duplicate introduced elsewhere with equal size and restored mtime', async () => {
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'true';
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    const sibling = path.join(root, 'src/a154.ts');
    const originalBody = fs.readFileSync(sibling, 'utf8');
    const stats = fs.statSync(sibling);
    const duplicate = `class ${symbol} {}\n`.padEnd(originalBody.length, ' ');
    expect(duplicate.length).toBe(originalBody.length);
    fs.writeFileSync(sibling, duplicate);
    fs.utimesSync(sibling, stats.atime, stats.mtime);
    expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(true);
    fs.writeFileSync(sibling, originalBody);
  });

  it('declines ambiguous exact definitions in a refreshed graph', async () => {
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'true';
    fs.writeFileSync(path.join(root, 'src/zzzy.ts'), source);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    const graph = await client.getGraphNavigationSnapshot();
    expect(graph.snapshot?.graph_status).toBe('ready');
    expect(graph.payload?.symbols.filter(row => row.name === symbol)).toHaveLength(2);
    const needlessSidecar = jest.fn(() => null);
    expect((client as any).graphAccess.peekUniqueExactDefinition(symbol, needlessSidecar)).toBeNull();
    expect(needlessSidecar).not.toHaveBeenCalled();
    expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
  });

  it('cannot revive a newly ignored path after a warm graph', async () => {
    process.env.CE_FAST_EXACT_GRAPH_RESCUE = 'true';
    fs.unlinkSync(path.join(root, 'src/zzzy.ts'));
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    expect((await client.localKeywordSearch(symbol, 5, { bypassCache: true }))[0]?.path).toBe(target);
    const access = (client as any).graphAccess;
    const generation = access.peekCachedSnapshot().snapshot.manifest_generation_fingerprint;
    const proof = access.peekExactRawHashProof(generation);
    expect(proof?.(target)).toBeTruthy();
    fs.writeFileSync(path.join(root, '.gitignore'), target + '\n');
    expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
    access.clearCache();
    expect(proof?.(target)).toBeUndefined();
  });

  it('does not promote a source containing a synthetic secret-like test token', async () => {
    fs.unlinkSync(path.join(root, '.gitignore'));
    const fake = 'ghp_' + 'Z'.repeat(36); // fictional sentinel, never sent to a provider
    fs.writeFileSync(path.join(root, target), source + '// ' + fake + '\n');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
  });

  it('never rescues a class-looking line in a multiline comment', async () => {
    fs.writeFileSync(path.join(root, target), '/*\n' + source + '*/\n');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    expect(await client.localKeywordSearch(symbol, 5, { bypassCache: true })).toEqual([]);
  });
});
