/**
 * A bounded, read-only check of the already-authorized decisions category.
 * Never resolves a file, plan, owner or URL mentioned in a note. The report
 * contains only ordinals, dates and fixed enums, not free-form memory text.
 */
import { splitApprovedMemoryEntries } from './approvedMemoryFiles.js';

export function isDecisionKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value);
}

export function isUtcReviewDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const milliseconds = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 10) === value;
}

export function decisionReviewByteBudget(input: unknown): number {
  const budget = input === undefined ? 2048 : input;
  if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 384 || budget > 8192) {
    throw new Error('byte_budget must be an integer between 384 and 8192.');
  }
  return budget;
}

type Topic = 'key' | 'title_and_scope';
type Decision = {
  entry: number; body: string; critical: boolean; invalid: boolean;
  topic?: string; basis?: Topic; reviewDay?: string;
};
type Finding = {
  entry: number; priority: 'critical' | 'normal'; review_on?: string;
  ambiguous_metadata?: true; different_guidance?: { other_entry: number; basis: Topic };
};
type Example = { first: Decision; alternative?: Decision };

function extractDecision(record: string, entry: number): Decision | undefined {
  const meta = new Map<string, string[]>();
  let title = '';
  const body: string[] = [];
  for (const raw of record.split('\n')) {
    const line = raw.trim();
    const field = /^-\s+\[meta\]\s+([a-z_]+)\s*:\s*(.*)$/iu.exec(line);
    if (field) {
      const name = field[1]!.toLowerCase();
      const value = field[2]!.trim();
      const values = meta.get(name);
      if (values) values.push(value); else meta.set(name, [value]);
    } else {
      const heading = /^###\s+\[(\d{4}-\d{2}-\d{2})\]\s+(.+)$/.exec(line);
      if (heading && isUtcReviewDay(heading[1])) title = heading[2]!.trim();
      else if (line) body.push(line);
    }
  }
  const priorities = (meta.get('priority') ?? []).map(value => value.toLowerCase());
  if (priorities.includes('archive') || !body.length) return undefined;
  const keys = meta.get('decision_key');
  const dates = meta.get('review_on');
  const invalid = !!((keys && (keys.length !== 1 || !isDecisionKey(keys[0]))) ||
    (dates && (dates.length !== 1 || !isUtcReviewDay(dates[0]))));
  const scoped = (name: string) => (meta.get(name) ?? [])
    .flatMap(value => value.split(',')).map(value => value.trim()).filter(Boolean).sort();
  const topic = !invalid && keys ? JSON.stringify(['key', keys[0]])
    : !invalid && title ? JSON.stringify(['title', title, scoped('linked_files'), scoped('linked_plans')]) : undefined;
  return {
    entry, body: body.join('\n'), critical: priorities.includes('critical'), invalid, topic,
    basis: topic ? (keys ? 'key' : 'title_and_scope') : undefined,
    reviewDay: dates?.length === 1 && isUtcReviewDay(dates[0]) ? dates[0] : undefined,
  };
}

export function decisionHealthReport(content: string, byteBudget: number, today = new Date().toISOString().slice(0, 10)): string {
  const budget = decisionReviewByteBudget(byteBudget);
  if (!isUtcReviewDay(today)) throw new Error('Invalid review date.');
  const decisions: Decision[] = [];
  const topics = new Map<string, Example>();
  for (const [index, record] of splitApprovedMemoryEntries(content).entries()) {
    const d = extractDecision(record, index + 1);
    if (!d) continue;
    decisions.push(d);
    if (!d.topic) continue;
    const group = topics.get(d.topic);
    if (!group) topics.set(d.topic, { first: d });
    else if (!group.alternative && group.first.body !== d.body) group.alternative = d;
  }
  const findings: Finding[] = [];
  for (const d of decisions) {
    const group = d.topic && topics.get(d.topic);
    const other = group && (d.body === group.first.body ? group.alternative : group.first);
    const due = d.reviewDay && d.reviewDay <= today;
    if (!d.invalid && !other && !due) continue;
    findings.push({
      entry: d.entry, priority: d.critical ? 'critical' : 'normal',
      ...(d.invalid ? { ambiguous_metadata: true as const } : {}),
      ...(other && d.basis ? { different_guidance: { other_entry: other.entry, basis: d.basis } } : {}),
      ...(due ? { review_on: d.reviewDay } : {}),
    });
  }
  findings.sort((a, b) => Number(b.priority === 'critical') - Number(a.priority === 'critical') ||
    Number(!!b.different_guidance) - Number(!!a.different_guidance) || a.entry - b.entry);
  const report = {
    status: 'review_only', file: '.memories/decisions.md', as_of_utc: today,
    active_entries: decisions.length, total_findings: findings.length, omitted: findings.length,
    findings: [] as Finding[],
  };
  for (const finding of findings.slice(0, 32)) {
    report.findings.push(finding); report.omitted--;
    if (Buffer.byteLength(JSON.stringify(report)) > budget) {
      report.findings.pop(); report.omitted++; break;
    }
  }
  return JSON.stringify(report);
}
