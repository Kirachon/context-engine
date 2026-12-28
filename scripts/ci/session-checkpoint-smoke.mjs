/** Two fresh, offline stdio MCP servers; real SDK calls; no model login or client account. Run after npm run build. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../../',import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'ce-fictional-checkpoint-smoke-'));
const workspace = path.join(temp,'project'), store = path.join(temp,'private'), planId = 'fictional_session';
const plan = {id:planId, version:1, goal:'Fictional fixture', steps:[
  {id:'s1',step_number:1,title:'First',depends_on:[]},
  {id:'s2',step_number:2,title:'Second',depends_on:[1]},
]};
fs.mkdirSync(workspace);
fs.mkdirSync(store,{mode:0o700});
function hook(mode, event) {
  const r = spawnSync(process.execPath,[path.join(root,'bin/context-engine-checkpoint.mjs'),mode,
    '--workspace',workspace,'--store',store,'--plan',planId,'--slot','smoke'],{
    input:JSON.stringify(event),timeout:10000,encoding:'utf8',
  });
  assert.equal(r.status,0,r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
}
function unpack(r) {
  assert.equal(!!r.isError,false);
  assert.equal(r.content?.length,1);
  assert.equal(r.content[0].type,'text');
  return JSON.parse(r.content[0].text);
}
async function withClient(name, fn) {
  const transport = new StdioClientTransport({
    command:process.execPath,args:[path.join(root,'dist/index.js'),'--workspace',workspace],
    // SDK inherits only its usual safe defaults; test never imports API keys or host telemetry.
    env:{CONTEXT_ENGINE_OFFLINE_ONLY:'1',CE_AUTO_INDEX_ON_STARTUP:'false',CE_PERF_PROFILE:'default'},
    stderr:'ignore',
  });
  const client = new Client({name,version:'1.0.0'},{capabilities:{}});
  try { await client.connect(transport); return await fn(client); }
  finally { await client.close(); }
}
try {
  const run = await withClient('fictional-checkpoint-writer', async c => {
    const saved = unpack(await c.callTool({name:'save_plan',arguments:{plan:JSON.stringify(plan)}}));
    assert.equal(saved.success,true);
    const args = {plan_id:planId,step_number:1};
    const r = await c.callTool({name:'start_step',arguments:args});
    const started = unpack(r); assert.equal(started.success,true);
    assert.equal(hook('claude',{cwd:workspace,hook_event_name:'PostToolUse',
      tool_name:'mcp__context-engine__start_step',tool_input:args,tool_response:r}),null);
    const done = unpack(await c.callTool({name:'complete_step',arguments:{...args,expected_run_id:started.run_id}}));
    assert.equal(done.progress.percentage,50);
    return started.run_id;
  });
  await withClient('fictional-checkpoint-reader',async c => {
    const request = hook('resume',{cwd:workspace});
    assert.deepEqual(request,{name:'view_progress',arguments:{plan_id:planId,expected_run_id:run}});
    const before = unpack(await c.callTool(request));
    assert.equal(before.run_id,run); assert.equal(before.progress.percentage,50);
    assert.equal(before.checkpoint.approval_hold,false); assert.equal(before.checkpoint.review_before_editing,true);
    assert.equal(unpack(await c.callTool({name:'request_approval',arguments:{plan_id:planId,step_numbers:[2]}})).success,true);
    assert.equal(unpack(await c.callTool(request)).checkpoint.approval_hold,true);
    assert.equal(unpack(await c.callTool({name:'save_plan',arguments:{plan:JSON.stringify({...plan,version:2}),overwrite:true}})).success,true);
    const later = unpack(await c.callTool({name:'start_step',arguments:{plan_id:planId,step_number:1}}));
    assert.notEqual(later.run_id,run);
    const rejected = unpack(await c.callTool(request));
    assert.equal(rejected.success,false); assert.equal(rejected.progress,undefined);
    assert(!JSON.stringify(rejected).includes(later.run_id));
  });
  process.stdout.write('PASS: two independent offline MCP clients; actual post-tool capture; guarded 50% recovery, pending-approval hold and stale-run rejection.\n');
} finally { fs.rmSync(temp,{recursive:true,force:true}); }
