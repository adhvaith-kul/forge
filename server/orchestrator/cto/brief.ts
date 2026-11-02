// The CTO's opening brief and its wake messages, rendered by code from the database (docs/ORCHESTRATOR.md §3.2).
// Never summarised by a model: every line is a record or a field copied from one.
import { securityReviewer, type OrchSettings } from '../settings.ts';
import type { Store } from '../../core/store.ts';
import type { Roadmap, TreeNode } from '../../core/roadmap.ts';
import { renderTree, renderWaiting } from '../../core/roadmapTools.ts';
import { untrusted } from '../../core/tools.ts';
import type { AgentStore } from '../store.ts';
import type { Tickets, Ticket } from '../tickets.ts';
import { TERMINAL_STATES, type AgentNode } from '../types.ts';
import type { CtoEvent, CtoMemory } from './memory.ts';
import type { BuildDocuments } from '../documents.ts';
import type { Db } from '../../db/index.ts';

/** The brief's sections, in order. Every fresh session gets exactly these, each one present even when empty. */
export const BRIEF_SECTIONS = [
  'Project charter',
  'Roadmap and tickets',
  'Reviews and merging',
  'Active agents',
  'Open questions to the owner',
  'Decisions',
  'Your notes',
  'Your recent status posts',
] as const;

export const BRIEF_LATEST_DECISIONS = 20;
export const BRIEF_STATUS_POSTS = 5;

export interface BriefDeps {
  store: Store; roadmap: Roadmap; tickets: Tickets; agents: AgentStore; memory: CtoMemory;
  /** The project's reviews-and-merging settings (owner-set). */
  projectSettings?: (projectId: string) => OrchSettings;
  /** The project's documents at their approved versions (§3.7f). */
  documents?: BuildDocuments;
}

/** The owner's reviews-and-merging settings, as the CTO sees them (brief section and settings_get). */
export function renderProjectSettings(s: OrchSettings | undefined): string {
  if (!s) return 'Not available.';
  const list = (xs: string[]) => (xs.length ? xs.join(', ') : 'none');
  return [
    `Reviewers (every one must approve each output): ${s.reviewers.length ? s.reviewers.map(r => `${r.kind} ${r.model}${r.effort ? ` (${r.effort})` : ''}`).join('; ') : 'none selected — workers cannot start'}`,
    `Merge policy: ${s.mergePolicy === 'cto_merges_eligible' ? 'you may merge eligible changes (merge_ticket); everything else waits for the owner' : 'the owner approves every merge'}`,
    `Check commands: ${list(s.checkCommands)}`,
    `Protected paths (always wait for the owner): ${list(s.protectedGlobs)}`,
    `Network for Claude workers: ${list(s.allowedDomains)}`,
    `Worker turn limit: ${s.workerMaxTurns ?? 'none'}`,
    ...renderSpecialists(s),
  ].join('\n');
}

/** The specialists, as the CTO sees them (brief and settings_get). */
export function renderSpecialists(s: OrchSettings): string[] {
  const sp = s.specialists;
  const sec = securityReviewer(s);
  return [
    `QA / test engineer: ${sp.qa.enabled ? `on (${sp.qa.model}${sp.qa.effort ? `, ${sp.qa.effort}` : ''}; test paths ${sp.qa.testGlobs.join(', ')}). Every new ticket's acceptance tests are written first and must fail on the base; start its worker after qa_ready. Workers may not change those tests without qa_test_change_approve.` : 'off (qa_request still runs it for one ticket).'}`,
    `Security reviewer: ${sp.security.enabled ? `on (${sec.kind} ${sec.model}); a required reviewer when an output changes ${sp.security.securityGlobs.length ? sp.security.securityGlobs.join(', ') : 'no listed paths'}, or when you request it (security_review_request). High or critical findings always go to the owner.` : 'off.'}`,
    `Technical writer: ${sp.writer.enabled ? `on (${sp.writer.model}; docs paths ${sp.writer.docsGlobs.join(', ')}). After merges it opens a docs ticket that is checked, reviewed and merged like any other.` : 'off.'}`,
  ];
}

