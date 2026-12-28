import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { fuseCandidates } from '../../src/internal/retrieval/fusion.js';
import { scoreLexicalCandidates } from '../../src/internal/retrieval/lexical.js';
import { parseQuestion, questionPassage } from '../../src/internal/retrieval/questionPassage.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleSemanticSearch } from '../../src/mcp/tools/search.js';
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
    CE_RETRIEVAL_QUESTION_PASSAGES_V1: 'true', CE_RETRIEVAL_QUESTION_ACTIONS_V1: 'false', CE_PERF_PROFILE: 'default',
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

  async function withDailyProfile(content: string) {
    process.env.CE_RETRIEVAL_QUESTION_PASSAGES_V1 = 'false';
    process.env.CE_INTERNAL_REQUEST_CACHE = 'true';
    Object.assign(FEATURE_FLAGS, {
      retrieval_hybrid_v1: true, retrieval_ranking_v3: true, retrieval_quality_guard_v1: true,
    });
    fs.writeFileSync(source, content);
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  }

  it('returns the real decision checks for freshness questions, not title words or warnings', async () => {
    const original = 'How does Context Engine decide whether its saved index is out of date?';
    const implementation = fs.readFileSync(path.resolve('src/mcp/tooling/corpusFreshness.ts'), 'utf8')
      .replace(/\r?\n/g, '\r\n');
    // The relevant code has no helpful path here. Several files repeat the
    // exact prompt, but do not actually make a decision.
    for (let i = 0; i < 14; i++) {
      fs.writeFileSync(path.join(root, 'context' + i + '.ts'), '// ' + original);
    }
    await withDailyProfile(implementation);
    const scan = jest.spyOn(client as any, 'discoverWorkspaceFilesSync');
    const read = jest.spyOn(client as any, 'getFallbackSearchFileContent');
    for (const prompt of [original, 'What makes an index stale even if it was built recently?']) {
      const ask = async () => (await handleCodebaseRetrieval({ query: prompt, top_k: 10 }, client))
        .structuredContent as CodebaseRetrievalOutput;
      scan.mockClear();
      read.mockClear();
      const first = await ask();
      expect(scan).toHaveBeenCalledTimes(1);
      expect(read.mock.calls.length).toBeLessThanOrEqual(16);
      const hit = first.results[0];
      expect(hit.file).toBe('collector.ts');
      expect(hit.content!.length).toBeLessThanOrEqual(2000);
      for (const reason of ['files_added', 'files_deleted', 'content_changed', 'generation_changed']) {
        expect(hit.content).toContain("causes.add('" + reason + "')");
      }
      const [a, b] = hit.lines!.split('-').map(Number);
      expect(hit.content).toBe(implementation.split('\n').slice(a - 1, b).join('\n').trimEnd());
      expect(hit).not.toHaveProperty('questionPassage');
      expect((await ask()).results).toEqual(first.results);
    }
    const semantic = (await handleSemanticSearch({ query: original, top_k: 10 }, client)).structuredContent!;
    expect(semantic.file_groups[0].snippets[0].content).toContain("causes.add('content_changed')");
    const compact = (await handleCodebaseRetrieval({
      query: original, top_k: 10, response_version: 'v2', compact: true,
    }, client)).structuredContent as CodebaseRetrievalOutput;
    expect(compact.results[0].preview?.length).toBeLessThanOrEqual(240);
    expect(compact.results[0]).not.toHaveProperty('content');
  });

  it.each(['successful', 'unavailable'])('finds the decision on an AI-capable local client (%s provider)', async mode => {
    delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    const original = 'How does Context Engine decide whether its saved index is out of date?';
    const implementation = fs.readFileSync(path.resolve('src/mcp/tooling/corpusFreshness.ts'), 'utf8');
    const decoys = Array.from({ length: 10 }, (_, n) => ({
      path: 'context' + n + '.ts', content: '// ' + original, lines: '1-1', relevanceScore: 1 - n / 40,
    }));
    for (const item of decoys) fs.writeFileSync(path.join(root, item.path), item.content);
    await withDailyProfile(implementation);
    const provider = jest.spyOn(client, 'searchAndAsk');
    if (mode === 'successful') provider.mockResolvedValue(JSON.stringify(decoys));
    else provider.mockRejectedValue(new Error('unavailable'));

    for (const prompt of [original, 'What makes an index stale even if it was built recently?']) {
      const ask = async () => (await handleCodebaseRetrieval({ query: prompt, top_k: 10 }, client))
        .structuredContent as CodebaseRetrievalOutput;
      const first = await ask();
      expect(first.results[0].file).toBe('collector.ts');
      expect(first.results[0].content).toContain("causes.add('generation_changed')");
      expect(first.results[0]).not.toHaveProperty('decisionPassage');
      expect((await ask()).results).toEqual(first.results);
      expect((await client.semanticSearch(prompt, 10))[0].content).toContain("causes.add('files_added')");
    }
    expect(provider).not.toHaveBeenCalled();
    if (mode === 'successful') {
      const direct = await client.semanticSearch('How does the collector report invoices?', 5);
      expect(direct[0]).toMatchObject({ path: decoys[0].path, matchType: 'semantic' });
      expect(provider).toHaveBeenCalledTimes(1);
    }
  });

  it('retains successful online answers for weak mentions, restricted requests and unrelated questions', async () => {
    delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    const prompt = 'When does a price quote become stale?';
    await withDailyProfile('// A stale price quote is flagged elsewhere.\n');
    const provider = jest.spyOn(client, 'searchAndAsk')
      .mockResolvedValue(JSON.stringify([{ path: 'other.ts', content: 'From the provider', lines: '1-1' }]));
    expect((await client.localKeywordSearch(prompt, 5))[0].questionPassage).toBe(true);
    const controls: Array<[string, number, { includePaths?: string[] }]> = [
      [prompt, 5, {}],
      [prompt, 5, { includePaths: ['other.ts'] }],
      [prompt, 11, {}],
      ['How does the invoice collector work?', 5, {}],
    ];
    for (const [q, k, options] of controls) {
      const results = await client.semanticSearch(q, k, { ...options, bypassCache: true });
      expect(results[0]).toMatchObject({ path: 'other.ts', content: 'From the provider', matchType: 'semantic' });
    }
    expect(provider).toHaveBeenCalledTimes(4);
  });

  it('handles a different domain and never replays decision bodies after edits, rebuilds or deletion', async () => {
    const prompt = 'When does a price quote become stale?';
    const sample = '// how does a quote work? İ 😀\n'.repeat(36)
      + 'export function isOutOfDate(quote) {\n  if (quote.expired) return "version1";\n  return false;\n}\n';
    await withDailyProfile(sample);
    const ask = async () => (await handleCodebaseRetrieval({ query: prompt, top_k: 5 }, client))
      .structuredContent as CodebaseRetrievalOutput;
    const first = await ask();
    expect(first.results[0].content).toContain('version1');
    expect((await ask()).results).toEqual(first.results);
    const stat = fs.statSync(source);
    fs.writeFileSync(source, sample.replace('version1', 'version2'));
    fs.utimesSync(source, stat.atime, stat.mtime);
    const edited = await ask();
    expect(edited.metadata.indexStatus?.isStale).toBe(true);
    expect(JSON.stringify(edited.results)).not.toContain('version1');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect((await ask()).results[0].content).toContain('version2');
    fs.unlinkSync(source);
    expect((await ask()).results.map(row => row.file)).not.toContain('collector.ts');
  });

  it('keeps literals, exact names, negations, path scopes and other questions on their regular route', async () => {
    const prompt = 'Why is the invoice cache out-of-date?';
    await withDailyProfile('export function cacheFreshness(invoice) {\n  return invoice.expired;\n}\n');
    const direct = (q: string, extra = {}, topK = 5) => client.localKeywordSearch(q, topK, { bypassCache: true, ...extra });
    expect((await direct(prompt))[0].questionPassage).toBe(true);
    for (const value of ['cacheFreshness', '"stale"', 'Where is the stale invoice in cacheFreshness?',
      'Where is Ledger.stale assigned?', 'How do I call Ledger.detect on a stale item?',
      'What does the STALE constant mean?',
      'What invoice is not stale?', 'Which tests flag a stale invoice?', 'Where is invoice.ts stale?',
      'How does invoice_cache mark a record stale?', 'How does the invoice cache work?', 'How is an invoice stale include:docs?']) {
      expect((await direct(value)).some(row => row.questionPassage)).toBe(false);
    }
    const scoped = await direct(prompt, { excludePaths: ['collector.ts'] });
    expect(scoped.some(r => r.path === 'collector.ts' || r.questionPassage)).toBe(false);
    expect((await direct(prompt, { includePaths: ['collector.ts'] })).some(r => r.questionPassage)).toBe(false);
    expect((await direct(prompt, {}, 11)).some(r => r.questionPassage)).toBe(false);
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

  it('isolates the actions experiment from the original passages and freshness cache keys', async () => {
    const question = 'Where can we cancel a shipment?';
    fs.writeFileSync(path.join(root, 'a.ts'), 'export function countShipment() {}');
    fs.writeFileSync(path.join(root, 'z.ts'), 'export function abortShipment() {}');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    const read = async (c: ContextServiceClient) => (await handleCodebaseRetrieval({ query: question, top_k: 5 }, c))
      .structuredContent as CodebaseRetrievalOutput;
    const key = (c: ContextServiceClient, q = question) => (c as any).getResultCacheFingerprint(q);
    const fresh = 'How does the shipment index become stale?';
    delete process.env.CE_RETRIEVAL_QUESTION_ACTIONS_V1;
    const pilot = new ContextServiceClient(root);
    expect(pilot.getIndexStatus().isStale).toBe(false);
    expect(key(pilot)).toMatch(/:question-passages-v1$/);
    expect((await read(pilot)).results[0].file).toBe('a.ts');
    process.env.CE_RETRIEVAL_QUESTION_ACTIONS_V1 = 'true';
    const experiment = new ContextServiceClient(root);
    expect(experiment.getIndexStatus().isStale).toBe(false);
    expect(key(experiment)).toMatch(/:question-passages-actions-v1$/);
    expect(key(experiment, fresh)).toBe(key(pilot, fresh));
    expect((await read(experiment)).results[0].file).toBe('z.ts');
    delete process.env.CE_RETRIEVAL_QUESTION_PASSAGES_V1;
    const noPilot = new ContextServiceClient(root);
    expect(noPilot.getIndexStatus().isStale).toBe(false);
    expect(key(noPilot)).not.toMatch(/:question-passages/);
    expect((noPilot as any).questionActions).toBe(false);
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
    // Keep the read-count spy, but use real eligible paths so the final
    // filesystem/ignore verification is not testing invented files.
    fs.writeFileSync(path.join(root,'plain.ts'),'// empty');
    fs.mkdirSync(path.join(root,'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(root,'artifacts','collector.ts'),body);
    files.mockResolvedValue(['plain.ts', 'artifacts/collector.ts']);
    const rows = await client.localKeywordSearch(query, 5, { bypassCache: true });
    expect(rows[0].path).toBe('artifacts/collector.ts');
    expect(read.mock.calls.map(([file]) => file)).toEqual(['plain.ts', 'artifacts/collector.ts']);
  });
});
