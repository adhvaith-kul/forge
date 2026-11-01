// Owner budgets for Work (docs/ORCHESTRATOR.md §3.6): explicit limits the owner sets, enforced from explicit sums of the
// usage providers reported (work_usage, ./work.ts). Nothing is estimated or projected:
//   - Output tokens: the SUM of work_usage.output (the output tokens each provider reported for the CTO, workers and
//     reviewers). A row whose provider did not report output counts as nothing and is listed as "not reported".
//   - Dollars: the SUM of work_usage.cost_usd, which only OpenRouter reports (its reviewer turns). Claude and ChatGPT plans
//     report tokens and plan-window percentages, never dollars, so their usage never counts towards a dollar budget and
//     dollars are never derived from tokens.
// Periods (fixed rules): `daily` = the current calendar day in the computer's local time (00:00 to the next 00:00);
// `total` = from the moment the owner first set a total limit (`since`), kept while the limit changes, restarted only by
// the owner's explicit reset. A limit is reached when spent >= limit. A refusal records one open pause per project (the
// Inbox item); it is cleared by an explicit event only: the owner changed the budget, or the local day rolled over, and
// the budget allows Work again.
import { json, newId, nowIso, tx, type Db } from '../db/index.ts';
import type { EventBus } from '../core/events.ts';

export interface PeriodLimit {
  /** Output tokens as the providers reported them (null = no limit). */
  outputTokens: number | null;
  /** US dollars as OpenRouter reported them (null = no limit). Plans report no dollars; they never count here. */
  costUsd: number | null;
}
export interface ProjectBudget {
  daily: PeriodLimit;
  /** `since`: when the total period started (set by the app when a total limit is first set, or on an explicit reset). */
  total: PeriodLimit & { since: string | null };
}
export interface GlobalBudget {
  /** All projects together, per local calendar day. */
  daily: PeriodLimit;
  /**
   * Plan windows (Claude and ChatGPT): no new Work starts while any window the provider reports is at or above this
   * percentage. 100 = only when the provider reports the window full (the behaviour before this setting existed).
   */
  workStopAtPercent: number;
  /** The same rule for discussion replies; null = off (discussions then stop only at the provider's own limit states). */
  discussionStopAtPercent: number | null;
}

export const DEFAULT_PROJECT_BUDGET: ProjectBudget = { daily: { outputTokens: null, costUsd: null }, total: { outputTokens: null, costUsd: null, since: null } };
export const DEFAULT_GLOBAL_BUDGET: GlobalBudget = { daily: { outputTokens: null, costUsd: null }, workStopAtPercent: 100, discussionStopAtPercent: null };

export type BudgetPeriod = 'daily' | 'total';
export type BudgetUnit = 'output_tokens' | 'cost_usd';
export interface Spend {
  from: string; to: string | null;
  /** Sum of reported output tokens; `outputNotReported` = rows without an output count (not counted, never guessed). */
  outputTokens: number; outputNotReported: number;
  /** Sum of reported dollars (OpenRouter only); `costReports` = rows that reported a cost. */
  costUsd: number; costReports: number;
  rows: number;
}
export interface BudgetCheck {
  allowed: boolean;
  code?: 'budget_exhausted';
  reason?: string;
  /** Which limit was reached (the first one in the fixed order: project daily, project total, global daily; tokens before dollars). */
  reached?: { scope: 'project' | 'global'; period: BudgetPeriod; unit: BudgetUnit; limit: number; spent: number; periodStart: string };
}
export interface BudgetPause {
  id: string; projectId: string; scope: 'project' | 'global'; period: BudgetPeriod; unit: BudgetUnit; limit: number; spent: number;
  periodStart: string; createdAt: string; clearedAt: string | null; clearedBy: string | null;
}
export interface BudgetLogEntry { seq: number; scope: string; before: unknown; after: unknown; at: string }

export class BudgetError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/** Start of the local calendar day containing `d`, and of the next one (DST-safe: built from local date parts). */
export function localDay(d: Date): { start: Date; end: Date } {
  return { start: new Date(d.getFullYear(), d.getMonth(), d.getDate()), end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1) };
}

const UNIT_LABEL: Record<BudgetUnit, string> = { output_tokens: 'output tokens', cost_usd: 'US dollars (OpenRouter-reported)' };
const fmt = (unit: BudgetUnit, n: number) => (unit === 'cost_usd' ? `$${n.toFixed(4).replace(/0{1,2}$/, '')}` : `${n}`);
const mapPause = (r: Record<string, any>): BudgetPause => ({ id: r.id, projectId: r.project_id, scope: r.scope, period: r.period, unit: r.unit,
  limit: r.limit_value, spent: r.spent, periodStart: r.period_start, createdAt: r.created_at, clearedAt: r.cleared_at ?? null, clearedBy: r.cleared_by ?? null });

