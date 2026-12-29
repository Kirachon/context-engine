import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { RootsManager } from '../../src/mcp/roots/rootsManager.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleSymbolDefinition, handleSymbolSearch, handleSymbolReferencesSearch } from '../../src/mcp/tools/search.js';

describe('live graph symbol navigation', () => {
  const savedFlags = { ...FEATURE_FLAGS };
  const offline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  const parent = fs.realpathSync(os.tmpdir());
  const symbol = 'driftBeacon';
  const source = 'export function driftBeacon() { return 41; }\r\n';
  const file = 'src/relay.ts';
  let root: string;
  let client: ContextServiceClient;
  const at = (relative: string) => path.join(root, relative);

  beforeEach(async () => {
    Object.assign(FEATURE_FLAGS, { index_state_store: true, hash_normalize_eol: true });
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    root = fs.mkdtempSync(path.join(parent, 'ce-live-symbol-'));
    fs.mkdirSync(at('src'));
    fs.mkdirSync(at('other'));
    fs.writeFileSync(at(file), source);
    fs.writeFileSync(at('other/extra.ts'), 'export const otherValue = 42;\n');
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect((await client.symbolDefinition(symbol)).metadata?.backend).toBe('graph');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, savedFlags);
    if (offline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = offline;
    if (root && path.dirname(root) === parent && path.basename(root).startsWith('ce-live-symbol-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads only the selected source on a warm definition, using the index EOL policy', async () => {
    const index = at('.context-engine-index-state.json');
    const original = fs.readFileSync(index);
    const read = jest.spyOn(client, 'getFile');
    const status = jest.spyOn(client, 'getIndexStatus');
    const walk = jest.spyOn(client as any, 'discoverWorkspaceFiles');
    fs.writeFileSync(at(file), source.replace('\r\n', '\n'));
    const hit = (await handleSymbolDefinition({ symbol }, client)).structuredContent;
    expect(hit).toMatchObject({ found: true, file, line: 1, snippet: source.trim(), diagnostics: { backend: 'graph' } });
    expect(read.mock.calls).toEqual([[file]]);
    expect(status).not.toHaveBeenCalled();
    expect(walk).not.toHaveBeenCalled();
    expect(fs.readFileSync(index)).toEqual(original);
  });

  it.each([false, true])('never substitutes a name for renamed or deleted code (bypass=%s)', async bypass_cache => {
    await client.localKeywordSearch(symbol, 10);
    const mtime = fs.statSync(at(file)).mtime;
    fs.writeFileSync(at(file), source.replace(symbol, 'oceanBeacon'));
    fs.utimesSync(at(file), mtime, mtime);
    for (const stage of ['rename', 'delete']) {
      if (stage === 'delete') fs.unlinkSync(at(file));
      const definition = (await handleSymbolDefinition({ symbol, bypass_cache }, client)).structuredContent;
      const search = (await handleSymbolSearch({ symbol, bypass_cache }, client)).structuredContent;
      expect(definition).toMatchObject({ found: false, diagnostics: { backend: 'heuristic_fallback', fallback_reason: 'graph_stale' } });
      expect(search?.results).toEqual([]);
    }
  });

  it('refills a stale hit from live files within the original include/exclude scope', async () => {
    const scope = { includePaths: ['src/**'], excludePaths: ['src/a.ts'] };
    for (const k of [10, 200]) await client.localKeywordSearch(symbol, k, scope);
    fs.unlinkSync(at(file));
    fs.writeFileSync(at('src/a.ts'), source);
    fs.writeFileSync(at('src/moved.ts'), '\n\n' + source);
    fs.writeFileSync(at('other/out.ts'), source);
    expect(await client.symbolDefinition(symbol, scope)).toMatchObject({ found: true, file: 'src/moved.ts', line: 3 });
    expect((await client.symbolSearch(symbol, 10, scope)).map(r => r.path)).toEqual(['src/moved.ts']);
  });

  it('rejects a graph hit outside newly narrowed client roots even with a warm fallback', async () => {
    await client.localKeywordSearch(symbol, 10);
    const manager = new RootsManager(root);
    manager.configureFromClientCapabilities({ roots: {} });
    manager.updateRoots([{ uri: pathToFileURL(at('other')).href }]);
    client.setRootsManager(manager);
    expect((await client.symbolDefinition(symbol)).found).toBe(false);
    expect(await client.symbolSearch(symbol)).toEqual([]);
  });

  it('does not return a newly ignored file via the graph or its fallback', async () => {
    fs.writeFileSync(at('.contextignore'), 'src/\n');
    expect((await client.symbolDefinition(symbol)).found).toBe(false);
    expect(await client.symbolSearch(symbol)).toEqual([]);
  });

  it('drops dead references and reads a repeated graph path once', async () => {
    const consumer = 'other/use.ts';
    fs.writeFileSync(at(consumer), "import { driftBeacon } from '../src/relay';\ndriftBeacon();\ndriftBeacon();\n");
    expect((await client.indexWorkspace()).errors).toEqual([]);
    const reads = jest.spyOn(client, 'getFile');
    const results = await client.symbolReferencesSearch(symbol);
    expect(results.map(r => r.path)).toEqual([consumer, consumer]);
    expect(reads.mock.calls).toEqual([[consumer]]);
    fs.unlinkSync(at(consumer));
    const after = (await handleSymbolReferencesSearch({ symbol }, client)).structuredContent;
    expect(after?.results).toEqual([]);
    expect(after?.diagnostics).toMatchObject({ backend: 'heuristic_fallback', fallback_reason: 'graph_stale' });
  });

  it.each(['src/\n', 'src/relay.ts\n!src/relay.ts\n', 'src/relay.ts\0'])(
    'does not revive an ignored ancestor or rejected legacy control inside a narrowed root: %j', async rules => {
      const manager = new RootsManager(root);
      manager.configureFromClientCapabilities({ roots: {} });
      manager.updateRoots([{ uri: pathToFileURL(at('src')).href }]);
      client.setRootsManager(manager);
      fs.writeFileSync(at('.contextignore'), rules);
      const reads = jest.spyOn(client, 'getFile');
      expect((await client.symbolDefinition(symbol)).found).toBe(false);
      expect(await client.symbolSearch(symbol)).toEqual([]);
      expect(await client.symbolReferencesSearch(symbol)).toEqual([]);
      const calls = await client.callRelationships(symbol, { declarationFile: file });
      expect(calls.callers).toEqual([]);
      expect(calls.callees).toEqual([]);
      expect(calls.metadata.targetResolution?.candidates ?? []).toEqual([]);
      expect(reads).not.toHaveBeenCalled();
    }
  );

  it('checks nested-root ancestors without hiding allowed sibling roots', async () => {
    fs.mkdirSync(at('src/nested'));
    fs.writeFileSync(at('src/nested/hidden.ts'), 'export function buriedBeacon(){return 81;}\nexport function hiddenUse(){return buriedBeacon();}');
    fs.writeFileSync(at('other/live.ts'), 'export function visibleBeacon(){return 82;}\nexport function liveUse(){return visibleBeacon();}');
    const manager = new RootsManager(root);
    manager.configureFromClientCapabilities({ roots: {} });
    manager.updateRoots([{ uri: pathToFileURL(at('src/nested')).href }, { uri: pathToFileURL(at('other')).href }]);
    client.setRootsManager(manager);
    fs.writeFileSync(at('.contextignore'), 'src/\n');
    const reads = jest.spyOn(client, 'getFile');
    expect(await client.symbolSearch('buriedBeacon')).toEqual([]);
    expect((await client.symbolDefinition('buriedBeacon')).found).toBe(false);
    expect(await client.symbolReferencesSearch('buriedBeacon')).toEqual([]);
    const blocked = await client.callRelationships('buriedBeacon', { declarationFile: 'src/nested/hidden.ts' });
    expect(blocked.callers).toEqual([]);
    expect(blocked.callees).toEqual([]);
    expect(await client.symbolDefinition('visibleBeacon')).toMatchObject({ found: true, file: 'other/live.ts' });
    expect((await client.callRelationships('visibleBeacon')).callers.map(r => r.file)).toEqual(['other/live.ts']);
    expect(reads.mock.calls.every(([file]) => !file.startsWith('src/'))).toBe(true);
  });

  it('does not reuse a previous graph miss after a new declaration appears and disappears', async () => {
    const replacement = 'oceanBeacon';
    expect((await client.symbolDefinition(replacement)).found).toBe(false);
    expect(await client.symbolSearch(replacement)).toEqual([]);
    fs.writeFileSync(at(file), source.replace(symbol, replacement));
    expect(await client.symbolDefinition(replacement)).toMatchObject({ found: true, file });
    expect((await client.symbolSearch(replacement)).map(hit => hit.path)).toEqual([file]);
    fs.unlinkSync(at(file));
    expect((await client.symbolDefinition(replacement)).found).toBe(false);
    expect(await client.symbolSearch(replacement)).toEqual([]);
  });

  it.each([
    "import { driftBeacon } from '../src/relay';\nexport const value = driftBeacon();",
    'driftBeacon();',
    'driftBeacon()',
    '// export function driftBeacon() { return true; }',
    'console.log("function driftBeacon() was retired");',
  ])('does not promote a mention to a replacement definition: %s', async mention => {
    fs.writeFileSync(at('other/use.ts'), mention);
    fs.unlinkSync(at(file));
    expect((await client.symbolDefinition(symbol)).found).toBe(false);
  });

  it('accepts a moved method with a real body after the original declaration disappears', async () => {
    fs.unlinkSync(at(file));
    fs.writeFileSync(at('other/use.ts'), 'export class Signal {\n  driftBeacon() { return true; }\n}\n');
    expect(await client.symbolDefinition(symbol)).toMatchObject({ found: true, file: 'other/use.ts', line: 2, kind: 'method' });
  });
});
