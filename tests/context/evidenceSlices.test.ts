import { describe, expect, it } from '@jest/globals';
import { evidenceQueryTerms, estimateEvidenceTokens, selectEvidenceSlices } from '../../src/context/evidenceSlices.js';

const pick = (text: string, lines: string | undefined, budget: number, query: string) =>
  selectEvidenceSlices(text, lines, budget, evidenceQueryTerms(query));

describe('exact source evidence under budget pressure', () => {
  it('reserves matching assignments before surrounding declarations in independent languages', () => {
    for (const [query, source] of [
      ['deliveryCap', 'deliveryCap = 72'],
      ['界限', '界限 = 88'],
      ['rétention', 're\u0301tention := 31'],
      ['credit limit', 'creditLimit = 30'],
      ['archive quota', 'archive_quota = 52'],
    ]) {
      const text = ['export function distractor() {}', 'distractor()'.repeat(15), source].join('\r\n');
      expect(pick(text, '24-26', estimateEvidenceTokens(source), query)).toEqual([{ text: source, lines: '26-26' }]);
    }
  });

  it('uses independent contiguous excerpts for separate matched lines, not a synthetic source range', () => {
    const source = ['alpha = 10', 'x'.repeat(90), 'beta = 3', 'y'.repeat(85)].join('\n');
    expect(pick(source, '100-103', 5, 'alpha beta')).toEqual([
      { text: 'alpha = 10', lines: '100-100' }, { text: 'beta = 3', lines: '102-102' },
    ]);
  });

  it('does not confuse identifiers with prefix distractors or split a source line on control bytes', () => {
    const source = 'alpha12 = 1\n\talpha1 = "\u0001"\nalpha10 = 2';
    expect(pick(source, '5-7', 4, 'alpha1')).toEqual([{ text: '\talpha1 = "\u0001"', lines: '6-6' }]);
  });

  it('gives an exact non-broken Unicode fragment of an oversized line around the whole query term', () => {
    const source = '🦋'.repeat(29) + 'λimit' + '🌱'.repeat(23);
    for (let budget = 2; budget < 16; budget++) {
      const [s] = pick(source, '7', budget, 'λimit');
      expect(s.lines).toBe('7-7');
      expect(source).toContain(s.text);
      expect(s.text).toContain('λimit');
      expect(estimateEvidenceTokens(s.text)).toBeLessThanOrEqual(budget);
      expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(s.text)).toBe(false);
    }
    expect(pick(source, '7', 1, 'λimit')).toEqual([]);
    expect(pick(source, '7', 0, 'λimit')).toEqual([]);
  });

  it('retains uncompressed retrieved text, exact CRLFs between adjacent lines and honest unknown locations', () => {
    const text = 'first\r\nneedle = 2\r\n' + 'b'.repeat(32);
    expect(pick(text, '10-12', 8000, 'needle')).toEqual([{ text, lines: '10-12' }]);
    for (const range of ['10-12', undefined, 'unverified', '5-40']) {
      expect(pick(text, range, 5, 'needle')).toEqual([
        { text: 'first\r\nneedle = 2', lines: range === '10-12' ? '10-11' : 'unknown' },
      ]);
    }
  });

  it('falls back to a real source declaration with no lexical overlap, not an unbudgeted summary', () => {
    const text = 'a'.repeat(40) + '\nclass Car {}\n' + 'b'.repeat(40);
    expect(pick(text, '1-3', 3, 'unrelated')).toEqual([{ text: 'class Car {}', lines: '2-2' }]);
    expect(pick(text, '1-3', 1, 'unrelated')).toEqual([]);
  });

  it('prioritizes an existing numeric anchor over unrelated matched words and preserves exact source', () => {
    const text = 'export function helper() {}\nconst time = 180_000;\n' + 'noise '.repeat(80);
    const start = text.indexOf('180_000');
    const chosen = selectEvidenceSlices(text, '1-3', 6, evidenceQueryTerms('When do three minutes elapse?'), {start, length: 7});
    expect(chosen).toEqual([{text:'const time = 180_000;', lines:'2-2'}]);
    const long = 'helper ' + 'x'.repeat(90) + '180_000' + 'y'.repeat(90);
    const fragment = selectEvidenceSlices(long, '20', 3, evidenceQueryTerms('helper'), {start:long.indexOf('180_000'), length:7});
    expect(fragment).toHaveLength(1);
    expect(fragment[0].text).toContain('180_000');
    expect(long).toContain(fragment[0].text);
    expect(fragment[0].lines).toBe('20-20');
    expect(estimateEvidenceTokens(fragment[0].text)).toBeLessThanOrEqual(3);
    expect(selectEvidenceSlices(text, '1-3', 5, evidenceQueryTerms('helper'), {start:99999, length:7}))
      .toEqual(selectEvidenceSlices(text, '1-3', 5, evidenceQueryTerms('helper')));
  });

  it('reports exact source spans and never overruns varied budgets on deterministic mixed inputs', () => {
    for (let example = 0; example < 16; example++) {
      const separator = example % 2 ? '\n' : '\r\n';
      const original = Array.from({ length: 29 }, (_, i) =>
        (i % 5 === example % 5 ? 'λcap ' : '') + '🪻'.repeat((i * 17 + example) % 23) + (i % 3 ? '尾' : ''));
      const source = original.join(separator);
      for (let budget = 0; budget <= 105; budget += 3) {
        const slices = pick(source, '31-59', budget, 'λcap 尾');
        expect(slices.reduce((n, s) => n + estimateEvidenceTokens(s.text), 0)).toBeLessThanOrEqual(budget);
        let last = 30;
        for (const s of slices) {
          const [a, z] = s.lines.split('-').map(Number);
          expect(a).toBeGreaterThan(last); last = z;
          expect(original.slice(a - 31, z - 30).join(separator)).toContain(s.text);
          expect(s.text.split('\n')).toHaveLength(z - a + 1);
          expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(s.text)).toBe(false);
        }
      }
    }
  });
});