export class Budgets {
  private readonly db: Db;
  private readonly bus?: EventBus;
  private readonly now: () => Date;
  private timer?: NodeJS.Timeout;
  private closed = false;
  /** Called when a budget changed or a pause was created or cleared (Work retries, the CTO wakes, the Inbox refetches). */
  readonly listeners: ((projectId: string | null) => void)[] = [];

  constructor(db: Db, o: { bus?: EventBus; now?: () => Date } = {}) {
    this.db = db; this.bus = o.bus; this.now = o.now ?? (() => new Date());
  }

  // ------------------------------------------------------------------------------------------- settings

  global(): GlobalBudget {
    const r = this.db.prepare("SELECT settings FROM budget_settings WHERE scope='global'").get() as { settings: string } | undefined;
    const s = r ? json<Partial<GlobalBudget>>(r.settings, {}) : {};
    return { ...DEFAULT_GLOBAL_BUDGET, ...s, daily: { ...DEFAULT_GLOBAL_BUDGET.daily, ...(s.daily ?? {}) } };
  }

  project(projectId: string): ProjectBudget {
    const r = this.db.prepare('SELECT settings FROM budget_settings WHERE scope=?').get(projectId) as { settings: string } | undefined;
    const s = r ? json<Partial<ProjectBudget>>(r.settings, {}) : {};
    return { daily: { ...DEFAULT_PROJECT_BUDGET.daily, ...(s.daily ?? {}) }, total: { ...DEFAULT_PROJECT_BUDGET.total, ...(s.total ?? {}) } };
  }

  log(scope: string): BudgetLogEntry[] {
    return (this.db.prepare('SELECT * FROM budget_settings_log WHERE scope=? ORDER BY seq').all(scope) as Record<string, any>[])
      .map(r => ({ seq: r.seq, scope: r.scope, before: json(r.before, null), after: json(r.after, null), at: r.at }));
  }

  /** Validated patch: `{ daily?: {outputTokens?, costUsd?}, total?: {outputTokens?, costUsd?, reset?: true} }`. Logged with before/after. */
  updateProject(projectId: string, patch: unknown): ProjectBudget {
    const p = obj(patch, 'budget'); onlyKeys(p, ['daily', 'total'], 'budget');
    const out = tx(this.db, () => {
      const before = this.project(projectId);
      const after: ProjectBudget = { daily: { ...before.daily }, total: { ...before.total } };
      if (p.daily !== undefined) Object.assign(after.daily, limits(p.daily, 'daily', []));
      if (p.total !== undefined) {
        const t = obj(p.total, 'total');
        Object.assign(after.total, limits(t, 'total', ['reset']));
        if (t.reset !== undefined && t.reset !== true) throw new BudgetError('total.reset must be true when given.');
        const has = after.total.outputTokens !== null || after.total.costUsd !== null;
        // Fixed rule: the total period starts when a total limit is first set, and restarts only on an explicit reset.
        if (!has) after.total.since = null;
        else if (!after.total.since || t.reset === true) after.total.since = this.now().toISOString();
      }
      this.save(projectId, before, after);
      return after;
    });
    this.changed(projectId);
    return out;
  }

  /** Validated patch: `{ daily?: {...}, workStopAtPercent?: 1–100, discussionStopAtPercent?: 1–100 | null }`. */
  updateGlobal(patch: unknown): GlobalBudget {
    const p = obj(patch, 'budget'); onlyKeys(p, ['daily', 'workStopAtPercent', 'discussionStopAtPercent'], 'global budget');
    const out = tx(this.db, () => {
      const before = this.global();
      const after: GlobalBudget = { ...before, daily: { ...before.daily } };
      if (p.daily !== undefined) Object.assign(after.daily, limits(p.daily, 'daily', []));
      if (p.workStopAtPercent !== undefined) after.workStopAtPercent = percent(p.workStopAtPercent, 'workStopAtPercent');
      if (p.discussionStopAtPercent !== undefined) after.discussionStopAtPercent = p.discussionStopAtPercent === null ? null : percent(p.discussionStopAtPercent, 'discussionStopAtPercent');
      this.save('global', before, after);
      return after;
    });
    this.changed(null);
    return out;
  }

