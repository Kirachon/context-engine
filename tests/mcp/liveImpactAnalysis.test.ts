import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RootsManager } from '../../src/mcp/roots/rootsManager.js';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleImpactAnalysis, type ImpactAnalysisArgs } from '../../src/mcp/tools/impactAnalysis.js';
import { handleTraceSymbol } from '../../src/mcp/tools/traceSymbol.js';
import { executeToolCall } from '../../src/mcp/executeTool.js';

describe('direct impact evidence on a fictional workspace', () => {
  const parent = fs.realpathSync(os.tmpdir());
  const savedFlags = { ...FEATURE_FLAGS };
  const offline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  const symbol = 'calculateFictionalRate';
  let root: string;
  let client: ContextServiceClient;
  const write = (file: string, text: string) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  const impact = (args: Partial<ImpactAnalysisArgs> = {}) =>
    handleImpactAnalysis({ symbol, top_k: 1, ...args }, client).then(r => r.structuredContent!);
  beforeEach(async () => {
    Object.assign(FEATURE_FLAGS, { index_state_store: true });
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    root = fs.mkdtempSync(path.join(parent, 'ce-impact-tests-'));
    write('src/rates.ts', 'export function ' + symbol + '() { return 1; }\n');
    for (let i = 0; i < 8; i++) write('src/billing' + i + '.ts',
      'import { ' + symbol + ' } from "./rates";\nexport function bill' + i + '() {\n  return ' + symbol + '();\n}\n');
    write('tests/seasonal-rules.test.ts', 'import { ' + symbol + ' } from "../src/rates";\nexport function seasonalRule() {\n  return ' + symbol + '();\n}\n');
    write('.memories/tests/private.test.ts', 'export function privateFixture() { return ' + symbol + '(); }\n');
    write('.context-engine-memory-suggestions/tests/draft.test.ts', 'export const example = ' + symbol + ';\n');
    write('tests/readme.md', 'Fictional example of ' + symbol + '.');
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, savedFlags);
    if (offline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = offline;
    if (root && path.dirname(root) === parent && path.basename(root).startsWith('ce-impact-tests-'))
      fs.rmSync(root, { recursive: true, force: true });
  });

  it('recovers a differently named test when runtime files saturate the window, without inflating primary counts', async () => {
    const r = await impact();
    expect(r.metadata.test_reference_lookup).toBe('performed');
    expect(r.impact_summary.direct_reference_count).toBe(1);
    expect(r.impact_surface.references[0].path).not.toBe('tests/seasonal-rules.test.ts');
    expect(r.test_candidates).toEqual([expect.objectContaining({ path: 'tests/seasonal-rules.test.ts', evidence:'source_checked_graph' })]);
    expect(r.runtime_impact.find(x => x.path === 'src/rates.ts')?.source_checked_roles).toContain('definition');
    const narrow = await impact({expand_tests:false});
    expect(narrow.metadata.test_reference_lookup).toBe('disabled');
    expect(narrow.test_candidates).toEqual([]);
    expect(narrow.impact_summary).toEqual(r.impact_summary);
    expect(r.recommended_validation.every(entry => entry.command === undefined)).toBe(true);
  });

  it('respects narrowed includes and explicitly excluded tests', async () => {
    const read = jest.spyOn(client,'getFile');
    const scoped = await impact({ include_paths: ['src/**'] });
    expect(scoped.metadata.test_reference_lookup).toBe('narrow_include_preserved');
    expect(scoped.test_candidates).toEqual([]);
    expect(read.mock.calls.every(([file])=>file.replace(/\\/g, '/').startsWith('src/'))).toBe(true);
    expect((await impact({exclude_paths:['tests/**']})).test_candidates).toEqual([]);
  });

  it('withholds warm tests outside changed roots and never searches private memory as test evidence', async () => {
    const read = jest.spyOn(client, 'getFile');
    const warm = await impact();
    expect(warm.test_candidates.map(c => c.path)).toEqual(['tests/seasonal-rules.test.ts']);
    expect(read.mock.calls.some(([file]) => file.includes('.memories') || file.includes('memory-suggestions'))).toBe(false);
    const manager = new RootsManager(root);
    manager.configureFromClientCapabilities({ roots: {} });
    manager.updateRoots([{ uri: pathToFileURL(path.join(root, 'src')).href }]);
    client.setRootsManager(manager);
    read.mockClear();
    const narrowed = await impact();
    expect(narrowed.test_candidates).toEqual([]);
    expect(read.mock.calls.every(([file]) => file.replace(/\\/g, '/').startsWith('src/'))).toBe(true);
  });

  it('drops a previously eligible test when ignore policy changes', async () => {
    expect((await impact()).test_candidates).not.toHaveLength(0);
    write('.contextignore', 'tests/\n');
    expect((await impact()).test_candidates).toEqual([]);
  });

  it('does not call a vanished test verified, or present name matches as bound identities', async () => {
    write('src/alternative.ts', 'export function ' + symbol + '() { return 3; }\n');
    await client.indexWorkspace();
    await expect(impact()).rejects.toThrow(/Ambiguous symbol.*risk not assessed/);
    const resolution = await client.callRelationships(symbol,{direction:'both'});
    expect(resolution.metadata.targetResolution).toMatchObject({state:'ambiguous',candidates:[
      {file:'src/alternative.ts'}, {file:'src/rates.ts'},
    ]});
    expect(resolution.callers).toEqual([]);
    expect(resolution.callees).toEqual([]);
    fs.unlinkSync(path.join(root,'tests/seasonal-rules.test.ts'));
    await expect(impact()).rejects.toThrow(/Ambiguous symbol.*risk not assessed/);
    const scoped = await impact({exclude_paths:['src/alternative.ts']});
    expect(scoped.definition).toMatchObject({found:true,file:'src/rates.ts'});
    expect(scoped.impact_summary.risk_score).toEqual(expect.any(Number));
    expect(scoped.test_candidates).toEqual([]);
  });

  it('does not publish an earlier trace definition after a real root grant is revoked', async () => {
    const manager = new RootsManager(root);
    manager.configureFromClientCapabilities({ roots: {} });
    manager.updateRoots([{ uri: pathToFileURL(root).href }]);
    client.setRootsManager(manager);
    const definition = client.symbolDefinition.bind(client);
    let observedAuthorizedDefinition = false;
    jest.spyOn(client,'symbolDefinition').mockImplementationOnce(async (...args) => {
      const before = await definition(...args);
      observedAuthorizedDefinition = before.found && before.file === 'src/rates.ts';
      manager.updateRoots([{ uri: pathToFileURL(path.join(root,'tests')).href }]);
      return before;
    });
    const references = jest.spyOn(client,'symbolReferencesSearch');
    const execution = await executeToolCall({name:'trace_symbol',args:{symbol},log:()=>{},
      toolHandlers:new Map([['trace_symbol',args=>handleTraceSymbol(args as {symbol:string},client)]])});
    expect(observedAuthorizedDefinition).toBe(true);
    expect(execution.result).toBe('error');
    expect(execution.response.isError).toBe(true);
    expect(execution.response).not.toHaveProperty('structuredContent');
    expect(execution.response.content[0].text).toContain('Workspace scope changed during symbol trace');
    expect(JSON.stringify(execution.response)).not.toContain('src/rates.ts');
    expect(references).not.toHaveBeenCalled();
  });

  it('withholds all paths after a scope change during the additional lookup', async () => {
    let current = true;
    jest.spyOn(client, 'captureLookupAccessScope').mockImplementation(() => () => current);
    const original = client.symbolReferencesSearch.bind(client);
    jest.spyOn(client, 'symbolReferencesSearch').mockImplementation(async (...args) => {
      const matches = await original(...args);
      if (args[2]?.includePaths?.length) current = false;
      return matches;
    });
    await expect(impact()).rejects.toThrow('Workspace scope changed');
  });
});
