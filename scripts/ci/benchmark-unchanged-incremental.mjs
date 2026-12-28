import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
// Run from the checkout after npm run build. No model or network calls.
const cwd=process.cwd();
process.env.CONTEXT_ENGINE_OFFLINE_ONLY='1';
process.env.CE_RETRIEVAL_PROVIDER='local_native';
process.env.CE_PERF_PROFILE='default';
process.env.CE_INDEX_STATE_STORE='true';
process.env.CE_SKIP_UNCHANGED_INDEXING='true';
process.env.CE_HASH_NORMALIZE_EOL='false';
process.env.CE_PERSIST_SEARCH_CACHE='false';
process.env.CE_PERSIST_CONTEXT_CACHE='false';
const {ContextServiceClient}=await import(pathToFileURL(path.join(cwd,'dist/mcp/serviceClient.js')).href);
for (const size of [100,1000,3000]) {
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ce-noop-bench-'));
try {
for(let i=0;i<size;i++) fs.writeFileSync(path.join(root,'file'+i+'.ts'),`export function probe${i}(value:number) { return value + ${i}; }\n`);
let c=new ContextServiceClient(root);const first=await c.indexWorkspace(); if(first.errors.length)throw Error(JSON.stringify(first));
c.getIndexStatus();
const names=Array.from({length:10},(_,i)=>'file'+i+'.ts');
const durations=[];const state=path.join(root,'.context-engine-index-state.json');const before=fs.readFileSync(state,'utf8');
for(let i=0;i<5;i++){let t=performance.now();let result=await c.indexFiles(names);if(result.errors.length)throw Error(JSON.stringify(result));durations.push(performance.now()-t);}
const after=fs.readFileSync(state,'utf8');fs.writeFileSync(path.join(root,'file0.ts'),'export function probe0() { return 9999; }\n');const edit=await c.indexFiles(['file0.ts']);const st=c.getIndexStatus();if(edit.errors.length||st.isStale)throw Error(JSON.stringify({edit,st}));
const hits=await c.semanticSearch('probe0',3);if(!JSON.stringify(hits).includes('9999'))throw Error('changed source absent');
durations.sort((a,b)=>a-b);console.log(JSON.stringify({size,median_ms:+durations[2].toFixed(2),all_ms:durations.map(x=>+x.toFixed(2)),state_unchanged:before===after,edit_verified:true}));
}finally{fs.rmSync(root,{recursive:true,force:true})}
}