  private save(scope: string, before: unknown, after: unknown) {
    const at = nowIso();
    this.db.prepare('INSERT INTO budget_settings (scope, settings, updated_at) VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET settings=excluded.settings, updated_at=excluded.updated_at')
      .run(scope, JSON.stringify(after), at);
    this.db.prepare('INSERT INTO budget_settings_log (scope, before, after, at) VALUES (?,?,?,?)').run(scope, JSON.stringify(before), JSON.stringify(after), at);
  }

  // ------------------------------------------------------------------------------------------- sums

  /** Explicit sum of recorded Work usage in [from, to) — one project, or every project when projectId is null. */
  spend(projectId: string | null, from: Date | string, to: Date | string | null = null): Spend {
    const f = typeof from === 'string' ? from : from.toISOString();
    const t = to === null ? null : typeof to === 'string' ? to : to.toISOString();
    const where = [projectId ? 'project_id = ?' : '1=1', 'created_at >= ?', ...(t ? ['created_at < ?'] : [])].join(' AND ');
    const args = [...(projectId ? [projectId] : []), f, ...(t ? [t] : [])];
    const r = this.db.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(output), 0) AS output, SUM(output IS NULL) AS outputMissing,
      COALESCE(SUM(cost_usd), 0) AS cost, COUNT(cost_usd) AS costReports FROM work_usage WHERE ${where}`).get(...args) as Record<string, number | null>;
    return { from: f, to: t, outputTokens: r.output ?? 0, outputNotReported: r.outputMissing ?? 0, costUsd: r.cost ?? 0, costReports: r.costReports ?? 0, rows: r.rows ?? 0 };
  }

  /** The current periods and what was spent in each, for one project (and all projects today). */
  view(projectId: string) {
    const now = this.now();
    const day = localDay(now);
    const settings = this.project(projectId);
    const global = this.global();
    return {
      settings, global,
      spend: {
        daily: this.spend(projectId, day.start, day.end),
        total: settings.total.since ? this.spend(projectId, settings.total.since) : null,
        globalDaily: this.spend(null, day.start, day.end),
      },
      check: this.check(projectId),
      pause: this.openPause(projectId) ?? null,
    };
  }

  /** The global settings and what all projects spent today. */
  globalView() {
    const day = localDay(this.now());
    return { settings: this.global(), spend: { globalDaily: this.spend(null, day.start, day.end) } };
  }

  // ------------------------------------------------------------------------------------------- the rule

  /** Whether a new Work turn may start in this project now. Pure: records nothing. */
  check(projectId: string): BudgetCheck {
    const now = this.now();
    const day = localDay(now);
    const p = this.project(projectId);
    const g = this.global();
    const candidates: { scope: 'project' | 'global'; period: BudgetPeriod; lim: PeriodLimit; spend: () => Spend; start: string }[] = [
      { scope: 'project', period: 'daily', lim: p.daily, spend: () => this.spend(projectId, day.start, day.end), start: day.start.toISOString() },
      ...(p.total.since ? [{ scope: 'project' as const, period: 'total' as const, lim: p.total, spend: () => this.spend(projectId, p.total.since!), start: p.total.since }] : []),
      { scope: 'global', period: 'daily', lim: g.daily, spend: () => this.spend(null, day.start, day.end), start: day.start.toISOString() },
    ];
    for (const c of candidates) {
      if (c.lim.outputTokens === null && c.lim.costUsd === null) continue;
      const s = c.spend();
      const hit: [BudgetUnit, number, number][] = [];
      if (c.lim.outputTokens !== null && s.outputTokens >= c.lim.outputTokens) hit.push(['output_tokens', c.lim.outputTokens, s.outputTokens]);
      if (c.lim.costUsd !== null && s.costUsd >= c.lim.costUsd) hit.push(['cost_usd', c.lim.costUsd, s.costUsd]);
      if (!hit.length) continue;
      const [unit, limit, spent] = hit[0];
      const what = `${c.scope === 'global' ? 'All projects\' ' : ''}${c.period === 'daily' ? 'daily' : 'total'} Work budget reached`;
      return { allowed: false, code: 'budget_exhausted', reason: `${what}: ${fmt(unit, spent)} of ${fmt(unit, limit)} ${UNIT_LABEL[unit]} ${c.period === 'daily' ? 'today' : `since ${c.start}`}.`,
        reached: { scope: c.scope, period: c.period, unit, limit, spent, periodStart: c.start } };
    }
    return { allowed: true };
  }

  /**
   * The enforcement point's call: the check, and on a refusal the project's one open pause (the Inbox item) is recorded
   * if there is none yet. Running agents are never stopped here; only new turns are refused.
   */
  enforce(projectId: string): BudgetCheck {
    const c = this.check(projectId);
    if (c.allowed || !c.reached) return c;
    if (!this.openPause(projectId)) {
      const r = c.reached;
      this.db.prepare(`INSERT OR IGNORE INTO budget_pauses (id, project_id, scope, period, unit, limit_value, spent, period_start, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(newId('bp_'), projectId, r.scope, r.period, r.unit, r.limit, r.spent, r.periodStart, nowIso());
      this.emit(projectId);
    }
    return c;
  }

  openPause(projectId: string): BudgetPause | undefined {
    const r = this.db.prepare('SELECT * FROM budget_pauses WHERE project_id=? AND cleared_at IS NULL').get(projectId) as Record<string, any> | undefined;
    return r ? mapPause(r) : undefined;
  }
  pauses(projectId: string): BudgetPause[] {
    return (this.db.prepare('SELECT * FROM budget_pauses WHERE project_id=? ORDER BY created_at, rowid').all(projectId) as Record<string, any>[]).map(mapPause);
  }

  /** Clears every open pause whose project the budget now allows (explicit events only: a budget change or the day rolling over). */
  reevaluate(by: 'budget_changed' | 'period_rollover', projectId?: string | null) {
    const open = (this.db.prepare(`SELECT * FROM budget_pauses WHERE cleared_at IS NULL${projectId ? ' AND project_id=?' : ''}`).all(...(projectId ? [projectId] : [])) as Record<string, any>[]).map(mapPause);
    for (const p of open) {
      if (!this.check(p.projectId).allowed) continue;
      this.db.prepare('UPDATE budget_pauses SET cleared_at=?, cleared_by=? WHERE id=?').run(nowIso(), by, p.id);
      this.emit(p.projectId);
    }
  }

  private changed(projectId: string | null) {
    this.reevaluate('budget_changed', projectId);
    this.emit(projectId);
  }
  private emit(projectId: string | null) {
    this.bus?.emit({ type: 'budget.updated', projectId: projectId ?? undefined });
    for (const l of this.listeners) { try { l(projectId); } catch { /* a listener never breaks the rule */ } }
  }

  /** The day rolls over at local midnight: one timer for the next midnight (a fixed rule, not polling). */
  start() {
    if (this.closed) return;
    const now = this.now();
    const ms = Math.max(1000, localDay(now).end.getTime() - now.getTime());
    this.timer = setTimeout(() => { this.rollover(); this.start(); }, Math.min(ms, 2 ** 31 - 1));
    this.timer.unref();
  }
  /** What happens at local midnight: pauses clear where the new day's budget allows Work, and everyone is told. */
  rollover() {
    this.reevaluate('period_rollover');
    this.emit(null);
  }
  close() { this.closed = true; if (this.timer) clearTimeout(this.timer); }
}

