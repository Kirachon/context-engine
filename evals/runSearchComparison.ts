// Use the same evaluator checkout to compare two trusted, built server entry points.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CodebaseRetrievalOutput } from '../src/mcp/tools/codebaseRetrieval.js';
import { sha256Hex } from '../scripts/ci/retrieval-quality-fixture.js';
import { type Snippet, loadSources, scoreAnswer, latencyMs, summarize, TOP_K } from './answerScorecard.js';
import { checksums, questions } from './fixtures/answerEvidence.js';
import { clampVisibleSnippet, comparisonGroup, keywordSearch, VISIBLE_CHARACTERS } from './searchComparison.js';

const env = {
  CONTEXT_ENGINE_OFFLINE_ONLY: '1',
  CE_RETRIEVAL_PROVIDER: 'local_native',
  CE_AUTO_INDEX_ON_STARTUP: 'false',
  CE_INDEX_STATE_STORE: 'true',
  CE_PERF_PROFILE: 'default',
};
const argv = process.argv.slice(2);
assert(argv.length >= 2 && argv.length <= 3 && !argv[0].startsWith('--') && !argv[1].startsWith('--'),
  'Usage: node --import tsx evals/runSearchComparison.ts OLD/dist/index.js NEW/dist/index.js [--rounds=1..9]');
const roundsArg = argv[2] ?? '--rounds=3';
assert(/^--rounds=[1-9]$/.test(roundsArg), 'Use --rounds=1..9');
const rounds = Number(roundsArg.at(-1));
const arms = [
  { name: 'keyword', server: null },
  { name: 'previous', server: resolve(argv[0]) },
  { name: 'latest', server: resolve(argv[1]) },
] as const;
type Arm = typeof arms[number];
const sources = loadSources();

async function withSession<T>(server: string, workspace: string, use: (client: Client) => Promise<T>) {
  const client = new Client({ name: 'search-comparison', version: '1' });
  const connection = new StdioClientTransport({
    command: process.execPath, args: [server, '--workspace', workspace], cwd: workspace, env, stderr: 'ignore',
  });
  const start = performance.now();
  try {
    await client.connect(connection);
    const startupMs = performance.now() - start;
    return { startupMs, ...(await use(client)) };
  } finally {
    await client.close();
  }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError && Array.isArray(result.content), name + ' failed');
  const first = result.content[0];
  assert(first?.type === 'text' && typeof first.text === 'string', name + ' returned no text');
  return { text: first.text as string, data: result.structuredContent };
}

async function readResult(client: Client, query: string) {
  const { text, data } = await call(client, 'codebase_retrieval', { query, top_k: TOP_K });
  const output = JSON.parse(text) as CodebaseRetrievalOutput;
  assert.deepEqual(output, data);
  assert(!output.metadata.freshnessWarning && output.results.length <= TOP_K);
  return {
    snippets: output.results.map(hit => {
      assert(typeof hit.content === 'string');
      return clampVisibleSnippet({ file: hit.file, lines: hit.lines, text: hit.content });
    }),
    mode: output.metadata.query_mode,
    ranks: output.results.map(hit => [hit.file, hit.score, hit.trace]),
  };
}

