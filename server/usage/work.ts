// Work usage: the token counts providers report for orchestrator agents (CTO, workers, reviewers), stored one row per
// report so Work can be counted per project, provider, model and day next to discussion runs. Only explicit reported
// fields are read; a field the provider did not report is stored as NULL ("not reported"), never 0 and never estimated.
//
// Sources (docs/ORCHESTRATOR.md §5, §8):
//   Claude Code  `result` event: `modelUsage` (per model: inputTokens, cacheReadInputTokens, cacheCreationInputTokens,
//                outputTokens, thinkingTokens) is CUMULATIVE for the session (observed live in O6: it grows turn by turn
//                and carries a resumed session's earlier turns), so each row holds the increase over what is already
//                recorded for that session and model (exact subtraction of two reported totals, like Codex). The session
//                is keyed in thread_id as `claude:<session_id>`. Without `modelUsage` or a session id, the turn's
//                `usage` (per turn: input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
//                output_tokens_details.thinking_tokens) under the model from the root's latest `system/init`.
//   Codex        `thread/tokenUsage/updated`: `tokenUsage.total` is cumulative per thread, so each row holds the increase
//                over what is already recorded for that thread (exact subtraction of two reported totals).
//   OpenRouter   reviewer turns: the adapter's `usage` event (incl. `usage.cost`) and the reported model.
import { json, nowIso, type Db } from '../db/index.ts';
import type { StoredEvent } from '../orchestrator/types.ts';
import type { UsageMeasured } from '../providers/types.ts';

type J = Record<string, any>;
type Row = Record<string, any>;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Shown when no report named the model. */
export const MODEL_NOT_REPORTED = '(model not reported)';
const PROVIDER_OF: Record<string, string> = { claude_code: 'claude-cli', codex: 'chatgpt' };

export interface WorkUsageInsert {
  projectId: string; rootId?: string | null; reviewId?: string | null; eventSeq?: number | null; threadId?: string | null;
  provider: string; model: string; role?: string | null;
  input: number | null; cached: number | null; output: number | null; reasoning: number | null; costUsd?: number | null;
  note?: string | null; createdAt: string;
}

/** Sum of reported parts; null only when none of them was reported. */
const sumReported = (...xs: (number | null)[]) => (xs.some(x => x !== null) ? xs.reduce<number>((a, x) => a + (x ?? 0), 0) : null);

export class WorkUsage {
  private readonly db: Db;
  /** Called after rows were written (the dashboard refreshes its consumption). */
  onRecorded: (provider: string) => void = () => {};
  constructor(db: Db) { this.db = db; }

  /** Processes every stored agent event not yet seen (after a restart, or for events recorded before this table existed). */
  catchUp(): number {
    const from = this.cursor();
    const rows = this.db.prepare(`SELECT * FROM agent_events WHERE seq > ? AND (type = 'result' OR (type = 'codex' AND subtype = 'thread/tokenUsage/updated'))
      ORDER BY seq`).all(from) as Row[];
    let n = 0;
    for (const r of rows) n += this.write(this.fromEvent({ seq: r.seq, rootId: r.root_id, projectId: r.project_id, type: r.type, subtype: r.subtype,
      payload: json(r.payload, {}), receivedAt: r.received_at }));
    const max = (this.db.prepare('SELECT MAX(seq) AS m FROM agent_events').get() as Row).m;
    if (max != null) this.advance(max);
    return n;
  }

  /** Records the usage one agent event reports (if any). Each event is processed once (cursor by event seq). */
  record(ev: StoredEvent) {
    if (ev.seq <= this.cursor()) return;
    const rows = this.fromEvent(ev);
    this.write(rows);
    this.advance(ev.seq);
    for (const p of new Set(rows.map(r => r.provider))) this.onRecorded(p);
  }

