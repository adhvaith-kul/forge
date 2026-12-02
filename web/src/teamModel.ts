// Build › Team's model (docs/ORCHESTRATOR.md §4): which section a ticket belongs to, how its agents nest, what each
// agent's state reads as, and the chart's layered layout. Pure functions over explicit server fields only (no React,
// no styles), so tests import them directly.
import { REVIEW_ROLE_LABEL, TERMINAL_STATES, WORKER_ROLE_LABEL, type AgentBlocked, type AgentNode, type CtoView, type NodeState, type ReviewRole, type Ticket, type WorkerRole } from './types.ts';

export type TeamSection = 'waiting' | 'progress' | 'done' | 'other';
export const SECTION_TITLE: Record<TeamSection, string> = { waiting: 'Waiting for you', progress: 'In progress', done: 'Done', other: 'Other agents' };

const finished = (s: NodeState) => TERMINAL_STATES.includes(s);

// ------------------------------------------------------------------------------------------------ an agent's state

/** What a state reads as, and the glyph/colour key it uses (`st-<key>`). */
export interface ShownState { key: string; label: string; finished: boolean }

/**
 * An agent's state in words. "Done" = it completed, or the app stopped its idle process after a successful turn
 * (stoppedBy 'app' and the last result was a success). "Stopped" only when the owner or the CTO stopped it (or the app
 * stopped it without a successful result). Explicit fields only.
 */
export function shownState(n: AgentNode): ShownState {
  // A successful last turn (Claude `result` or Codex `turn/completed`, both recorded as meta.lastResult), or — for nodes
  // recorded before Codex turns were kept there — the reviewer's recorded verdict, which exists only after its turn ended.
  const lastOk = (n.meta?.lastResult as { subtype?: string | null } | undefined)?.subtype === 'success' || !!n.review;
  switch (n.state) {
    case 'completed': return { key: 'done', label: 'Done', finished: true };
    case 'stopped': return n.stoppedBy === 'app' && lastOk
      ? { key: 'done', label: 'Done', finished: true }
      : { key: 'stopped', label: n.stoppedBy === 'owner' ? 'Stopped by you' : n.stoppedBy === 'cto' ? 'Stopped by CTO' : 'Stopped', finished: true };
    case 'failed': return { key: 'failed', label: 'Failed', finished: true };
    case 'interrupted': return { key: 'interrupted', label: 'Interrupted', finished: true };
    case 'waiting_input': return { key: 'waiting_input', label: 'Needs input', finished: false };
    case 'running': return { key: 'running', label: 'Running', finished: false };
    case 'idle': return { key: 'idle', label: 'Idle', finished: false };
    case 'starting': return { key: 'starting', label: 'Starting', finished: false };
    case 'queued': return { key: 'queued', label: 'Queued', finished: false };
  }
}

/**
 * Reviewers are named by ROLE, never by provider: which provider/model reviews is the owner's setting and is shown as the
 * model, so nothing in the UI hard-codes "GPT". Rule roles keep their names (Designer, Security).
 */
export function reviewerTitle(role: string | null | undefined): string {
  return role === 'designer' ? 'Designer' : role === 'security' ? 'Security' : 'Reviewer';
}
/** Short form for badges. */
export function reviewerShort(role: string | null | undefined): string {
  return role === 'designer' ? 'Design' : role === 'security' ? 'Sec' : 'rev';
}

/** The agent's name in a row: role, plus "· GPT"/"· Designer" for reviewers, or the sub-agent's own name. */
export function agentName(n: AgentNode): string {
  if (n.kind === 'subagent') return n.name;
  if (n.kind === 'cto') return 'CTO';
  if (n.kind === 'worker') return n.role && n.role in WORKER_ROLE_LABEL ? WORKER_ROLE_LABEL[n.role as WorkerRole] : 'Worker';
  if (n.role && n.role in REVIEW_ROLE_LABEL) return `Reviewer · ${REVIEW_ROLE_LABEL[n.role as ReviewRole]}`;
  return 'Reviewer';
}

const VERDICT_TEXT = { approve: 'approved', request_changes: 'changes requested', failed: 'review failed' } as const;

