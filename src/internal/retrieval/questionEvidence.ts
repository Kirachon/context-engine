import { splitIdentifierParts } from './searchHeuristics.js';

// Treat unit conversions as an alternate spelling of an explicit quantity, not
// as proof of behavior. A matching number needs a nearby identifier of the same
// dimension. Never turn arbitrary English into free-floating domain synonyms.
const COUNTS: Record<string, number> = { half: 0.5, one: 1, two: 2, three: 3, four: 4,
  five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60 };
const time = new Set('time timeout timestamp millis milliseconds seconds duration elapsed expiry expired expires deadline lease now ttl'.split(' '));
const mass = new Set('kg grams gram weight mass'.split(' '));
const UNITS: Record<string, [number, ReadonlySet<string>]> = { second: [1_000, time], minute: [60_000, time],
  hour: [3_600_000, time], day: [86_400_000, time], kilogram: [1_000, mass], kg: [1_000, mass] };
const quantity = new RegExp('\\b(\\d{1,7}(?:\\.\\d{1,4})?|' + Object.keys(COUNTS).join('|') +
  ')\\s+(?:a[n]?\\s+)?(' + Object.keys(UNITS).join('|') + ')s?\\b', 'i');

const SKIP = new Set('and the for with from that this where what when why how are does did can could should would will their function file class module which show compute calculation rather than each return get whose logic'.split(' '));
const code = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs|php|cpp|rb|swift|c|h)$/i;
export interface QuestionEvidence {
  words: Set<string>;
  literal?: RegExp;
  dimension?: ReadonlySet<string>;
  clamp: boolean;
}

export function parseQuestionEvidence(query: string): QuestionEvidence | undefined {
  if (query.length > 300 || !/^(?:why|how|which|where|what|when|can|is)\s/i.test(query)
    || /[^a-z0-9 ?.,-]|[a-z]\.[a-z]|(?:^|\s)-/i.test(query)
    || /\b(?:no|not|never|rather than|except|without|excluding|ignore|avoid|only)\b/i.test(query)
    || /\b(?:OR|AND|NEAR)\b/.test(query)) return;
  const words = new Set(splitIdentifierParts(query).filter(x => x.length > 2 && !SKIP.has(x)));
  if (!words.size) return;
  const plan: QuestionEvidence = { words, clamp: /\b(?:floor(?:ed)? (?:the|at)|(?:show|shows|at|below) zero)\b/i.test(query) };
  const value = quantity.exec(query.toLowerCase());
  if (value) {
    // Partial ranges, compound numbers and signed numbers are
    // ambiguous; do not pretend "twenty five" is a duration of five.
    const preceding = query.slice(0, value.index);
    if (!/(?:\d|[-.]|twenty|thirty|forty|fifty|sixty|hundred|point|minus|negative)\s*$/i.test(preceding)) {
      const [factor, dimension] = UNITS[value[2]];
      const converted = (COUNTS[value[1]] ?? Number(value[1])) * factor;
      if (Number.isSafeInteger(converted) && converted >= 100) {
        plan.literal = new RegExp('(?:^|[^\\w.])(' + String(converted).split('').join('_?') + ')(?![\\w.])', 'g');
        plan.dimension = dimension;
      }
    }
  }
  return plan;
}

export function hasQuestionBasename(plan: QuestionEvidence, file: string): boolean {
  if (!code.test(file)) return false;
  const name = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1, file.lastIndexOf('.'));
  if (/^(?:app|index|main|base|core|common|shared|lib|types?|utils?)$/i.test(name)) return false;
  if (plan.words.has(name.toLowerCase())) return true;
  if (!/[_\W]|[a-z0-9][A-Z]/.test(name)) return false;
  const parts = splitIdentifierParts(name);
  return parts.length > 0 && parts.every(part => plan.words.has(part));
}

// The result always contains real read-authorized source bytes. The numeric
// and clamp hints only set the snippet anchor; no generated text is returned.
export function questionEvidenceOffset(plan: QuestionEvidence, file: string, content: string): number {
  if ((!plan.literal && !plan.clamp) || !code.test(file)) return -1;
  if (plan.literal && plan.dimension) {
    plan.literal.lastIndex = 0;
    for (let i = 0; i < 12; i++) {
      const found = plan.literal.exec(content);
      if (!found) break;
      if (splitIdentifierParts(content.slice(Math.max(0, found.index - 160), found.index + 160)).some(word => plan.dimension!.has(word))) return found.index;
    }
  }
  if (plan.clamp) {
    const at = content.search(/\b(?:Math\.)?max\s*\(\s*0\s*,/i);
    if (at >= 0) return at;
  }
  return -1;
}
