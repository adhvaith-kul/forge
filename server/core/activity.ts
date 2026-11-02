// Live activity of a reply: the reasoning text and tool calls/results exactly as the provider streamed them.
// Display only — never part of any model's context. Persisted per run so the "Reasoning and activity" disclosure works
// after a reload; capped per run with an explicit `truncated` entry.
//
// Sources (one per kind, so nothing is counted twice):
//   reasoning     provider TurnEvent `reasoning` (GPT reasoning summaries, Claude thinking, OpenRouter reasoning text)
//   tool_call /   provider TurnEvents `tool_call` / `tool_result`: the adapters emit these for every tool they run or
//   tool_result   observe — the app's tools on every provider, and Claude Code's own read tools (Read, Grep, Glob).
//                 Each carries its label (toolLabel.ts: verb + object + link, from the tool's describe() at record time)
//                 and the call keeps its full arguments, each string field cut at ARG_FIELD_CHARS with its length noted.
//                 Rows written before labels existed have only `args` (compact JSON, first 500 characters) and are
//                 shown raw.
//   notice        provider TurnEvent `notice` with code `reasoning_summary_unavailable` (shown on the reply).
//   narration     reply text the model wrote before a tool call (replyText.ts): one entry per segment, closed by the
//                 provider's `tool_call` event. The message body keeps only the text after the last call.
import { json, nowIso, type Db } from '../db/index.ts';
import type { ToolCall, ToolResult } from '../providers/types.ts';
import type { ToolLabel, ToolOutcome } from './toolLabel.ts';

export type ActivityKind = 'reasoning' | 'narration' | 'tool_call' | 'tool_result' | 'notice' | 'truncated';
export interface ActivityEntry {
  seq: number; kind: ActivityKind; createdAt: string;
  /** reasoning, narration, notice, tool_result: the text (tool results: the first RESULT_CHARS characters). */
  text?: string;
  /** tool_call / tool_result */
  callId?: string;
  name?: string;
  /** tool_call / tool_result: how the call reads (tool_result: re-described with its outcome, e.g. the version written). */
  label?: ToolLabel;
  /** tool_call: the arguments, every string value cut at ARG_FIELD_CHARS characters. */
  input?: unknown;
  /** tool_call: the argument fields that were cut, by path ("html", "acceptance.2") → their full length. */
  cut?: Record<string, number>;
  /** tool_result: the full length of the result text when it was cut at RESULT_CHARS. */
  textLength?: number;
  /** Rows recorded before labels (read only): the arguments as compact JSON, first 500 characters. */
  args?: string;
  /** tool_result: false when the tool reported an error. */
  ok?: boolean;
}

/** What a reply's activity did (RunActivity.summaries): [verb, calls] in first-use order, failed calls, reasoning passages. */
export interface ActivitySummary { tools: [verb: string, n: number][]; failed: number; reasoning: number }

/** Live update sent to clients: a new entry (with its time), or (append) more text for the open reasoning entry. */
export interface ActivityUpdate extends Omit<ActivityEntry, 'createdAt'> { createdAt?: string; append?: boolean }

/** Each string value of a call's arguments is stored up to this many characters (Details shows the cut and the full length). */
export const ARG_FIELD_CHARS = 2_000;
/** A tool result's text is stored up to this many characters (Details shows the cut and the full length). */
export const RESULT_CHARS = 2_000;
/** Per run: at most this many stored characters (all text fields) and entries; then one `truncated` entry. */
export const RUN_ACTIVITY_CHARS = 200_000;
export const RUN_ACTIVITY_ENTRIES = 2_000;

