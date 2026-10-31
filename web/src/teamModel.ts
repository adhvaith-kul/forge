// Build › Team's model (docs/ORCHESTRATOR.md §4): which section a ticket belongs to, how its agents nest, what each
// agent's state reads as, and the chart's layered layout. Pure functions over explicit server fields only (no React,
// no styles), so tests import them directly.
import { REVIEW_ROLE_LABEL, TERMINAL_STATES, WORKER_ROLE_LABEL, type AgentNode, type NodeState, type ReviewRole, type Ticket, type WorkerRole } from './types.ts';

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
  const lastOk = (n.meta?.lastResult as { subtype?: string | null } | undefined)?.subtype === 'success';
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

/** The reviewer's provider as it is named in the app (explicit recorded reviewer kind, else the harness). */
const REVIEWER_NAME: Record<string, string> = { gpt: 'GPT', claude: 'Claude', openrouter: 'OpenRouter' };

/** The agent's name in a row: role, plus "· GPT"/"· Designer" for reviewers, or the sub-agent's own name. */
export function agentName(n: AgentNode): string {
  if (n.kind === 'subagent') return n.name;
  if (n.kind === 'cto') return 'CTO';
  if (n.kind === 'worker') return n.role && n.role in WORKER_ROLE_LABEL ? WORKER_ROLE_LABEL[n.role as WorkerRole] : 'Worker';
  if (n.role && n.role in REVIEW_ROLE_LABEL) return `Reviewer · ${REVIEW_ROLE_LABEL[n.role as ReviewRole]}`;
  const who = n.review ? REVIEWER_NAME[n.review.reviewer] ?? n.review.reviewer : n.harness === 'codex' ? 'GPT' : 'Claude';
  return `Reviewer · ${who}`;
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
