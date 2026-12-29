import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { readExactSymbolPathHints } from '../../src/internal/graph/exactPathHints.js';
import { GRAPH_ARTIFACT_SCHEMA_VERSION } from '../../src/internal/graph/persistentGraphStore.js';

describe('bounded exact-name path hints', () => {
  const flags = { ...FEATURE_FLAGS };
  const env = {
    CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1',
    CE_INTERNAL_REQUEST_CACHE: 'false', CE_WATCHER_POLICY_REFRESH: 'false',
    CE_PERF_PROFILE: 'fast', CE_FAST_EXACT_GRAPH_RESCUE: 'false', CE_EXACT_PATH_HINT_RESCUE: 'true',
  };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  const target = 'src/zzz.ts';
  const name = 'ParcelEligibilityLimit';
  let root: string;

  beforeAll(async () => {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, retrieval_request_memo_v2: false, rollout_kill_switch: false,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false, retrieval_lancedb_v1: false,
      retrieval_hybrid_v1: false,
    });
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ce-path-hints-'));
    fs.mkdirSync(path.join(root, 'src'));
    for (let i = 0; i < 130; i++) fs.writeFileSync(path.join(root, 'src', 'a' + String(i).padStart(3, '0') + '.ts'), 'export const helper' + i + ' = ' + i + ';');
    fs.writeFileSync(path.join(root, target), 'export function ' + name + '() { return 43; }');
    const client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  afterAll(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, flags);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (root && path.basename(root).startsWith('ce-path-hints-')) fs.rmSync(root, { recursive: true, force: true });
  });

  it('recovers the late exact source in a new client without graph hydration, preserves positive/negative and scoped behavior', async () => {
    const c = new ContextServiceClient(root);
    expect(c.getIndexStatus().isStale).toBe(false);
    const hydrate = jest.spyOn((c as any).graphAccess, 'getStore');
    const disabled = { bypassCache: true };
    process.env.CE_EXACT_PATH_HINT_RESCUE = 'false';
    expect(await c.localKeywordSearch(name, 1, disabled)).toEqual([]);
    const first = await c.localKeywordSearch('helper0', 1, disabled);
    process.env.CE_EXACT_PATH_HINT_RESCUE = 'true';
    expect((await c.localKeywordSearch('helper0', 1, disabled)).map(r => r.path)).toEqual(first.map(r => r.path));
    expect(await c.localKeywordSearch(name, 1, { ...disabled, excludePaths: [target] })).toEqual([]);
    expect(await c.localKeywordSearch(name + 'Missing', 1, disabled)).toEqual([]);
    const [hit] = await c.localKeywordSearch(name, 1, disabled);
    expect(hit).toMatchObject({ path: target, content: fs.readFileSync(path.join(root, target), 'utf8'), lines: '1-1', matchType: 'keyword' });
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('never uses obsolete or ignored candidate text and does not promote a fabricated private path', async () => {
    const c = new ContextServiceClient(root);
    const p = path.join(root, target);
    const text = fs.readFileSync(p, 'utf8');
    const graph = path.join(root, '.context-engine-graph', 'graph.json');
    const raw = fs.readFileSync(graph, 'utf8');
    try {
      expect(c.getIndexStatus().isStale).toBe(false);
      fs.writeFileSync(p, text.replace(name, name + 'Renamed'));
      expect(await c.localKeywordSearch(name, 1, { bypassCache: true })).toEqual([]);
      fs.writeFileSync(p, text);
      const ignored = path.join(root, '.contextignore');
      fs.writeFileSync(ignored, target + '\n');
      c.getIndexStatus();
      expect(await c.localKeywordSearch(name, 1, { bypassCache: true })).toEqual([]);
      fs.unlinkSync(ignored);
      c.getIndexStatus();
      const privateDir = path.join(root, '.context-engine-plans');
      fs.mkdirSync(privateDir, { recursive: true });
      fs.writeFileSync(path.join(privateDir, 'private.ts'), 'const PrivateProbe999 = 82;');
      const fake = JSON.parse(raw);
      fake.symbols.push({ path: '.context-engine-plans/private.ts', name: 'PrivateProbe999' });
      fake.symbols.push({ path: '../outside.ts', name: 'PrivateProbe999' });
      fs.writeFileSync(graph, JSON.stringify(fake));
      expect(await c.localKeywordSearch('PrivateProbe999', 1, { bypassCache: true })).toEqual([]);
    } finally {
      fs.writeFileSync(p, text);
      fs.writeFileSync(graph, raw);
      fs.rmSync(path.join(root, '.contextignore'), { force: true });
    }
  });

  it('caps hint paths and bytes, rejects malformed metadata and junction artifacts', async () => {
    const aux = path.join(root, '.hint-testing');
    fs.mkdirSync(path.join(aux, '.context-engine-graph'), { recursive: true });
    const dir = path.join(aux, '.context-engine-graph');
    const graph = path.join(dir, 'graph.json');
    fs.writeFileSync(graph, JSON.stringify({ schema_version: GRAPH_ARTIFACT_SCHEMA_VERSION, symbols: [
      { name, path: '../unsafe.ts' }, { name, path: path.resolve(root, 'src/a000.ts') },
      ...Array.from({ length: 30 }, (_, i) => ({ name, path: 'src/x' + i + '.ts' })),
    ] }));
    const hints = await readExactSymbolPathHints(aux, name);
    expect(hints).toHaveLength(16);
    expect(hints.every(p => p.startsWith('src/x'))).toBe(true);
    expect(await readExactSymbolPathHints(aux, 'NoSuchSymbol')).toEqual([]);
    fs.truncateSync(graph, 16 * 1024 * 1024 + 1);
    expect(await readExactSymbolPathHints(aux, name)).toEqual([]);
    fs.writeFileSync(graph, 'invalid JSON');
    expect(await readExactSymbolPathHints(aux, name)).toEqual([]);
    fs.unlinkSync(graph); fs.rmdirSync(dir);
    fs.symlinkSync(path.join(root, '.context-engine-graph'), dir, 'junction');
    expect(await readExactSymbolPathHints(aux, name)).toEqual([]);
    fs.unlinkSync(dir);
  });

  it('rejects a same-size replacement between path validation and open without reading from its descriptor', async () => {
    const dir = path.join(root, '.hint-race', '.context-engine-graph');
    fs.mkdirSync(dir, { recursive: true });
    const graph = path.join(dir, 'graph.json');
    const make = (target: string) => JSON.stringify({ schema_version: GRAPH_ARTIFACT_SCHEMA_VERSION, symbols: [{ name, path: target }] });
    fs.writeFileSync(graph, make('src/a000.ts'));
    fs.writeFileSync(graph + '.incoming', make('src/a001.ts'));
    const realOpen = fsp.open;
    const opened: { flags?: string | number; read?: ReturnType<typeof jest.spyOn>; close?: ReturnType<typeof jest.spyOn> } = {};
    const spy = jest.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      opened.flags = flags;
      fs.renameSync(graph, graph + '.old');
      fs.renameSync(graph + '.incoming', graph);
      const handle = await realOpen(file, flags, mode);
      opened.read = jest.spyOn(handle, 'read');
      opened.close = jest.spyOn(handle, 'close');
      return handle;
    });
    try {
      expect(await readExactSymbolPathHints(path.dirname(dir), name)).toEqual([]);
      expect(opened.flags).toBe(fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      expect(opened.read).toBeDefined();
      expect(opened.read).not.toHaveBeenCalled();
      expect(opened.close).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  (process.platform === 'win32' ? it.skip : it)('opens nonblocking and rejects a FIFO substituted just before open', async () => {
    const dir = path.join(root, '.hint-fifo-race', '.context-engine-graph');
    fs.mkdirSync(dir, { recursive: true });
    const graph = path.join(dir, 'graph.json');
    fs.writeFileSync(graph, JSON.stringify({ schema_version: GRAPH_ARTIFACT_SCHEMA_VERSION, symbols: [{ name, path: 'src/a000.ts' }] }));
    const realOpen = fsp.open;
    let flagsSeen: string | number | undefined;
    let madeFifo = false;
    const spy = jest.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      flagsSeen = flags;
      // Never create a FIFO unless a non-blocking open is explicitly requested.
      if (typeof flags !== 'number' || !(flags & fs.constants.O_NONBLOCK) || !(flags & fs.constants.O_NOFOLLOW)) {
        throw new Error('Missing safety flags');
      }
      fs.renameSync(graph, graph + '.old');
      const result = spawnSync('mkfifo', [graph]);
      if (result.status !== 0) throw new Error('mkfifo unavailable');
      madeFifo = true;
      return realOpen(file, flags, mode);
    });
    try {
      expect(await readExactSymbolPathHints(path.dirname(dir), name)).toEqual([]);
      expect(flagsSeen).toBe(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      expect(madeFifo).toBe(true);
    } finally {
      spy.mockRestore();
      if (madeFifo) fs.unlinkSync(graph);
    }
  });

  it('honors a cancelled request before opening any hint artifact', async () => {
    const stop = new AbortController();
    stop.abort();
    const spy = jest.spyOn(fsp, 'open');
    try {
      await expect(readExactSymbolPathHints(root, name, stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});