/** The task column: what this agent is doing in its ticket (explicit numbers and verdicts, never the model's text). */
export function agentTask(n: AgentNode): string {
  if (n.kind === 'cto') return 'Coordinates tickets, workers and merges';
  if (n.kind === 'subagent') return n.taskLabel;
  if (n.kind === 'reviewer') {
    const out = n.review?.output ?? n.ticketOutput;
    if (!n.review) return out ? `reviewing output ${out}` : n.taskLabel;
    const k = n.review.findings;
    return `reviewed output ${out} · ${VERDICT_TEXT[n.review.verdict]}${n.review.verdict === 'request_changes' && k ? ` (${k})` : ''}${n.review.flaggedForOwner ? ' · flagged for you' : ''}`;
  }
  if (!n.ticketId) return n.taskLabel;
  const tool = n.state === 'running' && n.lastToolName ? ` · ▸ ${n.lastToolName}` : '';
  // The ticket's title is on its own row; a worker's row says which output (or attempt) it is on.
  return n.ticketOutput ? `output ${n.ticketOutput}${tool}` : n.ticketAttempt ? `attempt ${n.ticketAttempt}${tool}` : `${n.taskLabel}${tool}`;
}

/** The one extra line under a row: what it waits for, why it failed or why it cannot run (explicit fields only). */
export function agentPeek(n: AgentNode): { text: string; error: boolean } | null {
  if (n.state === 'waiting_input' && n.waitingFor) return { text: n.waitingFor, error: false };
  if (n.state === 'failed' && n.error) return { text: n.error, error: true };
  if (n.blocked) return { text: n.blocked.detail, error: true };
  return null;
}

// ------------------------------------------------------------------------------------------------ tickets and nesting

export interface AgentLine { node: AgentNode; children: AgentLine[] }
export interface EarlierAttempt { key: string; attempt: number; failure: string | null; agents: AgentLine[] }
export interface TicketGroup {
  key: string; ticket: Ticket; section: TeamSection;
  /** The current attempt's agents: workers first (oldest first), then reviewers newest first; sub-agents nested. */
  current: AgentLine[];
  earlier: EarlierAttempt[];
  /** An agent of this ticket is live, or waiting for the owner. */
  live: boolean; waiting: boolean;
}
export interface Team {
  cto: AgentNode | undefined; ctoProcesses: AgentNode[]; groups: TicketGroup[]; others: AgentLine[];
  totals: { agents: number; running: number };
}

/** Which section a ticket is in. Waiting for you: a merge for the owner, an escalation, a pause for the owner, or an agent waiting for input. */
export function ticketSection(t: Ticket, agents: AgentNode[]): TeamSection {
  if (t.state.phase === 'merged' || t.state.phase === 'cancelled') return 'done';
  if (t.latest?.mergeStatus === 'awaiting_owner' || t.state.phase === 'escalated' || t.state.paused?.reason === 'waiting_for_owner'
    || agents.some(n => n.state === 'waiting_input')) return 'waiting';
  return 'progress';
}

const byCreated = (a: AgentNode, b: AgentNode) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

function lines(roots: AgentNode[], kids: Map<string, AgentNode[]>): AgentLine[] {
  return roots.map(n => ({ node: n, children: lines(kids.get(n.id) ?? [], kids) }));
}

/** Current attempt order: workers (oldest first), then reviewers newest output first. */
function orderCurrent(roots: AgentNode[]): AgentNode[] {
  const workers = roots.filter(n => n.kind !== 'reviewer').sort(byCreated);
  const reviewers = roots.filter(n => n.kind === 'reviewer')
    .sort((a, b) => (b.review?.output ?? b.ticketOutput ?? 0) - (a.review?.output ?? a.ticketOutput ?? 0) || byCreated(b, a));
  return [...workers, ...reviewers];
}

