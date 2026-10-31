// Folds one root's stored events into org-chart nodes. Deterministic and IO-free, so a root's nodes can be
// rebuilt at any time by replaying its events. Only explicit event fields are read; when a field is absent
// the node keeps its previous value (nothing is inferred from timing, absence or text).
import { TERMINAL_STATES, zeroTokens, type AgentNode, type NodeState, type RootSpec, type StoredEvent } from './types.ts';

type J = Record<string, any>;

export interface ReducerState {
  nodes: Map<string, AgentNode>;          // by externalKey
  toolUseToKey: Map<string, string>;      // Claude: Agent tool_use_id → task key
  pendingEffort: Map<string, { level?: string; transcriptPath?: string }>; // SubagentStart hook seen before task_started
  threadToKey: Map<string, string>;       // Codex: thread id → key ('root' for the main thread)
}

export const emptyState = (): ReducerState => ({ nodes: new Map(), toolUseToKey: new Map(), pendingEffort: new Map(), threadToKey: new Map() });

const nodeId = (rootId: string, key: string) => (key === 'root' ? rootId : `${rootId}~${key}`);
const isTerminal = (s: NodeState) => TERMINAL_STATES.includes(s);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (v: unknown): string | null => {
  if (typeof v === 'string' && v) return v;
  const n = num(v); return n === null ? null : new Date(n < 1e12 ? n * 1000 : n).toISOString();
};

function newNode(spec: RootSpec, at: string): AgentNode {
  return {
    id: spec.id, projectId: spec.projectId, rootId: spec.id, parentId: null, externalKey: 'root', kind: spec.kind, harness: spec.harness,
    location: 'local', role: spec.role ?? null, name: spec.name, sessionId: spec.sessionId ?? null, spawnDepth: 0,
    modelRequested: spec.modelRequested ?? null, modelObserved: null, effortRequested: spec.effortRequested ?? null, effortObserved: null,
    taskLabel: spec.taskLabel, modelSummary: null, lastToolName: null, state: 'starting', waitingFor: null, startedAt: at, endedAt: null,
    durationMs: null, tokens: zeroTokens(), toolUses: 0, ticketId: spec.ticketId ?? null, ticketAttempt: spec.ticketAttempt ?? null,
    ticketOutput: spec.ticketOutput ?? null, blocked: null, dismissedAt: null, stoppedBy: null, worktreePath: spec.worktreePath ?? null,
    branch: spec.branch ?? null, cwd: spec.cwd, error: null, cliVersion: null, stateEventSeq: null, meta: {}, createdAt: at, updatedAt: at,
  };
}

function child(root: AgentNode, key: string, parent: AgentNode, at: string, patch: Partial<AgentNode>): AgentNode {
  return {
    ...newNode({ id: root.rootId, projectId: root.projectId, kind: 'worker', harness: root.harness, name: 'subagent', taskLabel: '', cwd: root.cwd ?? '' }, at),
    id: nodeId(root.rootId, key), rootId: root.rootId, parentId: parent.id, externalKey: key, kind: 'subagent',
    location: root.location, ticketId: root.ticketId, ticketAttempt: root.ticketAttempt, ticketOutput: root.ticketOutput, worktreePath: root.worktreePath, branch: root.branch, spawnDepth: parent.spawnDepth + 1,
    state: 'running', ...patch,
  };
}

