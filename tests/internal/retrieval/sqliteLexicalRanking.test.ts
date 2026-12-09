import { describe, expect, it } from '@jest/globals';
import {
  buildRankedSqliteMatch,
  rankSqliteCandidates,
  type RankedSqliteRow,
} from '../../../src/internal/retrieval/sqliteLexicalRanking.js';

const row = (path: string, chunk_id: string, score: number): RankedSqliteRow =>
  ({ path, chunk_id, score, lines: '1-5', row_id: 1 });

describe('opt-in SQLite result ranking', () => {
  it('quotes plain punctuation and leaves explicit FTS grammar untouched', () => {
    expect(buildRankedSqliteMatch('Míxed api-name api')).toEqual({
      all: '"míxed" AND "api" AND "name"',
      any: '"míxed" OR "api" OR "name"',
      termCount: 3,
    });
    for (const query of ['title:api', '"one two"', 'alpha OR beta', 'sta*', '-path:alpha', '^^', '...']) {
      expect(buildRankedSqliteMatch(query)).toBeNull();
    }
  });

  it('preserves two strong chunks before weaker files but defers a third', () => {
    const a1 = row('src/alpha.ts', 'a1', -7);
    const a2 = row('src/alpha.ts', 'a2', -5);
    const a3 = row('src/alpha.ts', 'a3', -3);
    const b1 = row('src/beta.ts', 'b1', -1);
    const c1 = row('src/gamma.ts', 'c1', -0.8);
    const ranked = rankSqliteCandidates('needle', 1, [a3, a1, b1, a2, c1], [], 4);
    expect(ranked.map(item=>item.row.chunk_id)).toEqual(['a1', 'a2', 'b1', 'c1']);
    expect(rankSqliteCandidates('needle', 1, [a3, a1, b1, a2], [], 2).map(item=>item.row.chunk_id)).toEqual(['a1', 'b1']);
  });

  it('deduplicates broad matches and prioritizes all terms for short queries', () => {
    const exact = row('src/a.ts', 'a1', -1);
    const broad = row('src/needle.ts', 'b1', -5);
    const ranked = rankSqliteCandidates('needle value', 2, [exact], [exact, broad], 10);
    expect(ranked.map(item=>[item.row.chunk_id,item.allTermsMatched])).toEqual([['a1',true], ['b1',false]]);
  });
});

