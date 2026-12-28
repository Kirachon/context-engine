// Local-only vocabulary for the opt-in English passage scorer. This is a
// ranking hint, never a rewrite for a literal lookup, scoped search or filter.
// Each family is deliberately narrow; e.g. authorization is NOT authentication,
// and disabling, hiding or archiving an object is not deleting it.
const FAMILIES: readonly (readonly string[])[] = [
  'remove removes removed removing delete deletes deleted deleting erase erases erased erasing'.split(' '),
  'save saves saved saving persist persists persisted persisting store stores stored storing'.split(' '),
  'cancel cancels canceled cancelled canceling cancelling abort aborts aborted aborting'.split(' '),
  'choose chooses chosen choosing select selects selected selecting pick picks picked picking'.split(' '),
  'merge merges merged merging combine combines combined combining'.split(' '),
  'validate validates validated validating verify verifies verified verifying'.split(' '),
  'load loads loaded loading retrieve retrieves retrieved retrieving fetch fetches fetched fetching'.split(' '),
  'retry retries retried retrying reattempt reattempts reattempted reattempting'.split(' '),
];
const FILLER = new Set(['work', 'would', 'could', 'should', 'will', 'does', 'gets', 'happen', 'handl',
  'logic', 'system', 'application', 'implement', 'data', 'information', 'value', 'record', 'item', 'using', 'user']);
export interface QuestionAction {
  aliases: RegExp;
  forms: ReadonlySet<string>;
  subjects: RegExp;
  subjectForms: ReadonlyMap<string, string>;
  terms: ReadonlyMap<string, number>;
  actionWeight: number;
}

function wordMatch(words: string[]) {
  // Inputs are already tokenized into ASCII word characters exclusively.
  return new RegExp(words.sort((a, b) => b.length - a.length).join('|'), 'gi');
}
export function compileAction(words: readonly string[], terms: ReadonlyMap<string, number>): QuestionAction | undefined {
  // Don't "translate" exact symbolic names, multiple verbs, exclusions or
  // alternatives. The caller has already excluded paths, literal syntax etc.
  if (words.some(w => /[A-Z_0-9$]/.test(w.slice(1)) || /^(?:or|except|unless|excluding)$/i.test(w))) return;
  const lowered = new Set(words.map(word => word.toLowerCase()));
  const active = FAMILIES.filter(group => group.some(word => lowered.has(word)));
  if (active.length !== 1) return;
  const family = active[0];
  const isAction = (stem: string) => family.some(word => word.startsWith(stem) && lowered.has(word));
  const subjectTerms = new Map([...terms].filter(([stem]) => !isAction(stem) && !FILLER.has(stem)));
  const original = [...terms].filter(([stem]) => isAction(stem));
  if (!subjectTerms.size || !original.length) return;
  const subjectForms = new Map<string, string>();
  for (const stem of subjectTerms.keys()) {
    subjectForms.set(stem, stem);
    for (const word of lowered) {
      if (!word.startsWith(stem)) continue;
      // Preserve actual query spelling plus conservative singular/plural
      // variants. Use identifier boundaries; 'port' does not mean 'portfolio'.
      subjectForms.set(word, stem);
      if (/ies$/.test(word)) subjectForms.set(word.slice(0, -3) + 'y', stem);
      else if (!word.endsWith('s')) subjectForms.set(word + 's', stem);
    }
  }
  return { aliases: wordMatch([...family]), forms: new Set(family), subjects: wordMatch([...subjectForms.keys()]),
    subjectForms, terms: subjectTerms, actionWeight: Math.max(...original.map(([, weight]) => weight)) };
}

// Identifier subwords count: cancelInvoice, invoice_cancel, InvoiceCanceled.
// Don't mistake a match inside a longer unrelated word for an action/source.
function startsWord(text: string, index: number) {
  const prev = text[index - 1] ?? '';
  const first = text[index] ?? '';
  return !/[A-Za-z0-9]/.test(prev) || (/[a-z0-9]/.test(prev) && /[A-Z]/.test(first))
    || (/[A-Z]/.test(prev) && /[A-Z]/.test(first) && /[a-z]/.test(text[index + 1] ?? ''));
}

// With a case-insensitive matcher, mergeDispatch initially matches "mergeD"
// (merged), and voucherSignature matches "voucherS" (vouchers). Accept only
// a known complete form and resume scanning at the real identifier boundary.
function formLength(content: string, at: number, matched: string, forms: { has(value: string): boolean }) {
  if (!startsWord(content, at)) return 0;
  const raw = matched.toLowerCase();
  for (let len = raw.length; len > 0; len--) {
    if (forms.has(raw.slice(0, len)) &&
        (!/[A-Za-z0-9]/.test(content[at + len] ?? '') || startsWord(content, at + len))) return len;
  }
  return 0;
}

export function actionPassage(plan: QuestionAction, content: string) {
  let best: { first: number; last: number; score: number } | undefined;
  plan.aliases.lastIndex = 0;
  // Bound the number and size of secondary windows independent of input length.
  // Reset regex cursors per file/window, including after an early exit.
  for (let i = 0; i < 48; i++) {
    const action = plan.aliases.exec(content);
    if (!action) break;
    const at = action.index;
    const len = formLength(content, at, action[0], plan.forms);
    if (!len) continue;
    const end = at + len;
    plan.aliases.lastIndex = end;
    const start = Math.max(0, at - 150);
    const window = content.slice(start, end + 150);
    const bestDistances = new Map<string, { distance: number; at: number; end: number }>();
    plan.subjects.lastIndex = 0;
    for (let j = 0; j < 48; j++) {
      const hit = plan.subjects.exec(window);
      if (!hit) break;
      const pos = start + hit.index;
      const length = formLength(content, pos, hit[0], plan.subjectForms);
      if (!length) continue;
      const hitEnd = pos + length;
      plan.subjects.lastIndex = hit.index + length;
      if (pos < end && at < hitEnd) continue;
      const key = plan.subjectForms.get(hit[0].slice(0, length).toLowerCase())!;
      const distance = Math.max(0, at - hitEnd, pos - end);
      if ((bestDistances.get(key)?.distance ?? Infinity) > distance) bestDistances.set(key, { distance, at: pos, end: hitEnd });
    }
    if (!bestDistances.size) continue;
    let first = at, last = end, score = plan.actionWeight * 0.8;
    for (const [key, hit] of bestDistances) {
      first = Math.min(first, hit.at); last = Math.max(last, hit.end);
      score += plan.terms.get(key)! * (1 - hit.distance / 1200);
    }
    score -= (last - first) / 600;
    if (!best || score > best.score) best = { first, last, score };
  }
  return best;
}
