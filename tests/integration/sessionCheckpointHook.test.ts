import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  handleSavePlan, handleStartStep, handleCompleteStep, handleViewProgress,
  handleRequestApproval, initializePlanManagementServices,
} from '../../src/mcp/tools/planManagement.js';

const cli = fileURLToPath(new URL('../../bin/context-engine-checkpoint.mjs', import.meta.url));
const planId = 'fictional_restore';
const uuid1 = '00000000-0000-4000-8000-000000000001';
const uuid2 = '00000000-0000-4000-8000-000000000002';
const result = (run_id = uuid1) => ({success:true, run_id});
let root: string; let workspace: string; let store: string;
function invoke(mode: string, event: object, config: string[] = []) {
  return spawnSync(process.execPath, [cli, mode, '--workspace', workspace, '--store', store, '--plan', planId, '--slot', 'alpha', ...config],
    {input: JSON.stringify(event), encoding:'utf8', timeout:10000});
}
function eventFor(value: unknown, name = 'start_step') {
  return {cwd:workspace, hook_event_name:'PostToolUse', tool_name:'mcp__context-engine__' + name, tool_input:{plan_id:planId}, tool_response:value};
}
const run = (s: string) => JSON.parse(s);
const plan = () => ({
  id:planId, goal:'Fictional acceptance case', version:1,
  steps:[1,2].map(n => ({id:'s' + n, title:'Check ' + n, step_number:n, depends_on:n === 1 ? [] : [1]})),
});
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-hook-'));
  workspace = path.join(root, 'project'); store = path.join(root,'private');
  fs.mkdirSync(workspace); fs.mkdirSync(store, {mode:0o700});
  fs.mkdirSync(path.join(workspace,'.git')); fs.writeFileSync(path.join(workspace,'.git','HEAD'), 'ref: refs/heads/main\n');
});
afterEach(() => fs.rmSync(root, {recursive:true,force:true}));

