/** Convert a case-folded string offset back to an offset in the original UTF-16
 * source. Most searches take the constant-time path; some Unicode characters
 * (for example U+0130) expand when lowercased. Offsets into that expansion
 * refer to the original code point, never a later, unrelated source position. */
export function lowercaseIndexToSourceOffset(source: string, lower: string, offset: number): number {
  if (offset < 0 || source.length === lower.length) return offset;
  let srcOffset = 0, lowerOffset = 0;
  for (const character of source) {
    lowerOffset += character.toLowerCase().length;
    if (lowerOffset > offset) return srcOffset;
    srcOffset += character.length;
  }
  return srcOffset;
}

const high = (value: number) => value >= 0xd800 && value <= 0xdbff;
const low = (value: number) => value >= 0xdc00 && value <= 0xdfff;

function splitsCodePoint(source: string, index: number): boolean {
  return index > 0 && index < source.length &&
    high(source.charCodeAt(index - 1)) && low(source.charCodeAt(index));
}

/** Resolve source bounds inwards without splitting a Unicode scalar or CRLF. */
function safeSourceBounds(source: string, start: number, end: number): { lo: number; hi: number } {
  let lo = Math.max(0, Math.min(source.length, start));
  let hi = Math.max(0, Math.min(source.length, end));
  if (splitsCodePoint(source, lo) || (source[lo - 1] === '\r' && source[lo] === '\n')) lo++;
  if (splitsCodePoint(source, hi) || (source[hi - 1] === '\r' && source[hi] === '\n')) hi--;
  return { lo, hi };
}

/** Presentation-only preview: preserve spaces and never manufacture half a scalar. */
export function sliceCodePointBounded(source: string, start: number, end: number): string {
  const { lo, hi } = safeSourceBounds(source, start, end);
  return hi > lo ? source.slice(lo, hi) : '';
}

/**
 * Return an exact, trimmed source slice without inventing characters, splitting
 * a Unicode scalar value or splitting CRLF. Clipping moves inwards so the
 * requested UTF-16 window remains an upper bound. Derive the line coordinates
 * from the actual visible slice after all boundary and whitespace adjustments.
 *
 * This is code-point safe, not grapheme normalization: combining characters
 * and other source code points are retained exactly, with their original bytes.
 */
export function sliceKeywordSourceWindow(source: string, start: number, end: number): { content: string; lines: string } | undefined {
  const { lo, hi } = safeSourceBounds(source, start, end);
  if (hi <= lo) return undefined;
  const raw = source.slice(lo, hi);
  const leftTrimmed = raw.trimStart();
  const content = leftTrimmed.trimEnd();
  if (!content) return undefined;
  const visibleStart = lo + raw.length - leftTrimmed.length;
  const startLine = source.slice(0, visibleStart).split('\n').length;
  return { content, lines: startLine + '-' + (startLine + content.split('\n').length - 1) };
}
