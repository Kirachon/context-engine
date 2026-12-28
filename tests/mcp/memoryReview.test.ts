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
});
