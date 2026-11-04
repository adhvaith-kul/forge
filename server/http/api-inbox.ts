// The Inbox (docs/ARCHITECTURE.md §6.8): everything that waits for the owner in a project, as one list of explicit item
// kinds. Each kind is a stored state that an explicit event creates and another explicit event clears — nothing is
// inferred from text. The per-stage counts (the sidebar's "n to you", the browser tab's count, Build's needs-you) all
// come from this one list, so they can never disagree.
//
//   kind              waits while (created by)                                    cleared by
//   chapter_title     a room chapter is closing/proposed (owner closed it)        the owner confirms, edits or skips the title
//   document_version  a spec/tech/other document's head ≠ its approved version    the owner approves that version
//   design_version    a design document's head ≠ its approved version, or a       the owner approves the design (an
//                     screen's current version is not in the latest approval set   approval set: Approve design…)
//   knowledge         a knowledge item is proposed (propose_knowledge)            the owner approves or rejects it
//   decision          an agent's request_decision is open                         the owner answers or dismisses it
//   cto_question      the CTO's ask_owner question is open                        the owner answers it
//   worker_input      a Build agent's state is waiting_input                      the agent leaves that state (owner replies)
//   merge             a merge candidate's status is awaiting_owner                the owner merges or declines it
//   ticket_escalated  a ticket is escalated, or paused waiting for the owner      the escalation is resolved / pause ends
//   agent_failed      a Build root agent failed and is not dismissed              the owner dismisses it, or its ticket started a
//                                                                               later attempt (retried; the failure stays in the Log)
//   account           a provider used by this project's chats reports not ready   the provider reports ready
//   budget            Work paused because an owner budget was reached             the budget allows Work again after the owner
//                     (usage/budgets.ts: a refused Work start)                     changed it, or the local day rolled over
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import { findSection, type Artifacts } from '../core/artifacts.ts';
import type { Knowledge } from '../core/knowledge.ts';
import type { ChapterView } from '../core/rooms.ts';
import type { Decisions, DecisionOption } from '../core/decisions.ts';
import { answerDecision, DecisionError, type AnswerDeps } from '../core/decisions.ts';
import type { AgentNode } from '../orchestrator/types.ts';
import type { Question } from '../orchestrator/cto/memory.ts';
import type { QuestionBlock } from '../orchestrator/feedback.ts';
import type { ProviderAdapter } from '../providers/types.ts';
import type { RunConfigProposal } from '../run/config.ts';
import { DISMISSABLE, InboxMarkError, type InboxMarks } from '../core/inboxMarks.ts';

export type InboxStage = 'define' | 'design' | 'plan' | 'build';
export const INBOX_STAGES: InboxStage[] = ['define', 'design', 'plan', 'build'];
export const INBOX_KINDS = ['chapter_title', 'document_version', 'design_version', 'knowledge', 'decision', 'cto_question',
  'worker_input', 'merge', 'ticket_escalated', 'agent_failed', 'account', 'budget'] as const;
export type InboxKind = typeof INBOX_KINDS[number];