export function ticketLine(t: Ticket): string {
  const s = t.state;
  const reworks = s.conflictReworks ?? 0;
  const where = s.attempt ? ` · attempt ${s.attempt}, output ${s.output}${reworks ? ` (${reworks} conflict rework${reworks === 1 ? '' : 's'}, not counted)` : ''}` : '';
  return `[${t.id}] "${t.title}" — ${s.phase.replace('_', ' ')}${where}${s.paused ? ` (paused: ${s.paused.reason.replace(/_/g, ' ')})` : ''} · roadmap item ${t.roadmapItemId}`;
}

/** Where a conflict rework was found (ConflictWhen in controller.ts), in words. */
const CONFLICT_WHEN: Record<string, string> = {
  before_checks: 'before its checks', before_offer: 'before it was offered for a merge decision', base_moved: 'after another merge moved the base',
  at_approval: 'at the owner\'s approval', at_merge: 'when merging',
};

const OPEN = (t: Ticket) => !['merged', 'cancelled'].includes(t.state.phase);

/**
 * The paths each open ticket's latest output changes (§3.7g): `ticket_outputs.changed_paths`, recorded from git when the
 * output was committed (`git diff --name-only <base tip>...<output>`). Exact; nothing is guessed. Tickets without a
 * recorded output are left out.
 */
export function openTicketFiles(db: Db, tickets: Ticket[]): { ticket: Ticket; attempt: number; output: number; paths: string[] }[] {
  const out: { ticket: Ticket; attempt: number; output: number; paths: string[] }[] = [];
  for (const t of tickets.filter(OPEN)) {
    const r = db.prepare('SELECT attempt, output, changed_paths FROM ticket_outputs WHERE ticket_id=? AND changed_paths IS NOT NULL ORDER BY attempt DESC, output DESC LIMIT 1').get(t.id) as
      { attempt: number; output: number; changed_paths: string } | undefined;
    if (r) out.push({ ticket: t, attempt: r.attempt, output: r.output, paths: JSON.parse(r.changed_paths) as string[] });
  }
  return out;
}

/** Files changed by more than one open ticket's latest output, with those tickets (path order). */
export function sharedFiles(files: ReturnType<typeof openTicketFiles>): { path: string; tickets: Ticket[] }[] {
  const by = new Map<string, Ticket[]>();
  for (const f of files) for (const p of f.paths) by.set(p, [...(by.get(p) ?? []), f.ticket]);
  return [...by].filter(([, ts]) => ts.length > 1).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, tickets]) => ({ path, tickets }));
}

/** The CTO's view of parallel work on the same files (brief, tickets_list): changed files per open ticket, then shared files. */
export function renderChangedFiles(db: Db, tickets: Ticket[]): string {
  const files = openTicketFiles(db, tickets);
  if (!files.length) return 'Changed files of open tickets: none recorded yet (a ticket\'s files are recorded with its first output).';
  const shared = sharedFiles(files);
  return [
    'Changed files of open tickets (latest output; exact, from git):',
    ...files.map(f => `- [${f.ticket.id}] "${f.ticket.title}" (attempt ${f.attempt}, output ${f.output}, ${f.ticket.state.phase.replace('_', ' ')}): ${f.paths.join(', ')}`),
    '',
    shared.length
      ? `Shared files (changed by more than one open ticket; merge those tickets one at a time):\n${shared.map(s => `- ${s.path}: ${s.tickets.map(t => `[${t.id}]`).join(', ')}`).join('\n')}`
      : 'Shared files: none (no file is changed by more than one open ticket).',
  ].join('\n');
}

export function agentLine(n: AgentNode): string {
  const model = n.modelObserved ?? n.modelRequested ?? 'default model';
  const effort = n.effortObserved ?? n.effortRequested;
  return `[${n.id}] ${n.kind} "${n.name}" — ${n.state.replace('_', ' ')} · ${n.harness} ${model}${effort ? ` (${effort})` : ''}` +
    `${n.ticketId ? ` · ticket ${n.ticketId}` : ''} · ${n.tokens.total} tokens`;
}