export function buildTeam(nodes: AgentNode[], tickets: Ticket[]): Team {
  const kids = new Map<string, AgentNode[]>();
  for (const n of [...nodes].sort(byCreated)) if (n.parentId) { if (!kids.has(n.parentId)) kids.set(n.parentId, []); kids.get(n.parentId)!.push(n); }
  const roots = nodes.filter(n => n.parentId === null);
  const ctoProcesses = roots.filter(n => n.kind === 'cto').sort(byCreated);
  const groups: TicketGroup[] = [];
  const used = new Set<string>();
  for (const t of [...tickets].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const mine = roots.filter(n => n.kind !== 'cto' && n.ticketId === t.id);
    mine.forEach(n => used.add(n.id));
    const cur = t.state.attempt;
    const isEarlier = (n: AgentNode) => n.ticketAttempt != null && cur > 0 && n.ticketAttempt < cur;
    const earlierNums = [...new Set(mine.filter(isEarlier).map(n => n.ticketAttempt!))].sort((a, b) => a - b);
    const earlier = earlierNums.map(a => {
      const agents = mine.filter(n => n.ticketAttempt === a);
      const fromEscalation = t.escalation?.attempts.find(x => x.number === a)?.failureReason ?? null;
      const workerError = agents.find(n => n.kind === 'worker' && n.error)?.error ?? null;
      return { key: `${t.id}:a${a}`, attempt: a, failure: fromEscalation ?? workerError, agents: lines(orderCurrent(agents), kids) };
    });
    const current = mine.filter(n => !isEarlier(n));
    const all = nodes.filter(n => n.ticketId === t.id);
    groups.push({
      key: `t:${t.id}`, ticket: t, section: ticketSection(t, all), current: lines(orderCurrent(current), kids), earlier,
      live: all.some(n => !finished(n.state)), waiting: all.some(n => n.state === 'waiting_input'),
    });
  }
  // Tickets with no agents yet still show (open), except finished ones without agents.
  const shown = groups.filter(g => g.current.length || g.earlier.length || g.section !== 'done');
  const others = lines(roots.filter(n => n.kind !== 'cto' && !used.has(n.id)).sort(byCreated), kids);
  return {
    cto: ctoProcesses.at(-1), ctoProcesses, groups: shown, others,
    totals: { agents: nodes.length, running: nodes.filter(n => !finished(n.state)).length },
  };
}

/** Sections in display order, with their ticket groups (empty sections are omitted). */
export function teamSections(team: Team): { key: TeamSection; groups: TicketGroup[] }[] {
  const order: TeamSection[] = ['waiting', 'progress', 'done'];
  return order.map(key => ({ key, groups: team.groups.filter(g => g.section === key) })).filter(s => s.groups.length);
}

/** Short effort words for the chart's narrow boxes (a fixed table; unknown values are shown as given). */
export const EFFORT_SHORT: Record<string, string> = { low: 'low', medium: 'med', high: 'high', xhigh: 'xhigh', max: 'max', minimal: 'min' };

// ------------------------------------------------------------------------------------------------ collapse rules

/**
 * Default collapse state, by explicit rule: Done tickets collapsed; earlier attempts collapsed; an agent's sub-agents
 * collapsed once the agent has finished. A row with something live or waiting for the owner is always expanded.
 */
export function defaultCollapsed(kind: 'ticket' | 'earlier' | 'agent', o: { section?: TeamSection; finished?: boolean }): boolean {
  if (kind === 'ticket') return o.section === 'done';
  if (kind === 'earlier') return true;
  return !!o.finished;
}
/** Rows that never collapse: a ticket waiting for the owner or with a live agent, and a live agent's sub-agents. */
export function forcedOpen(kind: 'ticket' | 'earlier' | 'agent', o: { live?: boolean; waiting?: boolean; section?: TeamSection }): boolean {
  if (kind === 'ticket') return o.section !== 'done' && (!!o.live || !!o.waiting || o.section === 'waiting');
  if (kind === 'agent') return !!o.live;
  return false;
}
export function isCollapsed(key: string, kind: 'ticket' | 'earlier' | 'agent', o: { section?: TeamSection; finished?: boolean; live?: boolean; waiting?: boolean },
  overrides: Record<string, boolean>): boolean {
  if (forcedOpen(kind, o)) return false;
  return overrides[key] ?? defaultCollapsed(kind, o);
}

// ------------------------------------------------------------------------------------------------ the chart

