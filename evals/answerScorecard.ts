import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateRetrievalCase } from '../scripts/ci/retrieval-quality-evaluator.js';
import { normalizeRetrievedPath, sha256Hex } from '../scripts/ci/retrieval-quality-fixture.js';
import { checksums, questions, type Question } from './fixtures/answerEvidence.js';

export const TOP_K = 5;
export type Sources = Map<string, string[]>;
export type Snippet = { file: string; lines?: string; text: string; clipped?: boolean };

export function loadSources(): Sources {
  const sources: Sources = new Map();
  for (const [file, hash] of Object.entries(checksums)) {
    const url = new URL('../tests/fixtures/retrieval/' + file, import.meta.url);
    const source = readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
    assert.equal(sha256Hex(source), hash, 'Review evidence labels for ' + file);
    sources.set(file, source.split('\n'));
  }
  assert.equal(new Set(questions.map(q => q.id)).size, questions.length);
  for (const { id, evidence } of questions) {
    assert(evidence.length > 0, id);
    for (const [file, start, end] of evidence) {
      const source = sources.get(file);
      assert(source && start > 0 && end >= start && end <= source.length, id);
      assert(source.slice(start - 1, end).every(line => line.trim()), id);
    }
  }
  return sources;
}

// A line number is a claim, not evidence. Verify text at that exact offset. A preview can
// start/end partway through a line; those fragments must agree but earn no line credit.
function verify(source: string[] | undefined, hit: Snippet): number[] | null {
  const range = /^(\d+)-(\d+)$/.exec(hit.lines ?? '');
  if (!range || !source || !hit.text.trim()) return null;
  const start = Number(range[1]);
  const end = Number(range[2]);
  const visible = hit.text.split(/\r?\n/);
  if (start < 1 || end > source.length || visible.length > end - start + 1) return null;

  // Only a capped preview may name additional, undisplayed lines.
  if (!hit.clipped && visible.length !== end - start + 1) return null;
  const complete: number[] = [];
  for (const [i, line] of visible.entries()) {
    const expected = source[start - 1 + i];
    const first = i === 0;
    const last = i === visible.length - 1;
    const trimEdges = (s: string) => first && last ? s.trim() : first ? s.trimStart() : last ? s.trimEnd() : s;
    if (trimEdges(line) === trimEdges(expected)) {
      if (line.trim()) complete.push(start + i);
    } else if (!(first && expected.endsWith(line)) && !(last && expected.startsWith(line))) {
      return null;
    }
  }
  return complete;
}

export function scoreAnswer(question: Question, sources: Sources, snippets: Snippet[]) {
  const hits = snippets.slice(0, TOP_K).map(hit => {
    const file = normalizeRetrievedPath(hit.file);
    return { file, lines: verify(sources.get(file), hit) };
  });
  const files = new Set(question.evidence.map(([file]) => file));
  const { metrics } = evaluateRetrievalCase({
    id: question.id,
    query: question.query,
    judgments: [...files].map(path => ({ path, grade: 1 })),
  }, hits.map(hit => hit.file), TOP_K);

  const targets = new Set<string>();
  const covered = new Set<string>();
  const evidence = question.evidence.map(([file, start, end]) => {
    const matches = hits.filter(hit => hit.file === file && hit.lines !== null);
    const missing: number[] = [];
    for (let n = start; n <= end; n++) {
      const key = file + ':' + n;
      targets.add(key);
      if (matches.some(hit => hit.lines!.includes(n))) covered.add(key);
      else missing.push(n);
    }
    return { file, start, end, missing };
  });
  return {
    pathP1: metrics.p_at_1,
    pathRecall: metrics.recall_at_10,
    pathRR: metrics.reciprocal_rank_at_10,
    invalidSnippets: hits.filter(hit => hit.lines === null).length,
    coverage: covered.size / targets.size,
    complete: covered.size === targets.size,
    evidence,
  };
}

export function latencyMs(samples: number[]) {
  assert(samples.length > 0);
  const times = [...samples].sort((a, b) => a - b);
  const quantile = (p: number) => times[Math.ceil(p * times.length) - 1];
  return { p50: quantile(0.5), p95: quantile(0.95), p99: quantile(0.99) };
}

export function summarize(rows: ReturnType<typeof scoreAnswer>[]) {
  assert(rows.length > 0);
  const mean = (key: 'pathP1' | 'pathRecall' | 'pathRR' | 'coverage') =>
    rows.reduce((n, row) => n + row[key], 0) / rows.length;
  return {
    n: rows.length,
    complete: rows.filter(row => row.complete).length,
    coverage: mean('coverage'),
    pathP1: mean('pathP1'),
    pathRecall: mean('pathRecall'),
    pathMRR: mean('pathRR'),
    invalidSnippets: rows.reduce((n, row) => n + row.invalidSnippets, 0),
  };
}
