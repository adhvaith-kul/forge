// The org chart's view of agent nodes: the reducer's nodes plus explicit facts from the ticket procedure's own records
// (docs/ORCHESTRATOR.md §4). Nothing is inferred from text: a reviewer's verdict comes from its recorded review, a
// worker's output number from the recorded outputs (or the ticket's current output while it is still working), and who
// stopped a process from the app's `stop_requested` event.
import type { AgentNode, NodeReview } from './types.ts';
import type { Finding } from './contracts.ts';
import type { OutputRow, ReviewRow } from './controller.ts';
import type { Ticket } from './tickets.ts';

export interface NodeViewDeps {
  reviews(ticketId: string): ReviewRow[];
  outputs(ticketId: string): OutputRow[];
  ticket(ticketId: string): Ticket | undefined;
  /** The latest stop request's `by` for a root (nodes recorded before `stoppedBy` existed). */
  stopRequestedBy(rootId: string): AgentNode['stoppedBy'];
  /** The reported default effort for a harness + model (orchestrator/modelEfforts.ts); absent = not decorated. */
  effortDefault?(harness: string, model: string | null): { value: string | null; source: string };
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
  // Explicit counts: a root's direct sub-agents (the chart shows them as a badge, not as boxes).
  const kids = new Map<string, number>();
  for (const n of nodes) if (n.parentId) kids.set(n.parentId, (kids.get(n.parentId) ?? 0) + 1);
  return nodes.map(n => {
    let out = n;
    if (n.parentId === null && n.kind !== 'cto') out = { ...out, subagentCount: kids.get(n.id) ?? 0 };
    if (n.stoppedBy == null && n.parentId === null && n.meta.stopRequested === true) out = { ...out, stoppedBy: deps.stopRequestedBy(n.rootId) };
    // Started without an effort: show what the model runs at by default, only as its harness reports it.
    if (deps.effortDefault && n.effortRequested == null && n.effortObserved == null && n.kind !== 'subagent') {
      out = { ...out, effortDefault: deps.effortDefault(n.harness, n.modelObserved ?? n.modelRequested) };
    }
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
  reviews: { reviewer: string; role: string | null; nodeId: string | null; verdict: NodeReview['verdict'] | 'pending'; findings: number; flaggedForOwner: boolean }[];
  mergeStatus: 'awaiting_owner' | 'ready_to_merge' | 'merging' | 'merged' | null;
  /** The ticket's latest QA run (S4): its status, the red check's outcome and acceptance criteria covered (explicit report fields). */
  qa: TicketQa | null;
}
export interface TicketQa {
  status: 'running' | 'red' | 'satisfied' | 'failed' | 'cancelled' | 'skipped';
  /** red = the new tests failed on the base as required; satisfied = they passed (criteria already met); null = not run yet. */
  redCheck: 'failed_as_expected' | 'passed_unexpectedly' | null;
  covered: number; total: number;
}
export interface QaRunLike { status: TicketQa['status']; report: { criteriaCovered: number[]; notCovered: unknown[]; alreadySatisfied?: unknown[] } | null }
export interface TicketLatestDeps {
  view(ticketId: string): { outputs: OutputRow[]; checks: { attempt: number; output: number; status: TicketLatest['checks'] }[]; reviews: ReviewRow[];
    merges: { status: string }[] };
  /** The ticket's QA runs, oldest first (S4); none when the specialists are not wired. */
  qaRuns?(ticketId: string): QaRunLike[];
}

/** The latest QA run in the chart's terms (explicit fields of the run and its typed report only). */
export function qaSummary(runs: QaRunLike[]): TicketQa | null {
  const r = runs.at(-1);
  if (!r) return null;
  const covered = r.report?.criteriaCovered.length ?? 0;
  const total = r.report ? covered + r.report.notCovered.length : 0;
  const redCheck = r.status === 'red' ? 'failed_as_expected' : r.status === 'satisfied' ? 'passed_unexpectedly' : null;
  return { status: r.status, redCheck, covered, total };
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
  const reviews = [...latest.values()].map(r => {
    const rv = reviewOf(r);
    return { reviewer: r.reviewer, role: r.role ?? null, nodeId: r.nodeId, verdict: (rv?.verdict ?? 'pending') as TicketLatest['reviews'][number]['verdict'],
      findings: rv?.findings ?? 0, flaggedForOwner: rv?.flaggedForOwner ?? false };
  });
  const m = v.merges.at(-1);
  return { attempt, output, checks, reviews, mergeStatus: m && MERGE_SHOWN.has(m.status) ? m.status as TicketLatest['mergeStatus'] : null,
    qa: qaSummary(deps.qaRuns?.(t.id) ?? []) };
}

// ------------------------------------------------------------------------------------------------ the ticket's context

/** A roadmap link as the ticket pane shows it (document title resolved). */
export interface LinkSummary { ref: string; section: string | null; version: number | null; title: string | null }
/** The ticket's roadmap item, for the chart's side pane header. */
export interface ItemSummary { id: string; title: string; stage: string; acceptance: string[]; hasUi: boolean; specLink: LinkSummary | null; designLink: LinkSummary | null }
/** What the ticket waits on from the owner: an open CTO question that blocks it, or an agent waiting for input. */
export interface WaitingQuestion { source: 'cto' | 'agent'; text: string; questionId: string | null; nodeId: string | null }
export interface TicketContext { waitingQuestion: WaitingQuestion | null; mergeReasons: string[]; item: ItemSummary | null }
export interface TicketContextDeps {
  openQuestions(projectId: string): { id: string; text: string; blocksTickets: string[] }[];
  /** The ticket's agents (roots and sub-agents) as the reducer recorded them. */
  agents(ticketId: string): AgentNode[];
  /** The latest undecided merge candidate's reasons (why it waits for the owner), if any. */
  mergeReasons(ticketId: string): string[];
  item(itemId: string): { id: string; title: string; status: string; hasUi: boolean; acceptance: string[];
    links: { type: string; ref: string; section?: string; version?: number }[] } | undefined;
  stageOf(i: { status: string; hasUi: boolean }): string;
  docTitle(id: string): string | null;
}

/** The ticket's context from explicit records: the blocking question, the merge's reasons and its roadmap item. */
export function ticketContext(t: Ticket, deps: TicketContextDeps): TicketContext {
  const q = deps.openQuestions(t.projectId).find(x => x.blocksTickets.includes(t.id));
  const waitingAgent = deps.agents(t.id).find(n => n.state === 'waiting_input' && n.waitingFor);
  const waitingQuestion: WaitingQuestion | null = q ? { source: 'cto', text: q.text, questionId: q.id, nodeId: null }
    : waitingAgent ? { source: 'agent', text: waitingAgent.waitingFor!, questionId: null, nodeId: waitingAgent.id } : null;
  const it = deps.item(t.roadmapItemId);
  const link = (type: string): LinkSummary | null => {
    const l = it?.links.filter(x => x.type === type).at(-1);
    return l ? { ref: l.ref, section: l.section ?? null, version: l.version ?? null, title: deps.docTitle(l.ref) } : null;
  };
  const item: ItemSummary | null = it ? { id: it.id, title: it.title, stage: deps.stageOf(it), acceptance: it.acceptance, hasUi: it.hasUi,
    specLink: link('spec'), designLink: link('design') } : null;
  return { waitingQuestion, mergeReasons: deps.mergeReasons(t.id), item };
}

// ------------------------------------------------------------------------------------------------ the outputs timeline

/** One output of one attempt: its commit, checks and every review with its findings (GET /tickets/:id). */
export interface OutputTimelineEntry {
  attempt: number; output: number; commit: string | null; at: string | null; filesChanged: number | null; diffStat: string | null;
  workerNodeId: string | null; report: unknown;
  /** "conflict": produced only to resolve conflicts with a moved base (not counted toward the output limit, §3.7f). */
  reason: 'conflict' | null;
  checks: { status: string; commands: { command: string; exitCode: number | null; timedOut: boolean }[]; tail: string | null } | null;
  reviews: { id: string; reviewer: string; role: string | null; model: string; nodeId: string | null; status: string;
    verdict: NodeReview['verdict'] | 'pending' | null; findings: Finding[]; flaggedForOwner: boolean; flagReason: string | null; error: string | null }[];
}
export interface TimelineDeps {
  outputs: OutputRow[]; reviews: ReviewRow[];
  checks: { attempt: number; output: number; status: string; results: { command: string; exitCode: number | null; timedOut: boolean; tail?: string }[] }[];
  merges: { attempt: number; output: number; diffStat: string | null; changedPaths: string[] }[];
}

/** Every output of every attempt, oldest first, with its checks and reviews (explicit records only). */
export function outputsTimeline(d: TimelineDeps): OutputTimelineEntry[] {
  const keys = new Map<string, { attempt: number; output: number }>();
  for (const x of [...d.outputs, ...d.reviews, ...d.checks]) keys.set(`${x.attempt}:${x.output}`, { attempt: x.attempt, output: x.output });
  const order = [...keys.values()].filter(k => k.output > 0).sort((a, b) => a.attempt - b.attempt || a.output - b.output);
  return order.map(({ attempt, output }) => {
    const same = (x: { attempt: number; output: number }) => x.attempt === attempt && x.output === output;
    const o = d.outputs.filter(same).at(-1);
    const c = d.checks.filter(same).at(-1);
    const m = d.merges.filter(same).at(-1);
    const tail = c?.results.map(r => r.tail ?? '').filter(Boolean).join('\n').slice(-4000) || null;
    return {
      attempt, output, commit: o?.commitSha ?? null, at: o?.createdAt ?? null, filesChanged: m ? m.changedPaths.length : o?.changedPaths ? o.changedPaths.length : null, diffStat: m?.diffStat ?? null,
      reason: o?.reason ?? null,
      workerNodeId: o?.workerNodeId ?? null, report: o?.report ?? null,
      checks: c ? { status: c.status, commands: c.results.map(r => ({ command: r.command, exitCode: r.exitCode, timedOut: r.timedOut })), tail } : null,
      reviews: d.reviews.filter(same).filter(r => r.status !== 'cancelled' && r.status !== 'skipped').map(r => {
        const rv = reviewOf(r);
        return { id: r.id, reviewer: r.reviewer, role: r.role ?? null, model: r.model, nodeId: r.nodeId, status: r.status,
          verdict: rv?.verdict ?? (r.status === 'running' ? 'pending' : null), findings: r.verdict?.findings ?? [],
          flaggedForOwner: r.verdict?.flag_for_owner === true, flagReason: r.verdict?.flag_reason ?? null, error: r.error };
      }),
    };
  });
}