export type ChartBox =
  | { kind: 'agent'; id: string; node: AgentNode; depth: number }
  | { kind: 'earlier'; id: string; attempt: EarlierAttempt };
export interface ChartColumn { id: string; group: TicketGroup | null; title: string; boxes: ChartBox[] }
export interface ChartLayout { columns: ChartColumn[]; done: TicketGroup[]; doneOpen: boolean }

function flattenBoxes(ls: AgentLine[], depth = 0): ChartBox[] {
  return ls.flatMap(l => [{ kind: 'agent' as const, id: l.node.id, node: l.node, depth }, ...flattenBoxes(l.children, depth + 1)]);
}

/**
 * The chart's layers: the CTO on top; one column per ticket (waiting for you, then in progress, then — when opened —
 * done), each with its agents stacked below (workers, their sub-agents, reviewers), and earlier attempts as one box.
 * Done tickets fold into a single "Done (n)" column until opened; agents without a ticket form a last column.
 */
export function chartLayout(team: Team, doneOpen: boolean): ChartLayout {
  const col = (g: TicketGroup): ChartColumn => ({
    id: g.key, group: g, title: g.ticket.title,
    boxes: [...flattenBoxes(g.current), ...g.earlier.map(e => ({ kind: 'earlier' as const, id: `e:${e.key}`, attempt: e }))],
  });
  const live = team.groups.filter(g => g.section !== 'done');
  const ordered = [...live.filter(g => g.section === 'waiting'), ...live.filter(g => g.section === 'progress')];
  const done = team.groups.filter(g => g.section === 'done');
  const columns = [...ordered.map(col), ...(doneOpen ? done.map(col) : [])];
  if (team.others.length) columns.push({ id: 'others', group: null, title: SECTION_TITLE.other, boxes: flattenBoxes(team.others) });
  return { columns, done, doneOpen };
}

/** Spatial keyboard moves in the chart: ↑ parent/previous box, ↓ next box, ←/→ the neighbouring column at the same depth. */
export function chartMove(layout: ChartLayout, ids: { cto: string; done: string }, from: string, dir: 'up' | 'down' | 'left' | 'right'): string | null {
  const heads = layout.columns.map(c => c.id);
  const all = [...heads, ...(layout.done.length && !layout.doneOpen ? [ids.done] : [])];
  if (from === ids.cto) return dir === 'down' ? all[0] ?? null : null;
  const hi = all.indexOf(from);
  if (hi >= 0) {
    if (dir === 'up') return ids.cto;
    if (dir === 'down') return layout.columns[hi]?.boxes[0]?.id ?? null;
    const to = all[hi + (dir === 'left' ? -1 : 1)];
    return to ?? null;
  }
  for (let c = 0; c < layout.columns.length; c++) {
    const i = layout.columns[c].boxes.findIndex(b => b.id === from);
    if (i < 0) continue;
    const boxes = layout.columns[c].boxes;
    if (dir === 'up') return i === 0 ? layout.columns[c].id : boxes[i - 1].id;
    if (dir === 'down') return boxes[i + 1]?.id ?? null;
    const other = layout.columns[c + (dir === 'left' ? -1 : 1)];
    if (!other) return null;
    return other.boxes[Math.min(i, other.boxes.length - 1)]?.id ?? other.id;
  }
  return null;
}


// ------------------------------------------------------------------------------------------------ the chart (v2: role lanes)

/**
 * The chart's lanes, in a fixed order: one row per role across every ticket column, so boxes line up. Review lanes are
 * keyed by the explicit rule role (designer, security), else the reviewer kind (gpt, claude, openrouter), else harness.
 */
