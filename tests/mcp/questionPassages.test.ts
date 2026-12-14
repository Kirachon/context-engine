import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { fuseCandidates } from '../../src/internal/retrieval/fusion.js';
import { scoreLexicalCandidates } from '../../src/internal/retrieval/lexical.js';
import { parseQuestion, questionPassage } from '../../src/internal/retrieval/questionPassage.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleCodebaseRetrieval, type CodebaseRetrievalOutput } from '../../src/mcp/tools/codebaseRetrieval.js';

const query = 'How does the invoice collector reconcile outstanding balances?';
const body = '// how does the process work?\n'.repeat(65)
  + 'export function reconcileInvoice(){\n  return "invoice collector reconcile outstanding balances";\n}\n';

describe('bounded question passages', () => {
  it.each([
    'collectInvoice', 'find collectInvoice', '"collectInvoice"', 'Where is index.ts?',
    'Where does endpoint.ts dispatch requests?', 'How do I call OrchardShelf.selectLedger?',
    'How does Makefile manage invoice settings?', 'How does src/app route requests?',
    'How does the invoice NOT reconcile balances?', 'Which invoices lack a billing date?',
    'How does the invoice -collector work?', 'How does the invoice work include:docs?',
    'How do requests OR headers reach billing?', 'What does the 日本語 invoice mean?',
    'Where are account versions v12 parsed?', 'Where is ' + 'word '.repeat(45),
    'Which ' + 'word'.repeat(81), 'Which red blue amber grey brown black violet purple yellow gold silver white green?',
  ])('preserves the legacy route for %s', q => expect(parseQuestion(q)).toBeUndefined());

  it('prefers a declaration to an earlier reference and reports the original CRLF range', () => {
    const q = parseQuestion('Find the definition of collectInvoice.')!;
    const file = '// İ 😀 collectInvoice\r\n' + '// filler\r\n'.repeat(100)
      + 'export function collectInvoice() { return 2; }\r\n';
    const hit = questionPassage(q, 'src/billing.ts', file)!;
    expect(hit.content).toContain('export function collectInvoice');
    const [a, b] = hit.lines.split('-').map(Number);
    expect(b).toBe(102);
    expect(hit.content).toBe(file.split('\n').slice(a - 1, b).join('\n').trimEnd());
    expect(hit.content.length).toBeLessThanOrEqual(600);
    expect(questionPassage(q, 'src/other.ts', 'no matches')).toBeNull();
  });

  it('clips long lines on Unicode boundaries without inventing evidence', () => {
    const q = parseQuestion('Find the definition of collectInvoice.')!;
    const file = '😀'.repeat(500) + 'collectInvoice' + '😀'.repeat(500);
    const hit = questionPassage(q, 'src/billing.ts', file)!;
    expect(hit.lines).toBe('1-1');
    expect(hit.content).toContain('collectInvoice');
    expect(file).toContain(hit.content);
    expect(hit.content.length).toBeLessThanOrEqual(600);
    expect(hit.content).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  });

  it('bounds repeated matches and resets the matcher for each candidate', () => {
    const q = parseQuestion('Find the definition of collectInvoice.')!;
    const file = 'collectInvoice\n'.repeat(250) + 'export function collectInvoice() {}';
    const first = questionPassage(q, 'a.ts', file)!;
    expect(first.content).not.toContain('export function');
    expect(questionPassage(q, 'b.ts', 'collectInvoice')?.content).toBe('collectInvoice');
  });

  it('keeps term proximity through lexical scoring and fusion regardless of line count', () => {
    const items = scoreLexicalCandidates([
      { path: 'src/billing.ts', content: body, lines: '1-68', relevanceScore: 1, questionPassage: true },
      { path: 'docs/a.md', content: query, lines: '1-1', relevanceScore: 0.9, questionPassage: true },
    ], { query, queryVariant: query, variantIndex: 0, variantWeight: 1 });
    expect(items.map(r => r.lexicalScore)).toEqual([1, 0.9]);
    expect(fuseCandidates(items, { semanticWeight: 0, lexicalWeight: 1 })[0].path).toBe('src/billing.ts');
  });
});

