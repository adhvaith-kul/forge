// Persists agent events (append-only) and the org-chart nodes derived from them by the reducer.
// agent_events is the source of truth; agent_nodes is a projection that `rebuild` can recreate.
import { json, nowIso, tx, type Db } from '../db/index.ts';
import { apply, emptyState, replay, type ReducerState } from './reducer.ts';
import { TERMINAL_STATES, type AgentNode, type RootSpec, type StoredEvent } from './types.ts';

type Row = Record<string, any>;

const mapNode = (r: Row): AgentNode => ({
  id: r.id, projectId: r.project_id, rootId: r.root_id, parentId: r.parent_id, externalKey: r.external_key, kind: r.kind, harness: r.harness,
  location: r.location, role: r.role, name: r.name, sessionId: r.session_id, spawnDepth: r.spawn_depth, modelRequested: r.model_requested,
  modelObserved: r.model_observed, effortRequested: r.effort_requested, effortObserved: r.effort_observed, taskLabel: r.task_label,
  modelSummary: r.model_summary, lastToolName: r.last_tool_name, state: r.state, waitingFor: r.waiting_for, startedAt: r.started_at,
  endedAt: r.ended_at, durationMs: r.duration_ms,
  tokens: { input: r.tokens_input, output: r.tokens_output, cacheRead: r.tokens_cache_read, cacheWrite: r.tokens_cache_write, total: r.tokens_total },
  toolUses: r.tool_uses, ticketId: r.ticket_id, ...nodeExtras(json(r.meta, {})), worktreePath: r.worktree_path, branch: r.branch, cwd: r.cwd, error: r.error,
  cliVersion: r.cli_version, stateEventSeq: r.state_event_seq, meta: stripExtras(json(r.meta, {})), createdAt: r.created_at, updatedAt: r.updated_at,
});
// Node fields without their own column travel in `meta` (no migration): attempt/output numbers, blocked, dismissedAt.
const EXTRAS = ['ticketAttempt', 'ticketOutput', 'blocked', 'dismissedAt', 'stoppedBy'] as const;
const nodeExtras = (m: Record<string, any>) => ({ ticketAttempt: m.ticketAttempt ?? null, ticketOutput: m.ticketOutput ?? null, blocked: m.blocked ?? null, dismissedAt: m.dismissedAt ?? null, stoppedBy: m.stoppedBy ?? null });
const stripExtras = (m: Record<string, any>) => { const o = { ...m }; for (const k of EXTRAS) delete o[k]; return o; };
const metaWithExtras = (n: AgentNode) => JSON.stringify({ ...n.meta, ticketAttempt: n.ticketAttempt, ticketOutput: n.ticketOutput, blocked: n.blocked, dismissedAt: n.dismissedAt, stoppedBy: n.stoppedBy });

const mapEvent = (r: Row): StoredEvent => ({
  seq: r.seq, rootId: r.root_id, projectId: r.project_id, type: r.type, subtype: r.subtype, payload: json(r.payload, {}), receivedAt: r.received_at,
});

const NODE_COLS = ['id', 'project_id', 'root_id', 'parent_id', 'external_key', 'kind', 'harness', 'location', 'role', 'name', 'session_id',
  'spawn_depth', 'model_requested', 'model_observed', 'effort_requested', 'effort_observed', 'task_label', 'model_summary', 'last_tool_name',
  'state', 'waiting_for', 'started_at', 'ended_at', 'duration_ms', 'tokens_input', 'tokens_output', 'tokens_cache_read', 'tokens_cache_write',
  'tokens_total', 'tool_uses', 'ticket_id', 'worktree_path', 'branch', 'cwd', 'error', 'cli_version', 'state_event_seq', 'meta', 'created_at', 'updated_at'];
const nodeValues = (n: AgentNode) => [n.id, n.projectId, n.rootId, n.parentId, n.externalKey, n.kind, n.harness, n.location, n.role, n.name,
  n.sessionId, n.spawnDepth, n.modelRequested, n.modelObserved, n.effortRequested, n.effortObserved, n.taskLabel, n.modelSummary, n.lastToolName,
  n.state, n.waitingFor, n.startedAt, n.endedAt, n.durationMs, n.tokens.input, n.tokens.output, n.tokens.cacheRead, n.tokens.cacheWrite,
  n.tokens.total, n.toolUses, n.ticketId, n.worktreePath, n.branch, n.cwd, n.error, n.cliVersion, n.stateEventSeq, metaWithExtras(n),
  n.createdAt, n.updatedAt];
const UPSERT = `INSERT INTO agent_nodes (${NODE_COLS.join(',')}) VALUES (${NODE_COLS.map(() => '?').join(',')})
  ON CONFLICT(id) DO UPDATE SET ${NODE_COLS.filter(c => c !== 'id').map(c => `${c}=excluded.${c}`).join(',')}`;

/** Max bytes of one stored event payload; larger payloads keep their envelope fields only. */
const MAX_PAYLOAD = 256 * 1024;

export class AgentStore {
  readonly db: Db;
  private live = new Map<string, ReducerState>();
  onNodes: (projectId: string, nodes: AgentNode[]) => void = () => {};
  /** Every stored event, after it is committed (listeners: the CTO's turn tracking). */
  readonly eventListeners: ((ev: StoredEvent) => void)[] = [];
  constructor(db: Db) { this.db = db; }