export type LaneKey = 'qa' | 'worker' | 'review:gpt' | 'review:claude' | 'review:openrouter' | 'review:gemini' | 'review:designer' | 'review:security' | 'writer';
export const LANE_ORDER: LaneKey[] = ['qa', 'worker', 'review:gpt', 'review:claude', 'review:openrouter', 'review:gemini', 'review:designer', 'review:security', 'writer'];
/** Lane labels (pinned on the left of each row). */
export const LANE_LABEL: Record<LaneKey, string> = {
  qa: 'QA', worker: 'Worker', 'review:gpt': 'Review', 'review:claude': 'Review', 'review:openrouter': 'Review', 'review:gemini': 'Review',
  'review:designer': 'Design review', 'review:security': 'Security review', writer: 'Writer',
};
const GENERAL_REVIEW: LaneKey[] = ['review:gpt', 'review:claude', 'review:openrouter', 'review:gemini'];
/**
 * Lane labels for a layout: general review lanes read "Review"; when more than one is shown (the owner selected several
 * reviewers), each is told apart by the model its agents report — data from the owner's settings, never a provider name.
 */
export function laneLabels(layout: LaneLayout): string[] {
  const general = layout.lanes.filter(k => GENERAL_REVIEW.includes(k));
  return layout.lanes.map(k => {
    if (!GENERAL_REVIEW.includes(k) || general.length < 2) return LANE_LABEL[k];
    const n = layout.columns.map(c => c.cells[k]).find(Boolean);
    const model = n ? n.modelObserved ?? n.modelRequested : null;
    return model ? `Review · ${model}` : `Review ${general.indexOf(k) + 1}`;
  });
}
/** The role on a box (its lane in a word). */
const BOX_ROLE: Record<LaneKey, string> = {
  qa: 'QA', worker: 'Worker', 'review:gpt': 'Reviewer', 'review:claude': 'Reviewer', 'review:openrouter': 'Reviewer', 'review:gemini': 'Reviewer',
  'review:designer': 'Designer', 'review:security': 'Security', writer: 'Writer',
};

/** The lane an agent belongs to (explicit role, recorded reviewer kind, or harness); sub-agents and the CTO have none. */
export function laneOf(n: AgentNode): LaneKey | null {
  if (n.parentId !== null || n.kind === 'cto' || n.kind === 'subagent') return null;
  if (n.kind === 'worker') return n.role === 'qa' ? 'qa' : n.role === 'writer' ? 'writer' : 'worker';
  if (n.role === 'designer' || n.role === 'security') return `review:${n.role}`;
  const kind = n.review?.reviewer ?? (n.harness === 'codex' ? 'gpt' : 'claude');
  return kind === 'gpt' || kind === 'claude' || kind === 'openrouter' || kind === 'gemini' ? `review:${kind}` : 'review:claude';
}

/** The selection key of a chart box (also the Team pane's selection): the CTO, a ticket, or an agent's node id. */
export const CTO_KEY = 'cto';
export const ticketKey = (ticketId: string) => `ticket:${ticketId}`;
export type TeamSelection = { kind: 'cto' } | { kind: 'ticket'; id: string } | { kind: 'agent'; id: string };
export function parseSelection(sel: string | null): TeamSelection | null {
  if (!sel) return null;
  if (sel === CTO_KEY) return { kind: 'cto' };
  if (sel.startsWith('ticket:')) return { kind: 'ticket', id: sel.slice('ticket:'.length) };
  return { kind: 'agent', id: sel };
}

export interface LaneColumn {
  /** Selection key: ticket:<id>, or 'others' for agents without a ticket. */
  id: string; group: TicketGroup | null; title: string; muted: boolean;
  /** The current attempt's latest agent per lane (null = an empty slot that keeps the columns aligned). */
  cells: Partial<Record<LaneKey, AgentNode>>;
}
export interface LaneLayout { lanes: LaneKey[]; columns: LaneColumn[]; doneCount: number; showDone: boolean }

const latestFirst = (a: AgentNode, b: AgentNode) => (b.ticketOutput ?? b.review?.output ?? 0) - (a.ticketOutput ?? a.review?.output ?? 0) || byCreated(b, a);

function laneCells(ls: AgentLine[]): Partial<Record<LaneKey, AgentNode>> {
  const out: Partial<Record<LaneKey, AgentNode>> = {};
  const byLane = new Map<LaneKey, AgentNode[]>();
  for (const l of ls) { const k = laneOf(l.node); if (k) { if (!byLane.has(k)) byLane.set(k, []); byLane.get(k)!.push(l.node); } }
  for (const [k, ns] of byLane) out[k] = [...ns].sort(latestFirst)[0];
  return out;
}

