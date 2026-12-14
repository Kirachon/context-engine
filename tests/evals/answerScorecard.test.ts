import { describe, expect, it } from '@jest/globals';
import { latencyMs, loadSources, scoreAnswer, summarize, TOP_K, type Snippet } from '../../evals/answerScorecard.js';
import { questions, type Question } from '../../evals/fixtures/answerEvidence.js';

const file = 'lib/order.ts';
const body = ['function pay() {', '  markPaid();', '  markPaid();', '}'];
const sources = new Map([[file, ['// header', ...body]]]);
const label: Question = { id: 'pay', kind: 'definition', query: 'pay', evidence: [[file, 2, 5]] };
const whole = { file, lines: '2-5', text: body.join('\n') };
const score = (...snippets: Snippet[]) => scoreAnswer(label, sources, snippets);

describe('visible answer evidence', () => {
  it('checks pinned fixtures and nonempty ranges before scoring', () => {
    const corpus = loadSources();
    for (const q of questions) {
      const hits = q.evidence.map(([name, start, end]) => ({
        file: name, lines: start + '-' + end, text: corpus.get(name)!.slice(start - 1, end).join('\n'),
      }));
      expect(scoreAnswer(q, corpus, hits).complete).toBe(true);
    }
  });

  it('does not mistake a correct path and claimed range for a complete body', () => {
    const clipped = score({ ...whole, clipped: true, text: 'function pay() {\n  markPai' });
    expect(clipped).toMatchObject({ pathP1: 1, pathRecall: 1, coverage: 0.25, complete: false });
    expect(clipped.evidence[0].missing).toEqual([3, 4, 5]);
    expect(score({ ...whole, text: whole.text.replace('markPaid', 'creditRefund') }))
      .toMatchObject({ pathP1: 1, coverage: 0, complete: false, invalidSnippets: 1 });
  });

  it('rejects an inflated end line for full results even when the target itself is visible', () => {
    const heading: Question = { ...label, evidence: [[file, 2, 2]] };
    const header = { ...whole, text: body[0] };
    expect(scoreAnswer(heading, sources, [header])).toMatchObject({ invalidSnippets: 1, complete: false });
    expect(scoreAnswer(heading, sources, [{ ...header, clipped: true }]).complete).toBe(true);
  });

  it('requires the actual cited file and offset, even with the same text elsewhere', () => {
    expect(score({ ...whole, lines: '1-4' }).coverage).toBe(0);
    expect(scoreAnswer(label, new Map(), [whole]).coverage).toBe(0);
    expect(scoreAnswer(label, new Map([[file, ['// header', 'changed', ...body.slice(1)]]]), [whole]).coverage).toBe(0);
    expect(score({ ...whole, file: 'other/order.ts' }).coverage).toBe(0);
    expect(score()).toMatchObject({ coverage: 0, pathRecall: 0, pathRR: 0, complete: false });
  });

  it('counts a duplicated hit once, not every equal line, and unions complementary snippets', () => {
    const first = { ...whole, lines: '2-3', text: body.slice(0, 2).join('\r\n') };
    const last = { file: 'lib\\order.ts', lines: '4-5', text: 'markPaid();\n}' };
    expect(score(first, first).coverage).toBe(0.5);
    expect(score(first, first, last).complete).toBe(true);
    expect(score(...Array(TOP_K).fill(first), last).complete).toBe(false);
    expect(score({ ...whole, text: 'pay() {\n  markPaid();\n  markPaid();\n}' }).coverage).toBe(0.75);
  });

  it('requires every labelled file for a cross-file answer', () => {
    const other = 'lib/receipt.ts';
    const corpus = new Map(sources).set(other, ['pay();']);
    const both: Question = { ...label, evidence: [...label.evidence, [other, 1, 1]] };
    expect(scoreAnswer(both, corpus, [whole, whole]))
      .toMatchObject({ coverage: 0.8, pathRecall: 0.5, complete: false });
    expect(scoreAnswer(both, corpus, [whole, { file: other, lines: '1-1', text: 'pay();' }]).complete).toBe(true);
  });

  it.each([undefined, '0-3', '2-6', '4-1', '2-3', 'two'])('rejects missing or impossible range %s', lines => {
    expect(score({ ...whole, lines })).toMatchObject({ invalidSnippets: 1, coverage: 0 });
  });

  it('uses the observed samples, not fixture timings', () => {
    const rows = [50, 8, 4, 9, 11].map(ms => ({ ...score(whole), ms }));
    expect(summarize(rows)).toMatchObject({ n: 5, complete: 5 });
    expect(latencyMs(rows.map(row => row.ms))).toEqual({ p50: 9, p95: 50, p99: 50 });
    expect(() => latencyMs([])).toThrow();
    expect(() => summarize([])).toThrow();
  });
});