  // -------------------------------------------------------------------------------------- reads

  node(id: string): AgentNode | undefined { const r = this.db.prepare('SELECT * FROM agent_nodes WHERE id=?').get(id); return r ? mapNode(r) : undefined; }
  nodes(projectId: string): AgentNode[] {
    return this.db.prepare('SELECT * FROM agent_nodes WHERE project_id=? ORDER BY created_at, id').all(projectId).map(mapNode);
  }
  roots(projectId: string): AgentNode[] {
    return this.db.prepare("SELECT * FROM agent_nodes WHERE project_id=? AND external_key='root' ORDER BY created_at").all(projectId).map(mapNode);
  }
  /** Who asked a root's process to stop: its latest `stop_requested` event (for nodes recorded before `stoppedBy`). */
  stopRequestedBy(rootId: string): 'owner' | 'cto' | 'app' | null {
    const r = this.db.prepare(`SELECT payload FROM agent_events WHERE root_id=? AND type='al' AND subtype='stop_requested' ORDER BY seq DESC LIMIT 1`).get(rootId) as Row | undefined;
    if (!r) return null;
    const by = json<Record<string, unknown>>(r.payload, {}).by;
    return by === 'owner' || by === 'cto' || by === 'app' ? by : 'app';
  }
  events(rootId: string, afterSeq = 0, limit = 500): StoredEvent[] {
    return this.db.prepare('SELECT * FROM agent_events WHERE root_id=? AND seq>? ORDER BY seq LIMIT ?').all(rootId, afterSeq, Math.min(limit, 2000)).map(mapEvent);
  }

  // -------------------------------------------------------------------------------------- writes

  /** Records the root's spawn event (the first event of every root). */
  begin(spec: RootSpec): AgentNode {
    this.live.set(spec.id, emptyState());
    this.ingest(spec.id, spec.projectId, 'al', 'spawn', { ...spec });
    return this.node(spec.id)!;
  }

  /** Claude Code stream message: stored with its own type/subtype. */
  ingestClaude(rootId: string, projectId: string, m: Record<string, unknown>) {
    return this.ingest(rootId, projectId, typeof m.type === 'string' ? m.type : 'unknown', typeof m.subtype === 'string' ? m.subtype : null, m);
  }

  /** Appends one event and folds it into the root's nodes, in one transaction. */
  ingest(rootId: string, projectId: string, type: string, subtype: string | null, payload: Record<string, unknown>): AgentNode[] {
    let body = JSON.stringify(payload);
    if (body.length > MAX_PAYLOAD) body = JSON.stringify({ type, subtype, truncated: true, bytes: body.length });
    const at = nowIso();
    let stored!: StoredEvent;
    const changed = tx(this.db, () => {
      const r = this.db.prepare('INSERT INTO agent_events (root_id, project_id, type, subtype, payload, received_at) VALUES (?,?,?,?,?,?)')
        .run(rootId, projectId, type, subtype, body, at);
      const ev: StoredEvent = { seq: Number(r.lastInsertRowid), rootId, projectId, type, subtype, payload: JSON.parse(body), receivedAt: at };
      stored = ev;
      const st = this.state(rootId);
      const keys = apply(st, ev);
      const out = keys.map(k => st.nodes.get(k)!).filter(Boolean);
      for (const n of out) this.db.prepare(UPSERT).run(...(nodeValues(n) as any[]));
      return out;
    });
    if (changed.length) this.onNodes(projectId, changed.map(n => structuredClone(n)));
    for (const l of this.eventListeners) l(stored);
    return changed;
  }

  /** Recreates a root's nodes from its events (also used to load a root's reducer state on demand). */
  rebuild(rootId: string): AgentNode[] {
    const events = this.db.prepare('SELECT * FROM agent_events WHERE root_id=? ORDER BY seq').all(rootId).map(mapEvent);
    const st = replay(events);
    tx(this.db, () => {
      this.db.prepare('DELETE FROM agent_nodes WHERE root_id=?').run(rootId);
      for (const n of st.nodes.values()) this.db.prepare(UPSERT).run(...(nodeValues(n) as any[]));
    });
    this.live.set(rootId, st);
    return [...st.nodes.values()];
  }

  /** After an app restart no root process survives: record that for every root still marked active. */
  markInterruptedOnStartup(): number {
    const placeholders = TERMINAL_STATES.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT id, project_id FROM agent_nodes WHERE external_key='root' AND state NOT IN (${placeholders})`)
      .all(...TERMINAL_STATES) as Row[];
    for (const r of rows) this.ingest(r.id, r.project_id, 'al', 'interrupted', { reason: 'app restarted' });
    return rows.length;
  }

  forget(rootId: string) { this.live.delete(rootId); }

  lastSeq(): number { return (this.db.prepare('SELECT COALESCE(MAX(seq),0) s FROM agent_events').get() as Row).s; }

  private state(rootId: string): ReducerState {
    let st = this.live.get(rootId);
    if (!st) {
      // Not in memory (e.g. after a restart): rebuild from every event stored so far, except the one being added.
      const events = this.db.prepare('SELECT * FROM agent_events WHERE root_id=? ORDER BY seq').all(rootId).map(mapEvent);
      st = replay(events.slice(0, -1));
      this.live.set(rootId, st);
    }
    return st;
  }
}
