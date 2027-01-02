// Allocate only across actual retrieved sources; maxFiles is a ceiling, not a divisor.
// An inexpensive region gets its full demand; the remainder is then shared among
// expensive regions. Stable ties give the earlier (higher-ranked) item the extra token.
function fairBudgets(demands: readonly number[], budget: number): number[] {
  const granted = demands.map(() => 0);
  let left = Math.max(0, Math.floor(budget));
  const order = demands.map((_, i) => i).sort((a, b) => demands[a] - demands[b] || a - b);
  for (let k = 0; k < order.length; k++) {
    const i = order[k], count = order.length - k, share = Math.floor(left / count);
    if (demands[i] <= share) {
      granted[i] = demands[i];
      left -= demands[i];
      continue;
    }
    const remaining = order.slice(k).sort((a, b) => a - b);
    const extra = left % count;
    for (let j = 0; j < count; j++) granted[remaining[j]] = share + Number(j < extra);
    break;
  }
  return granted;
}

export type BudgetedSlice = { text: string; lines: string };
interface Selected<T> { item: T; slices: BudgetedSlice[]; cost: number; truncated: boolean; }

// For partial-to-partial replacement, preserve the cited position as well as
// the bytes. An identical line elsewhere is not equivalent evidence.
function covers(old: BudgetedSlice, next: BudgetedSlice): boolean {
  const span = /^(\d+)(?:-(\d+))?$/;
  const a = span.exec(old.lines), b = span.exec(next.lines);
  if (!a || !b) return old.lines === next.lines && old.text === next.text;
  const start = Number(a[1]) - Number(b[1]), end = Number(a[2] ?? a[1]) - Number(b[1]);
  if (start < 0 || Number(a[2] ?? a[1]) > Number(b[2] ?? b[1])) return false;
  const rows = next.text.split(/\r?\n/).slice(start, end + 1);
  // Multi-line selections are whole rows; single-row selections may be a
  // character slice of an overlong line inside the larger quoted region.
  return rows.join('\n').includes(old.text.replace(/\r\n/g, '\n'));
}

/** Budget hierarchy: ranked files -> individual source regions. Strictly account
 * for each returned slice, including separate rounding on disconnected regions.
 * Never read source; selector operates only on the retrieval result supplied.
 */
export function selectBudgetedSources<T>(
  groups: readonly (readonly T[])[], budget: number,
  demandOf: (item: T) => number,
  select: (item: T, tokens: number) => BudgetedSlice[],
  estimate: (text: string) => number,
): Selected<T>[][] {
  const demands = groups.map(group => group.map(demandOf));
  const fileBudgets = fairBudgets(demands.map(ds => ds.reduce((a, b) => a + b, 0)), budget);
  const quotas = demands.map((ds, i) => fairBudgets(ds, fileBudgets[i]));
  const costOf = (slices: readonly BudgetedSlice[]) => slices.reduce((n, s) => n + estimate(s.text), 0);
  let left = Math.max(0, Math.floor(budget));
  const selected = groups.map((items, i) => items.map((item, j) => {
    const allowance = quotas[i][j];
    const slices = select(item, allowance);
    const cost = costOf(slices);
    left -= cost;
    return { item, slices, cost, truncated: demands[i][j] > allowance };
  }));
  // If clipping dropped an unrepresentable source, re-share the unused
  // allowance among productive regions first. The second pass is also fair:
  // equal-size sources retain equivalent clipping at a tight budget rather
  // than enriching the earliest few from everyone else's unused rounding.
  // Bound retries to one per region. If none can grow without displacing
  // already selected evidence, leave the unspendable remainder unused.
  const refill = (empty: boolean) => {
    if (left <= 0) return;
    const needed = selected.map((records, i) => records.map((record, j) =>
      (record.cost === 0) === empty ? Math.max(0, demands[i][j] - record.cost) : 0));
    const byFile = fairBudgets(needed.map(ds => ds.reduce((a,b) => a+b, 0)), left);
    for (let i = 0; i < selected.length; i++) {
      const extra = fairBudgets(needed[i], byFile[i]);
      for (let j = 0; j < selected[i].length; j++) {
        const record = selected[i][j];
        const allowance = record.cost + extra[j];
        if (extra[j] <= 0 || allowance <= quotas[i][j]) continue;
        const slices = select(record.item, allowance), cost = costOf(slices);
        if (cost <= record.cost || cost > allowance ||
            (allowance !== demands[i][j] && !record.slices.every(old => slices.some(next => covers(old, next))))) continue;
        left -= cost - record.cost;
        Object.assign(record, { slices, cost, truncated: demands[i][j] > allowance });
      }
    }
  };
  refill(false);
  refill(true);
  return selected;
}
