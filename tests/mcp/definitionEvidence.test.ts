import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleCodebaseRetrieval } from '../../src/mcp/tools/codebaseRetrieval.js';
import { handleSemanticSearch } from '../../src/mcp/tools/search.js';
import { handleGetContext } from '../../src/mcp/tools/context.js';

it('recovers verified late-file declarations, protects source boundaries, and anchors low-budget context', async () => {
  const env = { CE_RETRIEVAL_PROVIDER:'local_native', CONTEXT_ENGINE_OFFLINE_ONLY:'1',
    CE_RETRIEVAL_DEFINITION_EVIDENCE_V1:'true', CE_AUTO_INDEX_ON_STARTUP:'false' };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  const flags = { ...FEATURE_FLAGS };
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ce-definition-recovery-'));
  try {
    Object.assign(process.env,env);
    Object.assign(FEATURE_FLAGS,{ index_state_store:true, rollout_kill_switch:false,
      retrieval_sqlite_fts5_v1:false, retrieval_chunk_search_v1:false, retrieval_lancedb_v1:false,
      retrieval_quality_guard_v1:true, retrieval_hybrid_v1:true });
    fs.mkdirSync(path.join(root,'src'));
    for(let i=0;i<190;i++) fs.writeFileSync(path.join(root,'src',`a\${String(i).padStart(3,'0')}.ts`),`export const filler\${i}=1;\n`);
    const file='src/z-ledger.ts', exact='generateVoucherReceipt';
    fs.writeFileSync(path.join(root,file),'\nexport function generateVoucherReceipt(id: string) {\n  return "voucher-" + id;\n}\n' +
      'export function generateVoucherReceipts(ids:string[]) { return ids.map(generateVoucherReceipt); }\n' +
      'function isTokenLike(token: string): boolean { return !!token; }\n' +
      'function choose(tokens: string[], i:number){ const token = tokens[i]; return token; }\n');
    fs.writeFileSync(path.join(root,'src','a-reexport.ts'),'export {generateVoucherReceipt} from "./z-ledger.js";\n');
    fs.mkdirSync(path.join(root,'private'));
    fs.writeFileSync(path.join(root,'private','secret.ts'),'export function generateVoucherReceipt(){return "private-canary";}');
    const client=new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
    for(const q of [exact,'Where are voucher receipts generated?']){
      const retr=(await handleCodebaseRetrieval({query:q,top_k:5},client)).structuredContent as any;
      expect(retr.results[0]).toMatchObject({file,lines:'2-4'});
      expect(retr.results[0].content).toContain('function generateVoucherReceipt');
      const sem=(await handleSemanticSearch({query:q,top_k:5,bypass_cache:true},client)).structuredContent as any;
      expect(sem.file_groups[0].file ?? sem.file_groups[0].path).toBe(file);
      const ctx=(await handleGetContext({query:q,max_files:5,token_budget:500,bypass_cache:true},client)).structuredContent as any;
      expect(ctx.files[0].path ?? ctx.files[0].file).toBe(file);
      expect(ctx.files[0].snippets.map((s:any)=>s.text).join('\n')).toContain(exact);
      expect(JSON.stringify(ctx)).not.toContain('private-canary');
    }
    const label='Voucher receipt generation';
    const labelRetr=(await handleCodebaseRetrieval({query:label,top_k:5},client)).structuredContent as any;
    expect(labelRetr.results[0].file).toBe(file);
    expect(labelRetr.results.filter((r:any)=>r.file===file).map((r:any)=>r.content).join('\n')).toContain('function generateVoucherReceipts');
    const labelCtx=(await handleGetContext({query:label,max_files:5,token_budget:500,bypass_cache:true},client)).structuredContent as any;
    const labelText=labelCtx.files[0].snippets.map((s:any)=>s.text).join('\n');
    expect(labelText).toContain('generateVoucherReceipt');
    expect(labelText).toContain('generateVoucherReceipts');
    const prefix=(await handleCodebaseRetrieval({query:'generateVoucherReceip',top_k:5},client)).structuredContent as any;
    expect(prefix.results).toEqual([]);
    const scoped=(await handleCodebaseRetrieval({query:exact,top_k:5,exclude_paths:[file]},client)).structuredContent as any;
    expect(scoped.results.every((r:any)=>r.file!==file)).toBe(true);
    // Exercise the behavior path, its in-memory source-position reuse and
    // fresh per-call authorization; no answer or text is cached in it.
    const behaviorQuery='What happens when voucher receipt generation is requested?';
    const body=await client.prioritizeDefinitionEvidence(behaviorQuery,[],5);
    expect(body.some(r=>r.path===file && r.bodyPassage)).toBe(true);
    const hidden=await client.prioritizeDefinitionEvidence(behaviorQuery,[],5,{excludePaths:[file]});
    expect(hidden.every(r=>r.path!==file)).toBe(true);
    const privateBody=await client.prioritizeDefinitionEvidence(behaviorQuery,[],5,{includePaths:['private/**']});
    expect(privateBody).toEqual([]);
    // Without a new freshness scan, the old in-memory positions cannot be
    // reused with changed bytes, even if the previously saved graph is ready.
    fs.writeFileSync(path.join(root,file),'export function replacedVoucherReceipt(){return "updated";}');
    const changed=await client.prioritizeDefinitionEvidence(behaviorQuery,[],5);
    expect(changed.every(r=>r.path!==file)).toBe(true);
    expect(client.getIndexStatus().isStale).toBe(true);
    const edited=(await handleCodebaseRetrieval({query:exact,top_k:5},client)).structuredContent as any;
    expect(edited.results.every((r:any)=>r.file!==file)).toBe(true);
  } finally {
    Object.assign(FEATURE_FLAGS, flags);
    for(const [key,value] of previous) { if(value===undefined) delete process.env[key]; else process.env[key]=value; }
    fs.rmSync(root,{recursive:true,force:true});
  }
},30000);