interface Base {
  /** Stable key: `<kind>:<record id>`. */
  id: string;
  /** The stage it belongs to; null for project-wide items (an account, knowledge added outside a chat). */
  stage: InboxStage | null;
  /** What waits (a question, a document title, a ticket). */
  title: string;
  /**
   * Where it is, after its stage, one segment per level from explicit fields: [chapter], [document vN], [document,
   * section title], [ticket], ['Settings', 'Budgets']… The page shows "Stage › a › b" with one separator.
   */
  where: string[];
  /** When it started waiting. */
  createdAt: string;
  /** Whether the owner may dismiss it (the fixed per-kind table, core/inboxMarks.ts DISMISSABLE); set on every listed item. */
  dismissable?: boolean;
  /** In the snoozed list: when it returns. */
  snoozedUntil?: string;
}
export type InboxItem = Base & (
  | { kind: 'chapter_title'; groupId: string; discussionId: string; n: number; state: 'closing' | 'proposed'; proposedTitle: string | null }
  | { kind: 'document_version'; documentId: string; versionId: string; number: number; approvedNumber: number | null; note: string }
  /** documentChanged: the head is not the approved version; screens: screens whose current version is not approved. */
  | { kind: 'design_version'; documentId: string; versionId: string; number: number; approvedNumber: number | null; note: string; documentChanged: boolean; screens: number }
  | { kind: 'knowledge'; itemId: string; kbKind: string; body: string }
  | { kind: 'decision'; requestId: string; participantId: string; options: DecisionOption[]; recommended: number | null; documentId: string | null; section: string | null; discussionId: string; runProposal?: RunConfigProposal;
      /** Other agents who asked the same through request_decision same_as (participant ids); answered together. */
      alsoAskedBy?: string[] }
  /** block: the blocked roadmap item the question resolves (§2.2a), with its current acceptance criteria for Relax. */
  | { kind: 'cto_question'; questionId: string; options: string[]; blocksTickets: string[]; runProposal?: RunConfigProposal; block?: QuestionBlock }
  | { kind: 'worker_input'; nodeId: string; ticketId: string | null; waitingFor: string | null }
  | { kind: 'merge'; mergeId: string; ticketId: string; reasons: string[] }
  | { kind: 'ticket_escalated'; ticketId: string; reason: string | null }
  | { kind: 'agent_failed'; nodeId: string; ticketId: string | null; error: string | null }
  | { kind: 'account'; provider: string; detail: string | null }
  /** Work paused: which limit was reached (scope project|global, period daily|total, unit output_tokens|cost_usd). */
  | { kind: 'budget'; pauseId: string; scope: 'project' | 'global'; period: 'daily' | 'total'; unit: 'output_tokens' | 'cost_usd'; limit: number; spent: number }
);

export interface InboxCounts { define: number; design: number; plan: number; build: number; project: number; total: number }
/** items: what waits now (the counts are theirs); snoozed: items the owner snoozed, soonest return first. Dismissed items are in neither. */
export interface InboxView { items: InboxItem[]; snoozed: InboxItem[]; counts: InboxCounts }
/** Every project's Inbox in one list (B1, "All projects"): each item names its project; the same counting per project. */
export interface AllInboxView {
  items: (InboxItem & { projectId: string })[];
  snoozed: (InboxItem & { projectId: string })[];
  counts: InboxCounts;
  /** Each active project's "n to you" (its own Inbox total), by project id. */
  byProject: Record<string, number>;
}

export interface InboxDeps {
  store: Store;
  artifacts: Artifacts;
  kb: Knowledge;
  decisions: Decisions;
  /** The project's rooms and their chapters (core/rooms.ts). */
  rooms: (projectId: string) => { stage: InboxStage; name: string; group: { id: string }; chapters: ChapterView[] }[];
  ctoQuestions: (projectId: string) => Question[];
  /** The blocked roadmap item a CTO question resolves (orchestrator/feedback.ts), if any. */
  questionBlock?: (questionId: string) => QuestionBlock | undefined;
  agents: (projectId: string) => AgentNode[];
  tickets: (projectId: string) => { id: string; title: string; state: { phase: string; paused: { reason: string } | null; attempt?: number }; escalation: { reason?: string } | null; updatedAt: string }[];
  merges: (projectId: string) => { id: string; ticketId: string; ticketTitle: string; reasons: string[]; createdAt: string }[];
  providers: ProviderAdapter[];
  /** Why the project's Codex agents cannot start on the app's own Codex profile (codexProfile.ts), when the project uses Codex. */
  codexAgents?: (projectId: string) => Promise<{ detail: string } | undefined>;
  /** The project's open budget pause (usage/budgets.ts), if Work is paused because a budget was reached. */
  budgetPause?: (projectId: string) => { id: string; scope: 'project' | 'global'; period: 'daily' | 'total'; unit: 'output_tokens' | 'cost_usd'; limit: number; spent: number; createdAt: string } | undefined;
  /**
   * What an approval of a design document would add (core/mockups.ts pending): whether its head is unapproved and the
   * screens whose current version is not in the latest approval set. Without it, design documents count by version only.
   */
  designPending?: (documentId: string) => { document: boolean; screens: { createdAt: string }[] };
  /** The owner answered or dismissed a decision request through the routes below. */
  answer?: Omit<AnswerDeps, 'decisions' | 'store' | 'kb'>;
  /** The run configuration proposal a decision request or CTO question carries (server/run/tools.ts), shown with it. */
  runProposal?: { byDecision(id: string): RunConfigProposal | undefined; byQuestion(id: string): RunConfigProposal | undefined };
  /** The owner's snoozes and dismissals (core/inboxMarks.ts); without it nothing is snoozed or dismissed. */
  marks?: InboxMarks;
  /** A mark changed in a project (the app emits inbox.updated so open Inboxes refetch). */
  marked?: (projectId: string) => void;
}