/** Applies one event. Returns the external keys of the nodes it changed. */
export function apply(st: ReducerState, ev: StoredEvent): string[] {
  const at = ev.receivedAt;
  const changed = new Set<string>();
  const root = st.nodes.get('root');
  const touch = (n: AgentNode) => { n.updatedAt = at; changed.add(n.externalKey); };
  const setState = (n: AgentNode, s: NodeState, waitingFor: string | null = null) => {
    if (isTerminal(n.state) && n.state !== s && n.externalKey === 'root') return; // a finished root stays finished
    n.state = s; n.waitingFor = waitingFor; n.stateEventSeq = ev.seq;
    if (isTerminal(s) && !n.endedAt) n.endedAt = at;
    touch(n);
  };

  if (ev.type === 'al') {
    const p = ev.payload as J;
    if (ev.subtype === 'spawn') {
      const n = newNode(p as unknown as RootSpec, at);
      st.nodes.set('root', n); changed.add('root');
      if (n.harness === 'codex' && n.sessionId) st.threadToKey.set(n.sessionId, 'root');
      return [...changed];
    }
    if (!root) return [];
    if (ev.subtype === 'stop_requested') {
      const by = p.by === 'owner' || p.by === 'cto' || p.by === 'app' ? p.by : 'app';
      root.meta = { ...root.meta, stopRequested: true }; root.stoppedBy = by; touch(root);
    }
    else if (ev.subtype === 'dismissed') { root.dismissedAt = at; touch(root); }
    else if (ev.subtype === 'sandbox' && p.ok === false) { root.blocked = { reason: 'sandbox_unavailable', detail: String(p.reason ?? 'The OS sandbox is not running.') }; touch(root); }
    else if (ev.subtype === 'failed') { root.error = String(p.error ?? 'failed'); setState(root, 'failed'); }
    else if (ev.subtype === 'error') { root.error = String(p.error ?? 'error'); touch(root); }
    else if (ev.subtype === 'session') {
      root.sessionId = str(p.sessionId) ?? root.sessionId;
      if (root.harness === 'codex' && root.sessionId) st.threadToKey.set(root.sessionId, 'root');
      touch(root);
    } else if (ev.subtype === 'exit' || ev.subtype === 'interrupted') {
      const stopped = root.meta.stopRequested === true;
      const end: NodeState = ev.subtype === 'interrupted' ? 'interrupted' : stopped ? 'stopped' : p.code === 0 ? 'completed' : 'failed';
      if (end === 'failed' && !root.error) root.error = String(p.stderrTail || `process exited (code ${p.code ?? 'none'}${p.signal ? `, ${p.signal}` : ''})`);
      if (!isTerminal(root.state)) setState(root, end);
      root.durationMs = Date.parse(root.endedAt ?? at) - Date.parse(root.startedAt ?? root.createdAt);
      // Children cannot outlive the process that hosts them.
      for (const n of st.nodes.values()) if (n !== root && !isTerminal(n.state)) setState(n, stopped ? 'stopped' : 'interrupted');
    }
    return [...changed];
  }
  if (!root) return [];
  if (root.harness === 'claude_code') claude(st, ev, root, at, touch, setState);
  else if (ev.type === 'codex') codex(st, ev, root, at, touch, setState);
  return [...changed];
}

type Touch = (n: AgentNode) => void;
type SetState = (n: AgentNode, s: NodeState, waitingFor?: string | null) => void;

// --------------------------------------------------------------------------------------------- Claude Code

const CLAUDE_TASK_STATUS: Record<string, NodeState> = {
  running: 'running', pending: 'running', completed: 'completed', failed: 'failed', killed: 'stopped', stopped: 'stopped', cancelled: 'stopped',
};
const CLAUDE_SESSION_STATE: Record<string, NodeState> = { running: 'running', idle: 'idle', requires_action: 'waiting_input' };
/** Background tasks that are agents (shells and other task types are not org-chart nodes). */
const AGENT_TASK_TYPES = new Set(['local_agent', 'remote_agent']);

