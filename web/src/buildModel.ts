// Build › Tickets' model (docs/DESIGN.md → Build): which group a ticket is in, what its row says, and when the owner's
// reply box shows. Pure functions over explicit server fields only (no React), so tests import them directly.
//
// Groups, by fixed rules:
//   Needs you  the ticket has an Inbox item (server/http/api-inbox.ts — the one definition the sidebar and the Inbox use):
//              a merge waiting for the owner, an open CTO question that blocks it, an agent of it waiting for input, an
//              escalation or a pause waiting for the owner, a failed agent not dismissed (and not retried).
//   Running    otherwise, phase working / checking / reviewing / CTO revising / awaiting merge, and not paused.
//   Queued     otherwise not finished: not started yet (open), or paused (usage limit, stopped by you).
//   Done       merged or cancelled.
import { REVIEWER_LABEL, REVIEW_ROLE_LABEL, TERMINAL_STATES, reviewerLabel, type AgentNode, type InboxItem, type MergeCard, type ReviewerKind, type ReviewRole, type Ticket } from './types.ts';

export type TicketBucket = 'needs' | 'running' | 'queued' | 'done';
export const BUCKET_ORDER: TicketBucket[] = ['needs', 'running', 'queued', 'done'];
export const BUCKET_TITLE: Record<TicketBucket, string> = { needs: 'Tickets that need you', running: 'Running', queued: 'Queued', done: 'Done' };

/** A running ticket whose agents recorded nothing for this long is marked (a fixed threshold, not adaptive). */
export const STALE_AFTER_MS = 10 * 60_000;

const RUNNING_PHASES: Ticket['state']['phase'][] = ['working', 'checking', 'reviewing', 'cto_revision', 'awaiting_merge'];
const finished = (n: AgentNode) => TERMINAL_STATES.includes(n.state);

/** The Inbox items that are about this ticket (explicit ticket ids; a CTO question by its `blocksTickets`). */
export function ticketNeeds(ticketId: string, items: readonly InboxItem[]): InboxItem[] {
  return items.filter(i => {
    switch (i.kind) {
      case 'merge': case 'ticket_escalated': return i.ticketId === ticketId;
      case 'worker_input': case 'agent_failed': return i.ticketId === ticketId;
      case 'cto_question': return i.blocksTickets.includes(ticketId);
      default: return false;
    }
  });
}

export function ticketBucket(t: Ticket, needs: readonly InboxItem[]): TicketBucket {
  if (t.state.phase === 'merged' || t.state.phase === 'cancelled') return 'done';
  if (needs.length) return 'needs';
  if (RUNNING_PHASES.includes(t.state.phase) && !t.state.paused) return 'running';
  return 'queued';
}

/**
 * The status on a Needs you row (an amber status, Linear's): the first waiting item's kind, in a fixed priority. The words
 * are the Inbox's for the same kinds, said as a ticket's status.
 */
const NEED_WORD: [InboxItem['kind'], string][] = [
  ['merge', 'Awaiting merge'], ['cto_question', 'Needs answer'], ['worker_input', 'Input needed'], ['ticket_escalated', 'Escalated to you'], ['agent_failed', 'Agent failed'],
];
export function needWord(needs: readonly InboxItem[]): string | null {
  for (const [kind, word] of NEED_WORD) if (needs.some(i => i.kind === kind)) return word;
  return null;
}