/**
 * The lane layout: columns are tickets (waiting for you, then in progress, then — with "All" — done, muted and last),
 * plus agents without a ticket; rows are the lanes any visible column uses, in LANE_ORDER. Each cell holds the current
 * attempt's latest agent of that lane, or nothing (an aligned empty slot). Sub-agents and earlier attempts are badges.
 */
export function chartLanes(team: Team, showDone: boolean): LaneLayout {
  const col = (g: TicketGroup): LaneColumn => ({ id: ticketKey(g.ticket.id), group: g, title: g.ticket.title, muted: g.section === 'done', cells: laneCells(g.current) });
  const live = team.groups.filter(g => g.section !== 'done');
  const done = team.groups.filter(g => g.section === 'done');
  const columns = [...live.filter(g => g.section === 'waiting'), ...live.filter(g => g.section !== 'waiting'), ...(showDone ? done : [])].map(col);
  if (team.others.length) columns.push({ id: 'others', group: null, title: SECTION_TITLE.other, muted: false, cells: laneCells(team.others) });
  const used = new Set(columns.flatMap(c => Object.keys(c.cells)));
  return { lanes: LANE_ORDER.filter(k => used.has(k)), columns, doneCount: done.length, showDone };
}

/** Keyboard moves on the lane grid: ↑/↓ between rows (CTO › tickets › lanes, skipping empty slots), ←/→ between columns (same row). */
export function laneMove(layout: LaneLayout, from: string, dir: 'up' | 'down' | 'left' | 'right'): string | null {
  const rows: (string | null)[][] = [
    layout.columns.map(() => null),
    layout.columns.map(c => c.id),
    ...layout.lanes.map(k => layout.columns.map(c => c.cells[k]?.id ?? null)),
  ];
  if (from === CTO_KEY) return dir === 'down' ? rows[1][0] ?? null : null;
  let r = -1, c = -1;
  rows.forEach((row, ri) => { const ci = row.indexOf(from); if (ci >= 0 && r < 0) { r = ri; c = ci; } });
  if (r < 0) return null;
  if (dir === 'up' || dir === 'down') {
    const step = dir === 'up' ? -1 : 1;
    for (let ri = r + step; ri >= 1 && ri < rows.length; ri += step) if (rows[ri][c]) return rows[ri][c];
    return dir === 'up' && r === 1 ? CTO_KEY : dir === 'up' ? rows[1][c] : null;
  }
  const step = dir === 'left' ? -1 : 1;
  for (let ci = c + step; ci >= 0 && ci < rows[r].length; ci += step) if (rows[r][ci]) return rows[r][ci];
  return null;
}

// ------------------------------------------------------------------------------------------------ what a box shows

/** A box's emphasis (fixed table): needs you and failures are loud, live work medium, finished work quiet. */
export type BoxTone = 'attention' | 'danger' | 'live' | 'normal' | 'quiet';

export function agentTone(n: AgentNode): BoxTone {
  const st = shownState(n);
  if (n.state === 'waiting_input') return 'attention';
  if (n.state === 'failed') return 'danger';
  if (n.state === 'running' || n.state === 'starting') return 'live';
  return st.finished ? 'quiet' : 'normal';
}

/** Ticket emphasis: waiting for the owner is loud; a failed attempt or escalation too; merged/cancelled quiet. */
export function ticketTone(g: TicketGroup): BoxTone {
  const t = g.ticket;
  if (g.section === 'done') return 'quiet';
  if (g.section === 'waiting' || t.state.phase === 'escalated' || t.waitingQuestion) return 'attention';
  if (g.live) return 'live';
  return 'normal';
}