const withProposal = (p: RunConfigProposal | undefined) => (p ? { runProposal: p } : {});

const DOC_STAGE: Record<string, InboxStage> = { spec: 'define', design: 'design', tech: 'plan' };
const PROVIDER_LABEL: Record<string, string> = { 'codex-agents': 'Codex for agents', chatgpt: 'ChatGPT', 'claude-cli': 'Claude', openrouter: 'OpenRouter', fake: 'Fake provider' };

/** Every item waiting for the owner in a project, grouped in stage order (project-wide last), oldest first within a stage. */
export async function inboxItems(d: InboxDeps, projectId: string, now = new Date()): Promise<InboxView> {
  const items: InboxItem[] = [];
  const groups = new Map(d.store.groups(projectId, true).map(g => [g.id, g]));
  const stageOfGroup = (groupId: string | null | undefined): InboxStage | null => {
    const s = groupId ? groups.get(groupId)?.stage : undefined;
    return s === 'define' || s === 'design' || s === 'plan' ? s : null;
  };
  const discussionGroup = (discussionId: string | null) => (discussionId ? d.store.discussion(discussionId)?.groupId ?? null : null);
  const rooms = d.rooms(projectId);
  const chapterLabel = (discussionId: string | null): string => {
    if (!discussionId) return '';
    for (const r of rooms) {
      const c = r.chapters.find(x => x.id === discussionId);
      if (c) return c.state === 'closed' && c.title ? c.title : `Chapter ${c.n}`;
    }
    return d.store.discussion(discussionId)?.topic || '';
  };

  // Chapters waiting for the owner to confirm their title.
  for (const r of rooms) {
    for (const c of r.chapters) {
      if (c.state !== 'closing' && c.state !== 'proposed') continue;
      items.push({ id: `chapter_title:${c.id}`, kind: 'chapter_title', stage: r.stage, title: c.state === 'closing' ? `Chapter ${c.n} closed · title being proposed` : c.proposedTitle ? `“${c.proposedTitle}”` : `Chapter ${c.n} needs a title`,
        where: [`Chapter ${c.n}`], createdAt: c.closedAt ?? c.createdAt, groupId: r.group.id, discussionId: c.id, n: c.n, state: c.state, proposedTitle: c.proposedTitle });
    }
  }

  // Document versions to approve (the head is not the approved version); for a design, also screens changed since its
  // latest approval set.
  for (const a of d.artifacts.list(projectId)) {
    if (!a.headVersionId) continue;
    const head = d.artifacts.version(a.headVersionId)!;
    const approved = a.approvedVersionId ? d.artifacts.version(a.approvedVersionId) : undefined;
    const stage = stageOfGroup(a.groupId ?? discussionGroup(a.discussionId)) ?? DOC_STAGE[a.kind] ?? null;
    if (a.kind === 'design' && d.designPending) {
      const p = d.designPending(a.id);
      if (!p.document && !p.screens.length) continue;
      const since = [...(p.document ? [head.createdAt] : []), ...p.screens.map(s => s.createdAt)].sort()[0];
      const n = p.screens.length;
      const screens = n ? `${n} screen${n === 1 ? '' : 's'} to approve` : '';
      items.push({ id: `design_version:${a.id}`, kind: 'design_version', stage, title: a.title,
        where: [p.document ? `${a.title} v${head.number}${screens ? ` · ${screens}` : ''}` : `${a.title} · ${screens}`], createdAt: since,
        documentId: a.id, versionId: head.id, number: head.number, approvedNumber: approved?.number ?? null, note: head.note, documentChanged: p.document, screens: n });
      continue;
    }
    if (a.headVersionId === a.approvedVersionId) continue;
    const kind = a.kind === 'design' ? 'design_version' as const : 'document_version' as const;
    const base = { id: `${kind}:${a.id}`, stage, title: a.title, where: [`${a.title} v${head.number}`], createdAt: head.createdAt, documentId: a.id, versionId: head.id,
      number: head.number, approvedNumber: approved?.number ?? null, note: head.note };
    items.push(kind === 'design_version' ? { ...base, kind, documentChanged: true, screens: 0 } : { ...base, kind });
  }

  // Knowledge proposed by agents.
  for (const i of d.kb.list(projectId, { status: ['proposed'] })) {
    items.push({ id: `knowledge:${i.id}`, kind: 'knowledge', stage: stageOfGroup(discussionGroup(i.discussionId)), title: i.title,
      where: [chapterLabel(i.discussionId) || 'Knowledge'], createdAt: i.createdAt, itemId: i.id, kbKind: i.kind, body: i.body });
  }

  // Decisions requested by agents.
  for (const r of d.decisions.list(projectId, 'open')) {
    const doc = r.documentId ? d.artifacts.get(r.documentId) : undefined;
    // The section by its own heading title (the stored path repeats the document's title heading and uses ">"): looked
    // up in the document's current text with findSection, the rule agents' section paths resolve by everywhere; a
    // section that no longer exists is left out.
    const head = doc?.headVersionId ? d.artifacts.version(doc.headVersionId) : undefined;
    const section = r.section && head ? findSection(head.content, r.section) : undefined;
    items.push({ id: `decision:${r.id}`, kind: 'decision', stage: stageOfGroup(r.groupId), title: r.question,
      where: doc ? [doc.title, ...(section && section.level > 0 ? [section.title] : [])] : [chapterLabel(r.discussionId)].filter(Boolean), createdAt: r.createdAt,
      requestId: r.id, participantId: r.participantId, options: r.options, recommended: r.recommended, documentId: r.documentId, section: r.section,
      discussionId: r.discussionId, ...withProposal(d.runProposal?.byDecision(r.id)),
      ...((ids => (ids.length ? { alsoAskedBy: ids } : {}))([...new Set(d.decisions.linked(r.id).map(x => x.participantId))])) });
  }

  // Build: the CTO's questions, agents waiting for input, merges, escalations and failures (the same rules Build used).
  const tickets = d.tickets(projectId);
  const ticketTitle = (id: string | null) => (id ? tickets.find(t => t.id === id)?.title ?? id : null);
  for (const q of d.ctoQuestions(projectId)) {
    items.push({ id: `cto_question:${q.id}`, kind: 'cto_question', stage: 'build', title: q.text, where: ['CTO'], createdAt: q.createdAt,
      questionId: q.id, options: q.options, blocksTickets: q.blocksTickets, ...withProposal(d.runProposal?.byQuestion(q.id)),
      ...((b => (b ? { block: b } : {}))(d.questionBlock?.(q.id))) });
  }
  const nodes = d.agents(projectId);
  for (const n of nodes.filter(x => x.state === 'waiting_input')) {
    items.push({ id: `worker_input:${n.id}`, kind: 'worker_input', stage: 'build', title: `${n.name} is waiting for your input`,
      where: [ticketTitle(n.ticketId) ?? n.name], createdAt: n.updatedAt, nodeId: n.id, ticketId: n.ticketId, waitingFor: n.waitingFor });
  }
  for (const m of d.merges(projectId)) {
    items.push({ id: `merge:${m.id}`, kind: 'merge', stage: 'build', title: `Merge ${m.ticketTitle}`, where: [m.ticketTitle], createdAt: m.createdAt,
      mergeId: m.id, ticketId: m.ticketId, reasons: m.reasons });
  }
  for (const t of tickets.filter(x => x.state.phase === 'escalated' || x.state.paused?.reason === 'waiting_for_owner')) {
    items.push({ id: `ticket_escalated:${t.id}`, kind: 'ticket_escalated', stage: 'build',
      title: t.state.phase === 'escalated' ? `${t.title} was escalated to you` : `${t.title} is waiting for you`, where: [t.title], createdAt: t.updatedAt,
      ticketId: t.id, reason: t.escalation?.reason ?? null });
  }
  // A failure whose ticket already started a later attempt was handled (retried): it is not the owner's to act on.
  const retried = (n: AgentNode) => {
    const t = n.ticketId ? tickets.find(x => x.id === n.ticketId) : undefined;
    return !!t && t.state.attempt !== undefined && n.ticketAttempt != null && t.state.attempt > n.ticketAttempt;
  };
  for (const n of nodes.filter(x => x.parentId === null && x.state === 'failed' && !x.dismissedAt && !retried(x))) {
    items.push({ id: `agent_failed:${n.id}`, kind: 'agent_failed', stage: 'build', title: `${n.name} failed`, where: [ticketTitle(n.ticketId) ?? n.name],
      createdAt: n.endedAt ?? n.updatedAt, nodeId: n.id, ticketId: n.ticketId, error: n.error });
  }

  // Work paused because an owner budget was reached: one item per project while the pause is open.
  const bp = d.budgetPause?.(projectId);
  if (bp) {
    const project = d.store.project(projectId)?.name ?? 'this project';
    const which = `${bp.scope === 'global' ? 'all projects\' ' : ''}${bp.period} budget`;
    items.push({ id: `budget:${bp.id}`, kind: 'budget', stage: 'build', title: `Work paused in ${project}: ${which} reached`, where: ['Settings', 'Budgets'],
      createdAt: bp.createdAt, pauseId: bp.id, scope: bp.scope, period: bp.period, unit: bp.unit, limit: bp.limit, spent: bp.spent });
  }

  // Accounts: providers used by an active participant of this project's chats that report not ready.
  const used = new Set<string>();
  for (const g of d.store.groups(projectId)) for (const p of d.store.participants(g.id)) if (p.active) used.add(p.provider);
  for (const p of d.providers.filter(x => used.has(x.id))) {
    const s = await p.status().catch(e => ({ ready: false, detail: (e as Error).message }));
    if (s.ready) continue;
    items.push({ id: `account:${p.id}`, kind: 'account', stage: null, title: `${PROVIDER_LABEL[p.id] ?? p.id} isn't ready`, where: ['Settings', 'Accounts'],
      createdAt: new Date(0).toISOString(), provider: p.id, detail: 'detail' in s && typeof s.detail === 'string' ? s.detail : null });
  }

  // Codex for agents: the app's own Codex profile is not ready and this project uses Codex agents.
  const cx = await d.codexAgents?.(projectId).catch(e => ({ detail: (e as Error).message }));
  if (cx) items.push({ id: 'account:codex-agents', kind: 'account', stage: null, title: `${PROVIDER_LABEL['codex-agents']} isn't ready`, where: ['Settings', 'Accounts'],
    createdAt: new Date(0).toISOString(), provider: 'codex-agents', detail: cx.detail });

  const order = (s: InboxStage | null) => (s ? INBOX_STAGES.indexOf(s) : INBOX_STAGES.length);
  items.sort((a, b) => order(a.stage) - order(b.stage) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const i of items) i.dismissable = DISMISSABLE[i.kind];
  return applyMarks(d, projectId, items, now);
}

