import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleFindCallers } from '../../src/mcp/tools/findCallers.js';
import { handleFindCallees } from '../../src/mcp/tools/findCallees.js';

describe('live graph call relationships', () => {
  const savedFlags = { ...FEATURE_FLAGS };
  const offline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  const parent = fs.realpathSync(os.tmpdir());
  const implementation = 'export function spinWindow() { return 1; }\n';
  const consumer = 'import { spinWindow } from "./target";\nexport function offerTicket() {\n  return spinWindow();\n}\n';
  const write = (file: string, content: string) => {
    fs.writeFileSync(path.join(root, file), content);
    fs.utimesSync(path.join(root, file), 1730000000, 1730000000);
  };
  let root: string;
  let client: ContextServiceClient;
  const callers = () => handleFindCallers({ symbol: 'spinWindow' }, client).then(r => r.structuredContent!);
  const callees = () => handleFindCallees({ symbol: 'offerTicket' }, client).then(r => r.structuredContent!);

  beforeEach(async () => {
    Object.assign(FEATURE_FLAGS, { index_state_store: true });
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    root = fs.mkdtempSync(path.join(parent, 'ce-live-calls-'));
    write('target.ts', implementation);
    write('source.ts', consumer);
    write('unrelated.ts', 'export const untouched = 1;\n');
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, savedFlags);
    if (offline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = offline;
    if (root && path.dirname(root) === parent && path.basename(root).startsWith('ce-live-calls-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks both files without scanning a third on a warm graph hit', async () => {
    const reads = jest.spyOn(client, 'getFile');
    const walk = jest.spyOn(client as any, 'discoverWorkspaceFiles');
    expect(await callers()).toMatchObject({ callers: [{ file: 'source.ts', line: 3 }], metadata: { graph_backed: true } });
    expect(reads.mock.calls.map(([file]) => file).sort()).toEqual(['source.ts', 'target.ts']);
    reads.mockClear();
    expect(await callees()).toMatchObject({ callees: [{ file: 'source.ts', line: 3 }], metadata: { graph_backed: true } });
    expect(reads.mock.calls.map(([file]) => file).sort()).toEqual(['source.ts', 'target.ts']);
    expect(walk).not.toHaveBeenCalled();
  });

  it('follows relocated calls, then drops replaced and deleted call sites in both directions', async () => {
    write('source.ts', '\n'.repeat(9) + consumer);
    expect((await callers()).callers.map(c => c.line)).toEqual([12]);
    expect((await callees()).callees.map(c => c.line)).toEqual([12]);
    write('source.ts', consumer.replaceAll('spinWindow', 'turnBridge'));
    expect((await callers()).callers).toEqual([]);
    expect((await callees()).callees.map(c => c.calleeSymbol)).toEqual(['turnBridge']);
    fs.unlinkSync(path.join(root, 'source.ts'));
    expect((await callers()).callers).toEqual([]);
    expect((await callees()).callees).toEqual([]);
  });

  it('keeps a real call but stops claiming graph resolution when its target vanishes', async () => {
    fs.unlinkSync(path.join(root, 'target.ts'));
    expect(await callers()).toMatchObject({ callers: [{ file: 'source.ts', line: 3 }], metadata: { graph_backed: false } });
    expect(await callees()).toMatchObject({ callees: [{ file: 'source.ts', line: 3 }], metadata: { graph_backed: false } });
  });

  it('does not read a target outside the request scope', async () => {
    const read = jest.spyOn(client, 'getFile');
    const hits = await client.callRelationships('spinWindow', { direction: 'callers', includePaths: ['source.ts'] });
    expect(hits.metadata.resolutionBackend).toBe('heuristic_fallback');
    expect(hits.callers.map(c => c.file)).toEqual(['source.ts']);
    expect(read.mock.calls.every(([file]) => file === 'source.ts')).toBe(true);
  });

  it.each(['spinWindow();', 'spinWindow()'])('keeps a standalone invocation after a move: %s', async invocation => {
    const bare = consumer.replace('return spinWindow();', invocation).replace('./target', './target.js');
    write('source.ts', bare);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(await callers()).toMatchObject({ callers: [{ file: 'source.ts', line: 3 }], metadata: { graph_backed: true } });
    const scoped = await client.callRelationships('spinWindow', { direction: 'callers', includePaths: ['source.ts'] });
    expect(scoped.callers.map(c => c.line)).toEqual([3]);
    write('source.ts', '\n'.repeat(6) + bare);
    expect((await callers()).callers.map(c => c.line)).toEqual([9]);
    expect((await callees()).callees.map(c => c.line)).toEqual([9]);
    expect((await client.symbolReferencesSearch('spinWindow')).map(r => r.path)).toEqual(['source.ts']);
  });

  it.each(['() { return 1; }', '()\n  { return 1; }'])('does not turn a method declaration into a call: %s', async body => {
    write('source.ts', 'export class Runner {\n  spinWindow' + body + '\n}\n');
    expect((await callers()).callers).toEqual([]);
    expect(await client.symbolReferencesSearch('spinWindow')).toEqual([]);
  });
});
