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
/** A limit as the field shows it: thousands separators (2,000,000; 1,250.50). The API keeps plain numbers. */
export function limitText(unit: BudgetUnit, v: number): string {
  return unit === 'output_tokens' ? Math.round(v).toLocaleString('en-US')
    : v.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
}
export const draftOf = (v: number | null, unit: BudgetUnit = 'output_tokens'): LimitDraft => ({ on: v !== null, text: v === null ? '' : limitText(unit, v) });

/** Digits, either plain (2000000) or grouped by threes with commas (2,000,000) — two explicit forms, nothing else. */
const WHOLE = /^(\d+|\d{1,3}(,\d{3})+)$/;
const DOLLARS = /^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/;

/**
 * The draft's value (null = no limit), or an error. Tokens: a whole number ≥ 1; dollars: ≥ 0.01 with at most 2 decimals.
 * Either may be typed plain or with thousands separators; the value is the plain number.
 */
export function readLimit(unit: BudgetUnit, d: LimitDraft): { value: number | null } | { error: string } {
  if (!d.on) return { value: null };
  const t = d.text.trim();
  const n = Number(t.replaceAll(',', ''));
  if (unit === 'output_tokens') {
    if (!WHOLE.test(t) || n < 1) return { error: 'A whole number of output tokens, 1 or more (e.g. 2,000,000).' };
    return { value: n };
  }
  if (!DOLLARS.test(t) || n < 0.01) return { error: 'An amount in dollars, e.g. 5 or 2.50.' };
  return { value: n };
}

/** A period's spend against its limit, e.g. "572,234 of 2,000,000 output tokens" or "572,234 output tokens · no limit". */
export function spendOfLimit(unit: BudgetUnit, spent: number, limit: number | null): string {
  if (unit === 'output_tokens') {
    const s = Math.round(spent).toLocaleString('en-US');
    return limit === null ? `${s} output tokens · no limit` : `${s} of ${limitText(unit, limit)} output tokens`;
  }
  return limit === null ? `${fmtUsd(spent)} · no limit` : `${fmtUsd(spent)} of $${limitText(unit, limit)}`;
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
