// The org chart's view of agent nodes: the reducer's nodes plus explicit facts from the ticket procedure's own records
// (docs/ORCHESTRATOR.md §4). Nothing is inferred from text: a reviewer's verdict comes from its recorded review, a
// worker's output number from the recorded outputs (or the ticket's current output while it is still working), and who
// stopped a process from the app's `stop_requested` event.
import type { AgentNode, NodeReview } from './types.ts';
import type { OutputRow, ReviewRow } from './controller.ts';
import type { Ticket } from './tickets.ts';

export interface NodeViewDeps {
  reviews(ticketId: string): ReviewRow[];
  outputs(ticketId: string): OutputRow[];
  ticket(ticketId: string): Ticket | undefined;
  /** The latest stop request's `by` for a root (nodes recorded before `stoppedBy` existed). */
  stopRequestedBy(rootId: string): AgentNode['stoppedBy'];
}

/** Recorded review status → the verdict shown; running, skipped and cancelled reviews have no verdict yet. */
const VERDICT: Partial<Record<ReviewRow['status'], NodeReview['verdict']>> = { approved: 'approve', changes: 'request_changes', failed: 'failed' };

export function reviewOf(r: ReviewRow): NodeReview | null {
  const verdict = VERDICT[r.status];
  if (!verdict) return null;
  return { id: r.id, reviewer: r.reviewer, output: r.output, role: r.role ?? null, verdict, findings: r.verdict?.findings.length ?? 0, flaggedForOwner: r.verdict?.flag_for_owner === true };
}

const TERMINAL = new Set(['completed', 'failed', 'stopped', 'interrupted']);

/** Adds `review` (reviewers), the current `ticketOutput` (workers) and `stoppedBy` (older nodes) from explicit records. */
export function decorateNodes(nodes: AgentNode[], deps: NodeViewDeps): AgentNode[] {
  const cache = new Map<string, { reviews: ReviewRow[]; outputs: OutputRow[]; ticket?: Ticket }>();
  const of = (ticketId: string) => {
    let c = cache.get(ticketId);
    if (!c) { c = { reviews: deps.reviews(ticketId), outputs: deps.outputs(ticketId), ticket: deps.ticket(ticketId) }; cache.set(ticketId, c); }
    return c;
  };
  return nodes.map(n => {
    let out = n;
    if (n.stoppedBy == null && n.parentId === null && n.meta.stopRequested === true) out = { ...out, stoppedBy: deps.stopRequestedBy(n.rootId) };
    if (!n.ticketId || n.parentId !== null) return out;
    const c = of(n.ticketId);
    if (n.kind === 'reviewer') {
      const row = c.reviews.filter(r => r.nodeId === n.id).at(-1);
      out = { ...out, review: row ? reviewOf(row) : null };
    } else if (n.kind === 'worker') {
      // While its attempt is the ticket's current one and it is still live in the working phase, it works on the
      // ticket's current output; otherwise the last output it committed.
      const t = c.ticket;
      const live = t && !TERMINAL.has(n.state) && n.ticketAttempt === t.state.attempt && t.state.phase === 'working';
      const committed = c.outputs.filter(o => o.workerNodeId === n.id).at(-1)?.output ?? null;
      out = { ...out, ticketOutput: live ? t!.state.output : committed ?? n.ticketOutput };
    }
    return out;
  });
}

/** The ticket list's summary of the current output: its checks, each reviewer's verdict and the merge status. */
export interface TicketLatest {
  attempt: number; output: number;
  checks: 'running' | 'passed' | 'failed' | 'not_configured' | null;
  reviews: { reviewer: string; role: string | null; nodeId: string | null; verdict: NodeReview['verdict'] | 'pending' }[];
  mergeStatus: 'awaiting_owner' | 'ready_to_merge' | 'merging' | 'merged' | null;
}
export interface TicketLatestDeps {
  view(ticketId: string): { outputs: OutputRow[]; checks: { attempt: number; output: number; status: TicketLatest['checks'] }[]; reviews: ReviewRow[];
    merges: { status: string }[] };
}
const MERGE_SHOWN = new Set(['awaiting_owner', 'ready_to_merge', 'merging', 'merged']);

export function ticketLatest(t: Ticket, deps: TicketLatestDeps): TicketLatest {
  const v = deps.view(t.id);
  const { attempt, output } = t.state;
  const same = (x: { attempt: number; output: number }) => x.attempt === attempt && x.output === output;
  const checks = v.checks.filter(same).at(-1)?.status ?? null;
  // The latest review per reviewer slot (reviewer kind + node) for this output, in the order they were requested.
  const latest = new Map<string, ReviewRow>();
  for (const r of v.reviews.filter(same)) if (r.status !== 'cancelled' && r.status !== 'skipped') latest.set(`${r.reviewer}:${r.role ?? ''}:${r.nodeId ?? r.id}`, r);
  const reviews = [...latest.values()].map(r => ({ reviewer: r.reviewer, role: r.role ?? null, nodeId: r.nodeId, verdict: (reviewOf(r)?.verdict ?? 'pending') as TicketLatest['reviews'][number]['verdict'] }));
  const m = v.merges.at(-1);
  return { attempt, output, checks, reviews, mergeStatus: m && MERGE_SHOWN.has(m.status) ? m.status as TicketLatest['mergeStatus'] : null };
}
