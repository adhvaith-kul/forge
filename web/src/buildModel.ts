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
import { TERMINAL_STATES, type AgentNode, type InboxItem, type Ticket } from './types.ts';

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

/** The word on a Needs you row: the first waiting item's kind, in a fixed priority. */
const NEED_WORD: [InboxItem['kind'], string][] = [
  ['merge', 'merge'], ['cto_question', 'answer'], ['worker_input', 'reply'], ['ticket_escalated', 'escalated'], ['agent_failed', 'failed'],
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
