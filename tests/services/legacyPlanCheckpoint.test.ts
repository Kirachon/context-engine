import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PlanPersistenceService } from '../../src/mcp/services/planPersistenceService.js';
import { composeSharedHandoffPayload } from '../../src/mcp/handoff/sharedCore.js';
import {
  handleCompleteStep, handleDeletePlan, handleListPlans, handleRequestApproval,
  handleRespondApproval, handleSavePlan, handleStartStep, handleViewProgress,
  initializePlanManagementServices, readPersistedPlanState,
} from '../../src/mcp/tools/planManagement.js';
const id = 'fictional-legacy';
const receipt = 'FICTIONAL_PRIVATE_RECEIPT';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const plan = () => ({ id, version: 1, goal: 'Fictional bookmark',
  steps: [1,2].map(n => ({ step_number:n, id:'step-'+n,title:'Step '+n,description:'Fictional',depends_on:n===2?[1]:[],blocks:n===1?[2]:[],files_to_modify:[],files_to_create:[],files_to_delete:[],acceptance_criteria:[] })) });
const parse = async (value: Promise<string>) => JSON.parse(await value);

describe('previous local bookmark checkpoint compatibility', () => {
  let workspace: string, dir: string, indexPath: string;
  const read = () => fs.readFileSync(indexPath, 'utf8');
  const listing = () => handleListPlans({});
  const record = () => JSON.parse(read()).plans[0];
  const scope = (head: string | null = null) => hash([process.platform === 'win32' ? fs.realpathSync.native(workspace).toLowerCase() : fs.realpathSync.native(workspace),head]);
  function write(entry: any, reseal = true) {
    if (reseal) entry.checkpoint_digest = hash([entry.id,entry.version,entry.status,entry.checkpoint]);
    fs.writeFileSync(indexPath, JSON.stringify({version:1,plans:[entry],last_updated:'2026-01-01T00:00:00Z'},null,2));
  }
  function seed() {
    const p=plan(); const file=path.join(dir,id+'.plan.json');
    fs.writeFileSync(file,JSON.stringify(p,null,2));
    const execution={plan_id:id,plan_version:1,status:'executing',steps:[
      {step_number:1,step_id:'step-1',status:'completed',retry_count:0,notes:receipt,files_modified:['src/fictional.ts']},
      {step_number:2,step_id:'step-2',status:'ready',retry_count:0}
    ],current_steps:[],ready_steps:[2],blocked_steps:[]};
    const entry={id,name:'Fictional',goal:p.goal,status:'executing',version:1,file_path:file,created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z',step_count:2,unknown_private:receipt,
      checkpoint:{schema_version:1,revision:randomUUID(),scope:scope(),plan_hash:hash(p),execution,pending_approvals:[]}};
    write(entry);return entry;
  }
  beforeEach(() => {
    workspace=fs.mkdtempSync(path.join(os.tmpdir(),'ce-legacy-compat-'));
    dir=path.join(workspace,'.context-engine-plans');fs.mkdirSync(dir); indexPath=path.join(dir,'plans-index.json');
    seed();initializePlanManagementServices(workspace);
  });
  afterEach(()=>fs.rmSync(workspace,{recursive:true,force:true}));

  it('prefers a verified embedded checkpoint over unrelated opaque standalone files', async () => {
    const other=path.join(workspace,'.context-engine','plan-checkpoints');
    fs.mkdirSync(other,{recursive:true});fs.writeFileSync(path.join(other,'opaque.bin'),'PRIVATE_STANDALONE');
    const before=read();
    for(let i=0;i<2;i++){
      initializePlanManagementServices(workspace);
      const result=await parse(handleViewProgress({plan_id:id}));
      expect(result.progress.percentage).toBe(50);
      expect(result.run_id).toBe(record().checkpoint.revision);
      expect(JSON.stringify(result)).not.toContain('PRIVATE_STANDALONE');
    }
    expect(read()).toBe(before);
  });

  it('reads progress and private receipt only for a selected plan; migrates atomically on the next valid step',async()=>{
    const before=read();const old=record();
    expect(await listing()).not.toMatch(/checkpoint|unknown_private|FICTIONAL_PRIVATE_RECEIPT/);
    const prog=await parse(handleViewProgress({plan_id:id}));expect(prog.progress.percentage).toBe(50);
    expect(prog.ready_steps).toEqual([2]);expect(prog.run_id).toBe(old.checkpoint.revision);
    const state=await readPersistedPlanState(id);expect(state.ok).toBe(true);
    if(!state.ok)throw new Error('not recoverable');
    expect(state.state.execution.steps[0].notes).toBe(receipt);
    expect(state.state.pending_approvals).toEqual([]);
    const handoff=composeSharedHandoffPayload({planState:state.state,approvedMemories:[],recentReviewFindings:[]});
    expect(handoff.completed_steps[0].completion_notes).toBe(receipt);
    expect(handoff.scope_in).toEqual([]);
    expect(handoff.next_actions).toEqual(['Confirm the saved plan scope and constraints before continuing.']);
    expect(read()).toBe(before);
    const wrong=await parse(handleStartStep({plan_id:id,step_number:1,expected_run_id:prog.run_id}));
    expect(wrong.success).toBe(false);expect(read()).toBe(before);
    const started=await parse(handleStartStep({plan_id:id,step_number:2,expected_run_id:prog.run_id}));
    expect(started.success).toBe(true);expect(started.run_id).toBe(prog.run_id);
    const next=record();expect(next.checkpoint).toBeUndefined();expect(next.checkpoint_digest).toBeUndefined();
    expect(next.runtime.execution.steps[0].notes).toBe(receipt);expect(next.runtime.approvals).toEqual([]);
    const archiveDir=path.join(dir,'.legacy-checkpoints');
    const archives=fs.readdirSync(archiveDir).filter(f=>/^legacy-checkpoint-.*\.json$/.test(f));
    expect(archives).toHaveLength(1);expect(JSON.parse(fs.readFileSync(path.join(archiveDir,archives[0]),'utf8')).record).toEqual(old);
    expect(fs.readFileSync(path.join(archiveDir,'.gitignore'),'utf8')).toBe('*\n');
    initializePlanManagementServices(workspace);
    await expect(handleCompleteStep({plan_id:id,step_number:2,expected_run_id:randomUUID()})).rejects.toThrow(/run changed/i);
    expect((await parse(handleCompleteStep({plan_id:id,step_number:2,expected_run_id:prog.run_id}))).success).toBe(true);
    expect((await parse(handleViewProgress({plan_id:id}))).progress.percentage).toBe(100);
    expect(await listing()).not.toMatch(/checkpoint|unknown_private|FICTIONAL_PRIVATE_RECEIPT/);
  });

  it('preserves an in-progress step and blocks starting a pending dependent step',async()=>{
    const r=record();r.checkpoint.execution.steps[0].status='in_progress';r.checkpoint.execution.steps[1].status='pending';
    r.checkpoint.execution.current_steps=[1];r.checkpoint.execution.ready_steps=[];r.checkpoint.execution.blocked_steps=[2];write(r);
    const before=read();expect((await parse(handleViewProgress({plan_id:id}))).current_steps).toEqual([1]);
    expect((await parse(handleStartStep({plan_id:id,step_number:2}))).success).toBe(false);expect(read()).toBe(before);
    expect((await parse(handleCompleteStep({plan_id:id,step_number:1}))).success).toBe(true);
    expect((await parse(handleViewProgress({plan_id:id}))).ready_steps).toEqual([2]);
  });

  it('archives the original detached record even if a mutator changes a copied receipt',async()=>{
    const old=record();
    await new PlanPersistenceService(workspace).mutateRuntime(id,({runtime})=>{
      runtime.execution!.steps[0].notes='Updated fictional receipt';
      return {value:true,commit:true};
    });
    const archiveDir=path.join(dir,'.legacy-checkpoints');
    const file=fs.readdirSync(archiveDir).find(f=>f.startsWith('legacy-checkpoint-'))!;
    expect(JSON.parse(fs.readFileSync(path.join(archiveDir,file),'utf8')).record).toEqual(old);
    expect(record().runtime.execution.steps[0].notes).toBe('Updated fictional receipt');
  });

  it('retains the old checkpoint if an existing archive ignore rule is unsafe',async()=>{
    const archiveDir=path.join(dir,'.legacy-checkpoints');fs.mkdirSync(archiveDir);fs.writeFileSync(path.join(archiveDir,'.gitignore'),'!*.json');
    const before=read();await expect(handleStartStep({plan_id:id,step_number:2})).rejects.toThrow(/archive ignore rule/i);
    expect(read()).toBe(before);expect(fs.readdirSync(archiveDir)).toEqual(['.gitignore']);
  });

  it('supports a verified older ready plan with no execution, but never invents progress',async()=>{
    const r=record();r.status='ready';delete r.checkpoint.execution;write(r);
    const before=read();const snap=await new PlanPersistenceService(workspace).getRuntimeSnapshot(id);
    expect(snap?.runtime?.execution).toBeUndefined();expect(read()).toBe(before);
    expect((await parse(handleStartStep({plan_id:id,step_number:1}))).success).toBe(true);
    expect(record().runtime.execution.current_steps).toEqual([1]);
  });

  it.each(['digest','payload','scope','dependency','mixed','inconsistent-array'])('fails closed on %s corruption',async(kind)=>{
    const r=record();
    if(kind==='digest'){r.checkpoint.execution.steps[0].notes='forged';write(r,false);}
    if(kind==='payload'){fs.writeFileSync(path.join(dir,id+'.plan.json'),JSON.stringify({...plan(),goal:'Different goal'}));}
    if(kind==='scope'){r.checkpoint.scope=hash('another workspace');write(r);}
    if(kind==='dependency'){r.checkpoint.execution.steps[0].status='pending';r.checkpoint.execution.blocked_steps=[1];write(r);}
    if(kind==='mixed'){r.runtime_digest='invalid';write(r);}
    if(kind==='inconsistent-array'){r.checkpoint.execution.ready_steps=[];write(r);}
    const before=read();
    await expect(new PlanPersistenceService(workspace).getRuntimeSnapshot(id)).rejects.toThrow();
    await expect(handleStartStep({plan_id:id,step_number:2})).rejects.toThrow();
    expect(read()).toBe(before);expect(await listing()).not.toMatch(/checkpoint|FICTIONAL_PRIVATE_RECEIPT/);
  });

  it('refuses old held/pending approvals and replayed legacy request IDs, including overwrite/delete',async()=>{
    const r=record();r.checkpoint.pending_approvals=[{id:'legacy-request',plan_id:id,status:'pending'}];
    r.pending_approval_count=1;write(r);const before=read();
    await expect(handleStartStep({plan_id:id,step_number:2})).rejects.toThrow(/approval/i);
    expect((await parse(handleRespondApproval({request_id:'legacy-request',action:'approve'}))).success).toBe(false);
    expect((await parse(handleSavePlan({plan:JSON.stringify(plan()),overwrite:true}))).success).toBe(false);
    expect((await parse(handleDeletePlan({plan_id:id}))).success).toBe(false);
    expect(read()).toBe(before);expect(await listing()).not.toContain('legacy-request');
    r.checkpoint.pending_approvals=[];delete r.pending_approval_count;r.approval_hold='rejected';r.checkpoint.approval_hold='rejected';write(r);
    await expect(handleViewProgress({plan_id:id})).rejects.toThrow(/approval/i);
  });

  it('refuses a previously approved checkpoint without granting fresh authority',async()=>{
    const r=record();r.status='approved';delete r.checkpoint.execution;write(r);
    const before=read();await expect(handleStartStep({plan_id:id,step_number:1})).rejects.toThrow(/approval/i);expect(read()).toBe(before);
  });

  it('checks the original Git branch binding even for the same workspace',async()=>{
    fs.mkdirSync(path.join(workspace,'.git'));const head=path.join(workspace,'.git','HEAD');
    fs.writeFileSync(head,'ref: refs/heads/legacy\n');const r=record();r.checkpoint.scope=scope('ref: refs/heads/legacy');write(r);
    expect((await parse(handleViewProgress({plan_id:id}))).progress.percentage).toBe(50);
    fs.writeFileSync(head,'ref: refs/heads/other\n');
    await expect(handleViewProgress({plan_id:id})).rejects.toThrow(/workspace\/branch/i);
  });

  it('does not break an existing legacy writer lock',async()=>{
    const lock=path.join(dir,'plans-index.json.lock');fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'other-owner'),'');
    const before=read();await expect(handleStartStep({plan_id:id,step_number:2})).rejects.toThrow(/legacy bookmark writer/i);
    expect(read()).toBe(before);expect(fs.readdirSync(lock)).toEqual(['other-owner']);
  });

  it('enforces fresh pending approval and readiness gates after converting a legacy bookmark',async()=>{
    const request=await parse(handleRequestApproval({plan_id:id,step_numbers:[2]}));
    const before=read();await expect(handleStartStep({plan_id:id,step_number:2})).rejects.toThrow(/approval/i);
    expect(read()).toBe(before);
    expect(await parse(handleViewProgress({plan_id:id}))).toMatchObject({ready_steps:[],dependency_ready_steps:[2],approval_hold:true});
    expect(read()).toBe(before);
    expect((await parse(handleRespondApproval({request_id:request.request.id,action:'approve'}))).success).toBe(true);
    expect(await parse(handleViewProgress({plan_id:id}))).toMatchObject({ready_steps:[2],progress:{ready_steps:1}});
    expect((await parse(handleStartStep({plan_id:id,step_number:2}))).success).toBe(true);
  });
});