// ------------------------------------------------------------------------------------------- validation

function obj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BudgetError(`${name} must be an object.`);
  return v as Record<string, unknown>;
}
function onlyKeys(o: Record<string, unknown>, known: string[], what: string) {
  for (const k of Object.keys(o)) if (!known.includes(k)) throw new BudgetError(`Unknown ${what} setting "${k}".`);
}
function limits(v: unknown, name: string, extra: string[]): Partial<PeriodLimit> {
  const o = obj(v, name); onlyKeys(o, ['outputTokens', 'costUsd', ...extra], name);
  const out: Partial<PeriodLimit> = {};
  if (o.outputTokens !== undefined) {
    const n = o.outputTokens;
    if (n !== null && !(Number.isInteger(n) && (n as number) > 0 && (n as number) <= 1e12)) throw new BudgetError(`${name}.outputTokens must be a positive whole number of output tokens, or null for no limit.`);
    out.outputTokens = n as number | null;
  }
  if (o.costUsd !== undefined) {
    const n = o.costUsd;
    if (n !== null && !(typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 1e6)) throw new BudgetError(`${name}.costUsd must be a positive number of US dollars, or null for no limit.`);
    out.costUsd = n === null ? null : Math.round((n as number) * 1e4) / 1e4;
  }
  return out;
}
function percent(v: unknown, name: string): number {
  if (!(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100)) throw new BudgetError(`${name} must be a whole percentage from 1 to 100.`);
  return v as number;
}