describe('local question passage rollout', () => {
  const previous = { ...FEATURE_FLAGS };
  const env = {
    CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1',
    CE_RETRIEVAL_QUESTION_PASSAGES_V1: 'true', CE_PERF_PROFILE: 'default',
    CE_INTERNAL_REQUEST_CACHE: 'false', CE_WATCHER_POLICY_REFRESH: 'false',
  };
  const prior = Object.keys(env).map(key => [key, process.env[key]] as const);
  const tmp = fs.realpathSync(os.tmpdir());
  let root: string;
  let source: string;
  let client: ContextServiceClient;

  beforeEach(async () => {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, retrieval_request_memo_v2: false, rollout_kill_switch: false,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false, retrieval_lancedb_v1: false,
      retrieval_hybrid_v1: false,
    });
    root = fs.mkdtempSync(path.join(tmp, 'ce-passages-'));
    source = path.join(root, 'collector.ts');
    fs.writeFileSync(source, body);
    fs.writeFileSync(path.join(root, 'other.ts'), '// How does the invoice work?\n');
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, previous);
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root && path.dirname(fs.realpathSync(root)) === tmp && path.basename(root).startsWith('ce-passages-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns real source through MCP and does not replay old results on edit or deletion', async () => {
    const read = async () => (await handleCodebaseRetrieval({ query, top_k: 5 }, client)).structuredContent as CodebaseRetrievalOutput;
    const first = await read();
    expect(first.results[0].file).toBe('collector.ts');
    expect(first.results[0].content).toContain('invoice collector reconcile outstanding balances');
    expect(first.results[0]).not.toHaveProperty('questionPassage');
    expect((await read()).results).toEqual(first.results);
    const stat = fs.statSync(source);
    fs.writeFileSync(source, body.replace('outstanding', 'BOOKKEEPING').replaceAll('work?', 'fail?'));
    fs.utimesSync(source, stat.atime, stat.mtime);
    const edited = await read();
    expect(edited.metadata.indexStatus?.isStale).toBe(true);
    expect(edited.results.map(row => row.content).join('\n')).not.toContain('outstanding balances');
    fs.unlinkSync(source);
    expect((await read()).results.map(row => row.file)).not.toContain('collector.ts');
  });

  it('leaves exact, scoped and high-limit requests unchanged and isolates the opt-in cache', async () => {
    const direct = (q: string, n = 5, extra = {}) => client.localKeywordSearch(q, n, { bypassCache: true, ...extra });
    expect((await direct(query))[0].questionPassage).toBe(true);
    for (const rows of [await direct('reconcileInvoice'), await direct(query, 11),
      await direct(query, 5, { excludePaths: ['other.ts'] })]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.some(row => row.questionPassage)).toBe(false);
    }
    delete process.env.CE_RETRIEVAL_QUESTION_PASSAGES_V1;
    const normal = new ContextServiceClient(root);
    expect(normal.getIndexStatus().isStale).toBe(false);
    expect((normal as any).getResultCacheFingerprint()).not.toBe((client as any).getResultCacheFingerprint());
    expect((await normal.localKeywordSearch(query, 5)).some(row => row.questionPassage)).toBe(false);
  });

  it('disables the experiment for incompatible runtime profiles', () => {
    const enabled = () => (new ContextServiceClient(root) as any).questionPassages;
    expect(enabled()).toBe(true);
    for (const [key, value] of Object.entries({
      index_state_store: false, retrieval_request_memo_v2: true, rollout_kill_switch: true,
      retrieval_sqlite_fts5_v1: true, retrieval_chunk_search_v1: true, retrieval_lancedb_v1: true,
      retrieval_hybrid_v1: true,
    })) {
      const previousValue = FEATURE_FLAGS[key as keyof typeof FEATURE_FLAGS];
      Object.assign(FEATURE_FLAGS, { [key]: value });
      expect(enabled()).toBe(false);
      Object.assign(FEATURE_FLAGS, { [key]: previousValue });
    }
    for (const [key, value] of Object.entries({
      CE_PERF_PROFILE: 'fast', CE_INTERNAL_REQUEST_CACHE: 'true',
      CE_WATCHER_POLICY_REFRESH: 'true', CONTEXT_ENGINE_OFFLINE_ONLY: '0',
    })) {
      process.env[key] = value;
      expect(enabled()).toBe(false);
      Object.assign(process.env, env);
    }
  });

  it('bounds file reads and never reads a rejected first-pass file twice on artifact retry', async () => {
    const files = jest.spyOn(client as any, 'getCachedFallbackFiles');
    const read = jest.spyOn(client as any, 'getFallbackSearchFileContent')
      .mockImplementation(async (file: unknown) => String(file).startsWith('artifacts/') ? body : '// empty');
    files.mockResolvedValue(Array.from({ length: 360 }, (_, i) => 'file' + i + '.ts'));
    expect(await client.localKeywordSearch(query, 5, { bypassCache: true })).toEqual([]);
    expect(read).toHaveBeenCalledTimes(150);
    read.mockClear();
    files.mockResolvedValue(['plain.ts', 'artifacts/collector.ts']);
    const rows = await client.localKeywordSearch(query, 5, { bypassCache: true });
    expect(rows[0].path).toBe('artifacts/collector.ts');
    expect(read.mock.calls.map(([file]) => file)).toEqual(['plain.ts', 'artifacts/collector.ts']);
  });
});
