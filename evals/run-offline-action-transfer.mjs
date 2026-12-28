// Reproduce offline ranking transfer on disposable synthetic workspaces.
// Usage: node evals/run-offline-action-transfer.mjs <absolute-built-dist/index.js> [default|passages|actions]
// Emits results, not a universal quality gate. Correct files without the evidence line count separately.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entry = process.argv[2];
const mode = process.argv[3] || 'default';
assert.ok(entry && path.isAbsolute(entry), 'Pass an absolute path to the compiled server entrypoint');
assert.ok(['default', 'passages', 'actions'].includes(mode), 'Expected default, passages, or actions');
const bytes = await readFile(new URL('./fixtures/offline-action-transfer.json', import.meta.url));
const fixture = JSON.parse(bytes);
const root = await mkdtemp(path.join(tmpdir(), 'ce-transfer-'));
const client = new Client({ name:'ce-transfer-eval', version:'1' }, { capabilities:{} });
const transport = new StdioClientTransport({
  command:process.execPath, args:[entry, '--workspace', root], cwd:root, stderr:'pipe',
  env:{
    PATH:process.env.PATH ?? '', HOME:root, USERPROFILE:root,
    ...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {}),
    CONTEXT_ENGINE_OFFLINE_ONLY:'1', CE_AUTO_INDEX_ON_STARTUP:'false',
    CE_INDEX_STATE_STORE:'true', CE_RETRIEVAL_PROVIDER:'local_native', CE_PERF_PROFILE:'default',
    CE_RETRIEVAL_QUESTION_PASSAGES_V1:String(mode!=='default'),
    CE_RETRIEVAL_QUESTION_ACTIONS_V1:String(mode==='actions'),
    CE_PERSIST_SEARCH_CACHE:'false', CE_PERSIST_CONTEXT_CACHE:'false', CE_INTERNAL_REQUEST_CACHE:'false',
    CE_RETRIEVAL_REQUEST_MEMO_V2:'false', CE_RETRIEVAL_HYBRID_V1:'false',
    CE_WATCHER_POLICY_REFRESH:'false', CE_RETRIEVAL_SQLITE_FTS5_V1:'false',
    CE_RETRIEVAL_CHUNK_SEARCH_V1:'false', CE_RETRIEVAL_LANCEDB_V1:'false',
    CE_TELEMETRY:'false', OTEL_SDK_DISABLED:'true',
  },
});
let errors = '';
transport.stderr?.on('data', b => { errors=(errors+String(b)).slice(-3000) });
try {
  for (const [rel, contents] of Object.entries(fixture.files)) {
    const file = path.resolve(root, rel);
    assert.ok(file.startsWith(root + path.sep), 'fixture path must stay in temp root');
    await mkdir(path.dirname(file), { recursive:true });
    await writeFile(file, contents);
  }
  await client.connect(transport);
  async function call(name, args={}) {
    const response = await client.callTool({ name, arguments:args });
    assert.ok(!response.isError, name + ': ' + JSON.stringify(response.content).slice(0,1200));
    return response;
  }
  await call('index_workspace');
  const status=await call('index_status');
  assert.equal(status.structuredContent?.status?.isStale, false, 'fixture has to be fully indexed');
  assert.equal(status.structuredContent.status.state, 'idle');
  assert.ok(status.structuredContent.status.indexedGenerationFingerprint && status.structuredContent.status.indexedGenerationFingerprint === status.structuredContent.status.currentGenerationFingerprint);
  const rows=[];
  for (const [id,group,query,expected,anchor] of fixture.cases) {
    const response=await call('codebase_retrieval',{query,top_k:5});
    const results=response.structuredContent.results;
    assert.ok(Array.isArray(results), 'missing results');
    assert.ok(!JSON.stringify(response).includes('OMITTED_COPPER_814') && results.every(x=>!x.file?.startsWith('private/')), 'ignored canary surfaced');
    const k=results.findIndex(x=>x.file===expected)+1;
    const evidenceRank=results.findIndex(x=>x.file===expected && x.content?.includes(anchor))+1;
    rows.push({id,group,rank:k,evidenceRank,first:results[0]?.file ?? null,top5:results.map(x=>x.file)});
  }
  const canary = await call('codebase_retrieval',{query:'withheldSentinel',top_k:5});
  assert.ok(!JSON.stringify(canary).includes('OMITTED_COPPER_814') && canary.structuredContent.results.every(x=>!x.file?.startsWith('private/')), 'direct canary retrieval leaked');
  const stats = rows => ({n:rows.length,top1:rows.filter(r=>r.rank===1).length,top3:rows.filter(r=>r.rank>0&&r.rank<=3).length,
    top5:rows.filter(r=>r.rank>0).length,evidenceTop1:rows.filter(r=>r.evidenceRank===1).length,
    evidenceTop5:rows.filter(r=>r.evidenceRank>0).length,mrr5:Math.round(1000*rows.reduce((s,r)=>s+(r.rank?1/r.rank:0),0)/rows.length)/1000});
  console.log(JSON.stringify({schema:1,mode,fixtureSha256:createHash('sha256').update(bytes).digest('hex'),canary:'not returned',all:stats(rows),paraphrases:stats(rows.filter(r=>r.group==='paraphrase')),controls:stats(rows.filter(r=>r.group==='control')),rows},null,2));
} catch (e) {
  console.error(errors);
  throw e;
} finally {
  await client.close().catch(()=>{});
  await rm(root,{recursive:true,force:true});
}
