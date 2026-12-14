import { describe, expect, it } from '@jest/globals';
import { scoreAnswer } from '../../evals/answerScorecard.js';
import { clampVisibleSnippet, comparisonGroup, keywordSearch } from '../../evals/searchComparison.js';

describe('plain keyword comparison', () => {
  it('ranks exact name matches ahead of longer accidental matches', () => {
    const files = new Map([
      ['other.ts', ['export function reserveSeatsTwice() {}']],
      ['match.ts', ['const reserveSeats = 4;']],
    ]);
    expect(keywordSearch('reserveSeats', files)[0]?.file).toBe('match.ts');
  });

  it('spreads the first results across files and can show both parts of a flow', () => {
    const files = new Map([
      ['a.ts', ['const first = ship(order);', 'ship(order);', 'ship(order);']],
      ['b.ts', ['function track(order) { return order.status; }']],
    ]);
    const snippets = keywordSearch('Where do ship and track use the order?', files);
    expect(snippets.slice(0, 2).map(hit => hit.file)).toEqual(['a.ts', 'b.ts']);
    expect(scoreAnswer({
      id: 'flow', kind: 'cross-file', query: 'Where do ship and track use the order?',
      evidence: [['a.ts', 1, 1], ['b.ts', 1, 1]],
    }, files, snippets)).toMatchObject({ complete: true, invalidSnippets: 0 });
  });

  it('clips equally across arms and does not credit clipped evidence', () => {
    const text = 'one\n' + 'x'.repeat(700) + '\nthree';
    const hit = clampVisibleSnippet({ file: 'main.ts', lines: '1-3', text });
    expect(hit.text).toHaveLength(600);
    expect(hit.clipped).toBe(true);
    const score = scoreAnswer({
      id: 'three', kind: 'exact', query: 'three', evidence: [['main.ts', 3, 3]],
    }, new Map([['main.ts', text.split('\n')]]), [hit]);
    expect(score).toMatchObject({ complete: false, coverage: 0, invalidSnippets: 0 });
  });

  it('does not invent text for a non-matching query', () => {
    expect(keywordSearch('Where is the answer?', [['main.ts', ['const a = 1;']]])).toEqual([]);
    expect(comparisonGroup('behavior')).toBe('how-it-works');
  });
});
