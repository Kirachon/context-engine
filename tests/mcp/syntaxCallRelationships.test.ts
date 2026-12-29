import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { handleImpactAnalysis } from '../../src/mcp/tools/impactAnalysis.js';

it('verifies cross-file alias calls and lexical scopes, preserves true recursion, reports partial direct coverage and excludes unrelated names', async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ce-ast-rel-'));
  const oldFlags={...FEATURE_FLAGS}; const offline=process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  try {
    FEATURE_FLAGS.index_state_store=true; process.env.CONTEXT_ENGINE_OFFLINE_ONLY='1';
    const write=(file:string,content:string)=>{const full=path.join(root,file);fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,content);};
    write('src/target.ts','export function target() { return 1; }\nexport function recurse(n:number):number { return n ? recurse(n-1) : 0; }\n');
    write('src/other.ts','export function other() { return 2; }\n');
    write('src/consumer.ts',[
      'import {',
      ' target as alias, recurse',
      "} from './target.js';",
      "import { other as target } from './other.js';",
      'export function owner() {',
      ' const previous=()=>0;',
      ' alias(); alias();',
      ' target(); // alias()',
      ' return recurse(3);',
      '}',
      'export const arrow=()=>alias();',
      'class Decoy { alias() { return 0; } }',
      'new Decoy().alias();',
      'const indirect=alias; indirect();',
      'const text="alias()";',
    ].join('\n'));
    write('tests/target.test.ts',"import { target } from '../src/target.js';\nexport function check(){ return target(); }\n");
    write('src/js.mjs',"import { target } from './target.js';\nexport const example = () => target();\n");
    const c=new ContextServiceClient(root);
    expect((await c.indexWorkspace()).errors).toEqual([]);
    const rows=await c.callRelationships('target',{topK:100});
    expect(rows.callees).toEqual([]);
    expect(rows.callers.map(r=>[r.file,r.line,r.callerSymbol]).sort()).toEqual([
      ['src/consumer.ts',11,'arrow'],['src/consumer.ts',7,'owner'],['src/consumer.ts',7,'owner'],
      ['src/js.mjs',2,'example'],['tests/target.test.ts',2,'check'],
    ].sort());
    expect(new Set(rows.callers.filter(x=>x.line===7).map(x=>x.column)).size).toBe(2);
    expect(rows.metadata.coverage).toMatchObject({distinct_caller_owners:4,complete:false,possibly_truncated:false,
      unresolved_and_external_excluded:true});
    expect((await c.callRelationships('target',{direction:'callees'})).callees).toEqual([]);
    const rec=await c.callRelationships('recurse',{topK:100});
    expect(rec.callers).toEqual(expect.arrayContaining([expect.objectContaining({callerSymbol:'recurse',line:2})]));
    expect(rec.callees).toEqual([expect.objectContaining({calleeSymbol:'recurse',line:2})]);
    const impact=(await handleImpactAnalysis({symbol:'target',top_k:100},c)).structuredContent!;
    expect(impact.metadata).toMatchObject({distinct_direct_caller_owners:4,
      call_coverage:{complete:false},risk_score_scope:'observed_evidence_not_a_complete_change_risk_estimate'});
    expect(impact.test_candidates).toEqual(expect.arrayContaining([expect.objectContaining({path:'tests/target.test.ts'})]));
  } finally {
    Object.assign(FEATURE_FLAGS,oldFlags);
    if(offline===undefined)delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;else process.env.CONTEXT_ENGINE_OFFLINE_ONLY=offline;
    fs.rmSync(root,{recursive:true,force:true});
  }
});

it('can find a new direct caller in a previously indexed file when the graph has no incoming edge', async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ce-ast-missing-caller-'));
  const saved={...FEATURE_FLAGS};const offline=process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  try {
    FEATURE_FLAGS.index_state_store=true;process.env.CONTEXT_ENGINE_OFFLINE_ONLY='1';
    fs.writeFileSync(path.join(root,'target.ts'),'export function target(){return 1;}\n');
    const caller=path.join(root,'caller.ts');
    fs.writeFileSync(caller,"import { target } from './target.js';\nexport function later(){ return 0; }\n");
    const c=new ContextServiceClient(root);
    expect((await c.indexWorkspace()).errors).toEqual([]);
    expect((await c.callRelationships('target',{direction:'callers'})).callers).toEqual([]);
    fs.writeFileSync(caller,"import { target } from './target.js';\nexport function later(){ return target(); }\n");
    const changed=await c.callRelationships('target',{direction:'callers',bypassCache:true});
    expect(changed.callers).toEqual([expect.objectContaining({file:'caller.ts',line:2,callerSymbol:'later'})]);
    expect(changed.metadata.resolutionBackend).toBe('heuristic_fallback');
  } finally {
    Object.assign(FEATURE_FLAGS,saved);
    if(offline===undefined)delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;else process.env.CONTEXT_ENGINE_OFFLINE_ONLY=offline;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