/** Arguments as stored: string values cut at ARG_FIELD_CHARS (each cut recorded in `cut` by path); nesting kept to 8 levels. */
export function capArgs(v: unknown, cut: Record<string, number>, path = '', depth = 0): unknown {
  if (typeof v === 'string') {
    if (v.length <= ARG_FIELD_CHARS) return v;
    cut[path || '(arguments)'] = v.length;
    return v.slice(0, ARG_FIELD_CHARS);
  }
  if (v === null || typeof v !== 'object') return v;
  if (depth >= 8) { cut[path || '(arguments)'] = -1; return '(nested too deeply to store)'; }
  if (Array.isArray(v)) return v.map((x, i) => capArgs(x, cut, path ? `${path}.${i}` : String(i), depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, capArgs(x, cut, path ? `${path}.${k}` : k, depth + 1)]));
}
/** A call's arguments as an object (providers send an object, or a JSON string; anything unparsable is kept as text). */
function argsOf(call: ToolCall): unknown {
  if (typeof call.arguments !== 'string') return call.arguments ?? {};
  try { return JSON.parse(call.arguments || '{}'); } catch { return call.arguments; }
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
  /**
   * Per run, what its activity did, counted by explicit fields only (the stored tool_call label's verb; nothing parsed):
   * the tool calls per verb in the order each verb was first used (a row without a label counts as 'use'), the calls
   * whose result reported an error, and the reasoning passages. The reply's one-line summary ("Ran 2 commands, read
   * 3 items") is built from this in the web app (web/src/activitySummary.ts).
   */
  summaries(runIds: string[]): Record<string, ActivitySummary> {
    if (!runIds.length) return {};
    const ids = runIds.map(() => '?').join(',');
    const out: Record<string, ActivitySummary> = {};
    const of = (id: string) => (out[id] ??= { tools: [], failed: 0, reasoning: 0 });
    const tools = this.db.prepare(`SELECT run_id, COALESCE(json_extract(payload, '$.label.verb'), 'use') AS verb, COUNT(*) AS n, MIN(seq) AS first
      FROM run_activity WHERE kind = 'tool_call' AND run_id IN (${ids}) GROUP BY run_id, verb ORDER BY run_id, first`).all(...runIds) as { run_id: string; verb: string; n: number }[];
    for (const r of tools) of(r.run_id).tools.push([r.verb, r.n]);
    const rest = this.db.prepare(`SELECT run_id, SUM(kind = 'reasoning') AS reasoning,
      SUM(kind = 'tool_result' AND json_extract(payload, '$.ok') = 0) AS failed
      FROM run_activity WHERE kind IN ('reasoning', 'tool_result') AND run_id IN (${ids}) GROUP BY run_id`).all(...runIds) as { run_id: string; reasoning: number; failed: number }[];
    for (const r of rest) { if (!r.reasoning && !r.failed) continue; const s = of(r.run_id); s.reasoning = r.reasoning; s.failed = r.failed; }
    return out;
  }
  /** Stores one entry; returns its time. */
  insert(runId: string, seq: number, kind: ActivityKind, payload: Omit<ActivityEntry, 'seq' | 'kind' | 'createdAt'>): string {
    const at = nowIso();
    this.db.prepare('INSERT INTO run_activity (run_id, seq, kind, payload, created_at) VALUES (?,?,?,?,?)')
      .run(runId, seq, kind, JSON.stringify(payload), at);
    return at;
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
  private readonly describe?: (call: ToolCall, outcome?: ToolOutcome) => ToolLabel;
  /** The calls of this reply by id, so a result is described with its call's arguments. */
  private readonly calls = new Map<string, ToolCall>();

  constructor(o: { store: RunActivity; runId: string; emit: (u: ActivityUpdate) => void; flushMs?: number; now?: () => number;
    describe?: (call: ToolCall, outcome?: ToolOutcome) => ToolLabel }) {
    this.store = o.store; this.runId = o.runId; this.emit = o.emit; this.flushMs = o.flushMs ?? 1500; this.now = o.now ?? Date.now;
    this.describe = o.describe;
  }

  reasoning(delta: string) {
    if (!delta || !this.room(delta.length)) return;
    if (!this.open) {
      this.open = { seq: ++this.seq, text: '', dirty: false, flushedAt: this.now() };
      const createdAt = this.store.insert(this.runId, this.open.seq, 'reasoning', { text: '' });
      this.emit({ seq: this.open.seq, kind: 'reasoning', text: '', createdAt });
    }
    this.open.text += delta;
    this.open.dirty = true;
    this.emit({ seq: this.open.seq, kind: 'reasoning', text: delta, append: true });
    if (this.now() - this.open.flushedAt >= this.flushMs) this.flush();
  }

  toolCall(call: ToolCall) {
    this.calls.set(call.id, call);
    const cut: Record<string, number> = {};
    const input = capArgs(argsOf(call), cut);
    const label = this.describe?.(call);
    const size = call.name.length + JSON.stringify(input ?? null).length + (label ? JSON.stringify(label).length : 0);
    this.add('tool_call', { callId: call.id, name: call.name, ...(label ? { label } : {}), input, ...(Object.keys(cut).length ? { cut } : {}) }, size);
  }

  toolResult(result: ToolResult) {
    const full = result.output ?? '';
    const text = full.slice(0, RESULT_CHARS);
    const call = this.calls.get(result.callId);
    const label = call && this.describe?.(call, { ok: !result.isError });
    this.add('tool_result', { callId: result.callId, ok: !result.isError, text, ...(full.length > RESULT_CHARS ? { textLength: full.length } : {}),
      ...(label ? { label } : {}) }, text.length + (label ? JSON.stringify(label).length : 0));
  }

  notice(text: string) { this.add('notice', { text }, text.length); }

  /** Text the reply wrote before a tool call (progress narration); not part of the message body. */
  narration(text: string) { this.add('narration', { text }, text.length); }

  /** Writes the open reasoning text; called on every kind change and when the reply ends. */
  close() { this.flush(); this.open = undefined; }

  private add(kind: ActivityKind, payload: Omit<ActivityEntry, 'seq' | 'kind' | 'createdAt'>, size: number) {
    this.close();
    if (!this.room(size)) return;
    const seq = ++this.seq;
    const createdAt = this.store.insert(this.runId, seq, kind, payload);
    this.emit({ seq, kind, ...payload, createdAt });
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
    const createdAt = this.store.insert(this.runId, seq, 'truncated', { text });
    this.emit({ seq, kind: 'truncated', text, createdAt });
    return false;
  }
}
