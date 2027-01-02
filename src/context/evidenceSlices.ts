/** Clip retrieved evidence only, never read beyond the authorized search result. */
const WORDS = /[\p{L}\p{M}\p{N}_$]+/gu;
const PARTS = /[\p{Lu}]?[\p{Ll}\p{M}]+|[\p{Lu}]+(?![\p{Ll}])|[\p{L}\p{M}]+|[\p{N}]+/gu;
const STOP = new Set('a an and are at by for from how in is of on or that the this to what where which with'.split(' '));
const normalize = (word: string) => word.normalize('NFC').toLowerCase();
export const estimateEvidenceTokens = (text: string) => Math.ceil(text.length / 4);

export function evidenceQueryTerms(query: string): Set<string> {
  const terms = (query.match(WORDS) ?? []).map(normalize);
  const meaningful = terms.filter(term => !STOP.has(term));
  return new Set(meaningful.length ? meaningful : terms);
}

interface Line { lo: number; hi: number; hits: Set<string>; weight: number; anchor: number; width: number; }
interface Range { first: number; last: number; lo: number; hi: number; }
export interface EvidenceSlice { text: string; lines: string; }

// A final LF terminates the last line rather than adding an empty source line,
// just as in the clipping loop below.
function logicalLineCount(text: string): number {
  let count = text.endsWith('\n') ? 0 : 1;
  for (let lf = text.indexOf('\n'); lf >= 0; lf = text.indexOf('\n', lf + 1)) count++;
  return count;
}

// Never infer absolute source positions from ambiguous, synthetic or inconsistent coordinates.
function validatedSourceStart(sourceLines: string | undefined, lineCount: number, terminalLF: boolean): number | undefined {
  if (typeof sourceLines !== 'string') return undefined;
  const origin = /^(\d+)(?:-(\d+))?$/.exec(sourceLines);
  if (!origin) return undefined;
  const start = Number(origin[1]), end = Number(origin[2] ?? origin[1]);
  if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) return undefined;
  const span = end - start + 1;
  // Retain both previously accepted inclusive and terminal-newline conventions.
  return span === lineCount || (terminalLF && span === lineCount + 1) ? start : undefined;
}

