// Owner budgets (docs/ORCHESTRATOR.md §3.6), the UI's pure rules: how amounts, limits and pauses read, and the limit
// field's explicit "No limit" / amount. Every number shown is a server sum; nothing is estimated here.
import type { BudgetCheck, BudgetPause, BudgetPeriod, BudgetSpend, BudgetUnit, PeriodLimit } from './types.ts';

export const fmtTokens = (n: number) => `${Math.round(n).toLocaleString('en-US')} output tokens`;
export const fmtUsd = (n: number) => `$${n.toFixed(2)}`;
export const fmtAmount = (unit: BudgetUnit, n: number) => (unit === 'output_tokens' ? fmtTokens(n) : fmtUsd(n));

const PERIOD: Record<BudgetPeriod, string> = { daily: 'daily', total: 'total' };
const UNIT: Record<BudgetUnit, string> = { output_tokens: 'output-token', cost_usd: 'dollar' };

/** "the project's daily output-token budget" / "the daily dollar budget for all projects". */
export function budgetName(scope: 'project' | 'global', period: BudgetPeriod, unit: BudgetUnit): string {
  return scope === 'project' ? `the project's ${PERIOD[period]} ${UNIT[unit]} budget` : `the ${PERIOD[period]} ${UNIT[unit]} budget for all projects`;
}

/** Why Work is paused, from the open pause's explicit fields. */
export function pauseText(p: Pick<BudgetPause, 'scope' | 'period' | 'unit' | 'limit' | 'spent'>): string {
  return `Work is paused: ${budgetName(p.scope, p.period, p.unit)} is reached (${fmtAmount(p.unit, p.spent)} of ${fmtAmount(p.unit, p.limit)}).`;
}

/** A refusing check (a limit is reached, no pause recorded yet: nothing has tried to start), from its explicit fields. */
export function reachedText(c: BudgetCheck): string {
  if (c.allowed) return '';
  const r = c.reached;
  return r ? `${budgetName(r.scope, r.period, r.unit)[0].toUpperCase()}${budgetName(r.scope, r.period, r.unit).slice(1)} is reached (${fmtAmount(r.unit, r.spent)} of ${fmtAmount(r.unit, r.limit)}): new Work does not start.`
    : `${c.reason ?? 'A budget is reached'}: new Work does not start.`;
}

/** What was spent in a period, with the rows that reported nothing, e.g. "12,000 output tokens (2 runs did not report) · $0.40". */
export function spendText(s: BudgetSpend): { tokens: string; dollars: string } {
  return {
    tokens: `${fmtTokens(s.outputTokens)}${s.outputNotReported ? ` (${s.outputNotReported} not reported)` : ''}`,
    dollars: s.costReports ? `${fmtUsd(s.costUsd)} (${s.costReports} report${s.costReports === 1 ? '' : 's'})` : `${fmtUsd(0)} (none reported)`,
  };
}

// ---------------------------------------------------------------- the limit field: No limit, or an amount

export interface LimitDraft { on: boolean; text: string }
export const draftOf = (v: number | null): LimitDraft => ({ on: v !== null, text: v === null ? '' : String(v) });

/** The draft's value (null = no limit), or an error. Tokens: a whole number ≥ 1; dollars: ≥ 0.01 with at most 2 decimals. */
export function readLimit(unit: BudgetUnit, d: LimitDraft): { value: number | null } | { error: string } {
  if (!d.on) return { value: null };
  const t = d.text.trim();
  if (unit === 'output_tokens') {
    if (!/^\d+$/.test(t) || Number(t) < 1) return { error: 'A whole number of output tokens, 1 or more.' };
    return { value: Number(t) };
  }
  if (!/^\d+(\.\d{1,2})?$/.test(t) || Number(t) < 0.01) return { error: 'An amount in dollars, e.g. 5 or 2.50.' };
  return { value: Number(t) };
}

/** The changed fields of a period's limits (only those that differ are sent), or the first error. */
export function limitPatch(before: PeriodLimit, drafts: { outputTokens: LimitDraft; costUsd: LimitDraft }):
  { patch: Partial<PeriodLimit> } | { error: string; field: keyof PeriodLimit } {
  const patch: Partial<PeriodLimit> = {};
  for (const [k, unit] of [['outputTokens', 'output_tokens'], ['costUsd', 'cost_usd']] as const) {
    const r = readLimit(unit, drafts[k]);
    if ('error' in r) return { error: r.error, field: k };
    if (r.value !== before[k]) patch[k] = r.value;
  }
  return { patch };
}

/** A stop-at percentage as typed: a whole number 1–100. */
export function readPercent(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 100 ? n : null;
}