/**
 * The owner's marks applied (fixed rules): a mark whose item no longer waits, or a snooze whose time has come, is deleted
 * first; then a dismissed item is left out, a snoozed one goes to `snoozed` (soonest return first) and the rest are the
 * list — and the counts are the list's only.
 */
function applyMarks(d: InboxDeps, projectId: string, all: InboxItem[], now: Date): InboxView {
  if (!d.marks) return { items: all, snoozed: [], counts: inboxCounts(all) };
  d.marks.prune(projectId, new Set(all.map(i => i.id)), now);
  const marks = d.marks.list(projectId);
  const items: InboxItem[] = [];
  const snoozed: InboxItem[] = [];
  for (const i of all) {
    const m = marks.get(i.id);
    if (m?.dismissedAt) continue;
    if (m?.snoozedUntil) snoozed.push({ ...i, snoozedUntil: m.snoozedUntil });
    else items.push(i);
  }
  snoozed.sort((a, b) => a.snoozedUntil!.localeCompare(b.snoozedUntil!) || a.id.localeCompare(b.id));
  return { items, snoozed, counts: inboxCounts(items) };
}

/** Every active project's Inbox (the switcher's "n to you" and the Inbox's All projects scope), in project order. */
export async function allInboxItems(d: InboxDeps, now = new Date()): Promise<AllInboxView> {
  const views = await Promise.all(d.store.projects().map(async p => ({ projectId: p.id, view: await inboxItems(d, p.id, now) })));
  const order = (s: InboxStage | null) => (s ? INBOX_STAGES.indexOf(s) : INBOX_STAGES.length);
  const items = views.flatMap(v => v.view.items.map(i => ({ ...i, projectId: v.projectId })));
  // One list grouped by stage like a project's, oldest first within a stage (project order breaks ties).
  items.sort((a, b) => order(a.stage) - order(b.stage) || a.createdAt.localeCompare(b.createdAt));
  const snoozed = views.flatMap(v => v.view.snoozed.map(i => ({ ...i, projectId: v.projectId })))
    .sort((a, b) => a.snoozedUntil!.localeCompare(b.snoozedUntil!));
  return { items, snoozed, counts: inboxCounts(items), byProject: Object.fromEntries(views.map(v => [v.projectId, v.view.counts.total])) };
}

