// Usage dashboard data: provider-reported limits + app-measured consumption. Nothing here is estimated.
import type { Db } from '../db/index.ts';
import type { EventBus } from '../core/events.ts';
import type { LimitsSnapshot } from './limits.ts';

export interface OpenRouterUsage {
  configured: boolean;
  fetchedAt: string;
  key?: { label?: string | null; limit: number | null; limitRemaining: number | null; limitReset?: string | null;
    usage: number | null; usageDaily?: number | null; usageWeekly?: number | null; usageMonthly?: number | null; isFreeTier?: boolean | null };
  credits?: { totalCredits: number; totalUsage: number } | null;
  error?: string;
}

export interface UsageSources {
  claude?: () => Promise<LimitsSnapshot>;
  chatgpt?: () => Promise<LimitsSnapshot>;
  openrouter?: () => Promise<OpenRouterUsage>;
}

type Key = keyof UsageSources;
const MAX_AGE_MS: Record<Key, number> = { claude: 60_000, chatgpt: 60_000, openrouter: 60_000 };

export class UsageService {
  private snapshots: Partial<Record<Key, LimitsSnapshot | OpenRouterUsage>> = {};
  private inflight: Partial<Record<Key, Promise<unknown>>> = {};
  private timers: Partial<Record<Key, NodeJS.Timeout>> = {};
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly sources: UsageSources;
  constructor(db: Db, bus: EventBus, sources: UsageSources) { this.db = db; this.bus = bus; this.sources = sources; }

  /** Latest snapshot for one provider (as reported; undefined if never read). */
  snapshot(key: Key): LimitsSnapshot | OpenRouterUsage | undefined { return this.snapshots[key]; }

  /** Push a snapshot that arrived on its own (e.g. a Codex rate-limit notification). */
  accept(key: Key, snap: LimitsSnapshot | OpenRouterUsage) {
    this.snapshots[key] = snap;
    this.bus.emit({ type: 'usage.updated', provider: key });
  }

  /** Refresh one provider now (deduplicated while a read is in flight). */
  refresh(key: Key): Promise<unknown> {
    const src = this.sources[key];
    if (!src) return Promise.resolve();
    this.inflight[key] ??= src().then(s => this.accept(key, s)).finally(() => { delete this.inflight[key]; });
    return this.inflight[key]!;
  }

  /** Refresh after a run on that provider finished, coalescing bursts (e.g. several agents finishing together). */
  refreshSoon(key: Key, delayMs = 10_000) {
    if (this.timers[key]) return;
    this.timers[key] = setTimeout(() => { delete this.timers[key]; void this.refresh(key); }, delayMs);
  }

  /** Current view. Snapshots older than their max age are refreshed in the background (the caller gets the cached one now). */
  view(opts: { now?: number; days?: number } = {}) {
    const now = opts.now ?? Date.now();
    for (const key of Object.keys(this.sources) as Key[]) {
      const s = this.snapshots[key];
      if (!s || now - Date.parse(s.fetchedAt) > MAX_AGE_MS[key]) void this.refresh(key);
    }
    return { limits: { ...this.snapshots }, consumption: this.consumption(opts.days ?? 7, now) };
  }

  /** Measured consumption from recorded runs (exact token counts reported by providers). */
  consumption(days: number, now = Date.now()) {
    const since = new Date(now - days * 86_400_000).toISOString();
    const tok = `COALESCE(json_extract(r.usage,'$.inputTokens'),0)`;
    const out = `COALESCE(json_extract(r.usage,'$.outputTokens'),0)`;
    const cached = `COALESCE(json_extract(r.usage,'$.cachedInputTokens'),0)`;
    const reasoning = `COALESCE(json_extract(r.usage,'$.reasoningTokens'),0)`;
    const cost = `json_extract(r.usage,'$.costUsd')`;
    const base = `FROM runs r JOIN discussions d ON d.id = r.discussion_id JOIN groups g ON g.id = d.group_id
      JOIN projects p ON p.id = g.project_id WHERE r.created_at >= ? AND r.usage IS NOT NULL`;
    const sums = `COUNT(*) AS runs, SUM(${tok}) AS input, SUM(${out}) AS output, SUM(${cached}) AS cached, SUM(${reasoning}) AS reasoning,
      SUM(${cost}) AS costUsd`;
    const q = (sql: string) => this.db.prepare(sql).all(since);
    return {
      since,
      byProvider: q(`SELECT r.provider AS provider, ${sums} ${base} GROUP BY r.provider ORDER BY r.provider`),
      byModel: q(`SELECT r.provider AS provider, COALESCE(r.model_reported, r.model_requested) AS model, ${sums} ${base}
        GROUP BY r.provider, model ORDER BY input + output DESC`),
      byProject: q(`SELECT p.id AS projectId, p.name AS project, r.provider AS provider, ${sums} ${base}
        GROUP BY p.id, r.provider ORDER BY p.name, r.provider`),
      byDay: q(`SELECT substr(r.created_at, 1, 10) AS day, r.provider AS provider, ${sums} ${base}
        GROUP BY day, r.provider ORDER BY day`),
      recent: this.db.prepare(`SELECT r.id, r.provider, COALESCE(r.model_reported, r.model_requested) AS model, r.effort, r.status,
          r.kind, r.automatic, r.created_at AS createdAt, r.ended_at AS endedAt, p.name AS project, pa.name AS participant,
          ${tok} AS input, ${out} AS output, ${cached} AS cached, ${reasoning} AS reasoning, ${cost} AS costUsd
        FROM runs r JOIN discussions d ON d.id = r.discussion_id JOIN groups g ON g.id = d.group_id JOIN projects p ON p.id = g.project_id
        LEFT JOIN participants pa ON pa.id = r.participant_id
        WHERE r.usage IS NOT NULL ORDER BY r.created_at DESC LIMIT 25`).all(),
    };
  }

  stop() { for (const t of Object.values(this.timers)) if (t) clearTimeout(t); }
}