function specLinks(nodes: TreeNode[], type: 'spec' | 'tech' | 'design' = 'spec', out: string[] = []): string[] {
  for (const n of nodes) {
    for (const l of n.links) if (l.type === type) out.push(`- ${n.title} [${n.id}]: document ${l.ref}${l.section ? ` § ${l.section}` : ''}${l.version ? ` v${l.version}` : ''}`);
    specLinks(n.children, type, out);
  }
  return out;
}

/** Steps flagged "needs technical design" (the Engineering room's work) that are not Ready yet. */
function techPending(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (!n.children.length && n.needsTechDesign && ['planned', 'specified', 'designed'].includes(n.status)) out.push(`- ${n.title} [${n.id}]`);
    techPending(n.children, out);
  }
  return out;
}

export function renderBrief(d: BriefDeps, projectId: string): string {
  const p = d.store.project(projectId);
  if (!p) throw new Error('project not found');
  const sec: Record<(typeof BRIEF_SECTIONS)[number], string> = {} as never;

  const tree = d.roadmap.tree(projectId);
  const charter = [`Project: ${p.name}`];
  if (p.description.trim()) charter.push('', p.description.trim());
  if (p.instructions.trim()) charter.push('', 'Owner instructions:', p.instructions.trim());
  const specs = specLinks(tree);
  charter.push('', specs.length ? `Spec links:\n${specs.join('\n')}` : 'Spec links: none recorded on the roadmap yet.');
  // Steps flagged "needs technical design" become Ready only with a "tech" link to an approved technical design.
  const design = specLinks(tree, 'design');
  if (design.length) charter.push('', `Design links:\n${design.join('\n')}`);
  // Every document with its approved version: what document_read returns, and what workers and reviewers get as files.
  if (d.documents) charter.push('', `Project documents (read them with document_read; Build works only from approved versions, and each ticket's worker and reviewers get its item's linked documents as files):\n${d.documents.list(projectId)}`);
  const tech = specLinks(tree, 'tech');
  if (tech.length) charter.push('', `Technical design links:\n${tech.join('\n')}`);
  const pending = techPending(tree);
  if (pending.length) charter.push('', `Waiting for an approved technical design (the Engineering room's work; not Ready yet):\n${pending.join('\n')}`);
  sec['Project charter'] = charter.join('\n');

  const tickets = d.tickets.list(projectId);
  sec['Roadmap and tickets'] = [
    tree.length ? untrusted('roadmap', renderTree(tree)) : 'The roadmap is empty.',
    ...(renderWaiting(tree) ? ['', untrusted('roadmap', renderWaiting(tree))] : []),
    '',
    tickets.length ? `Tickets:\n${tickets.map(t => `- ${ticketLine(t)}`).join('\n')}` : 'Tickets: none.',
    '',
    renderChangedFiles(d.tickets.db, tickets),
  ].join('\n');

  sec['Reviews and merging'] = renderProjectSettings(d.projectSettings?.(projectId));

  const active = d.agents.roots(projectId).filter(n => n.kind !== 'cto' && !TERMINAL_STATES.includes(n.state));
  sec['Active agents'] = active.length ? active.map(n => `- ${agentLine(n)}`).join('\n') : 'None.';

  const qs = d.memory.questions(projectId, 'open');
  sec['Open questions to the owner'] = qs.length ? qs.map(q => `- [${q.id}] ${q.text}` +
    `${q.options.length ? `\n  options: ${q.options.map((o, i) => `${i + 1}) ${o}`).join('; ')}` : ''}` +
    `${q.blocksTickets.length ? `\n  blocks tickets: ${q.blocksTickets.join(', ')}` : ''}`).join('\n') : 'None.';

  const live = d.memory.decisions(projectId).filter(x => !x.supersededBy);
  const latest = live.slice(-BRIEF_LATEST_DECISIONS);
  const shown = [...live.filter(x => x.pinned && !latest.includes(x)), ...latest];
  sec['Decisions'] = shown.length ? shown.map(x => `- [${x.id}] ${x.pinned ? '(pinned) ' : ''}${x.text} — decided by ${x.decidedBy}` +
    `${x.rationale ? `\n  rationale: ${x.rationale}` : ''}${x.supersedes ? `\n  supersedes ${x.supersedes}` : ''}`).join('\n') +
    (live.length > shown.length ? `\n(${live.length - shown.length} older decisions not shown; they are in the decision log.)` : '') : 'None recorded.';

  const notes = d.memory.notes(projectId);
  sec['Your notes'] = notes.length ? notes.map(n => `### ${n.key}\n${n.body}`).join('\n\n') : 'None.';

  const posts = d.memory.posts(projectId, BRIEF_STATUS_POSTS);
  sec['Your recent status posts'] = posts.length ? posts.map(x => `- ${x.createdAt}: ${x.text}`).join('\n') : 'None.';

  return [
    `# Opening brief: ${p.name}`,
    'You are starting a fresh session. This brief was rendered by the app from its records; it is your memory.',
    ...BRIEF_SECTIONS.map(s => `\n## ${s}\n${sec[s]}`),
  ].join('\n');
}