export function inboxCounts(items: Pick<InboxItem, 'stage'>[]): InboxCounts {
  const c: InboxCounts = { define: 0, design: 0, plan: 0, build: 0, project: 0, total: items.length };
  for (const i of items) if (i.stage) c[i.stage]++; else c.project++;
  return c;
}

export function registerInboxRoutes(r: Router, d: InboxDeps) {
  r.get('/projects/:id/inbox', async ({ params }) => {
    if (!d.store.project(params.id)) throw new HttpError(404, 'Project not found.');
    return inboxItems(d, params.id);
  });
  r.get('/inbox', () => allInboxItems(d));

  // Snooze and dismiss (core/inboxMarks.ts): only an item that waits now; dismiss only a kind the fixed table allows.
  const waiting = async (projectId: string, itemId: unknown) => {
    if (!d.store.project(projectId)) throw new HttpError(404, 'Project not found.');
    if (!d.marks) throw new HttpError(501, 'Snooze and dismiss are not available.');
    if (typeof itemId !== 'string' || !itemId) throw new HttpError(400, 'itemId is required.');
    const view = await inboxItems(d, projectId);
    const item = [...view.items, ...view.snoozed].find(i => i.id === itemId);
    if (!item) throw new HttpError(404, 'This item no longer waits for you. Refresh the Inbox.');
    return item;
  };
  const mark = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof InboxMarkError) throw new HttpError(e.status, e.message); throw e; }
  };
  r.post('/projects/:id/inbox/snooze', async ({ params, body }) => {
    const item = await waiting(params.id, body?.itemId);
    mark(() => d.marks!.snooze(params.id, item.id, String(body?.until ?? '')));
    d.marked?.(params.id);
    return inboxItems(d, params.id);
  });
  r.post('/projects/:id/inbox/unsnooze', async ({ params, body }) => {
    const item = await waiting(params.id, body?.itemId);
    d.marks!.unsnooze(params.id, item.id);
    d.marked?.(params.id);
    return inboxItems(d, params.id);
  });
  r.post('/projects/:id/inbox/dismiss', async ({ params, body }) => {
    const item = await waiting(params.id, body?.itemId);
    if (!DISMISSABLE[item.kind]) throw new HttpError(409, 'Approvals, merges and questions an agent waits on can\'t be dismissed. Act on it, or snooze it.');
    d.marks!.dismiss(params.id, item.id);
    d.marked?.(params.id);
    return inboxItems(d, params.id);
  });
  r.get('/projects/:id/decisions', ({ params, query }) => {
    if (!d.store.project(params.id)) throw new HttpError(404, 'Project not found.');
    const status = query.get('status');
    return { decisions: d.decisions.list(params.id, status === 'open' || status === 'answered' || status === 'dismissed' ? status : undefined) };
  });
  const wrap = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof DecisionError) throw new HttpError(e.status, e.message); throw e; }
  };
  r.post('/decisions/:id/answer', ({ params, body }) => {
    if (!d.answer) throw new HttpError(501, 'Answering is not available.');
    return wrap(() => answerDecision({ ...d.answer!, decisions: d.decisions, store: d.store, kb: d.kb }, params.id, body ?? {}));
  });
  r.post('/decisions/:id/dismiss', ({ params }) => wrap(() => {
    const req = d.decisions.dismiss(params.id);
    d.answer?.onResolved?.(req, null);
    d.answer?.changed(req.projectId);
    return { request: req };
  }));
}