describe('optional host checkpoint adapter', () => {
  it('captures a successful MCP lifecycle event; a fresh host receives one guarded read, not copies of plan contents', async () => {
    initializePlanManagementServices(workspace);
    expect(run(await handleSavePlan({plan:JSON.stringify(plan())})).success).toBe(true);
    const started = await handleStartStep({plan_id:planId,step_number:1});
    const e = {...eventFor({content:[{type:'text',text:started}]}), transcript_path:'/fictional/unread.jsonl',
      tool_input: {plan_id:planId,notes:'Private synthetic note',files_modified:['not-copied.ts']}};
    const captured = invoke('claude',e);
    expect([captured.status, captured.stdout, captured.stderr]).toEqual([0,'','']);
    // Confirm retention is only an opaque binding digest plus the pre-existing run identity.
    const [file] = fs.readdirSync(store);
    const raw = fs.readFileSync(path.join(store,file),'utf8');
    expect(raw).toMatch(/^[a-f0-9]{64}:[a-f0-9-]{36}\n$/);
    expect(raw).not.toContain(planId);
    expect(invoke('capture', e).status).toBe(0);
    expect(fs.readdirSync(store)).toEqual([file]);
    await handleCompleteStep({plan_id:planId,step_number:1,expected_run_id:run(started).run_id,notes:'Fictional'});
    initializePlanManagementServices(workspace);
    const request = run(invoke('resume',{cwd:workspace}).stdout);
    expect(request).toEqual({name:'view_progress',arguments:{plan_id:planId,expected_run_id:run(started).run_id}});
    const observed = run(await handleViewProgress(request.arguments));
    expect(observed.progress.percentage).toBe(50);
    expect(observed.checkpoint).toEqual({source:'recorded_progress',plan_status:'executing',approval_hold:false,review_before_editing:true});
    const compact = run(invoke('claude',{hook_event_name:'SessionStart',source:'compact',cwd:workspace}).stdout);
    expect(compact.hookSpecificOutput.additionalContext).toContain(run(started).run_id);
    expect(compact.hookSpecificOutput.additionalContext).not.toContain('Fictional acceptance');
    await handleRequestApproval({plan_id:planId,step_numbers:[2]});
    expect(run(await handleViewProgress(request.arguments)).checkpoint.approval_hold).toBe(true);
    // Reusing the same human-readable plan ID for a different run does not authorize that run.
    await handleSavePlan({plan:JSON.stringify({...plan(),version:2}),overwrite:true});
    const newer = run(await handleStartStep({plan_id:planId,step_number:1}));
    expect(newer.run_id).not.toBe(request.arguments.expected_run_id);
    const rejected = run(await handleViewProgress(request.arguments));
    expect(rejected.success).toBe(false);
    expect(rejected).not.toHaveProperty('progress');
    expect(JSON.stringify(rejected)).not.toContain(newer.run_id);
    expect(invoke('capture',eventFor(newer)).status).toBe(1);
    expect(fs.readFileSync(path.join(store,file),'utf8')).toBe(raw);
    expect(run(await handleViewProgress({plan_id:planId}))).not.toHaveProperty('checkpoint');
  });

  it('ignores unrelated tools, other plans, failed, ambiguous or mismatched responses, and other host events', () => {
    const skip = [
      eventFor(result(),'save_plan'), {...eventFor(result()),tool_name:'mcp__another__start_step'},
      {...eventFor(result()),tool_input:{plan_id:'other'}}, eventFor({success:false,run_id:uuid1}),
      eventFor({isError:true,content:[{type:'text',text:JSON.stringify(result())}]}),
      eventFor([{type:'image'}]), eventFor([{type:'text',text:'bad'}]),
      eventFor({success:true,run_id:uuid1,progress:{plan_id:'other'}}),
      {...eventFor(result()),tool_input:{plan_id:planId,expected_run_id:uuid2}},
      {...eventFor(result()),hook_event_name:'Other'}, {...eventFor(result()),cwd:root},
    ];
    for (const e of skip) expect([invoke('claude',e).stdout,fs.readdirSync(store)]).toEqual(['',[]]);
    expect(invoke('claude',{hook_event_name:'SessionStart',source:'clear',cwd:workspace}).stdout).toBe('');
  });

  it('separates workspaces, branches and aliases; tolerates documented JSON text/array transport', () => {
    expect(invoke('capture',eventFor([ {type:'text',text:JSON.stringify(result())} ])).status).toBe(0);
    expect(invoke('capture',eventFor(JSON.stringify(result()))).status).toBe(0);
    expect(invoke('resume',{cwd:workspace},['--server','ce2']).stdout).toBe('');
    fs.writeFileSync(path.join(workspace,'.git','HEAD'), 'ref: refs/heads/other\n');
    expect(invoke('resume',{cwd:workspace}).stdout).toBe('');
    fs.writeFileSync(path.join(workspace,'.git','HEAD'), 'ref: refs/heads/main\n');
    expect(run(invoke('resume',{cwd:workspace}).stdout).arguments.expected_run_id).toBe(uuid1);
    workspace = path.join(root,'other'); fs.mkdirSync(workspace);
    expect(invoke('resume',{cwd:workspace}).stdout).toBe('');
  });

  it('pins one run when two independent clients race to capture different runs', async () => {
    const send = (runId: string) => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, 'capture', '--workspace', workspace, '--store', store,
        '--plan', planId, '--slot', 'alpha'], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 10000 });
      child.once('error', reject); child.once('close', resolve);
      child.stdin.end(JSON.stringify(eventFor(result(runId))));
    });
    const candidates = [uuid1, uuid2, uuid1, uuid2];
    const codes = await Promise.all(candidates.map(send));
    const winner = run(invoke('resume', {cwd:workspace}).stdout).arguments.expected_run_id;
    expect([uuid1, uuid2]).toContain(winner);
    expect(codes).toEqual(candidates.map(id => id === winner ? 0 : 1));
    expect(fs.readdirSync(store)).toHaveLength(1);
  });

  it('refuses a damaged receipt, oversized event or storage inside the project', () => {
    expect(invoke('capture',eventFor(result())).status).toBe(0);
    const [file] = fs.readdirSync(store);
    fs.writeFileSync(path.join(store,file),'damaged');
    for (const r of [invoke('resume',{cwd:workspace}), invoke('capture',eventFor(result()))]) {
      expect(r.status).toBe(1); expect(r.stdout).toBe(''); expect(r.stderr).not.toContain(root);
    }
    expect(fs.readFileSync(path.join(store,file),'utf8')).toBe('damaged');
    expect(invoke('capture',{...eventFor(result()),noise:'X'.repeat(132000)}).status).toBe(1);
    store = path.join(workspace,'state'); fs.mkdirSync(store,{mode:0o700});
    expect(invoke('capture',eventFor(result())).status).toBe(1); expect(fs.readdirSync(store)).toEqual([]);
  });

  (process.platform === 'win32' ? it.skip : it)('refuses a nonprivate store and a symlink receipt', () => {
    fs.chmodSync(store,0o755);
    expect(invoke('capture',eventFor(result())).status).toBe(1);
    fs.chmodSync(store,0o700); expect(invoke('capture',eventFor(result())).status).toBe(0);
    const file = path.join(store,fs.readdirSync(store)[0]);
    const target = path.join(root,'unrelated'); fs.writeFileSync(target,'fictional');
    fs.unlinkSync(file); fs.symlinkSync(target,file);
    expect(invoke('resume',{cwd:workspace}).status).toBe(1);
    expect(invoke('capture',eventFor(result())).status).toBe(1);
    expect(fs.readFileSync(target,'utf8')).toBe('fictional');
  });
});
