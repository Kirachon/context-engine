import { splitIdentifierParts } from './searchHeuristics.js';

// Treat unit conversions as an alternate spelling of an explicit quantity, not
// as proof of behavior. A matching number needs a nearby identifier of the same
// dimension. Never turn arbitrary English into free-floating domain synonyms.
const COUNTS: Record<string, number> = { half: 0.5, one: 1, two: 2, three: 3, four: 4,
  five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60 };

interface Unit {
  factor: number;
  words: ReadonlySet<string>;
}
function unit(factor: number, aliases: string): Unit {
  return { factor, words: new Set(aliases.split(' ')) };
}

const time = {
  dimension: new Set('time timeout timestamp duration elapsed expiry expired expires deadline lease now ttl'.split(' ')),
  units: [unit(1, 'ms msec msecs millis millisecond milliseconds'), unit(1_000, 'sec secs second seconds'),
    unit(60_000, 'min mins minute minutes'), unit(3_600_000, 'hr hrs hour hours'), unit(86_400_000, 'day days'),
    unit(0.001, 'us usec usecs microsecond microseconds'), unit(0.000001, 'ns nsec nsecs nanosecond nanoseconds')],
};
const mass = {
  dimension: new Set(['weight', 'mass']),
  units: [unit(1, 'g gram grams'), unit(1_000, 'kg kilogram kilograms'), unit(0.001, 'mg milligram milligrams')],
};
const UNITS = { second: [1_000, time], minute: [60_000, time], hour: [3_600_000, time],
  day: [86_400_000, time], kilogram: [1_000, mass], kg: [1_000, mass] } as const;
const quantity = new RegExp('\\b(\\d{1,7}(?:\\.\\d{1,4})?|' + Object.keys(COUNTS).join('|') +
  ')\\s+(?:a[n]?\\s+)?(' + Object.keys(UNITS).join('|') + ')s?\\b', 'gi');
const priorNumber = new RegExp('(?:\\b(?:' + [...Object.keys(COUNTS), 'hundred', 'thousand'].join('|') +
  ')|\\d)\\s*(?:(?:and|or|to|through|plus)\\s+(?:an?\\s+)?)?$', 'i');

const SKIP = new Set('and the for with from that this where what when why how are does did can could should would will their function file class module which show compute calculation rather than each return get whose logic'.split(' '));
const code = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs|php|cpp|rb|swift|c|h)$/i;
export interface QuestionEvidence {
  words: Set<string>;
  literal?: RegExp;
  dimension?: ReadonlySet<string>;
  units?: readonly Unit[];
  converted?: number;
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
  const values = [...query.toLowerCase().matchAll(quantity)];
  if (values.length === 1) {
    const value = values[0];
    // Compound, ranged, signed, or multiple quantities are ambiguous.
    // Never convert just the trailing fragment of e.g. "one and a half".
    const preceding = query.slice(0, value.index);
    if (!priorNumber.test(preceding) && !/(?:[-.]|\b(?:point|minus|negative))\s*$/i.test(preceding)) {
      const [factor, domain] = UNITS[value[2] as keyof typeof UNITS];
      const converted = (COUNTS[value[1]] ?? Number(value[1])) * factor;
      if (Number.isSafeInteger(converted) && converted >= 100) {
        // Unitless literals are only matched in base units (ms or grams).
        // Other values qualify only with a matching explicit source unit.
        const alternatives = domain.units.map(u => converted / u.factor)
          .filter(v => Number(v.toFixed(4)) === v)
          .map(v => String(v).split('.').map(part => part.split('').join('_?')).join('\\.'));
        plan.literal = new RegExp('(?:^|[^\\w.])(' + alternatives.join('|') + ')(?![\\w.])', 'g');
        plan.dimension = domain.dimension;
        plan.units = domain.units;
        plan.converted = converted;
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

function identifierWords(content: string): string[] {
  // Preserve units following an acronym, e.g. TTLSeconds and TIMEOUT_MS.
  return splitIdentifierParts(content.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2'));
}

// The result always contains real read-authorized source bytes. The numeric
// and clamp hints only set the snippet anchor; no generated text is returned.
export function questionEvidenceAnchor(plan: QuestionEvidence, file: string, content: string):
  { start: number; length: number } | undefined {
  if ((!plan.literal && !plan.clamp) || !code.test(file)) return undefined;
  if (plan.literal && plan.dimension && plan.units && plan.converted !== undefined) {
    plan.literal.lastIndex = 0;
    for (let i = 0; i < 12; i++) {
      const found = plan.literal.exec(content);
      if (!found) break;
      const start = found.index + found[0].length - found[1].length;
      // Conservatively skip even binary subtraction immediately before
      // the literal: this is a heuristic, not signed-expression parsing.
      if (/[-\u2212]\s*(?:\(\s*|\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/\s*)*$/.test(content.slice(Math.max(0, start - 160), start).trimEnd())) continue;
      const value = Number(found[1].replace(/_/g, ''));
      const near = content.slice(Math.max(0, start - 160), start + 160);
      // Look for explicit source units in the literal's own bounded
      // statement. Two incompatible units do not establish a conversion.
      const before = content.slice(Math.max(0, start - 160), start).split(/;/).pop()!;
      const after = content.slice(start, start + 160).split(/;/, 1)[0];
      const statement = identifierWords(before + after);
      const explicit = plan.units.filter(u => statement.some(word => u.words.has(word)));
      if (explicit.length) {
        if (explicit.length === 1 && value * explicit[0].factor === plan.converted) return { start, length: found[1].length };
      } else if (value === plan.converted && identifierWords(near).some(word => plan.dimension!.has(word))) {
        return { start, length: found[1].length };
      }
    }
  }
  if (plan.clamp) {
    const match = /\b(?:Math\.)?max\s*\(\s*0\s*,/i.exec(content);
    if (match) return { start: match.index, length: match[0].length };
  }
  return undefined;
}

export function questionEvidenceOffset(plan: QuestionEvidence, file: string, content: string): number {
  return questionEvidenceAnchor(plan, file, content)?.start ?? -1;
}
