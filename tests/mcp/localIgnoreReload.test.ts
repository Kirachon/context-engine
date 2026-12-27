import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { JsonIndexStateStore } from '../../src/mcp/indexStateStore.js';
import { handleCodebaseRetrieval } from '../../src/mcp/tools/codebaseRetrieval.js';
import { handleReindexWorkspace } from '../../src/mcp/tools/lifecycle.js';

describe('offline local index: root ignore edits without a watched policy', () => {
  const flags = { ...FEATURE_FLAGS };
  const env = { CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1', CE_INTERNAL_REQUEST_CACHE: 'false' };
  const prior = Object.keys(env).map(key => [key, process.env[key]] as const);
  const tmp = fs.realpathSync(os.tmpdir());
  const query = 'CeladonLedger';
  let client: ContextServiceClient;
  let root: string;
  const file = (name: string) => path.join(root, name);
  const state = () => fs.readFileSync(file('.context-engine-index-state.json'));
  const indexed = () => Object.keys(new JsonIndexStateStore(root).load().files).filter(f => f.endsWith('.ts')).sort();
  const find = async (reader = client) => {
    const result = await handleCodebaseRetrieval({ query, top_k: 5 }, reader);
    expect(result.isError).not.toBe(true);
    return result.structuredContent!.results.map(r => r.file).filter(f => f.endsWith('.ts')).sort();
  };

  beforeEach(() => {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, retrieval_request_memo_v2: false, rollout_kill_switch: false,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false,
      retrieval_lancedb_v1: false, retrieval_hybrid_v1: false,
    });
    root = fs.mkdtempSync(path.join(tmp, 'ce-legacy-rules-'));
    for (const name of ['a.ts', 'b.ts']) fs.writeFileSync(file(name), 'export const ' + query + ' = 1;\n');
    client = new ContextServiceClient(root);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, flags);
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root && path.dirname(fs.realpathSync(root)) === tmp && path.basename(root).startsWith('ce-legacy-rules-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['.contextignore', '.gitignore', '.augment-ignore'])('refreshes %s on add, same-size edit and removal', async name => {
    const control = file(name);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(await find()).toEqual(['a.ts', 'b.ts']);
    expect(await find()).toEqual(['a.ts', 'b.ts']);
    fs.writeFileSync(control, 'b.ts\n!b.ts\n'); // Legacy discovery does not re-include negated names.
    expect(await find()).toEqual(['a.ts']);
    expect(client.getIndexStatus().staleCauses).toContain('files_deleted');
    expect(JSON.parse(await handleReindexWorkspace({}, client)).success).toBe(true);
    expect(indexed()).toEqual(['a.ts']);
    const peer = new ContextServiceClient(root);
    expect(await find(peer)).toEqual(['a.ts']);
    const prior = fs.statSync(control);
    fs.writeFileSync(control, 'a.ts\n!a.ts\n');
    fs.utimesSync(control, prior.atime, prior.mtime);
    expect(await find()).toEqual(['b.ts']);
    expect(await find(peer)).toEqual(['b.ts']);
    expect(client.getIndexStatus().isStale).toBe(true);
    expect(JSON.parse(await handleReindexWorkspace({}, client)).success).toBe(true);
    expect(indexed()).toEqual(['b.ts']);
    expect(client.getIndexStatus().isStale).toBe(false);
    fs.unlinkSync(control);
    expect(await find()).toEqual(['a.ts', 'b.ts']);
    expect(client.getIndexStatus().staleCauses).toContain('files_added');
  });

  it('rereads controls on forced rebuild without requiring an intervening status poll', async () => {
    expect((await client.indexWorkspace()).errors).toEqual([]);
    fs.writeFileSync(file('.contextignore'), 'b.ts\n');
    expect(JSON.parse(await handleReindexWorkspace({}, client))).toMatchObject({ success: true, is_stale: false });
    expect(indexed()).toEqual(['a.ts']);
  });

  it.each(['directory', 'invalid-utf8', 'nul', 'oversized'])('retains the accepted scope and index for a malformed control: %s', async kind => {
    const control = file('.contextignore');
    fs.writeFileSync(control, 'b.ts\n');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(await find()).toEqual(['a.ts']);
    const before = state();
    fs.unlinkSync(control);
    if (kind === 'directory') fs.mkdirSync(control);
    else if (kind === 'oversized') fs.writeFileSync(control, '#'.repeat(1024 * 1024 + 1));
    else fs.writeFileSync(control, kind === 'nul' ? 'x\0y' : Buffer.from([0xff]));
    expect(client.getIndexStatus()).toMatchObject({ isStale: true, freshnessCheckIncomplete: true, currentGenerationFingerprint: null });
    expect((await client.indexWorkspace({ force: true })).errors.length).toBeGreaterThan(0);
    expect(state()).toEqual(before);
    expect(client.getIgnorePatterns()).toContain('b.ts');
    // Preserve the accepted snapshot for recovery, but do not disclose
    // old results while a changed rule file cannot be verified.
    expect(await find()).toEqual([]);
    if (kind === 'directory') fs.rmdirSync(control);
    fs.writeFileSync(control, 'a.ts\n');
    expect(await find()).toEqual(['b.ts']);
  });

  it('does not widen a new client to all files or replay a peer when its first rule read fails', async () => {
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(await find()).toEqual(['a.ts', 'b.ts']);
    const before = state();
    fs.mkdirSync(file('.contextignore'));
    const cold = new ContextServiceClient(root);
    expect(cold.getIndexStatus()).toMatchObject({ isStale: true, freshnessCheckIncomplete: true });
    expect(await find(cold)).toEqual([]);
    expect((await cold.indexWorkspace({ force: true })).errors.length).toBeGreaterThan(0);
    expect(state()).toEqual(before);
    fs.rmdirSync(file('.contextignore'));
    fs.writeFileSync(file('.contextignore'), 'a.ts\n');
    expect(await find(cold)).toEqual(['b.ts']);
  });

  it('does not publish under a rule file changed midway through a rebuild', async () => {
    const control = file('.contextignore');
    fs.writeFileSync(control, 'b.ts\n');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    const before = state();
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    jest.spyOn(subject, 'readFileContentsAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const value = await read(...args);
      fs.writeFileSync(control, 'a.ts\n');
      return value;
    });
    expect((await client.indexWorkspace({ force: true })).errors[0]).toMatch(/ignore/i);
    expect(state()).toEqual(before);
    expect(client.getIgnorePatterns()).toContain('b.ts');
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    expect(indexed()).toEqual(['b.ts']);
  });
});
