// From the repository root, after npm run build: node --import tsx evals/runAnswerScorecard.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CodebaseRetrievalOutput } from '../src/mcp/tools/codebaseRetrieval.js';
import type { SemanticSearchStructuredContent } from '../src/mcp/tools/searchTypes.js';
import { sha256Hex } from '../scripts/ci/retrieval-quality-fixture.js';
import { loadSources, scoreAnswer, summarize, latencyMs, TOP_K } from './answerScorecard.js';
import { checksums, questions } from './fixtures/answerEvidence.js';

const server = resolve(process.argv[2] ?? 'dist/index.js');
const env = {
  CE_RETRIEVAL_PROVIDER: 'local_native',
  CE_AUTO_INDEX_ON_STARTUP: 'false',
  CE_INDEX_STATE_STORE: 'true',
  CONTEXT_ENGINE_OFFLINE_ONLY: '1',
  CE_PERF_PROFILE: 'default',
  CE_RETRIEVAL_TREE_SITTER_V1: process.env.CE_RETRIEVAL_TREE_SITTER_V1 === 'true' ? 'true' : 'false',
};
const sources = loadSources();

// Report templated definitions separately: paraphrases of an existing label are not independent cases.
const explicit = questions.filter(q => q.kind === 'definition').flatMap(q =>
  ['definition', 'declaration'].map(prefix => ({
    ...q, id: prefix + '-' + q.id, query: prefix + ' of ' + q.query,
  })));
const cases = [...questions, ...explicit];
const surfaces = ['full', 'compact', 'semantic'] as const;
type Surface = typeof surfaces[number];

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const start = performance.now();
  const result = await client.callTool({ name, arguments: args });
  const ms = performance.now() - start;
  assert(Array.isArray(result.content), name + ' missing tool content');
  const first = result.content[0];
  assert(!result.isError && first?.type === 'text' && typeof first.text === 'string', name + ' failed or returned no text');
  return { ms, text: first.text, data: result.structuredContent };
}

async function search(client: Client, surface: Surface, query: string) {
  const args = { query, top_k: TOP_K };
  if (surface === 'semantic') {
    const { ms, text, data } = await call(client, 'semantic_search', args);
    const output = data as SemanticSearchStructuredContent;
    assert(!output.freshness_warning);
    let cursor = 0;
    const snippets = output.file_groups.flatMap(group => group.snippets.map(s => {
      // The rendered semantic_search snippet is the preview, not structuredContent.content.
      const rendered = '\n```\n' + s.preview + '\n```\n';
      const offset = text.indexOf(rendered, cursor);
      assert(offset >= cursor, 'Missing rendered preview');
      cursor = offset + rendered.length;
      const clipped = s.content.length > 300;
      assert.equal(s.preview, clipped ? s.content.slice(0, 300) + '...' : s.content);
      return { file: group.path, lines: s.lines, clipped, text: clipped ? s.preview.slice(0, -3) : s.preview };
    }));
    assert.equal(snippets.length, output.result_count);
    const ranks = output.file_groups.map(g => [g.path, g.snippets.map(s => [s.relevance_score, s.trace])]);
    return { ms, mode: output.signal_summary.query_mode, snippets, ranks };
  }
  const compact = surface === 'compact';
  const { ms, text, data } = await call(client, 'codebase_retrieval',
    compact ? { ...args, response_version: 'v2', compact: true } : args);
  const output: CodebaseRetrievalOutput = JSON.parse(text);
  assert.deepEqual(output, data, 'Rendered and structured retrieval responses disagree');
  assert(!output.metadata.freshnessWarning);
  const snippets = output.results.map(hit => {
    const shown = compact ? hit.preview : hit.content;
    assert(typeof shown === 'string' && (!compact || shown.length <= 240));
    return { file: hit.file, lines: hit.lines, clipped: compact && shown.length === 240, text: shown };
  });
  const ranks = output.results.map(hit => [hit.file, hit.score, hit.trace]);
  return { ms, mode: output.metadata.query_mode, snippets, ranks };
}

async function session<T>(workspace: string, run: (client: Client) => Promise<T>) {
  const client = new Client({ name: 'answer-scorecard', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server, '--workspace', workspace], cwd: workspace, env, stderr: 'ignore',
  });
  try {
    const start = performance.now();
    await client.connect(transport);
    const startupMs = performance.now() - start;
    return { startupMs, ...await run(client) };
  } finally {
    await client.close();
  }
}

async function measure(surface: Surface) {
  const workspace = mkdtempSync(join(tmpdir(), 'ce-answer-'));
  try {
    for (const [file, lines] of sources) {
      const path = join(workspace, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, lines.join('\n'));
    }
    const build = await session(workspace, async client => {
      const { ms, text } = await call(client, 'reindex_workspace', {});
      const info = JSON.parse(text);
      assert(info.success && info.is_stale === false && info.indexed === sources.size, 'Incomplete fixture index');
      return { indexMs: ms, files: info.indexed };
    });

    // Reopen the persisted index. The first search has no warm-up calls or shared tool caches.
    return await session(workspace, async client => {
      const rows: (ReturnType<typeof scoreAnswer> & {
        id: string; kind: string; pass: number; mode?: string; ms: number; phase: string;
        paths: string[]; visibleBytes: number; visibleHash: string; rankingHash: string;
      })[] = [];
      for (let pass = 0; pass <= 3; pass++) {
        for (const q of cases) {
          const { ms, mode, snippets, ranks } = await search(client, surface, q.query);
          assert(snippets.length <= TOP_K);
          rows.push({
            id: q.id, kind: q.kind, pass, mode, ms,
            phase: pass > 0 ? 'warm' : rows.length ? 'new' : 'cold',
            paths: snippets.map(s => s.file),
            visibleBytes: snippets.reduce((n, s) => n + Buffer.byteLength(s.text), 0),
            visibleHash: sha256Hex(JSON.stringify(snippets)),
            rankingHash: sha256Hex(JSON.stringify(ranks)),
            ...scoreAnswer(q, sources, snippets),
          });
        }
      }
      const first = rows.slice(0, cases.length);
      return {
        surface, build,
        firstPass: {
          independent: summarize(first.slice(0, questions.length)),
          explicit: summarize(first.slice(questions.length)),
        },
        phases: Object.fromEntries(['cold', 'new', 'warm'].map(phase => {
          const samples = rows.filter(row => row.phase === phase);
          return [phase, { ...summarize(samples), latencyMs: latencyMs(samples.map(sample => sample.ms)) }];
        })),
        rows,
      };
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
  }
}

const results = [];
for (const surface of surfaces) results.push(await measure(surface));
console.log(JSON.stringify({
  schema: 1, node: process.version, platform: process.platform, env, topK: TOP_K,
  entrypointHash: sha256Hex(readFileSync(server, 'utf8')),
  fixtureHash: sha256Hex(JSON.stringify({ checksums, cases })), results,
}, null, 2));