function claude(st: ReducerState, ev: StoredEvent, root: AgentNode, at: string, touch: Touch, setState: SetState) {
  const m = ev.payload as J;
  const keyOf = (id: unknown) => (typeof id === 'string' && st.nodes.has(id) ? id : undefined);

  if (m.type === 'system') {
    switch (m.subtype) {
      case 'init':
        root.sessionId = str(m.session_id) ?? root.sessionId;
        root.modelObserved = str(m.model) ?? root.modelObserved;
        root.cliVersion = str(m.claude_code_version) ?? root.cliVersion;
        if (root.state === 'starting' || root.state === 'idle') setState(root, 'running'); else touch(root);
        return;
      case 'session_state_changed': {
        const s = CLAUDE_SESSION_STATE[String(m.state ?? m.session_state ?? '')];
        if (s && !isTerminal(root.state)) setState(root, s, s === 'waiting_input' ? str(m.reason) ?? str(m.detail) : null);
        return;
      }
      case 'task_started': {
        const key = str(m.task_id); if (!key) return;
        if (m.task_type !== undefined && !AGENT_TASK_TYPES.has(String(m.task_type))) return;
        const parent = st.nodes.get(keyOf(m.parent_task_id) ?? 'root')!;
        const pending = st.pendingEffort.get(key);
        const n = child(root, key, parent, at, {
          name: str(m.subagent_type) ?? str(m.agent_type) ?? 'subagent', taskLabel: str(m.description) ?? '',
          spawnDepth: num(m.spawn_depth) ?? parent.spawnDepth + 1, location: m.task_type === 'remote_agent' ? 'cloud' : 'local',
          effortObserved: pending?.level ?? null, meta: pending?.transcriptPath ? { transcriptPath: pending.transcriptPath } : {},
          modelRequested: str(m.model), stateEventSeq: ev.seq,
        });
        st.pendingEffort.delete(key);
        const prev = st.nodes.get(key);
        if (prev) n.createdAt = prev.createdAt; // a repeated start keeps the node's identity
        st.nodes.set(key, n); touch(n);
        if (typeof m.tool_use_id === 'string') st.toolUseToKey.set(m.tool_use_id, key);
        return;
      }
      case 'task_progress': {
        const n = st.nodes.get(String(m.task_id)); if (!n) return;
        applyTaskUsage(n, m.usage);
        n.lastToolName = str(m.last_tool_name) ?? n.lastToolName;
        touch(n); return;
      }
      case 'task_updated': {
        const n = st.nodes.get(String(m.task_id)); if (!n) return;
        const patch = (m.patch ?? {}) as J;
        if (patch.end_time !== undefined) n.endedAt = iso(patch.end_time) ?? n.endedAt;
        const s = CLAUDE_TASK_STATUS[String(patch.status ?? '')];
        if (s) setState(n, s); else touch(n);
        return;
      }
      case 'task_notification': {
        const n = st.nodes.get(String(m.task_id)); if (!n) return;
        n.modelSummary = str(m.summary) ?? n.modelSummary;
        applyTaskUsage(n, m.usage);
        const s = CLAUDE_TASK_STATUS[String(m.status ?? '')];
        if (s) setState(n, s); else touch(n);
        return;
      }
      case 'background_tasks_changed': {
        // Full live set. Used only to fill in tasks we have not seen start; absence is not read as completion.
        for (const t of (Array.isArray(m.tasks) ? m.tasks : []) as J[]) {
          if (t.ambient === true) continue;
          const key = str(t.task_id ?? t.id); if (!key || st.nodes.has(key)) continue;
          if (t.task_type !== undefined && !AGENT_TASK_TYPES.has(String(t.task_type))) continue;
          const parent = st.nodes.get(keyOf(t.parent_task_id) ?? 'root')!;
          const n = child(root, key, parent, at, { name: str(t.subagent_type) ?? 'subagent', taskLabel: str(t.description) ?? '', stateEventSeq: ev.seq });
          const s = CLAUDE_TASK_STATUS[String(t.status ?? '')]; if (s) n.state = s;
          st.nodes.set(key, n); touch(n);
        }
        return;
      }
      case 'hook_started': case 'hook_response': case 'hook_event': {
        const h = (m.hook_input ?? m.input ?? m) as J;
        if ((h.hook_event_name ?? m.hook_event ?? m.hook_event_name) !== 'SubagentStart') return;
        const key = str(h.agent_id); if (!key) return;
        const level = str(h.effort?.level);
        const transcriptPath = str(h.agent_transcript_path);
        const n = st.nodes.get(key);
        if (!n) { st.pendingEffort.set(key, { level: level ?? undefined, transcriptPath: transcriptPath ?? undefined }); return; }
        if (level) n.effortObserved = level;
        if (transcriptPath) n.meta = { ...n.meta, transcriptPath };
        touch(n); return;
      }
      default: return;
    }
  }

  if (m.type === 'assistant') {
    const msg = (m.message ?? {}) as J;
    const key = keyOf(m.agent_id) ?? (typeof m.parent_tool_use_id === 'string' ? st.toolUseToKey.get(m.parent_tool_use_id) : undefined);
    const n = key ? st.nodes.get(key)! : m.parent_tool_use_id == null ? root : undefined;
    if (!n) return;
    n.modelObserved = str(msg.model) ?? n.modelObserved;
    for (const b of (Array.isArray(msg.content) ? msg.content : []) as J[]) if (b?.type === 'tool_use' && typeof b.name === 'string') n.lastToolName = b.name;
    touch(n); return;
  }

  if (m.type === 'result') {
    // The turn's authoritative usage for the main thread; summed across turns.
    const u = (m.usage ?? {}) as J;
    const t = root.tokens;
    t.input += num(u.input_tokens) ?? 0; t.output += num(u.output_tokens) ?? 0;
    t.cacheRead += num(u.cache_read_input_tokens) ?? 0; t.cacheWrite += num(u.cache_creation_input_tokens) ?? 0;
    t.total = t.input + t.output + t.cacheRead + t.cacheWrite;
    if (m.is_error === true) root.error = str(m.result) ?? str(m.subtype) ?? 'turn failed';
    root.meta = { ...root.meta, lastResult: { subtype: m.subtype ?? null, isError: m.is_error === true, numTurns: num(m.num_turns) } };
    if (!isTerminal(root.state)) setState(root, 'idle'); else touch(root);
    return;
  }

  if (m.type === 'rate_limit_event') {
    root.meta = { ...root.meta, rateLimit: m.rate_limit_info ?? null };
    touch(root);
  }
}

