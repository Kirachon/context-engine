import { expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { handleCallRelationships } from '../../src/mcp/tools/search.js';
import { handleImpactAnalysis } from '../../src/mcp/tools/impactAnalysis.js';
import { handleTraceSymbol } from '../../src/mcp/tools/traceSymbol.js';
import { executeToolCall } from '../../src/mcp/executeTool.js';
import { validateStructuredContent } from '../../src/mcp/utils/outputSchemaContract.js';
import { callRelationshipsTool } from '../../src/mcp/tools/searchToolDefinitions.js';

it.each([false,true])('disambiguates bound call sites without widening scope; cold hydration disabled=%s', async disabled => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ce-homonyms-'));
  const keys=['CONTEXT_ENGINE_OFFLINE_ONLY','CE_GRAPH_PERSISTED_HYDRATION_DISABLED'] as const;
  const env=keys.map(k=>process.env[k]);const oldState=FEATURE_FLAGS.index_state_store;
  try {
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY='1';delete process.env.CE_GRAPH_PERSISTED_HYDRATION_DISABLED;
    FEATURE_FLAGS.index_state_store=true;
    const write=(file:string,content:string) => { const full=path.join(root,file);
      fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,content); };
    write('src/left.ts',[
      'function stamp(){return 1;}',
      'export function adjust(){return stamp();}',
      'export function invoke(){',
      '  const results=[1].map(() => adjust());',
      '  return results;',
      '}',
      'export function inner(){',
      '  function adjust(){return 9;}',
      '  return adjust();',
      '}',
    ].join('\n'));
    write('src/right.ts','export function adjust(){return 3;}\nexport function right(){return adjust();}\n');
    write('src/use.ts',[
      "import {adjust as useLeft} from './left.js';",
      "import {adjust as useRight} from './right.js';",
      'export function both(){return useLeft()+useRight();}',
    ].join('\n'));
    const sameLine='export function red(){function sided(){return 1;} return sided();} export function blue(){function sided(){return 2;} return sided();}';
    write('src/same.ts',sameLine);
    write('.memories/priv.ts','export function adjust(){return 0;}\n');
    expect((await new ContextServiceClient(root).indexWorkspace()).errors).toEqual([]);
    if(disabled) process.env.CE_GRAPH_PERSISTED_HYDRATION_DISABLED='1';
    const c=new ContextServiceClient(root);
    const call=async(args: Record<string,unknown>) =>
      (await handleCallRelationships({symbol:'adjust',top_k:100,...args},c)).structuredContent!;
    const all=await call({});
    expect(all.metadata.targetResolution).toMatchObject({state:'ambiguous',candidates:[
      {file:'src/left.ts',line:2}, {file:'src/left.ts',line:8}, {file:'src/right.ts',line:1},
    ]});
    expect(all.callers).toEqual([]); expect(all.callees).toEqual([]);
    expect(all.metadata.resolutionBackend).toBe(disabled?'heuristic_fallback':'graph');
    expect(JSON.stringify(all)).not.toContain('priv.ts');
    expect((await call({declaration_file:'src/left.ts'})).metadata.targetResolution).toMatchObject({state:'ambiguous'});
    const target=await call({declaration_file:'src/left.ts',declaration_line:2});
    expect(target.callers.map(r=>[r.file,r.line]).sort()).toEqual([['src/left.ts',4],['src/use.ts',3]]);
    expect(target.callers.find(r=>r.file==='src/left.ts')?.callerSymbol).toMatch(/^<anonymous callback/);
    expect(target.callers.find(r=>r.file==='src/use.ts')?.callerSymbol).toBe('both');
    expect(target.callees.map(r=>[r.calleeSymbol,r.line])).toEqual([['stamp',2]]);
    expect((await call({declaration_file:'src/left.ts',declaration_line:8})).callers.map(r=>[r.file,r.line,r.callerSymbol]))
      .toEqual([['src/left.ts',9,'inner']]);
    const scoped=await call({include_paths:['src/right.ts']});
    expect(scoped.callers.map(r=>[r.file,r.line])).toEqual([['src/right.ts',2]]);
    for (const args of [
      {declaration_file:'src/right.ts',exclude_paths:['src/right.ts']},
      {declaration_file:'.memories/priv.ts'},
      {declaration_file:'src/left.ts',declaration_line:99},
    ]) {
      const missing=await call(args);
      expect(missing.metadata.targetResolution).toMatchObject({state:'not_found',candidates:[]});
      expect(missing.callers).toEqual([]);expect(missing.callees).toEqual([]);
    }
    const same = {symbol:'sided',declaration_file:'src/same.ts',declaration_line:1};
    expect((await call(same)).metadata.targetResolution).toMatchObject({state:'ambiguous'});
    for (const [start,owner] of [[sameLine.indexOf('sided()'),'red'],[sameLine.lastIndexOf('function sided')+'function '.length,'blue']] as const) {
      const selection=await call({...same,declaration_column:start+1});
      expect(selection.metadata.targetResolution).toMatchObject({state:'selected'});
      expect(selection.callers.map(row=>row.callerSymbol)).toEqual([owner]);
    }
    await expect(call({declaration_column:7})).rejects.toThrow(/declaration_line/);
    expect(await c.canProveAbsentSymbol('NewFutureFunction4102')).toBe(!disabled);
    if (!disabled) {
      // Only membership can be reused. File bytes, including same-size changes
      // and restored mtimes, are checked on every negative query.
      const known=path.join(root,'src','same.ts'), old=fs.readFileSync(known,'utf8'), st=fs.statSync(known);
      const fake='NewFutureFunction4102';
      fs.writeFileSync(known,'//'+fake+old.slice(2+fake.length));fs.utimesSync(known,st.atime,st.mtime);
      expect(await c.canProveAbsentSymbol(fake)).toBe(false);
      fs.writeFileSync(known,old);fs.utimesSync(known,st.atime,st.mtime);
      expect(await c.canProveAbsentSymbol(fake,{bypassCache:true})).toBe(true);
    }
    fs.writeFileSync(path.join(root,'src','unindexed.ts'),'export function NewFutureFunction4102(){}');
    expect(await c.canProveAbsentSymbol('NewFutureFunction4102')).toBe(false);
    fs.writeFileSync(path.join(root,'src','unindexed.ts'),String.raw`export function NewFuture\u0046unction4102(){}`);
    expect(await c.canProveAbsentSymbol('NewFutureFunction4102')).toBe(false);
    fs.unlinkSync(path.join(root,'src','unindexed.ts'));
    await expect(handleImpactAnalysis({symbol:'FictionalUnseenSymbol847'},c)).rejects.toThrow(/No verified symbol.*risk not assessed/);
    await expect(handleTraceSymbol({symbol:'FictionalUnseenSymbol847'},c)).rejects.toThrow(/No verified symbol/);
    await expect(call({declaration_file:'../outside.ts'})).rejects.toThrow(/workspace-relative/);
    await expect(call({declaration_line:2})).rejects.toThrow(/requires declaration_file/);
    await expect(handleImpactAnalysis({symbol:'adjust'},c)).rejects.toThrow(/Ambiguous symbol.*risk not assessed/);
    const scopedImpact = await handleImpactAnalysis({symbol:'adjust',include_paths:['src/right.ts']},c);
    expect(scopedImpact.structuredContent?.definition).toMatchObject({found:true,file:'src/right.ts'});
    expect(scopedImpact.structuredContent?.impact_summary.direct_caller_count).toBe(1);
    expect(scopedImpact.structuredContent?.impact_summary.risk_score).toEqual(expect.any(Number));
    expect(validateStructuredContent('impact_analysis',scopedImpact.structuredContent).valid).toBe(true);
    // The shared transport executor sends actual tool errors without the
    // v1 success-schema fields (and records a real error, not a success).
    for (const symbol of ['adjust','FictionalUnseenSymbol847']) {
      const execution=await executeToolCall({name:'impact_analysis',args:{symbol},log:()=>{},
        toolHandlers:new Map([['impact_analysis',args=>handleImpactAnalysis(args as {symbol:string},c)]])});
      expect(execution.result).toBe('error');
      expect(execution.response.isError).toBe(true);
      expect(execution.response).not.toHaveProperty('structuredContent');
      expect(execution.response.content[0].text).toContain('risk not assessed');
      expect(JSON.stringify(execution.response)).not.toMatch(/src\/left.ts|src\/right.ts|risk_score|priv.ts/);
    }
    await expect(handleTraceSymbol({symbol:'adjust'},c)).rejects.toThrow(/Ambiguous symbol/);
    expect(callRelationshipsTool.inputSchema.properties.declaration_file.type).toBe('string');
  } finally {
    keys.forEach((k,i)=>{if(env[i]===undefined)delete process.env[k];else process.env[k]=env[i];});
    FEATURE_FLAGS.index_state_store=oldState;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
