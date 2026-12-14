import { isEligibleFileName } from '../discovery/eligibleFileTypes.js';
import { tokenizeSearchInput } from './searchHeuristics.js';

const SKIP = new Set([
  'does', 'can', 'find', 'locate', 'show', 'trace', 'identify', 'explain', 'defined',
  'definition', 'declaration', 'implementation', 'function', 'class', 'code', 'file',
  'into', 'its', 'them', 'they', 'their', 'after', 'before', 'during', 'while', 'between',
  'then', 'there', 'these', 'both', 'also', 'which', 'use', 'uses', 'test', 'tests', 'spec',
]);

const MAX_CHARS = 600;
const MAX_MATCHES = 192;
const MAX_TERMS = 12;
const NAME_WEIGHT = 5;
const TEST = /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\./i;
const DOC = /(?:^|\/)(?:docs?|examples?|bench(?:marks?)?)\/|\.(?:mdx?|rst|json|txt|xml|yml|yaml)$/i;
const DECLARATION = /(?:^|\n)\s*(?:(?:export|default|async|pub|public|private|static)\s+)*(?:function|class|interface|type|const|let|def|fn|func|struct|enum)\s+\$?$/;

interface Question {
  terms: Map<string, number>;
  matches: RegExp;
  tests: boolean;
  definition: boolean;
}

// Only opt in to ordinary English questions; leave literal names, search
// syntax, negations, explicit paths and filters on their existing routes.
export function parseQuestion(query: string): Question | undefined {
  if (query.length > 320 || !/^(?:how|what|why|where|which|find|locate|trace|show|identify|explain)\s/i.test(query)
      || /[^A-Za-z0-9_ $.,?-]|(?:^|\s)-|\b(?:NEAR|AND|OR)\b/.test(query)
      || /\b(?:no|not|never|except|without|ignore|avoid|neither|nor|exclude\w*|omit\w*|missing|lack\w*|only)\b/i.test(query)) return;
  // A qualified name is one constraint. Dropping its container can return
  // unrelated implementations. Terminal sentence punctuation is harmless.
  if (/\.[A-Za-z0-9_$]/.test(query)) return;
  const words = query.match(/[A-Za-z0-9_]+/g) ?? [];
  if (words.length < 3 || words.length > 40 || words.some(w => /[a-z_]\d/i.test(w) || isEligibleFileName(w))) return;
  const names = new Set(words.filter(w => /[a-z][A-Z]|_|[A-Z][A-Z][a-z]/.test(w)).map(w => w.toLowerCase()));
  const terms = new Map<string, number>();
  for (const word of tokenizeSearchInput(words.join(' '))) {
    if (SKIP.has(word) || word.length > 64) continue;
    const named = names.has(word);
    const stem = named || word.length < 6 ? word : word.replace(/(?:ing|ed|(?<![siu])s)$/, '');
    if (stem.length >= 3) terms.set(stem, named ? NAME_WEIGHT : 1 + Math.min(1, stem.length / 10));
  }
  if (!terms.size || terms.size > MAX_TERMS || (terms.size < 2 && !names.size)) return;
  // All alternatives are bounded, literal ASCII words. Longest first keeps
  // an explicit symbol from being swallowed by a shorter prefix.
  const matches = new RegExp([...terms.keys()].sort((a, b) => b.length - a.length).join('|'), 'gi');
  return {
    terms, matches,
    tests: /\b(?:tests?|specs?)\b/i.test(query),
    definition: /^(?:find|locate)\b|\b(?:defined|definition|declaration)\b/i.test(query),
  };
}

export function questionPathScore(q: Question, path: string): number {
  let score = DOC.test(path) ? -5 : TEST.test(path) ? (q.tests ? 0 : -3) : 0;
  for (const [term, weight] of q.terms) if (path.includes(term)) score += weight;
  return score;
}

// Use the original string's offsets: lowercasing an entire Unicode source
// can change its length. Keep whole lines whenever they fit in the preview.
function excerpt(content: string, first: number, last: number) {
  let start = Math.max(0, first - Math.floor((MAX_CHARS - (last - first)) / 3));
  let end = Math.min(content.length, start + MAX_CHARS);
  const next = content.indexOf('\n', start);
  if (start && content[start - 1] !== '\n' && next >= start && next < first) start = next + 1;
  const previous = content.lastIndexOf('\n', end);
  if (end < content.length && previous >= last) end = previous;
  if (/[\uDC00-\uDFFF]/.test(content[start])) start++;
  if (/[\uD800-\uDBFF]/.test(content[end - 1])) end--;
  const snippet = content.slice(start, end).trimEnd();
  let line = 1;
  for (let i = content.indexOf('\n'); i >= 0 && i < start; i = content.indexOf('\n', i + 1)) line++;
  return { content: snippet, lines: line + '-' + (line + snippet.split('\n').length - 1) };
}

// Choose a dense passage during the existing file read, not a second scan.
// Repeating a word cannot beat covering several different query concepts.
export function questionPassage(q: Question, path: string, content: string) {
  const hits: Array<{ at: number; term: string; bonus: number }> = [];
  const seen = new Map<string, number>();
  let left = 0;
  let weight = 0;
  let best = 0;
  let first = 0;
  let last = 0;
  q.matches.lastIndex = 0;
  while (hits.length < MAX_MATCHES) {
    const match = q.matches.exec(content);
    if (!match) break;
    const at = match.index;
    const term = match[0].toLowerCase();
    const value = q.terms.get(term)!;
    const end = at + term.length;
    const named = value === NAME_WEIGHT && !/\w/.test(content[end] ?? '') && !/\w/.test(content[at - 1] ?? '');
    const declares = named && DECLARATION.test(content.slice(Math.max(0, at - 40), at));
    const assigns = named && /^\s*=(?!=|>)/.test(content.slice(end, end + 10));
    const bonus = declares && q.definition ? 12 : assigns ? 5 : declares ? 2 : 0;
    hits.push({ at, term, bonus });
    const count = seen.get(term) ?? 0;
    seen.set(term, count + 1);
    if (!count) weight += value;
    while (end - hits[left].at > MAX_CHARS - 100 || (!hits[left].bonus && seen.get(hits[left].term)! > 1)) {
      const removed = hits[left++];
      const remaining = seen.get(removed.term)! - 1;
      seen.set(removed.term, remaining);
      if (!remaining) weight -= q.terms.get(removed.term)!;
    }
    const score = weight + bonus - (end - hits[left].at) / MAX_CHARS;
    if (score > best) {
      best = score;
      first = hits[left].at;
      last = end;
    }
  }
  if (!best) return null;
  const factor = DOC.test(path) ? 0.4 : !q.tests && TEST.test(path) ? 0.65 : 1;
  const score = factor * (best + seen.size * 0.4 + Math.max(0, questionPathScore(q, path.toLowerCase())) * 0.5);
  return { path, ...excerpt(content, first, last), __score: score };
}