describe('source coordinates independent of available token budget', () => {
  const source = 'a'.repeat(48) + '\nneedle\n' + 'z'.repeat(48);
  const ample = estimateEvidenceTokens(source);
  const tight = 2;

  it.each([
    undefined, '', 'unknown', 'unverified', '0-2', '-1-1', '3-1',
    '3-3', '3', '3-4', '3-6', '1.5-3.5', '2e1-22', '15-17\n',
    '9007199254740990-9007199254740992',
    '9007199254740993-9007199254740995',
    ['15-17'], { toString: () => '15-17' },
  ])('does not attest untrustworthy coordinates (%p)', metadata => {
    // At a runtime boundary malformed metadata can violate the static type.
    const range = metadata as string | undefined;
    expect(pick(source, range, ample, 'needle')).toEqual([{ text: source, lines: 'unknown' }]);
    expect(pick(source, range, tight, 'needle')).toEqual([{ text: 'needle', lines: 'unknown' }]);
  });

  it.each(['\n', '\r\n'])('preserves both terminal newline conventions and exact bytes (%p)', separator => {
    const text = ['a'.repeat(48), '', 'needle', 'z'.repeat(48), ''].join(separator);
    const budget = estimateEvidenceTokens(text);
    for (const valid of ['10-13', '10-14']) {
      expect(pick(text, valid, budget, 'needle')).toEqual([{ text, lines: valid }]);
      expect(pick(text, valid, tight, 'needle')).toEqual([{ text: separator + 'needle', lines: '11-12' }]);
    }
    for (const invalid of ['10-12', '10-15']) {
      expect(pick(text, invalid, budget, 'needle')).toEqual([{ text, lines: 'unknown' }]);
      expect(pick(text, invalid, tight, 'needle')).toEqual([{ text: separator + 'needle', lines: 'unknown' }]);
    }
  });

  it('preserves valid single-line labels, including the highest safe integer', () => {
    const text = '😀'.repeat(4) + 'needle' + '界'.repeat(32);
    for (const label of ['7', '7-7', '9007199254740991']) {
      expect(pick(text, label, estimateEvidenceTokens(text), 'needle')).toEqual([{ text, lines: label }]);
      const [slice] = pick(text, label, tight, 'needle');
      const location = label.includes('-') ? label : `${label}-${label}`;
      expect(slice.lines).toBe(location);
      expect(slice.text).toContain('needle');
      expect(text).toContain(slice.text);
      expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(slice.text)).toBe(false);
    }
    for (const metadata of [7, null, false]) {
      const range = metadata as unknown as string;
      expect(pick(text, range, estimateEvidenceTokens(text), 'needle')).toEqual([{ text, lines: 'unknown' }]);
      expect(pick(text, range, tight, 'needle')[0].lines).toBe('unknown');
    }
  });
});
