import { TOP_K, type Snippet } from './answerScorecard.js';

export const VISIBLE_CHARACTERS = 600;
export type FileText = readonly [file: string, lines: string[]];

export function clampVisibleSnippet(hit: Snippet): Snippet {
  return hit.text.length <= VISIBLE_CHARACTERS
    ? hit
    : { ...hit, text: hit.text.slice(0, VISIBLE_CHARACTERS), clipped: true };
}

export function comparisonGroup(kind: string): string {
  if (kind === 'cross-file') return 'cross-file';
  if (kind === 'behavior') return 'how-it-works';
  return 'exact-name-or-text';
}

const STOP = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'compare',
  'did', 'do', 'does', 'for', 'from', 'has', 'how', 'in', 'is',
  'of', 'on', 'or', 'the', 'this', 'to', 'what', 'where', 'which', 'with',
]);

function words(text: string): string[] {
  return (text.match(/[\p{L}\p{N}_]+/gu) ?? []).map(value => value.toLowerCase());
}

// This comparator depends only on query words and source text, not on an
// answer label, the Context Engine index, or a model.
export function keywordSearch(query: string, files: Iterable<FileText>): Snippet[] {
  const phrase = query.trim().toLowerCase();
  const tokens = [...new Set(words(query).filter(token => !STOP.has(token)))];
  if (!phrase || !tokens.length) return [];

  type Ranked = { hit: Snippet; score: number; line: number };
  const candidates: Ranked[] = [];
  for (const [file, lines] of files) {
    for (const [line, value] of lines.entries()) {
      const exact = value.toLowerCase().includes(phrase);
      const at = new Set(words(value));
      const matching = tokens.filter(token => at.has(token)).length;
      if (!exact && !matching) continue;
      let start = Math.max(0, line - 2);
      const end = Math.min(lines.length, line + 14);
      // Retain the match in the visible result even when the preceding
      // lines are long. The reported range describes the real source.
      if (lines.slice(start, line).join('\n').length >= 450) start = line;
      const window = lines.slice(start, end);
      while (window.at(-1) === '') window.pop();
      const text = window.join('\n');
      if (!text.trim()) continue;
      const nearby = new Set(words(text.slice(0, VISIBLE_CHARACTERS)));
      const coverage = tokens.filter(token => nearby.has(token)).length;
      candidates.push({
        score: Number(exact) * (tokens.length + 1) * 4 + matching * 2 + coverage,
        line,
        hit: clampVisibleSnippet({ file, lines: `${start + 1}-${start + window.length}`, text }),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.hit.file.localeCompare(b.hit.file, 'en') || a.line - b.line);
  const first: Snippet[] = [];
  const remainder: Snippet[] = [];
  const paths = new Set<string>();
  const windows = new Set<string>();
  for (const { hit } of candidates) {
    const key = hit.file + '\0' + hit.lines;
    if (windows.has(key)) continue;
    windows.add(key);
    if (paths.has(hit.file)) remainder.push(hit);
    else {
      first.push(hit);
      paths.add(hit.file);
      if (first.length === TOP_K) break;
    }
  }
  return first.concat(remainder).slice(0, TOP_K);
}