function applyTaskUsage(n: AgentNode, usage: unknown) {
  const u = (usage ?? {}) as J;
  const total = num(u.total_tokens); if (total !== null) n.tokens.total = total;
  const tools = num(u.tool_uses); if (tools !== null) n.toolUses = tools;
  const d = num(u.duration_ms); if (d !== null) n.durationMs = d;
}

// --------------------------------------------------------------------------------------------- Codex app-server

const CODEX_TURN_END: Record<string, NodeState> = { completed: 'completed', failed: 'failed', interrupted: 'stopped' };

function codex(st: ReducerState, ev: StoredEvent, root: AgentNode, at: string, touch: Touch, setState: SetState) {
  const p = ev.payload as J;
  const nodeFor = (threadId: unknown) => { const k = typeof threadId === 'string' ? st.threadToKey.get(threadId) : undefined; return k ? st.nodes.get(k) : undefined; };

  switch (ev.subtype) {
    case 'thread/started': {
      const t = (p.thread ?? {}) as J;
      const id = str(t.id); if (!id) return;
      if (!t.parentThreadId && (!root.sessionId || root.sessionId === id)) {
        root.sessionId = id; st.threadToKey.set(id, 'root');
        root.modelObserved = str(t.model) ?? root.modelObserved;
        root.effortObserved = str(t.reasoningEffort) ?? root.effortObserved;
        root.cliVersion = str(t.cliVersion) ?? root.cliVersion;
        touch(root); return;
      }
      if (st.threadToKey.has(id)) return;
      const parent = nodeFor(t.parentThreadId) ?? root;
      const n = child(root, id, parent, at, {
        name: str(t.agentNickname) ?? str(t.agentRole) ?? 'subagent', role: str(t.agentRole), sessionId: id,
        modelObserved: str(t.model), effortObserved: str(t.reasoningEffort), state: 'idle', stateEventSeq: ev.seq,
      });
      st.threadToKey.set(id, id); st.nodes.set(id, n); touch(n);
      return;
    }
    case 'turn/started': { const n = nodeFor(p.threadId); if (n && !isTerminal(n.state)) setState(n, 'running'); return; }
    case 'turn/completed': {
      const n = nodeFor(p.threadId); if (!n) return;
      const turn = (p.turn ?? {}) as J;
      const end = CODEX_TURN_END[String(turn.status ?? '')];
      if (!end) return;
      if (end === 'failed') n.error = str(turn.error?.message) ?? 'turn failed';
      // The turn's outcome in the same shape as Claude's `result` (meta.lastResult), from Codex's explicit turn status:
      // completed → success. So "Done" (stopped by the app after a successful turn) reads the same for both harnesses.
      if (n === root) root.meta = { ...root.meta, lastResult: { subtype: end === 'completed' ? 'success' : String(turn.status), isError: end === 'failed', numTurns: null, source: 'codex' } };
      // The main thread waits for its next turn; a subagent thread's turn is its whole task.
      if (n === root) setState(n, end === 'failed' ? 'failed' : 'idle');
      else { setState(n, end); n.durationMs = num(turn.durationMs) ?? n.durationMs; }
      return;
    }
    case 'thread/status/changed': {
      const n = nodeFor(p.threadId); if (!n || isTerminal(n.state)) return;
      const s = (p.status ?? {}) as J;
      const flags = (Array.isArray(s.activeFlags) ? s.activeFlags : []) as string[];
      if (s.type === 'active') setState(n, flags.length ? 'waiting_input' : 'running', flags.length ? flags.join(', ') : null);
      else if (s.type === 'idle') setState(n, 'idle');
      else if (s.type === 'systemError') { n.error = 'Codex reported a system error'; setState(n, 'failed'); }
      return;
    }
    case 'thread/tokenUsage/updated': {
      const n = nodeFor(p.threadId); if (!n) return;
      const t = (p.tokenUsage?.total ?? {}) as J;
      n.tokens = {
        input: num(t.inputTokens) ?? n.tokens.input, output: num(t.outputTokens) ?? n.tokens.output,
        cacheRead: num(t.cachedInputTokens) ?? n.tokens.cacheRead, cacheWrite: 0, total: num(t.totalTokens) ?? n.tokens.total,
      };
      touch(n); return;
    }
    case 'item/started': case 'item/completed': {
      const n = nodeFor(p.threadId); if (!n) return;
      const item = (p.item ?? {}) as J;
      if (item.type === 'collabAgentToolCall') {
        for (const rid of (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) as string[]) {
          const c = nodeFor(rid);
          if (c) { c.modelRequested = str(item.model) ?? c.modelRequested; c.effortRequested = str(item.reasoningEffort) ?? c.effortRequested; touch(c); }
        }
      }
      if (ev.subtype === 'item/started' && ['commandExecution', 'fileChange', 'mcpToolCall', 'collabAgentToolCall', 'webSearch'].includes(String(item.type))) {
        n.toolUses += 1;
        n.lastToolName = item.type === 'mcpToolCall' ? `${item.server ?? 'mcp'}:${item.tool ?? ''}` : String(item.type);
        touch(n);
      }
      return;
    }
    case 'error': {
      const n = nodeFor(p.threadId); if (!n) return;
      n.error = str(p.error?.message) ?? 'error'; touch(n); return;
    }
    default: return;
  }
}

/** Rebuilds a root's nodes from scratch. */
export function replay(events: StoredEvent[]): ReducerState {
  const st = emptyState();
  for (const e of events) apply(st, e);
  return st;
}
