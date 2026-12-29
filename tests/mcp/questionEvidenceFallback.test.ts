import { expect, it } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseFreshnessQuestion } from '../../src/internal/retrieval/questionPassage.js';
import { parseQuestionEvidence } from '../../src/internal/retrieval/questionEvidence.js';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';

it('admits an authorized basename-only file with real lines, alongside quantity evidence, and is reversible', async () => {
  const env = { CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1',
    CE_RETRIEVAL_QUESTION_EVIDENCE_V1: 'true', CE_RETRIEVAL_QUESTION_PASSAGES_V1: 'false' };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  const flags = { ...FEATURE_FLAGS };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-question-evidence-'));
  try {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, { index_state_store: true, rollout_kill_switch: false,
      retrieval_chunk_search_v1: false, retrieval_sqlite_fts5_v1: false, retrieval_lancedb_v1: false });
    fs.writeFileSync(path.join(root, 'aperture.ts'), '\nexport const width = 2;\n');
    fs.writeFileSync(path.join(root, 'worker.ts'), 'export function elapsed(now:number) { return now > 180_000; }\n');
    fs.writeFileSync(path.join(root, '.contextignore'), 'private/\n');
    fs.mkdirSync(path.join(root, 'private'));
    fs.writeFileSync(path.join(root, 'private', 'aperture.ts'), 'export const forbidden = true;\n');
    const client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    const query = 'Why adjust aperture?';
    const rows = await client.localKeywordSearch(query, 5, { bypassCache: true });
    expect(rows.map(r => r.path)).toEqual(['aperture.ts']);
    expect(rows[0]).toMatchObject({ content: 'export const width = 2;', lines: '2-2' });
    expect((await client.localKeywordSearch('When do three minutes elapse?', 5, { bypassCache: true }))
      .some(row => row.path === 'worker.ts' && row.content.includes('180_000'))).toBe(true);
    const clipped = await client.getContextForPrompt('When do three minutes elapse?', {
      maxFiles: 1, tokenBudget: 6, includeRelated: false, bypassCache: true,
    });
    expect(clipped.files.some(file => file.path === 'worker.ts' && file.snippets.some(s => s.text.includes('180_000')))).toBe(true);
    expect(clipped.metadata.totalTokens).toBeLessThanOrEqual(6);
    expect(await client.localKeywordSearch(query, 5, { bypassCache: true, excludePaths: ['aperture.ts'] })).toEqual([]);
    const dualQuery = 'What makes the stale lease expire after three minutes?';
    expect(parseFreshnessQuestion(dualQuery)).toBeDefined();
    expect(parseQuestionEvidence(dualQuery)).toBeDefined();
    // Persisted search and context use this same namespace. A larger result
    // limit can take the evidence route even for a freshness question.
    expect(client.getIndexStatus().isStale).toBe(false);
    const enabledKey = (client as any).getResultCacheFingerprint(dualQuery);
    expect(enabledKey).toContain('question-evidence-v2');
    expect(enabledKey).toContain('freshness-questions');
    process.env.CE_RETRIEVAL_QUESTION_EVIDENCE_V1 = 'false';
    const disabled = new ContextServiceClient(root);
    expect(disabled.getIndexStatus().isStale).toBe(false);
    const disabledKey = (disabled as any).getResultCacheFingerprint(dualQuery);
    expect(disabledKey).not.toBe(enabledKey);
    expect(disabledKey).toContain('freshness-questions');
    expect(disabledKey).not.toContain('question-evidence');
    expect(await disabled.localKeywordSearch(query, 5, { bypassCache: true })).toEqual([]);
  } finally {
    for (const [key,value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    Object.assign(FEATURE_FLAGS, flags);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
