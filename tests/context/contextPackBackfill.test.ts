import { describe, expect, it } from '@jest/globals';
import { assembleContextPack, computeContextPackItemId } from '../../src/context/contextPackAssembler.js';
import type { ContextBundle } from '../../src/mcp/serviceClient.js';

function makeBundle(texts: string[]): ContextBundle {
  return {
    query: 'How does the local engine work?', summary: 'Fictional evidence.', hints: [],
    files: texts.map((text, i) => ({
      path: 'part' + i + '.ts', extension: '.ts', summary: 'Part ' + i, relevance: 1, tokenCount: Math.ceil(text.length / 4),
      snippets: [{ text, lines: '7-' + (7 + text.split('\n').length - 1), relevance: 1, tokenCount: Math.ceil(text.length / 4) }],
    })),
    metadata: { totalFiles: texts.length, totalSnippets: texts.length, totalTokens: 0, tokenBudget: 500, truncated: false, searchTimeMs: 0 },
  };
}
describe('budgeted source selection', () => {
  it.each([['token_budget', 1e6], ['max_total_content_chars', 512]] as const)(
    'preserves existing priority and fills a %s gap with smaller exact evidence', (reason, maxTotalContentChars) => {
      const texts = ['alpha', 'x'.repeat(4000), 'function combine() {}', 'last'];
      const { pack } = assembleContextPack(makeBundle(texts), { tokenBudget: 500, maxTotalContentChars, maxItems: 2 });
      expect(pack.items.map(i => i.content)).toEqual([texts[0], texts[2]]);
      expect(pack.items.map(i => i.rank)).toEqual([0, 1]);
      expect(pack.items[1].id).toBe(computeContextPackItemId('snippet', 'part2.ts', 1, texts[2]));
      expect(pack.metadata.truncation_reasons).toEqual(expect.arrayContaining([reason, 'max_items']));
      expect(pack.token_budget).toEqual({ requested: 500, used: Math.ceil(texts[0].length / 4) + Math.ceil(texts[2].length / 4), truncated: true });
    });
  it('keeps an all-oversized bundle empty rather than inventing summaries', () => {
    const { pack } = assembleContextPack(makeBundle(['x'.repeat(2004), 'z'.repeat(2008)]));
    expect(pack.items).toEqual([]);
    expect(pack.metadata.truncation_reasons).toEqual(['token_budget']);
  });
  it('clips source range and preserves surrogate pairs when per-item capacity ends mid-character', () => {
    const texts = ['first\nsecond\n😀last\nthird'];
    const result = assembleContextPack(makeBundle(texts), { maxItemContentChars: 14 }).pack;
    const item = result.items[0];
    expect(item.content).toBe('first\nsecond\n');
    expect(item.lines).toBe('7-8');
    expect(item.id).toBe(computeContextPackItemId('snippet', 'part0.ts', 0, item.content));
  });
});