/** The pipeline a ticket moves through (fixed steps) and where it is, from its explicit phase. */
export const PIPELINE_STEPS = ['work', 'checks', 'review', 'merge'] as const;
export type StepState = 'done' | 'current' | 'attention' | 'todo';
export function pipelineOf(phase: Ticket['state']['phase']): StepState[] {
  const at = (i: number, cur: StepState = 'current'): StepState[] => PIPELINE_STEPS.map((_, k) => (k < i ? 'done' : k === i ? cur : 'todo'));
  switch (phase) {
    case 'open': return at(-1);
    case 'working': case 'cto_revision': return at(0);
    case 'checking': return at(1);
    case 'reviewing': return at(2);
    case 'awaiting_merge': return at(3, 'attention');
    case 'merged': return PIPELINE_STEPS.map(() => 'done');
    case 'escalated': return at(0, 'attention');
    case 'cancelled': return PIPELINE_STEPS.map(() => 'todo');
  }
}

export interface Badge { text: string; tone: 'ok' | 'bad' | 'flag' | 'pending' | 'plain'; tip?: string }

/** The ticket box's third line: attempt/output position and each verdict for the current output (explicit `latest`). */
export function ticketBadges(t: Ticket): Badge[] {
  const out: Badge[] = [];
  if (t.state.attempt > 1) out.push({ text: `↻${t.state.attempt}`, tone: 'plain', tip: `Attempt ${t.state.attempt} of 2 (an earlier attempt failed)` });
  if (t.state.output > 0) out.push({ text: `out ${t.state.output}/3`, tone: 'plain', tip: `Output ${t.state.output} of 3 in this attempt` });
  const ch = t.latest?.checks;
  if (ch === 'passed') out.push({ text: '✓chk', tone: 'ok', tip: 'Checks passed' });
  else if (ch === 'failed') out.push({ text: '✗chk', tone: 'bad', tip: 'Checks failed' });
  else if (ch === 'running') out.push({ text: '…chk', tone: 'pending', tip: 'Checks running' });
  for (const r of t.latest?.reviews ?? []) {
    const who = reviewerShort(r.role);
    if (r.flaggedForOwner) out.push({ text: `⚑${who}`, tone: 'flag', tip: `${reviewerTitle(r.role)} flagged this for you` });
    else if (r.verdict === 'approve') out.push({ text: `✓${who}`, tone: 'ok', tip: `${reviewerTitle(r.role)} approved` });
    else if (r.verdict === 'request_changes') out.push({ text: `✗${who}${r.findings ? ` ${r.findings}` : ''}`, tone: 'bad', tip: `${reviewerTitle(r.role)} requested changes${r.findings ? ` (${r.findings} findings)` : ''}` });
    else if (r.verdict === 'failed') out.push({ text: `!${who}`, tone: 'bad', tip: `${reviewerTitle(r.role)}'s review failed` });
    else out.push({ text: `…${who}`, tone: 'pending', tip: `${reviewerTitle(r.role)} is reviewing` });
  }
  return out;
}

/** The one action a ticket box offers, by explicit state (merge for the owner, a question to answer, a reply). */
export type TicketActionKind = 'merge' | 'answer' | 'reply' | 'escalated';
export function ticketActionOf(t: Ticket): { kind: TicketActionKind; label: string } | null {
  if (t.latest?.mergeStatus === 'awaiting_owner') return { kind: 'merge', label: 'Review merge' };
  if (t.waitingQuestion?.source === 'cto') return { kind: 'answer', label: 'Answer' };
  if (t.waitingQuestion?.source === 'agent') return { kind: 'reply', label: 'Reply' };
  if (t.state.phase === 'escalated') return { kind: 'escalated', label: 'Escalated' };
  return null;
}

/** A QA box's third line from the ticket's latest QA run (explicit status and report counts). */
export function qaLine(t: Ticket | undefined): string {
  const q = t?.latest?.qa;
  if (!q) return 'tests first';
  if (q.status === 'running') return 'writing tests…';
  if (q.status === 'failed') return 'QA failed';
  if (q.status === 'skipped' || q.status === 'cancelled') return q.status;
  const crit = q.total ? ` · ${q.covered}/${q.total} criteria` : '';
  return q.redCheck === 'failed_as_expected' ? `red ✓${crit}` : q.redCheck === 'passed_unexpectedly' ? `already passing${crit}` : `QA${crit}`;
}

