import { describe, expect, it } from '@jest/globals';
import { lowercaseIndexToSourceOffset, sliceCodePointBounded, sliceKeywordSourceWindow } from '../../src/internal/retrieval/keywordSourceWindow.js';

const utf8Exact = (value: string, source: string) =>
  Buffer.from(value, 'utf8').toString('utf8') === value && Buffer.from(source, 'utf8').includes(Buffer.from(value, 'utf8'));

describe('keyword source windows are exact UTF-8 evidence', () => {
  it('does not cut either a leading or trailing supplementary Unicode code point', () => {
    const content = 'before😀middle🪴after';
    const result = sliceKeywordSourceWindow(content, content.indexOf('😀') + 1, content.indexOf('🪴') + 1);
    expect(result).toEqual({ content: 'middle', lines: '1-1' });
    expect(utf8Exact(result!.content, content)).toBe(true);
    expect(sliceKeywordSourceWindow('😀', 1, 2)).toBeUndefined();
  });

  it('clips preview-only source prefixes without changing ASCII or adding a partial code point', () => {
    expect(sliceCodePointBounded('a'.repeat(239) + '🪴tail', 0, 240)).toBe('a'.repeat(239));
    expect(sliceCodePointBounded(' leading ASCII  ', 0, 12)).toBe(' leading ASC');
    expect(sliceCodePointBounded('pre\r\npost', 0, 4)).toBe('pre');
  });

  it('preserves decomposed combining characters and CRLF with accurate visible lines', () => {
    const content = 'hidden\r\n   Cafe\u0301 = 7;\r\n  keep = 8;\r\nignored';
    const start = content.indexOf('\r\n') + 1;
    const end = content.indexOf('\r\nignored') + 1;
    const result = sliceKeywordSourceWindow(content, start, end);
    expect(result).toEqual({ content: 'Cafe\u0301 = 7;\r\n  keep = 8;', lines: '2-3' });
    expect(result!.content).not.toContain('Café');
    expect(utf8Exact(result!.content, content)).toBe(true);
    expect(sliceKeywordSourceWindow(' \r\n\t ', 0, 5)).toBeUndefined();
  });

  it('maps the original offset when Unicode case folding expands earlier characters', () => {
    const content = 'İ'.repeat(450) + '🪴\n\nexport const shippingLimit = 91;\n';
    const lower = content.toLowerCase();
    const transformed = lower.indexOf('shippinglimit');
    expect(transformed).toBeGreaterThan(content.indexOf('shippingLimit') + 400);
    const offset = lowercaseIndexToSourceOffset(content, lower, transformed);
    expect(offset).toBe(content.indexOf('shippingLimit'));
    expect(sliceKeywordSourceWindow(content, offset - 200, offset + 400)?.content).toContain('shippingLimit = 91;');
    expect(lowercaseIndexToSourceOffset(content, lower, 1)).toBe(0);
    expect(lowercaseIndexToSourceOffset('ABC', 'abc', 2)).toBe(2);
    expect(lowercaseIndexToSourceOffset(content, lower, -1)).toBe(-1);
  });

  it('retains ASCII window behavior exactly and tests all short mixed Unicode offsets', () => {
    const ascii = 'first\r\n  \r\n  const needle = 21; \r\n third\n \n';
    for (let start = 0; start < ascii.length; start++) {
      for (let end = start; end <= ascii.length; end++) {
        const raw = ascii.slice(start, end);
        const left = raw.trimStart(), text = left.trimEnd();
        const visible = end - left.length, first = ascii.slice(0, visible).split('\n').length;
        expect(sliceKeywordSourceWindow(ascii,start,end)).toEqual(text ? { content:text, lines:first+'-'+(first+text.split('\n').length-1) } : undefined);
      }
    }
    const source = '🪴😀\r\n   café\u0301 \r\n e\u0301🪴 \n last🌀';
    for (let start = 0; start < source.length; start++) {
      for (let end = start; end <= source.length; end++) {
        const result = sliceKeywordSourceWindow(source,start,end);
        if (!result) continue;
        const [first,last] = result.lines.split('-').map(Number);
        expect(utf8Exact(result.content,source)).toBe(true);
        expect(source.split('\n').slice(first-1,last).join('\n')).toContain(result.content);
        expect(result.content.length).toBeLessThanOrEqual(end-start);
      }
    }
  });
});
