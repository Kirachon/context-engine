// Compare immutable builds against the same fresh fictional workspace. Usage:
// node evals/runQuestionActionFixture.mjs [absolute compiled repository root]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const self = fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(process.argv[2] || path.join(self, '..'));
Object.assign(process.env, {
  CONTEXT_ENGINE_OFFLINE_ONLY: '1', CE_INDEX_STATE_STORE:'true', CE_RETRIEVAL_PROVIDER:'local_native',
  CE_PERF_PROFILE:'default', CE_RETRIEVAL_QUESTION_PASSAGES_V1:'true', CE_RETRIEVAL_QUESTION_ACTIONS_V1:'true',
  CE_INTERNAL_REQUEST_CACHE:'false',
  CE_AUTO_INDEX_ON_STARTUP:'false', CE_RETRIEVAL_REQUEST_MEMO_V2:'false', CE_RETRIEVAL_HYBRID_V1:'false',
  CE_WATCHER_POLICY_REFRESH:'false', CE_RETRIEVAL_LANCEDB_V1:'false', CE_RETRIEVAL_SQLITE_FTS5_V1:'false',
  CE_RETRIEVAL_CHUNK_SEARCH_V1:'false', CE_METRICS:'false', CE_OTEL_ENABLED:'false', CE_ROLLOUT_KILL_SWITCH:'false',
});
const load = rel => import(pathToFileURL(path.join(root, 'dist', rel)).href);
const {ContextServiceClient} = await load('mcp/serviceClient.js');
const {handleCodebaseRetrieval} = await load('mcp/tools/codebaseRetrieval.js');
const cases = JSON.parse(await fs.readFile(path.join(self,'fixtures/question-actions/cases.json'),'utf8'));
const repo = await fs.mkdtemp(path.join(os.tmpdir(),'ce-action-fictional-'));
try {
  for (const c of cases) {
    await fs.writeFile(path.join(repo,c.path),c.body);
    await fs.writeFile(path.join(repo,c.path.replace('z','a')),c.decoy);
  }
  const client = new ContextServiceClient(repo);
  const result = await client.indexWorkspace();
  assert.deepEqual(result.errors, []);
  assert.equal(client.getIndexStatus().isStale,false);
  const observations=[];
  for (const c of cases) {
    const start=performance.now();
    const r = await handleCodebaseRetrieval({query:c.query,top_k:5},client);
    assert.equal(!!r.isError,false);
    const results = r.structuredContent.results;
    for (const {file,content} of results) assert.ok((await fs.readFile(path.join(repo,file),'utf8')).includes(content));
    const rank=results.findIndex(x=>x.file===c.path)+1;
    observations.push({query:c.query,expected:c.path,rank,first:results[0]?.file??null,ms:+(performance.now()-start).toFixed(2)});
  }
  console.log(JSON.stringify({observations,top1:observations.filter(r=>r.rank===1).length,
    top3:observations.filter(r=>r.rank>0 && r.rank<=3).length,total:cases.length},null,2));
} finally { await fs.rm(repo,{recursive:true,force:true}) }