  /** A provider reviewer's turn (OpenRouter or Gemini, no agent process): the adapter's reported usage and model. */
  recordReview(o: { projectId: string; reviewId: string; provider?: 'openrouter' | 'gemini'; model: string; usage: UsageMeasured; at?: string }) {
    const u = o.usage;
    const provider = o.provider ?? 'openrouter';
    this.write([{ projectId: o.projectId, reviewId: o.reviewId, provider, model: o.model, role: 'reviewer',
      input: num(u.inputTokens), cached: num(u.cachedInputTokens), output: num(u.outputTokens), reasoning: num(u.reasoningTokens),
      costUsd: num(u.costUsd), createdAt: o.at ?? nowIso() }]);
    this.onRecorded(provider);
  }

  private cursor(): number { return (this.db.prepare('SELECT seq FROM work_usage_cursor WHERE id = 1').get() as Row | undefined)?.seq ?? 0; }
  private advance(seq: number) { this.db.prepare('UPDATE work_usage_cursor SET seq = MAX(seq, ?) WHERE id = 1').run(seq); }

  private write(rows: WorkUsageInsert[]): number {
    const st = this.db.prepare(`INSERT INTO work_usage (project_id, root_id, review_id, event_seq, thread_id, provider, model, role, input, cached, output,
      reasoning, cost_usd, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) st.run(r.projectId, r.rootId ?? null, r.reviewId ?? null, r.eventSeq ?? null, r.threadId ?? null, r.provider, r.model,
      r.role ?? null, r.input, r.cached, r.output, r.reasoning, r.costUsd ?? null, r.note ?? null, r.createdAt);
    return rows.length;
  }

  private root(rootId: string): { kind: string; harness: string } | undefined {
    return this.db.prepare(`SELECT kind, harness FROM agent_nodes WHERE id = ?`).get(rootId) as { kind: string; harness: string } | undefined;
  }

  /** The rows one event reports. Pure apart from reading earlier events/rows of the same root. */
  fromEvent(ev: StoredEvent): WorkUsageInsert[] {
    const p = ev.payload as J;
    if (p.truncated === true) return [];
    if (ev.type === 'result') return this.claudeResult(ev, p);
    if (ev.type === 'codex' && ev.subtype === 'thread/tokenUsage/updated') return this.codexTotals(ev, p);
    return [];
  }

  private claudeResult(ev: StoredEvent, p: J): WorkUsageInsert[] {
    const root = this.root(ev.rootId);
    if (!root || root.harness !== 'claude_code') return [];
    const base = { projectId: ev.projectId, rootId: ev.rootId, eventSeq: ev.seq, provider: PROVIDER_OF.claude_code, role: root.kind, createdAt: ev.receivedAt };
    const mu = p.modelUsage && typeof p.modelUsage === 'object' ? Object.entries(p.modelUsage as J) : [];
    const session = str(p.session_id);
    if (mu.length && session) {
      const threadId = `claude:${session}`;
      const rows: WorkUsageInsert[] = [];
      for (const [model, raw] of mu) {
        const u = (raw ?? {}) as J;
        const cr = num(u.cacheReadInputTokens), cc = num(u.cacheCreationInputTokens);
        const total = { input: sumReported(num(u.inputTokens), cr, cc), cached: cr, output: num(u.outputTokens), reasoning: num(u.thinkingTokens) };
        const seen = this.db.prepare(`SELECT SUM(input) AS input, SUM(cached) AS cached, SUM(output) AS output, SUM(reasoning) AS reasoning
          FROM work_usage WHERE provider = ? AND thread_id = ? AND model = ?`).get(base.provider, threadId, model) as Row;
        const notes: string[] = [];
        const delta = (k: keyof typeof total): number | null => {
          const t = total[k];
          if (t === null) return null;
          const d = t - (num(seen[k]) ?? 0);
          // Cumulative totals; a smaller total than already recorded is not split or guessed at — recorded as not reported.
          if (d < 0) { notes.push(`${k} total decreased from ${seen[k]} to ${t}`); return null; }
          return d;
        };
        const row: WorkUsageInsert = { ...base, threadId, model, input: delta('input'), cached: delta('cached'), output: delta('output'), reasoning: delta('reasoning'),
          note: notes.length ? notes.join('; ') : null };
        if (row.input || row.cached || row.output || row.reasoning || row.note) rows.push(row);
      }
      return rows;
    }
    const u = p.usage && typeof p.usage === 'object' ? p.usage as J : null;
    if (!u) return [];
    const cr = num(u.cache_read_input_tokens), cc = num(u.cache_creation_input_tokens);
    const row = { ...base, model: this.claudeModel(ev) ?? MODEL_NOT_REPORTED, input: sumReported(num(u.input_tokens), cr, cc), cached: cr, output: num(u.output_tokens),
      reasoning: num(u.output_tokens_details?.thinking_tokens) };
    return row.input === null && row.cached === null && row.output === null && row.reasoning === null ? [] : [row];
  }

  /** The model the root's latest `system/init` (before this event) reported. */
  private claudeModel(ev: StoredEvent): string | null {
    const r = this.db.prepare(`SELECT payload FROM agent_events WHERE root_id = ? AND seq < ? AND type = 'system' AND subtype = 'init'
      ORDER BY seq DESC LIMIT 1`).get(ev.rootId, ev.seq) as Row | undefined;
    return r ? str(json<J>(r.payload, {}).model) : null;
  }

  private codexTotals(ev: StoredEvent, p: J): WorkUsageInsert[] {
    const root = this.root(ev.rootId);
    const threadId = str(p.threadId);
    const total = (p.tokenUsage?.total ?? null) as J | null;
    if (!root || root.harness !== 'codex' || !threadId || !total) return [];
    const seen = this.db.prepare(`SELECT SUM(input) AS input, SUM(cached) AS cached, SUM(output) AS output, SUM(reasoning) AS reasoning
      FROM work_usage WHERE root_id = ? AND thread_id = ?`).get(ev.rootId, threadId) as Row;
    const notes: string[] = [];
    const delta = (field: string, key: string): number | null => {
      const t = num(total[key]);
      if (t === null) return null;
      const d = t - (num(seen[field]) ?? 0);
      // Totals are cumulative; a smaller total than already recorded is not split or guessed at — recorded as not reported.
      if (d < 0) { notes.push(`${key} total decreased from ${seen[field]} to ${t}`); return null; }
      return d;
    };
    const row: WorkUsageInsert = {
      projectId: ev.projectId, rootId: ev.rootId, eventSeq: ev.seq, threadId, provider: PROVIDER_OF.codex, role: root.kind,
      model: this.codexModel(ev, threadId) ?? MODEL_NOT_REPORTED,
      input: delta('input', 'inputTokens'), cached: delta('cached', 'cachedInputTokens'), output: delta('output', 'outputTokens'),
      reasoning: delta('reasoning', 'reasoningOutputTokens'), createdAt: ev.receivedAt,
    };
    row.note = notes.length ? notes.join('; ') : null;
    return [row];
  }

  /** The model the thread's own `thread/started` reported, else the app's record of the thread/start response. */
  private codexModel(ev: StoredEvent, threadId: string): string | null {
    const started = this.db.prepare(`SELECT payload FROM agent_events WHERE root_id = ? AND seq < ? AND type = 'codex' AND subtype = 'thread/started'
      AND json_extract(payload, '$.thread.id') = ? ORDER BY seq DESC LIMIT 1`).get(ev.rootId, ev.seq, threadId) as Row | undefined;
    const m = started ? str(json<J>(started.payload, {}).thread?.model) : null;
    if (m) return m;
    const session = this.db.prepare(`SELECT payload FROM agent_events WHERE root_id = ? AND seq < ? AND type = 'al' AND subtype = 'session'
      AND json_extract(payload, '$.sessionId') = ? ORDER BY seq DESC LIMIT 1`).get(ev.rootId, ev.seq, threadId) as Row | undefined;
    return session ? str(json<J>(session.payload, {}).model) : null;
  }
}