/** Actual costs are per emitted contiguous slice. The response envelope is not charged as source text. */
export function selectEvidenceSlices(
  text: string, sourceLines: string | undefined, maxTokens: number, terms: ReadonlySet<string>,
  preferred?: { start: number; length: number }
): EvidenceSlice[] {
  if (!text || maxTokens < 1) return [];
  if (estimateEvidenceTokens(text) <= maxTokens) {
    const start = validatedSourceStart(sourceLines, logicalLineCount(text), text.endsWith('\n'));
    return [{ text, lines: start !== undefined ? sourceLines! : 'unknown' }];
  }
  const lines: Line[] = [];
  // Retain offsets in the original UTF-16 text, including CRLFs between adjacent lines.
  for (let lo = 0; lo < text.length;) {
    const lf = text.indexOf('\n', lo);
    const hi = lf < 0 ? text.length : lf > lo && text[lf - 1] === '\r' ? lf - 1 : lf;
    const line = text.slice(lo, hi);
    const hits = new Set<string>(), exact = new Set<string>();
    let anchor = lo, width = 0, exactAnchor = false;
    for (const match of line.matchAll(WORDS)) {
      const word = match[0], key = normalize(word);
      if (terms.has(key)) {
        exact.add(key); hits.add(key);
        if (!exactAnchor) { anchor = lo + match.index!; width = word.length; exactAnchor = true; }
      } else {
        for (const part of word.matchAll(PARTS)) {
          const key = normalize(part[0]);
          if (!terms.has(key)) continue;
          hits.add(key);
          if (width === 0) { anchor = lo + match.index! + part.index!; width = part[0].length; }
        }
      }
    }
    lines.push({ lo, hi, hits, weight: hits.size * 4 + exact.size, anchor, width });
    if (lf < 0) break;
    lo = lf + 1;
  }

  const ranges: Range[] = [];
  const covered = new Set<string>();
  let left = maxTokens;
  const cost = (lo: number, hi: number) => Math.ceil((hi - lo) / 4);
  function addLine(index: number): boolean {
    if (ranges.some(r => r.first <= index && index <= r.last)) return false;
    const { lo, hi } = lines[index];
    const neighbors = ranges.filter(r => r.last === index - 1 || r.first === index + 1);
    // Limit extra response metadata, without preventing adjacent matches from joining a range.
    if (!neighbors.length && ranges.length >= 32) return false;
    const merged = { first: index, last: index, lo, hi };
    let credit = 0;
    for (const r of neighbors) {
      merged.first = Math.min(merged.first, r.first); merged.last = Math.max(merged.last, r.last);
      merged.lo = Math.min(merged.lo, r.lo); merged.hi = Math.max(merged.hi, r.hi);
      credit += cost(r.lo, r.hi);
    }
    const delta = cost(merged.lo, merged.hi) - credit;
    if (delta > left) return false;
    for (const r of neighbors) ranges.splice(ranges.indexOf(r), 1);
    ranges.push(merged);
    left -= delta;
    return true;
  }

  // A caller may supply a match verified against these same authorized bytes,
  // e.g. a converted quantity. Preserve it even without literal query words.
  let preferredFragment = false;
  if (preferred && Number.isSafeInteger(preferred.start) && Number.isSafeInteger(preferred.length) &&
      preferred.start >= 0 && preferred.length > 0 && preferred.start + preferred.length <= text.length) {
    const index = lines.findIndex(line => line.lo <= preferred.start && preferred.start + preferred.length <= line.hi);
    if (index >= 0) {
      const line = lines[index];
      if (addLine(index)) line.hits.forEach(term => covered.add(term));
      else if (preferred.length <= left * 4) {
        const capacity = left * 4;
        let start = Math.max(line.lo, Math.min(line.hi - capacity, preferred.start - Math.floor((capacity - preferred.length) / 2)));
        let end = Math.min(line.hi, start + capacity);
        if (start > line.lo && /[\uDC00-\uDFFF]/.test(text[start])) start++;
        if (end < line.hi && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        if (start <= preferred.start && end >= preferred.start + preferred.length) {
          ranges.push({ first: index, last: index, lo: start, hi: end });
          left -= cost(start, end);
          preferredFragment = true;
        }
      }
    }
  }

  const candidates = lines.map((_, i) => i).filter(i => lines[i].hits.size)
    .sort((a, b) => lines[b].weight - lines[a].weight || a - b);
  // Reserve complete evidence for distinct query terms before spending anything on surroundings.
  for (const i of candidates) {
    if (preferredFragment) break;
    if ([...lines[i].hits].every(t => covered.has(t)) || !addLine(i)) continue;
    lines[i].hits.forEach(t => covered.add(t));
  }

  if (!ranges.length && candidates.length) {
    // No matching line fits. Preserve an exact local fragment around a whole match, if possible.
    for (const i of candidates) {
      const { lo, hi, anchor, width } = lines[i], capacity = left * 4;
      if (width > capacity) continue;
      let start = Math.max(lo, Math.min(hi - capacity, anchor - Math.floor((capacity - width) / 2)));
      let end = Math.min(hi, start + capacity);
      if (start > lo && /[\uDC00-\uDFFF]/.test(text[start])) start++;
      if (end < hi && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      ranges.push({ first: i, last: i, lo: start, hi: end });
      break;
    }
  } else if (!preferredFragment) {
    if (!ranges.length) {
      // No lexical hit: retain the first complete declaration that fits, else the first useful line.
      const available = lines.map((_, i) => i).filter(i => cost(lines[i].lo, lines[i].hi) <= left &&
        /\S/.test(text.slice(lines[i].lo, lines[i].hi)));
      const first = available.find(i => /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|def)\s/.test(text.slice(lines[i].lo, lines[i].hi))) ?? available[0];
      if (first !== undefined) addLine(first);
    }
    // Grow only adjacent context, never fabricate an omitted-line marker or span a hidden gap.
    let grew = true;
    while (grew) {
      grew = false;
      for (const r of [...ranges]) {
        if (r.first > 0 && addLine(r.first - 1)) grew = true;
        if (r.last + 1 < lines.length && addLine(r.last + 1)) grew = true;
      }
    }
  }

  const start = validatedSourceStart(sourceLines, lines.length, text.endsWith('\n'));
  return ranges.sort((a, b) => a.first - b.first).map(r => ({
    text: text.slice(r.lo, r.hi),
    lines: start !== undefined ? String(start + r.first) + '-' + String(start + r.last) : 'unknown',
  }));
}