async function measure(arm: Arm, round: number) {
  const workspace = mkdtempSync(join(tmpdir(), 'ce-search-comparison-'));
  try {
    for (const [file, lines] of sources) {
      const target = join(workspace, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, lines.join('\n'));
    }
    const build = arm.server ? await withSession(arm.server, workspace, async client => {
      const start = performance.now();
      const { text } = await call(client, 'reindex_workspace', {});
      const indexMs = performance.now() - start;
      const receipt = JSON.parse(text);
      assert(receipt.success && receipt.indexed === sources.size && receipt.is_stale === false);
      return { indexMs, files: receipt.indexed };
    }) : null;

    // All three arms see the same question order in a round. Rotation
    // changes which question is the first request across rounds.
    const offset = round % questions.length;
    const ordered = [...questions.slice(offset), ...questions.slice(0, offset)];
    const execute = async (client: Client | null) => {
      const rows = [];
      for (const pass of [0, 1]) {
        for (const [i, q] of ordered.entries()) {
          const start = performance.now();
          let snippets: Snippet[], mode: string | undefined, ranks: unknown[] | undefined;
          if (client) {
            ({ snippets, mode, ranks } = await readResult(client, q.query));
          } else {
            // Read the same files on each call, like a plain direct search.
            snippets = keywordSearch(q.query, (function* () {
              for (const file of sources.keys()) {
                yield [file, readFileSync(join(workspace, file), 'utf8').split('\n')] as const;
              }
            })());
            mode = 'direct-keyword';
          }
          const ms = performance.now() - start;
          rows.push({
            id: q.id, group: comparisonGroup(q.kind), phase: pass ? 'repeat' : i ? 'new' : 'first',
            ms, mode, visibleHash: sha256Hex(JSON.stringify(snippets)),
            rankingHash: ranks && sha256Hex(JSON.stringify(ranks)),
            ...scoreAnswer(q, sources, snippets),
          });
        }
      }
      return { rows };
    };
    const result = arm.server ? await withSession(arm.server, workspace, execute) : await execute(null);
    return {
      arm: arm.name, round, build, ...result,
      firstPass: summarize(result.rows.filter(row => row.phase !== 'repeat')),
    };
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
  }
}

const runs: Awaited<ReturnType<typeof measure>>[] = [];
for (let round = 0; round < rounds; round++) {
  for (const arm of [...arms.slice(round % arms.length), ...arms.slice(0, round % arms.length)]) {
    runs.push(await measure(arm, round));
  }
}
function quality(rows: ReturnType<typeof scoreAnswer>[]) {
  return { ...summarize(rows), allRequiredFiles: rows.filter(row => row.pathRecall === 1).length };
}
const summary = Object.fromEntries(arms.map(({ name }) => {
  const rows = runs.filter(run => run.arm === name).flatMap(run => run.rows);
  // Repeated rounds are timing samples, not extra independent labels.
  const reference = runs.find(run => run.arm === name)!.rows.filter(row => row.phase !== 'repeat');
  return [name, {
    qualityFirstRound: quality(reference),
    qualityByGroup: Object.fromEntries(
      [...new Set(reference.map(row => row.group))].map(group =>
        [group, quality(reference.filter(row => row.group === group))])),
    timing: Object.fromEntries(['first', 'new', 'repeat'].map(phase => {
      const samples = rows.filter(row => row.phase === phase);
      return [phase, { n: samples.length, ...latencyMs(samples.map(row => row.ms)) }];
    })),
  }];
}));
const earlier = new Map(runs.filter(run => run.arm === 'previous').flatMap(run =>
  run.rows.map(row => [JSON.stringify([run.round, row.id, row.phase]), row] as const)));
const latest = runs.filter(run => run.arm === 'latest').flatMap(run =>
  run.rows.map(row => [JSON.stringify([run.round, row.id, row.phase]), row] as const));
const paired = latest.map(([key, row]) => {
  const prev = earlier.get(key);
  assert(prev, 'Missing predecessor for ' + key);
  return { visibleIdentical: prev.visibleHash === row.visibleHash, ranksIdentical: prev.rankingHash === row.rankingHash };
});
console.log(JSON.stringify({
  schema: 1, node: process.version, platform: process.platform, env,
  topK: TOP_K, maxVisibleCharactersPerSnippet: VISIBLE_CHARACTERS, independentQuestions: questions.length,
  buildHashes: Object.fromEntries(arms.flatMap(({ name, server }) => !server ? [] : [
    [name, Object.fromEntries([
      ['entrypoint', server],
      ['service', join(dirname(server), 'mcp/serviceClient.js')],
      ['retrieval', join(dirname(server), 'internal/retrieval/retrieve.js')],
    ].map(([key, file]) => [key, sha256Hex(readFileSync(file, 'utf8'))]))],
  ])),
  fixtureHash: sha256Hex(JSON.stringify({ checksums, questions })),
  buildParity: {
    compared: paired.length,
    visibleIdentical: paired.filter(pair => pair.visibleIdentical).length,
    ranksIdentical: paired.filter(pair => pair.ranksIdentical).length,
  },
  summary, runs,
}, null, 2));
