import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import {
  GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_METADATA_FILE_NAME, GRAPH_PAYLOAD_FILE_NAME,
} from '../../src/internal/graph/persistentGraphStore.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { ServiceClientGraphAccess } from '../../src/mcp/serviceClientGraphAccess.js';
import { handleClearIndex, handleReindexWorkspace } from '../../src/mcp/tools/lifecycle.js';

describe('first graph access is an indexed refresh', () => {
  // Native realpath expands Windows short (8.3) paths like RUNNER~1.
  const tmp = fs.realpathSync.native(os.tmpdir());
  const flags = { ...FEATURE_FLAGS };
  const offline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  let root: string;
  let access: ServiceClientGraphAccess;
  const at = (name: string) => path.join(root, name);
  const payload = () => at(path.join(GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_PAYLOAD_FILE_NAME));
  const artifacts = () => [fs.readFileSync(at(GRAPH_METADATA_FILE_NAME)), fs.readFileSync(payload())];
  const indexed = () => JSON.parse(fs.readFileSync(at('.context-engine-index-state.json'), 'utf8')).files;

  beforeEach(async () => {
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    FEATURE_FLAGS.index_state_store = true;
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'ce-cold-refresh-')));
    fs.writeFileSync(at('a.ts'), 'export function before() { return 1; }\n');
    fs.writeFileSync(at('b.ts'), 'export function stable() { return 2; }\n');
    const first = new ContextServiceClient(root);
    expect((await first.indexWorkspace({ force: true })).errors).toEqual([]);
    expect((await first.getGraphNavigationSnapshot()).snapshot?.graph_status).toBe('ready');
    access = new ServiceClientGraphAccess({ workspacePath: root });
    access.clearCache(); // start without another client's in-memory entry
  });

  afterEach(() => {
    jest.restoreAllMocks();
    access?.clearCache();
    Object.assign(FEATURE_FLAGS, flags);
    if (offline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = offline;
    if (root && path.dirname(fs.realpathSync.native(root)) === tmp && path.basename(root).startsWith('ce-cold-refresh-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('validates the canonical source bytes once, keeping the full indexing receipt and graph', async () => {
    const before = artifacts();
    const read = jest.spyOn(fs.promises, 'readFile');
    const client = new ContextServiceClient(root);
    const receipt = JSON.parse(await handleReindexWorkspace({}, client));
    expect(receipt).toMatchObject({ success: true, indexed: 2, skipped: 0, errors: [], is_stale: false });
    expect(artifacts()).toEqual(before);
    expect((await client.getGraphNavigationSnapshot()).snapshot?.graph_status).toBe('ready');
    for (const file of ['a.ts', 'b.ts']) {
      const expected = fs.realpathSync.native(at(file));
      const reads = read.mock.calls.filter(([name]) => {
        if (typeof name !== 'string') return false;
        try { return path.relative(expected, fs.realpathSync.native(name)) === ''; }
        catch { return false; }
      });
      // The indexer reads text, canonical graph discovery reads raw bytes.
      expect(reads.filter(([, opts]) => opts === undefined)).toHaveLength(1);
      expect(reads).toHaveLength(2);
    }
  });

  it('queues readers behind the first refresh, including an authoritative empty scope', async () => {
    const pending = access.refresh({ indexedFiles: {} });
    const [first, second] = await Promise.all([access.getNavigationSnapshot(), access.getNavigationSnapshot()]);
    await pending;
    expect(first.payload?.files).toEqual([]);
    expect(second).toEqual(first);
    expect(second.payload).not.toBe(first.payload);
    expect(first.snapshot?.graph_status).toBe('empty');
  });

  it('queues a clear behind a cold refresh even when that refresh must rebuild', async () => {
    fs.writeFileSync(at('a.ts'), 'export function after_() { return 1; }\n');
    await Promise.all([access.refresh({ indexedFiles: indexed() }), access.clearArtifacts()]);
    expect(fs.existsSync(at(GRAPH_METADATA_FILE_NAME))).toBe(false);
    expect(fs.existsSync(at(GRAPH_ARTIFACT_DIRECTORY_NAME))).toBe(false);
    expect(access.peekCachedSnapshot()).toEqual({ loadAttempted: false, snapshot: null });
    expect((await access.getNavigationSnapshot()).payload).toBeNull();
  });

  it('does not replace artifacts or repopulate the cache after a reset during cold discovery', async () => {
    const before = artifacts();
    fs.writeFileSync(at('a.ts'), 'export function after_() { return 1; }\n');
    const read = fs.promises.readFile;
    let reset = false;
    const hook = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const result = await Reflect.apply(read, fs.promises, args);
      if (!reset && args[0] === at('a.ts')) {
        reset = true;
        access.clearCache();
      }
      return result;
    });
    const pending = access.refresh({ indexedFiles: indexed() });
    const reader = access.getNavigationSnapshot();
    await pending;
    expect(reset).toBe(true);
    hook.mockRestore();
    expect((await reader).payload).toBeNull();
    expect(access.peekCachedSnapshot()).toEqual({ loadAttempted: false, snapshot: null });
    expect(artifacts()).toEqual(before);
    await access.refresh({ indexedFiles: indexed() });
    expect((await access.getNavigationSnapshot()).payload?.symbols.map(s => s.name)).toContain('after_');
  });

  it('never borrows a hydrated independent reader for a scoped first refresh', async () => {
    const other = new ServiceClientGraphAccess({ workspacePath: root });
    const reader = await other.getNavigationSnapshot();
    expect(reader.payload?.files).toHaveLength(2);
    await access.refresh({ indexedFiles: {} });
    expect((await access.getNavigationSnapshot()).payload?.files).toEqual([]);
    expect(await other.getNavigationSnapshot()).toEqual(reader);
  });

  it('can clear after a cold publication error without caching the failed load', async () => {
    const graphDir = at(GRAPH_ARTIFACT_DIRECTORY_NAME);
    fs.mkdirSync(at('node_modules'));
    fs.renameSync(graphDir, at(path.join('node_modules', 'saved')));
    fs.writeFileSync(graphDir, 'block directory creation');
    const warning = jest.fn();
    access = new ServiceClientGraphAccess({ workspacePath: root, logWarning: warning });
    const write = access.refresh({ indexedFiles: indexed() });
    const reader = access.getNavigationSnapshot();
    const clear = access.clearArtifacts();
    await Promise.all([write, clear]);
    expect(warning).toHaveBeenCalledTimes(1);
    expect((await reader).payload).toBeNull();
    expect(fs.existsSync(at(GRAPH_METADATA_FILE_NAME))).toBe(false);
    expect(fs.existsSync(graphDir)).toBe(false);
    expect(access.peekCachedSnapshot()).toEqual({ loadAttempted: false, snapshot: null });
    await access.refresh({ indexedFiles: indexed() });
    expect((await access.getNavigationSnapshot()).payload?.files).toHaveLength(2);
  });

  it('keeps the committed index usable on a failed graph read, then recovers and clears', async () => {
    const before = artifacts();
    const realRead = fs.promises.readFile;
    const fault = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      if (args[0] === at('b.ts') && args[1] === undefined) throw new Error('graph-only fault');
      return Reflect.apply(realRead, fs.promises, args);
    });
    const client = new ContextServiceClient(root);
    fs.writeFileSync(at('a.ts'), 'export function after_() { return 1; }\n');
    const receipt = JSON.parse(await handleReindexWorkspace({}, client));
    expect(receipt).toMatchObject({ success: true, indexed: 2, errors: [], is_stale: false });
    expect((await client.getGraphNavigationSnapshot()).fallbackReason).toBe('graph_manifest_unavailable');
    expect(artifacts()).toEqual(before);
    fault.mockRestore();
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect((await client.getGraphNavigationSnapshot()).payload?.symbols.map(s => s.name)).toContain('after_');
    expect(JSON.parse(await handleClearIndex({}, client))).toMatchObject({ success: true, freshness: 'unindexed' });
    expect(fs.existsSync(payload())).toBe(false);
  });
});