/** The ticket's top-level agents (not the CTO), oldest first. */
export const ticketAgents = (ticketId: string, nodes: readonly AgentNode[]) =>
  nodes.filter(n => n.parentId === null && n.kind !== 'cto' && n.ticketId === ticketId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

/** The agent a row names: one waiting for input first, else the newest live one; none when nothing runs. */
export function activeAgent(ticketId: string, nodes: readonly AgentNode[]): AgentNode | null {
  const live = ticketAgents(ticketId, nodes).filter(n => !finished(n));
  return live.find(n => n.state === 'waiting_input') ?? live.at(-1) ?? null;
}

/** The last recorded change on the ticket or any of its agents (ISO time). */
export function lastEventAt(t: Ticket, nodes: readonly AgentNode[]): string {
  let at = t.updatedAt;
  for (const n of nodes) if (n.ticketId === t.id && n.updatedAt > at) at = n.updatedAt;
  return at;
}

export function isStale(bucket: TicketBucket, last: string, now: number): boolean {
  return bucket === 'running' && now - Date.parse(last) >= STALE_AFTER_MS;
}

export interface TicketRow { ticket: Ticket; bucket: TicketBucket; needs: InboxItem[]; word: string | null; agent: AgentNode | null; last: string }

/** Every ticket in its group, in display order: Needs you oldest waiting first; Running and Queued oldest first; Done newest first. */
export function ticketGroups(tickets: readonly Ticket[], nodes: readonly AgentNode[], items: readonly InboxItem[]): { bucket: TicketBucket; rows: TicketRow[] }[] {
  const rows: TicketRow[] = tickets.map(t => {
    const needs = ticketNeeds(t.id, items);
    return { ticket: t, bucket: ticketBucket(t, needs), needs, word: needWord(needs), agent: activeAgent(t.id, nodes), last: lastEventAt(t, nodes) };
  });
  const oldestNeed = (r: TicketRow) => r.needs.reduce((m, i) => (i.createdAt < m ? i.createdAt : m), r.ticket.updatedAt);
  const by = (b: TicketBucket) => rows.filter(r => r.bucket === b);
  return BUCKET_ORDER.map(bucket => ({
    bucket,
    rows: bucket === 'needs' ? by(bucket).sort((a, b) => oldestNeed(a).localeCompare(oldestNeed(b)))
      : bucket === 'done' ? by(bucket).sort((a, b) => b.ticket.updatedAt.localeCompare(a.ticket.updatedAt))
        : by(bucket).sort((a, b) => a.ticket.createdAt.localeCompare(b.ticket.createdAt)),
  })).filter(g => g.rows.length);
}

/**
 * Whether the owner's reply box shows under an agent's transcript: top-level agents only, when the agent is running, is
 * waiting for input (its row reads "Needs input" — the same state, not a different list), or is the CTO (its messages go
 * to the CTO chat). The server still refuses a message to a process that is not live, with a reason.
 */
export function replyBoxShown(n: AgentNode, running: readonly string[]): boolean {
  if (n.parentId !== null) return false;
  return n.kind === 'cto' || running.includes(n.id) || n.state === 'waiting_input';
}

// ------------------------------------------------------------------ the merge box

/** One line of the merge box (GitHub's): passed ✓, waiting (a required reviewer or check not run yet), for your approval, failed ✗. */
export type MergeLineState = 'passed' | 'waiting' | 'approval' | 'failed';
export interface MergeLine { state: MergeLineState; text: string }
export interface MergeBox {
  /** waiting: a required reviewer or the checks have not run; blocked: something failed; ready: only your approval is needed. */
  state: 'waiting' | 'blocked' | 'ready';
  /** The required reviewers that have not reviewed this output, by label ("Security"). */
  waitingFor: string[];
  lines: MergeLine[];
}

/** A reviewer key from a reason code (a rule role, else a reviewer kind) by its label: "Security", "ChatGPT reviewer". */
export const reviewerKeyLabel = (key: string) =>
  key in REVIEW_ROLE_LABEL ? REVIEW_ROLE_LABEL[key as ReviewRole] : `${REVIEWER_LABEL[key as ReviewerKind] ?? key} reviewer`;

/** Reason codes (server/orchestrator/mergePolicy.ts) by the line they make; any other code is for your approval. */
const WAITING_CODES = ['reviewer_missing', 'ci_pending'];
const FAILED_CODES = ['reviewer_changes', 'ci_failed', 'not_clean', 'git_error', 'repo_unavailable'];
const codeKind = (code: string) => code.split(':')[0];

/**
 * The merge box of a candidate waiting for the owner, from its explicit fields only: the checks and every review of the
 * output that passed (✓), then each reason the server recorded, by its code — waiting, failed, or for your approval —
 * with the server's own text. The state: waiting while any reason is a waiting one, else blocked while any failed,
 * else ready (your approval covers what is left).
 */
export function mergeBox(m: Pick<MergeCard, 'reasons' | 'reasonCodes' | 'reviews' | 'checks'>): MergeBox {
  const codes = m.reasonCodes.map(codeKind);
  const reasonFor = new Set(m.reasonCodes.filter(c => c.includes(':')).map(c => c.slice(c.indexOf(':') + 1)));
  const lines: MergeLine[] = [];
  if (m.checks?.status === 'passed') lines.push({ state: 'passed', text: 'Checks passed' });
  // One line per reviewer (its key: the rule role, else the kind): its latest review of this output (the server's order).
  const latest = new Map<string, MergeCard['reviews'][number]>();
  for (const r of m.reviews) latest.set(r.role ?? r.reviewer, r);
  for (const [key, r] of latest) {
    if (r.status === 'approved' && !reasonFor.has(key)) lines.push({ state: 'passed', text: `${reviewerLabel(r)} approved` });
  }
  const waitingFor: string[] = [];
  m.reasonCodes.forEach((code, i) => {
    const kind = codeKind(code);
    const text = m.reasons[i] ?? code;
    if (WAITING_CODES.includes(kind)) {
      if (kind === 'reviewer_missing') waitingFor.push(reviewerKeyLabel(code.slice(code.indexOf(':') + 1)));
      lines.push({ state: 'waiting', text });
    } else lines.push({ state: FAILED_CODES.includes(kind) ? 'failed' : 'approval', text });
  });
  const state = codes.some(c => WAITING_CODES.includes(c)) ? 'waiting' : codes.some(c => FAILED_CODES.includes(c)) ? 'blocked' : 'ready';
  return { state, waitingFor, lines };
}

/** The merge box's title: "Waiting for Security", "Waiting for Security and Designer", "Waiting for checks". */
export function mergeBoxTitle(b: MergeBox): string {
  if (b.state === 'blocked') return 'Merging is blocked';
  if (b.state === 'ready') return 'Ready to merge';
  if (!b.waitingFor.length) return 'Waiting for checks';
  const names = b.waitingFor.length > 1 ? `${b.waitingFor.slice(0, -1).join(', ')} and ${b.waitingFor.at(-1)}` : b.waitingFor[0];
  return `Waiting for ${names}`;
}