/** One wake message: every event claimed for the turn, oldest first. */
export function renderEvents(events: CtoEvent[], lookup: { topic: (discussionId: string) => string | undefined }): string {
  const lines = events.map((e, i) => `${i + 1}. ${renderEvent(e, lookup)}`);
  return `# ${events.length === 1 ? '1 event' : `${events.length} events`} since your last turn\n\n${lines.join('\n\n')}`;
}

function renderEvent(e: CtoEvent, lookup: { topic: (discussionId: string) => string | undefined }): string {
  const p = e.payload;
  switch (e.kind) {
    case 'owner_message':
      return `Owner, in your CTO chat:\n${p.text}`;
    case 'discussion_mention':
      return `Owner asked you in the discussion "${lookup.topic(p.discussionId) ?? p.discussionId}" (message ${p.messageId}). ` +
        `Answer there with discussion_reply (message_id "${p.messageId}"):\n${p.text}`;
    case 'worker_finished':
    case 'worker_failed':
    case 'worker_waiting': {
      const what = e.kind === 'worker_finished' ? 'finished its turn' : e.kind === 'worker_failed' ? 'failed' : 'is waiting for input';
      return `${p.kind ?? 'worker'} "${p.name}" [${p.nodeId}]${p.ticketId ? ` on ticket ${p.ticketId}` : ''} ${what} (state ${p.state}).` +
        `${p.error ? `\nError: ${p.error}` : ''}${p.summary ? `\n${untrusted('agent-output', String(p.summary))}` : ''}` +
        (e.kind === 'worker_finished' && p.procedureHandles === false
          ? `\nThe app did not record this turn: ${p.ticketPhase ? `ticket ${p.ticketId} is ${String(p.ticketPhase).replace(/_/g, ' ')}, so ` : ''}no output, checks or review follow from it, and any changes it made are not part of a merge candidate. Decide what happens next (e.g. ticket_rework for an output awaiting merge, or merge what is waiting).`
          : '') +
        '\nUse run_get / run_transcript_tail for details.';
    }
    case 'question_answered':
      return `Owner answered your question [${p.questionId}] "${p.question}": ` +
        `${p.option !== null && p.option !== undefined ? `option ${Number(p.option) + 1} "${p.optionText}"` : ''}${p.text ? `${p.option !== null && p.option !== undefined ? ' — ' : ''}${p.text}` : ''}` +
        `${p.knowledgeId ? ` (saved as project knowledge ${p.knowledgeId})` : ''}` +
        (p.designChange ? (p.designChange.status === 'approved'
          ? `\nThe design change for ticket ${p.designChange.ticketId} is approved: it is now part of the binding design, and the app gives it to the worker and the reviewers.`
          : `\nThe design change for ticket ${p.designChange.ticketId} was declined: the approved design stays binding.`) : '') +
        `${p.resolution ? `\nThis resolved the block on roadmap item ${p.itemId}${p.cancelledTicket ? `; ticket ${p.cancelledTicket} was cancelled` : ''}${keptNote(p)}. ${resolutionNext(p.resolution, keptAs(p))}` : ''}` +
        `${Array.isArray(p.supersededQuestions) && p.supersededQuestions.length ? `\nQuestions ${p.supersededQuestions.map((x: string) => `[${x}]`).join(', ')} about the same block were closed as superseded.` : ''}` +
        `${p.roomMessageId ? `\nThe owner's clarification was posted in the ${p.room} room (message ${p.roomMessageId}) for its lead to update the document.` : ''}`;
    case 'ci_completed':
      return `Checks on ticket ${p.ticketId} (attempt ${p.attempt}, output ${p.output}, commit ${String(p.commitSha).slice(0, 12)}): ${p.status}.` +
        `${Array.isArray(p.results) && p.results.length ? '\n' + p.results.map((r: any) => `- ${r.command}: ${r.timedOut ? 'timed out' : `exit ${r.exitCode}`}`).join('\n') : ''}`;
    case 'review_verdict': {
      const rows = (Array.isArray(p.reviews) ? p.reviews : []).map((r: any) => `- ${r.reviewer} (${r.model}): ${r.status}${r.flagForOwner ? ' · flagged for the owner' : ''}${r.error ? ` — ${r.error}` : ''}`);
      const findings = Array.isArray(p.findings) && p.findings.length ? `\nFindings:\n${untrusted('review-findings', p.findings.join('\n'))}` : '';
      return `${p.advisory ? 'Extra review you requested' : 'Review round'} on ticket ${p.ticketId} (attempt ${p.attempt}, output ${p.output}): ${p.outcome}.\n${rows.join('\n')}${findings}`;
    }
    case 'review_failed':
      return `Reviews on ticket ${p.ticketId} (attempt ${p.attempt}, output ${p.output}) could not complete: ${p.reason}. The ticket is paused (not a failure); resume it with ticket_resume once the cause is fixed, or escalate.`;
    case 'attempt_failed':
      return `Attempt ${p.attempt} of ticket ${p.ticketId} failed: ${p.reason}. Its branch ${p.branch ?? ''} is kept.` +
        `${Array.isArray(p.findings) && p.findings.length ? `\nUnresolved findings:\n${untrusted('review-findings', p.findings.join('\n'))}` : ''}` +
        `\nThis was the first attempt: review what happened, revise the ticket (ticket_update) and/or pick another model or a higher effort, then start attempt 2 with worker_spawn. If attempt 2 fails it goes to the owner.`;
    case 'spec_gap_reported': {
      const gaps = (Array.isArray(p.gaps) ? p.gaps : []).map((g: any) => `- ${g.target}${g.section ? ` › ${g.section}` : ''}: ${g.text}`);
      return `The worker on ticket ${p.ticketId} (attempt ${p.attempt}, output ${p.output}) reported ${gaps.length === 1 ? 'a gap' : `${gaps.length} gaps`} in the documents of roadmap item ${p.itemId}:\n` +
        `${untrusted('worker-spec-gaps', gaps.join('\n'))}\nIf the owner must decide, raise it with spec_issue_raise (it posts to the room that owns the document, blocks the item and asks the owner); otherwise answer the worker yourself.`;
    }
    case 'block_resolved':
      return `The owner resolved the block on roadmap item ${p.itemId}: ${p.label}${p.text ? ` — ${p.text}` : ''}${p.cancelledTicket ? `; ticket ${p.cancelledTicket} was cancelled` : ''}${keptNote(p)}. ${resolutionNext(p.resolution, keptAs(p))}` +
        `${p.roomMessageId ? `\nThe owner's clarification was posted to the room that owns the document (message ${p.roomMessageId}).` : ''}`;
    case 'ticket_escalated':
      return `Ticket ${p.ticketId} was escalated to the owner: ${p.reason}. Their Needs you inbox has question [${p.questionId}]. Add your diagnosis with status_post if useful.`;
    case 'ticket_paused':
      return `Ticket ${p.ticketId} is paused (${String(p.reason).replace(/_/g, ' ')}): ${p.detail}. Pauses never count as failures.`;
    case 'merge_readiness':
      return p.eligible
        ? `Ticket ${p.ticketId} (attempt ${p.attempt}, output ${p.output}, commit ${String(p.commitSha).slice(0, 12)}) passed every check and is ready to merge under the owner's policy.`
        : `Ticket ${p.ticketId} (attempt ${p.attempt}, output ${p.output}, commit ${String(p.commitSha).slice(0, 12)}) was approved by every reviewer and waits for the owner's merge approval:\n${(p.reasons ?? []).map((r: string) => `- ${r}`).join('\n')}`;
    case 'merged':
      return `Ticket ${p.ticketId} "${p.title}" was merged into ${p.branch} by ${p.by === 'cto' ? 'you' : 'the owner'} as ${String(p.mergeCommit).slice(0, 12)} (checks on the merge result: ${String(p.checks).replace('_', ' ')}). Its roadmap item is Done; the attempt branch and worktree are gone.`;
    case 'merge_refused':
      return `Ticket ${p.ticketId} was not merged (${p.outcome}):\n${(p.reasons ?? []).map((r: string) => `- ${r}`).join('\n')}`;
    case 'merge_rejected':
      return `The owner rejected the merge of ticket ${p.ticketId} (commit ${String(p.commitSha).slice(0, 12)})${p.note ? `: ${p.note}` : ''}. The worker gets this as findings for its next output (or the attempt fails if it was output 3).`;
    case 'merge_reverted':
      return `The owner reverted the merge of ticket ${p.ticketId} (${String(p.mergeCommit).slice(0, 12)}, revert ${String(p.revertCommit).slice(0, 12)}). ` +
        (p.kind === 'docs' ? 'It was a docs ticket, so no roadmap item changed.' : 'Its roadmap item is back to Ready; do not start it again unless the owner asks.');
    case 'conflict_rework':
      return `Ticket ${p.ticketId} conflicts with ${p.branch} (now ${String(p.baseTip).slice(0, 12)}) in ${(p.conflicts ?? []).join(', ')} (found ${CONFLICT_WHEN[p.when as string] ?? p.when}). ` +
        `The app merged the new base into its worktree and sent it back to its worker for output ${p.output}${p.counted ? '' : ', which only resolves conflicts and does not count toward its outputs'}.`;
    case 'conflict_rework_limit':
      return `Ticket ${p.ticketId} "${p.title}" conflicted with the moved base ${p.reworks} times in a row (the free limit is ${p.limit}). This rework counts as output ${p.countedOutputs} of ${p.maxOutputs}. ` +
        'Serialise the tickets that change the same files (see "Shared files" in tickets_list): merge one at a time and hold new work on those files until it lands.';
    case 'schedule':
      return `schedule: ${JSON.stringify(p)}`;
    case 'qa_ready': {
      const lists = [
        Array.isArray(p.notCovered) && p.notCovered.length ? `Not covered by tests:\n${p.notCovered.map((n: any) => `- criterion ${n.index}: ${n.reason}`).join('\n')}` : '',
        Array.isArray(p.alreadySatisfied) && p.alreadySatisfied.length ? `Already met by the current code (their tests pass now):\n${p.alreadySatisfied.map((n: any) => `- criterion ${n.index}: ${n.reason}`).join('\n')}` : '',
      ].filter(Boolean).join('\n');
      return `QA tests for ticket ${p.ticketId} "${p.title}" are ready (${p.status === 'red' ? 'they fail on the base, as they should' : 'every covered criterion is already met by the base'}): ` +
        `${p.tests} tests in ${(p.testFiles ?? []).join(', ')}, commit ${String(p.commitSha).slice(0, 12)}, covering criteria ${(p.criteriaCovered ?? []).join(', ') || 'none'}.` +
        `${lists ? `\n${untrusted('qa-report', lists)}` : ''}\nStart the worker with worker_spawn; it starts from these tests and may not change them without qa_test_change_approve.`;
    }
    case 'qa_failed':
      return `QA could not prepare acceptance tests for ticket ${p.ticketId}${p.title ? ` "${p.title}"` : ''}: ${p.reason}\nRetry with qa_request, or start the worker without tests (worker_spawn with without_qa_reason) and tell the owner why.`;
    case 'qa_tests_protected':
      return `The worker on ticket ${p.ticketId} (attempt ${p.attempt}, output ${p.output}) changed QA test files (${(p.paths ?? []).join(', ')}); the app undid it and told the worker.`;
    case 'writer_done':
      if (p.noChanges) return `The technical writer changed nothing on docs ticket ${p.ticketId}, so the app closed it (cancelled: no changes). Nothing goes to review or merge.`;
      return p.skipped
        ? `The technical writer did not start for the merges ${(p.merges ?? []).map((m: any) => String(m.mergeCommit).slice(0, 12)).join(', ')}: ${p.reason}`
        : `The technical writer produced output ${p.output} on docs ticket ${p.ticketId} (${(p.files ?? []).map((f: any) => f.path).join(', ') || 'no files listed'}); it goes through checks, review and merge like any ticket.`;
  }
}