/** A reviewer box's third line: its verdict and findings for the output it reviewed, or that it is reviewing. */
export function reviewLine(n: AgentNode): { text: string; tone: Badge['tone'] } {
  const out = n.review?.output ?? n.ticketOutput;
  if (!n.review) return { text: out ? `reviewing output ${out}` : 'reviewing', tone: 'pending' };
  const k = n.review.findings;
  if (n.review.flaggedForOwner) return { text: `⚑ flagged · ${k} finding${k === 1 ? '' : 's'}`, tone: 'flag' };
  if (n.review.verdict === 'approve') return { text: `✓ approved${k ? ` · ${k} finding${k === 1 ? '' : 's'}` : ''}`, tone: 'ok' };
  if (n.review.verdict === 'request_changes') return { text: `✗ changes · ${k} finding${k === 1 ? '' : 's'}`, tone: 'bad' };
  return { text: '! review failed', tone: 'bad' };
}

/** The icon of a box's kind (shared Icon set). */
export function kindIcon(n: AgentNode): string {
  if (n.kind === 'cto') return 'cto';
  if (n.kind === 'subagent') return 'subagent';
  const lane = laneOf(n);
  if (lane === 'qa') return 'qa';
  if (lane === 'writer') return 'writer';
  if (lane === 'review:designer') return 'designer';
  if (lane === 'review:security') return 'security';
  return n.kind === 'reviewer' ? 'review' : 'worker';
}
/** The name on a box: the lane's role in a word ("Worker", "GPT", "Designer"), or the sub-agent's own name. */
export function boxName(n: AgentNode): string {
  const lane = laneOf(n);
  return lane ? BOX_ROLE[lane] : agentName(n);
}

// ------------------------------------------------------------------------------------------------ the CTO's state

/** Typed blocked reasons (server/orchestrator/cto/service.ts AgentBlocked) in words. */
export const BLOCKED_LABEL: Record<AgentBlocked['reason'], string> = {
  rate_limited: 'Paused by a usage limit', usage_warning: 'Paused: usage warning', extra_usage: 'Paused: extra usage in use',
  sandbox_unavailable: 'Sandbox not running', work_mode_off: 'Off', error: 'Waiting',
};

export type CtoTone = 'off' | 'busy' | 'blocked' | 'queued' | 'idle' | 'asleep' | 'stopped';
/**
 * The CTO's state in words, from explicit server fields only. "Asleep": its session exists, the app closed the idle
 * process between wakes, Work mode is on and nothing blocks it — it resumes on the next waking event. "Stopped" only
 * when the owner or the CTO's own stop request ended its process (`root.stoppedBy`). `detail` is the box's third line.
 */
export function ctoState(cto: CtoView, workMode: boolean, root?: AgentNode): { label: string; tone: CtoTone; detail: string } {
  if (!workMode) return { label: 'Off', tone: 'off', detail: 'Work mode is off' };
  const later = cto.pendingEvents > 0 ? ` · ${cto.pendingEvents} for the next wake` : '';
  if (cto.session.busy) return { label: 'Thinking', tone: 'busy', detail: cto.wakingEvents ? `${cto.wakingEvents} queued` : 'working on a turn' };
  if (cto.blocked && cto.blocked.reason !== 'work_mode_off' && (cto.wakingEvents > 0 || cto.blocked.reason !== 'error')) return { label: BLOCKED_LABEL[cto.blocked.reason], tone: 'blocked', detail: cto.blocked.detail };
  if (cto.wakingEvents > 0) return { label: `${cto.wakingEvents} queued`, tone: 'queued', detail: 'wakes within seconds' };
  // Information that waits for the next wake (it never starts a turn on its own).
  if (cto.session.running) return { label: 'Idle', tone: 'idle', detail: `session open${later}` };
  if (!cto.session.sessionId) return { label: 'Not started', tone: 'stopped', detail: 'starts on your first message' };
  if (root?.stoppedBy === 'owner' || root?.stoppedBy === 'cto') return { label: root.stoppedBy === 'owner' ? 'Stopped by you' : 'Stopped', tone: 'stopped', detail: 'resumes on the next event' };
  return { label: 'Asleep', tone: 'asleep', detail: `wakes on events · ${cto.pendingEvents} queued` };
}

