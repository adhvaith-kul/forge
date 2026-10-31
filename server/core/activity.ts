// Live activity of a reply: the reasoning text and tool calls/results exactly as the provider streamed them.
// Display only — never part of any model's context. Persisted per run so the "Reasoning and activity" disclosure works
// after a reload; capped per run with an explicit `truncated` entry.
//
// Sources (one per kind, so nothing is counted twice):
//   reasoning     provider TurnEvent `reasoning` (GPT reasoning summaries, Claude thinking, OpenRouter reasoning text)
//   tool_call /   provider TurnEvents `tool_call` / `tool_result`: the adapters emit these for every tool they run or
//   tool_result   observe — the app's tools on every provider, and Claude Code's own read tools (Read, Grep, Glob).
//   notice        provider TurnEvent `notice` with code `reasoning_summary_unavailable` (shown on the reply).
import { json, nowIso, type Db } from '../db/index.ts';
import type { ToolCall, ToolResult } from '../providers/types.ts';

export type ActivityKind = 'reasoning' | 'tool_call' | 'tool_result' | 'notice' | 'truncated';
export interface ActivityEntry {
  seq: number; kind: ActivityKind; createdAt: string;
  /** reasoning, notice, tool_result: the text (tool results: the first RESULT_CHARS characters). */
  text?: string;
  /** tool_call / tool_result */
  callId?: string;
  name?: string;
  /** tool_call: the arguments as compact JSON (first ARGS_CHARS characters). */
  args?: string;
  /** tool_result: false when the tool reported an error. */
  ok?: boolean;
}

/** Live update sent to clients: a new entry, or (append) more text for the open reasoning entry. */
export interface ActivityUpdate extends Omit<ActivityEntry, 'createdAt'> { append?: boolean }

export const ARGS_CHARS = 500;
export const RESULT_CHARS = 300;
/** Per run: at most this many stored characters (all text fields) and entries; then one `truncated` entry. */
export const RUN_ACTIVITY_CHARS = 200_000;
export const RUN_ACTIVITY_ENTRIES = 2_000;

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
function compactJson(v: unknown): string {
  try { return JSON.stringify(v ?? {}) ?? ''; } catch { return String(v); }
}

export class RunActivity {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  list(runId: string, afterSeq = 0): ActivityEntry[] {
    return (this.db.prepare('SELECT seq, kind, payload, created_at FROM run_activity WHERE run_id = ? AND seq > ? ORDER BY seq')
      .all(runId, afterSeq) as { seq: number; kind: ActivityKind; payload: string; created_at: string }[])
      .map(r => ({ seq: r.seq, kind: r.kind, createdAt: r.created_at, ...json<Partial<ActivityEntry>>(r.payload, {}) }));
  }
  count(runId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM run_activity WHERE run_id = ? AND kind <> 'truncated'`).get(runId) as { n: number }).n;
  }
  /** Entry counts for many runs at once (message lists show "Reasoning and activity (n)"). */
  counts(runIds: string[]): Record<string, number> {
    if (!runIds.length) return {};
    const out: Record<string, number> = {};
    const rows = this.db.prepare(`SELECT run_id, COUNT(*) AS n FROM run_activity WHERE kind <> 'truncated' AND run_id IN (${runIds.map(() => '?').join(',')})
      GROUP BY run_id`).all(...runIds) as { run_id: string; n: number }[];
    for (const r of rows) out[r.run_id] = r.n;
    return out;
  }
  insert(runId: string, seq: number, kind: ActivityKind, payload: Omit<ActivityEntry, 'seq' | 'kind' | 'createdAt'>) {
    this.db.prepare('INSERT INTO run_activity (run_id, seq, kind, payload, created_at) VALUES (?,?,?,?,?)')
      .run(runId, seq, kind, JSON.stringify(payload), nowIso());
  }
  setText(runId: string, seq: number, text: string) {
    this.db.prepare(`UPDATE run_activity SET payload = json_set(payload, '$.text', ?) WHERE run_id = ? AND seq = ?`).run(text, runId, seq);
  }
}

/**
 * One reply's activity while it runs: stores entries (reasoning coalesced into one entry per uninterrupted stretch)
 * and hands each live update to `emit`. Reasoning text is written through at most every `flushMs` and on close.
 */
export class ActivityRecorder {
  private seq = 0;
  private chars = 0;
  private truncated = false;
  private open?: { seq: number; text: string; dirty: boolean; flushedAt: number };
  private readonly store: RunActivity;
  private readonly runId: string;
  private readonly emit: (u: ActivityUpdate) => void;
  private readonly flushMs: number;
  private readonly now: () => number;

  constructor(o: { store: RunActivity; runId: string; emit: (u: ActivityUpdate) => void; flushMs?: number; now?: () => number }) {
    this.store = o.store; this.runId = o.runId; this.emit = o.emit; this.flushMs = o.flushMs ?? 1500; this.now = o.now ?? Date.now;
  }

  reasoning(delta: string) {
    if (!delta || !this.room(delta.length)) return;
    if (!this.open) {
      this.open = { seq: ++this.seq, text: '', dirty: false, flushedAt: this.now() };
      this.store.insert(this.runId, this.open.seq, 'reasoning', { text: '' });
      this.emit({ seq: this.open.seq, kind: 'reasoning', text: '' });
    }
    this.open.text += delta;
    this.open.dirty = true;
    this.emit({ seq: this.open.seq, kind: 'reasoning', text: delta, append: true });
    if (this.now() - this.open.flushedAt >= this.flushMs) this.flush();
  }

  toolCall(call: ToolCall) {
    const args = cap(compactJson(call.arguments), ARGS_CHARS);
    this.add('tool_call', { callId: call.id, name: call.name, args }, call.name.length + args.length);
  }

  toolResult(result: ToolResult) {
    const text = cap(result.output ?? '', RESULT_CHARS);
    this.add('tool_result', { callId: result.callId, ok: !result.isError, text }, text.length);
  }

  notice(text: string) { this.add('notice', { text }, text.length); }

  /** Writes the open reasoning text; called on every kind change and when the reply ends. */
  close() { this.flush(); this.open = undefined; }

  private add(kind: ActivityKind, payload: Omit<ActivityEntry, 'seq' | 'kind' | 'createdAt'>, size: number) {
    this.close();
    if (!this.room(size)) return;
    const seq = ++this.seq;
    this.store.insert(this.runId, seq, kind, payload);
    this.emit({ seq, kind, ...payload });
  }

  private flush() {
    if (!this.open?.dirty) return;
    this.store.setText(this.runId, this.open.seq, this.open.text);
    this.open.dirty = false;
    this.open.flushedAt = this.now();
  }

  /** Accounts for `size` more characters; past the cap, records one `truncated` entry and drops the rest. */
  private room(size: number): boolean {
    if (this.truncated) return false;
    if (this.chars + size <= RUN_ACTIVITY_CHARS && this.seq < RUN_ACTIVITY_ENTRIES - 1) { this.chars += size; return true; }
    this.flush();
    this.open = undefined;
    this.truncated = true;
    const seq = ++this.seq;
    const text = 'Activity for this reply was cut off here; the rest was shown live but not kept.';
    this.store.insert(this.runId, seq, 'truncated', { text });
    this.emit({ seq, kind: 'truncated', text });
    return false;
  }
}