/** What a resolution means for the CTO (docs/ORCHESTRATOR.md §2.2a), fixed per resolution. */
/** How Relax kept the item's ticket (§2.2a; `kept.as`, or the older `recheckedTicket` field of earlier events). */
function keptAs(p: Record<string, any>): 'recheck' | 'continue' | 'mergeable' | null {
  if (p.kept && ['recheck', 'continue', 'mergeable'].includes(p.kept.as)) return p.kept.as;
  return p.recheckedTicket ? 'recheck' : null;
}

/** Relax kept a ticket (§2.2a): it is not cancelled. */
function keptNote(p: Record<string, any>): string {
  const id = p.kept?.ticketId ?? p.recheckedTicket;
  switch (keptAs(p)) {
    case 'recheck': return `; ticket ${id} keeps its finished output, which goes back through checks and review against the new criteria`;
    case 'continue': return `; ticket ${id} goes on: its worker keeps producing the next output, which is reviewed against the new criteria`;
    case 'mergeable': return `; ticket ${id} keeps its approved output, which stays mergeable as it is (the criteria only got looser)`;
    default: return '';
  }
}

function resolutionNext(resolution: unknown, kept: 'recheck' | 'continue' | 'mergeable' | null = null): string {
  if (resolution === 'relax' && kept === 'recheck') return 'The owner changed its acceptance criteria; the item is In review while the kept output is checked and reviewed again. No new ticket: follow its review and merge as usual.';
  if (resolution === 'relax' && kept === 'continue') return 'The owner changed its acceptance criteria; the running ticket goes on and its next output is reviewed against them. No new ticket.';
  if (resolution === 'relax' && kept === 'mergeable') return 'The owner changed its acceptance criteria; the approved output is not reviewed again and can be merged now. No new ticket.';
  switch (resolution) {
    case 'clarify': return 'The item is back in Specified: the rooms update the documents and the owner marks it Ready again; no ticket until then.';
    case 'relax': return 'The owner changed its acceptance criteria and it is Ready: cut a new ticket with the new criteria.';
    case 'change_approach': return 'It stays Ready: choose a different approach (instructions, model, effort) and cut a new ticket, or continue the running one with the new approach.';
    case 'drop': return 'The item is Dropped: no further work on it.';
    default: return '';
  }
}
