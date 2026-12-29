import { afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { createDraftSuggestionRecord } from '../../src/mcp/memorySuggestions.js';
import { MemorySuggestionStore } from '../../src/mcp/memorySuggestionStore.js';
import { handleAddMemory } from '../../src/mcp/tools/memory.js';
import { handleReviewMemorySuggestions } from '../../src/mcp/tools/memoryReview.js';

function createMockServiceClient(workspacePath: string, options?: { failReadback?: boolean }) {
  const client = new ContextServiceClient(workspacePath);
  if (options?.failReadback) jest.spyOn(client, 'readApprovedMemoryFile').mockReturnValue(undefined);
  return client;
}

describe('review_memory_suggestions tool', () => {
  const originalFlag = FEATURE_FLAGS.memory_suggestions_v1;

  afterEach(() => {
    FEATURE_FLAGS.memory_suggestions_v1 = originalFlag;
  });

  it('approves a draft by promoting it through the durable memory writer', async () => {
    FEATURE_FLAGS.memory_suggestions_v1 = true;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-memory-review-promote-'));
    const store = new MemorySuggestionStore(tmp);
    store.saveDraft(
      createDraftSuggestionRecord({
        draft_id: 'draft-1',
        session_id: 'session-1',
        source_type: 'explicit_user_directives',
        source_ref: 'thread://1',
        category: 'decisions',
        title: 'Keep transport additive',
        content: 'Do not rename MCP endpoints while memory mode is rolling out.',
        metadata: {
          priority: 'critical',
          subtype: 'plan_note',
          source: 'user directive',
        },
        score_breakdown: {
          repetition: 1,
          directive_strength: 1,
          source_reliability: 1,
          traceability: 1,
          stability_penalty: 0,
        },
        confidence: 0.94,
      })
    );

    try {
      const response = JSON.parse(
        await handleReviewMemorySuggestions(
          { action: 'approve', session_id: 'session-1' },
          createMockServiceClient(tmp)
        )
      ) as { success: boolean; updated_drafts?: Array<{ state: string }> };

      expect(response.success).toBe(true);
      expect(response.updated_drafts?.[0]?.state).toBe('promoted');

      const storedDraft = store.getDraft('session-1', 'draft-1');
      expect(storedDraft?.state).toBe('promoted');
      expect(storedDraft?.promotion_result?.index_status).toBe('completed');

      const memoryFile = path.join(tmp, '.memories', 'decisions.md');
      expect(fs.existsSync(memoryFile)).toBe(true);
      const content = fs.readFileSync(memoryFile, 'utf-8');
      expect(content).toContain('Keep transport additive');
      expect(content).toContain('Do not rename MCP endpoints while memory mode is rolling out.');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('uses only policy-checked, non-archived records of the promoted category and makes no change if it is denied', async () => {
    FEATURE_FLAGS.memory_suggestions_v1 = true;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-memory-review-scoped-'));
    try {
      const client = createMockServiceClient(tmp), store = new MemorySuggestionStore(tmp);
      const file = store.saveDraft(createDraftSuggestionRecord({
        draft_id:'scope', session_id:'s', source_type:'explicit_user_directives', source_ref:'local/fictional',
        category:'decisions', content:'Enable offline parser mode.',
        metadata: {}, score_breakdown:{ repetition:1, directive_strength:1, source_reliability:1, traceability:1, stability_penalty:0 }, confidence:1,
      }));
      const action = { action:'approve' as const, session_id:'s' };
      await handleAddMemory({category:'decisions',title:'Private synthetic title',content:'Do not enable offline parser mode.',priority:'archive'}, client);
      const originalDraft = fs.readFileSync(file);
      const decisionPath = path.join(tmp,'.memories','decisions.md'), originalDecisions = fs.readFileSync(decisionPath);
      fs.writeFileSync(path.join(tmp,'.contextignore'),'.memories/decisions.md\n');
      const read = jest.spyOn(client,'readApprovedMemoryFile');
      const denied = await handleReviewMemorySuggestions(action,client);
      expect(JSON.parse(denied)).toMatchObject({success:false});
      expect(denied).not.toContain('Private synthetic title');
      expect(fs.readFileSync(file)).toEqual(originalDraft);
      expect(fs.readFileSync(decisionPath)).toEqual(originalDecisions);
      expect(read.mock.calls).toEqual([['.memories/decisions.md',{strict:true}]]);
      fs.writeFileSync(path.join(tmp,'.contextignore'),'.memories/preferences.md\n');
      read.mockClear();
      const result = JSON.parse(await handleReviewMemorySuggestions(action,client));
      expect(result).toMatchObject({success:true, updated_drafts:[{state:'promoted'}], blocked_drafts:[]});
      expect(read.mock.calls.every(([file])=>file==='.memories/decisions.md')).toBe(true);
    } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
  });

  it('marks approved drafts as promoted_pending_index when policy-checked readback cannot verify availability', async () => {
    FEATURE_FLAGS.memory_suggestions_v1 = true;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-memory-review-pending-index-'));
    const store = new MemorySuggestionStore(tmp);
    store.saveDraft(
      createDraftSuggestionRecord({
        draft_id: 'draft-2',
        session_id: 'session-2',
        source_type: 'review_outputs',
        source_ref: 'review://2',
        category: 'facts',
        content: 'A durable memory write can succeed even if verified readback needs a retry.',
        score_breakdown: {
          repetition: 1,
          directive_strength: 0.8,
          source_reliability: 1,
          traceability: 1,
          stability_penalty: 0,
        },
        confidence: 0.87,
      })
    );

    try {
      const response = JSON.parse(
        await handleReviewMemorySuggestions(
          { action: 'approve', session_id: 'session-2' },
          createMockServiceClient(tmp, { failReadback: true })
        )
      ) as { success: boolean; updated_drafts?: Array<{ state: string }> };

      expect(response.success).toBe(true);
      expect(response.updated_drafts?.[0]?.state).toBe('promoted_pending_index');

      const storedDraft = store.getDraft('session-2', 'draft-2');
      expect(storedDraft?.state).toBe('promoted_pending_index');
      expect(storedDraft?.promotion_result?.index_status).toBe('pending');

      const memoryFile = path.join(tmp, '.memories', 'facts.md');
      expect(fs.existsSync(memoryFile)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  function seed(store: MemorySuggestionStore, draftId: string, sessionId = 'session-undo') {
    return store.saveDraft(createDraftSuggestionRecord({
      draft_id: draftId, session_id: sessionId, source_type: 'explicit_user_directives',
      source_ref: 'fictional/test', category: 'decisions',
      title: `Fictional ${draftId}`, content: `Always use fictional trays for ${draftId}.`,
      score_breakdown: { repetition: 1, directive_strength: 1, source_reliability: 1, traceability: 1, stability_penalty: 0 },
      confidence: 0.95,
    }));
  }
  function review(store: MemorySuggestionStore, id: string, stamp: string) {
    seed(store, id);
    const a = store.compareAndSetDraftState({ sessionId: 'session-undo', draftId: id, expectedVersion: 0, nextState: 'batched' });
    return store.compareAndSetDraftState({ sessionId: 'session-undo', draftId: id, expectedVersion: a.store_version!, nextState: 'reviewed', reviewedAt: stamp });
  }

  it('undoes only the latest intact pre-promotion batch and repeats without touching older reviews or approved notes', async () => {
    FEATURE_FLAGS.memory_suggestions_v1 = true;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-undo-latest-'));
    try {
      const store = new MemorySuggestionStore(tmp), client = createMockServiceClient(tmp);
      const a = review(store, 'old', '2026-01-01T00:00:00.000Z');
      review(store, 'new1', '2026-01-02T00:00:00.000Z');
      review(store, 'new2', '2026-01-02T00:00:00.000Z');
      await handleAddMemory({ category: 'decisions', content: 'Fictional approved note remains unchanged.' }, client);
      const note = path.join(tmp,'.memories','decisions.md'), bytes = fs.readFileSync(note);
      const action = { action:'undo_last_batch' as const, session_id:'session-undo' };
      const result = JSON.parse(await handleReviewMemorySuggestions(action,client));
      expect(result).toMatchObject({ success:true, updated_drafts:[{ state:'batched' },{ state:'batched' }] });
      for(const id of ['new1','new2']) {
        expect(store.getDraft('session-undo',id)).toMatchObject({ state:'batched', undone_reviewed_at:'2026-01-02T00:00:00.000Z', store_version:3 });
        expect(store.getDraft('session-undo',id)?.reviewed_at).toBeUndefined();
      }
      const before = store.listDrafts('session-undo');
      expect(JSON.parse(await handleReviewMemorySuggestions(action,client))).toMatchObject({ success:true,no_op_drafts:[] });
      expect(store.listDrafts('session-undo')).toEqual(before);
      expect(store.getDraft('session-undo','old')).toEqual(a);
      expect(fs.readFileSync(note)).toEqual(bytes);
    } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
  });

  it('rolls a genuinely failed pre-promotion write back once, then permits one later explicitly authorized promotion', async()=>{
    FEATURE_FLAGS.memory_suggestions_v1 = true;
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ce-undo-write-failure-'));
    try {
      const store=new MemorySuggestionStore(tmp),client=createMockServiceClient(tmp);
      seed(store,'draft');
      await handleAddMemory({category:'decisions',content:'Existing fictional note remains.'},client);
      const note=path.join(tmp,'.memories','decisions.md'), before=fs.readFileSync(note);
      const write=jest.spyOn(client,'appendApprovedMemoryFile').mockImplementationOnce(()=>{throw new Error('fictional disk denied before append');});
      const approve={action:'approve' as const,session_id:'session-undo',draft_id:'draft'};
      expect(JSON.parse(await handleReviewMemorySuggestions(approve,client))).toMatchObject({success:false,error:'fictional disk denied before append'});
      expect(store.getDraft('session-undo','draft')).toMatchObject({state:'reviewed',store_version:2});
      expect(store.getDraft('session-undo','draft')?.promotion_attempt).toBeUndefined();
      expect(fs.readFileSync(note)).toEqual(before);
      const undo={action:'undo_last_batch' as const,session_id:'session-undo'};
      expect(JSON.parse(await handleReviewMemorySuggestions(undo,client))).toMatchObject({success:true,updated_drafts:[{state:'batched'}]});
      expect(fs.readFileSync(note)).toEqual(before);
      expect(JSON.parse(await handleReviewMemorySuggestions(approve,client))).toMatchObject({success:true,updated_drafts:[{state:'promoted'}]});
      const after=fs.readFileSync(note);
      expect(after.toString().split('Always use fictional trays for draft.')).toHaveLength(2);
      expect(JSON.parse(await handleReviewMemorySuggestions(approve,client))).toMatchObject({success:true,no_op_drafts:['draft']});
      expect(JSON.parse(await handleReviewMemorySuggestions(undo,client))).toMatchObject({success:true,no_op_drafts:[]});
      expect(fs.readFileSync(note)).toEqual(after);
      expect(write).toHaveBeenCalledTimes(2);
    } finally {fs.rmSync(tmp,{recursive:true,force:true});}
  });

  it('does not undo, edit, or replay an uncertain promotion after the durable note was appended but the receipt could not finish',async()=>{
    FEATURE_FLAGS.memory_suggestions_v1 = true;
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ce-undo-uncertain-'));
    try {
      const store=new MemorySuggestionStore(tmp),client=createMockServiceClient(tmp);
      seed(store,'draft');
      const append=client.appendApprovedMemoryFile.bind(client);
      jest.spyOn(client,'appendApprovedMemoryFile').mockImplementationOnce((...args)=>{
        append(...args);
        throw new Error('fictional interruption after append');
      });
      const approve={action:'approve' as const,session_id:'session-undo',draft_id:'draft'};
      expect(JSON.parse(await handleReviewMemorySuggestions(approve,client))).toMatchObject({success:false});
      expect(store.getDraft('session-undo','draft')).toMatchObject({state:'reviewed',promotion_attempt:expect.any(String)});
      const note=path.join(tmp,'.memories','decisions.md'), original=fs.readFileSync(note);
      const receipt=store.getDraft('session-undo','draft');
      for(const action of [
        {action:'undo_last_batch' as const,session_id:'session-undo'},
        approve,
        {action:'edit' as const,session_id:'session-undo',draft_id:'draft',content:'New fictional note'},
        {action:'dismiss' as const,session_id:'session-undo',draft_id:'draft'},
      ]) {
        expect(JSON.parse(await handleReviewMemorySuggestions(action,client))).toMatchObject({success:false});
        expect(store.getDraft('session-undo','draft')).toEqual(receipt);
        expect(fs.readFileSync(note)).toEqual(original);
      }
    } finally {fs.rmSync(tmp,{recursive:true,force:true});}
  });

  it('refuses undo of a partially promoted approval batch without changing any draft or note', async()=>{
    FEATURE_FLAGS.memory_suggestions_v1=true;
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ce-undo-partial-batch-'));
    try {
      const store=new MemorySuggestionStore(tmp),client=createMockServiceClient(tmp);
      seed(store,'first');seed(store,'second');
      const append=client.appendApprovedMemoryFile.bind(client);
      jest.spyOn(client,'appendApprovedMemoryFile').mockImplementationOnce(append)
        .mockImplementationOnce(()=>{throw new Error('fictional second note blocked');});
      expect(JSON.parse(await handleReviewMemorySuggestions({action:'approve',session_id:'session-undo'},client))).toMatchObject({success:false});
      const drafts=store.listDrafts('session-undo');
      expect(drafts.map(draft=>draft.state).sort()).toEqual(['promoted','reviewed']);
      expect(new Set(drafts.map(draft=>draft.reviewed_at)).size).toBe(1);
      const note=path.join(tmp,'.memories','decisions.md'),before=fs.readFileSync(note);
      expect(JSON.parse(await handleReviewMemorySuggestions({action:'undo_last_batch',session_id:'session-undo'},client))).toMatchObject({success:false,error:expect.stringMatching(/durable or uncertain promotion/)});
      expect(store.listDrafts('session-undo')).toEqual(drafts);
      expect(fs.readFileSync(note)).toEqual(before);
    } finally {fs.rmSync(tmp,{recursive:true,force:true});}
  });

  it('resumes only the same partially undone batch if one draft receipt fails to publish',async()=>{
    FEATURE_FLAGS.memory_suggestions_v1=true;
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ce-undo-receipt-failure-'));
    try {
      const store=new MemorySuggestionStore(tmp),client=createMockServiceClient(tmp);
      review(store,'old','2026-01-01T00:00:00.000Z');
      review(store,'one','2026-01-02T00:00:00.000Z');
      review(store,'two','2026-01-02T00:00:00.000Z');
      const save=MemorySuggestionStore.prototype.saveDraft;
      const spy=jest.spyOn(MemorySuggestionStore.prototype,'saveDraft')
        .mockImplementationOnce(function(this:MemorySuggestionStore, record){return save.call(this,record);})
        .mockImplementationOnce(()=>{throw new Error('fictional receipt write failed');});
      const action={action:'undo_last_batch' as const,session_id:'session-undo'};
      try {
        expect(JSON.parse(await handleReviewMemorySuggestions(action,client))).toMatchObject({success:false});
      } finally {spy.mockRestore();}
      const intermediate=store.listDrafts('session-undo').filter(draft=>draft.draft_id!=='old');
      expect(intermediate.map(draft=>draft.state).sort()).toEqual(['batched','reviewed']);
      expect(JSON.parse(await handleReviewMemorySuggestions(action,client))).toMatchObject({success:true,updated_drafts:[{state:'batched'}]});
      const after=store.listDrafts('session-undo');
      expect(after.filter(draft=>draft.draft_id!=='old').every(draft=>draft.state==='batched')).toBe(true);
      expect(store.getDraft('session-undo','old')?.state).toBe('reviewed');
      expect(JSON.parse(await handleReviewMemorySuggestions(action,client))).toMatchObject({success:true,no_op_drafts:[]});
      expect(store.listDrafts('session-undo')).toEqual(after);
    }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  });
});
