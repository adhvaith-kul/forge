// Usage dashboard data: provider-reported limits + app-measured consumption. Nothing here is estimated.
import type { Db } from '../db/index.ts';
import type { EventBus } from '../core/events.ts';
import type { LimitsSnapshot } from './limits.ts';
import { DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON, type ProjectColor, type ProjectIcon } from '../core/project-icons.ts';
import { projectShares, sumsFromRow, type Source, type Sums, type SumsRow } from './shares.ts';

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

  /**
   * Measured consumption: discussion runs and Work (CTO, workers, reviewers), exact token counts as the providers reported
   * them. A field a request did not report is NULL and stays out of the sum; `<field>Missing` counts those requests.
   * Shares are exact ratios within one provider (or model) and one token type; nothing is totalled across providers.
   */
  consumption(days: number, now = Date.now()) {
    const since = new Date(now - days * 86_400_000).toISOString();
    const u = `WITH u AS (
      SELECT p.id AS projectId, p.name AS project, r.provider AS provider, COALESCE(r.model_reported, r.model_requested) AS model,
        'discussion' AS source, json_extract(r.usage,'$.inputTokens') AS input, json_extract(r.usage,'$.cachedInputTokens') AS cached,
        json_extract(r.usage,'$.outputTokens') AS output, json_extract(r.usage,'$.reasoningTokens') AS reasoning,
        json_extract(r.usage,'$.costUsd') AS costUsd, r.created_at AS at
      FROM runs r JOIN discussions d ON d.id = r.discussion_id JOIN groups g ON g.id = d.group_id JOIN projects p ON p.id = g.project_id
      WHERE r.usage IS NOT NULL AND r.created_at >= ?
      UNION ALL
      SELECT w.project_id, p.name, w.provider, w.model, 'work', w.input, w.cached, w.output, w.reasoning, w.cost_usd, w.created_at
      FROM work_usage w JOIN projects p ON p.id = w.project_id WHERE w.created_at >= ?
    )`;
    const sums = `COUNT(*) AS runs, SUM(input) AS input, SUM(cached) AS cached, SUM(output) AS output, SUM(reasoning) AS reasoning, SUM(costUsd) AS costUsd,
      SUM(input IS NULL) AS inputMissing, SUM(cached IS NULL) AS cachedMissing, SUM(output IS NULL) AS outputMissing,
      SUM(reasoning IS NULL) AS reasoningMissing, SUM(costUsd IS NULL) AS costUsdMissing`;
    const q = (sql: string) => (this.db.prepare(`${u} ${sql}`).all(since, since) as SumsRow[]);
    const withSums = (rows: SumsRow[], keys: string[]): (Record<string, any> & Sums)[] => rows.map(r => ({ ...Object.fromEntries(keys.map(k => [k, r[k]])), ...sumsFromRow(r) }));
    const byProjectModel = q(`SELECT projectId, project, provider, model, source, ${sums} FROM u GROUP BY projectId, provider, model, source
      ORDER BY project, provider, model, source`).map(r => ({
      projectId: String(r.projectId), project: String(r.project), provider: String(r.provider), model: String(r.model), source: r.source as Source, sums: sumsFromRow(r),
    }));
    return {
      since,
      byProvider: withSums(q(`SELECT provider, ${sums} FROM u GROUP BY provider ORDER BY provider`), ['provider']),
      byModel: withSums(q(`SELECT provider, model, ${sums} FROM u GROUP BY provider, model ORDER BY provider, model`), ['provider', 'model']),
      byProject: withSums(q(`SELECT projectId, project, provider, ${sums} FROM u GROUP BY projectId, provider ORDER BY project, provider`), ['projectId', 'project', 'provider']),
      byDay: withSums(q(`SELECT substr(at, 1, 10) AS day, provider, ${sums} FROM u GROUP BY day, provider ORDER BY day`), ['day', 'provider']),
      byProjectModel: byProjectModel.map(r => ({ projectId: r.projectId, project: r.project, provider: r.provider, model: r.model, source: r.source, ...r.sums })),
      // Each project's icon and colour, so the usage table shows the owner's choice beside the name.
      projects: projectShares(byProjectModel).map(b => ({ ...b, projects: b.projects.map(p => ({ ...p, ...projectLook(this.db, p.projectId) })) })),
      recent: this.db.prepare(`SELECT * FROM (
          SELECT r.id, r.provider, COALESCE(r.model_reported, r.model_requested) AS model, r.effort, r.status, r.kind, r.automatic,
            r.created_at AS createdAt, r.ended_at AS endedAt, p.name AS project, pa.name AS participant, 'discussion' AS source,
            json_extract(r.usage,'$.inputTokens') AS input, json_extract(r.usage,'$.outputTokens') AS output,
            json_extract(r.usage,'$.cachedInputTokens') AS cached, json_extract(r.usage,'$.reasoningTokens') AS reasoning,
            json_extract(r.usage,'$.costUsd') AS costUsd
          FROM runs r JOIN discussions d ON d.id = r.discussion_id JOIN groups g ON g.id = d.group_id JOIN projects p ON p.id = g.project_id
          LEFT JOIN participants pa ON pa.id = r.participant_id
          WHERE r.usage IS NOT NULL
          UNION ALL
          SELECT 'wu_' || w.id, w.provider, w.model, NULL, 'done', 'work', 0, w.created_at, NULL, p.name, w.role, 'work',
            w.input, w.output, w.cached, w.reasoning, w.cost_usd
          FROM work_usage w JOIN projects p ON p.id = w.project_id
        ) ORDER BY createdAt DESC LIMIT 25`).all(),
    };
  }

  stop() { for (const t of Object.values(this.timers)) if (t) clearTimeout(t); }
}

/** A project's icon and colour as stored (the migration's defaults for rows without a choice). */
function projectLook(db: Db, projectId: string): { icon: ProjectIcon; color: ProjectColor } {
  const r = db.prepare('SELECT icon, color FROM projects WHERE id=?').get(projectId) as { icon: ProjectIcon; color: ProjectColor } | undefined;
  return { icon: r?.icon ?? DEFAULT_PROJECT_ICON, color: r?.color ?? DEFAULT_PROJECT_COLOR };
}
