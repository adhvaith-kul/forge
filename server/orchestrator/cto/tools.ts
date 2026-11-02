// The CTO's tools (docs/ORCHESTRATOR.md §3.3), served over the app's MCP endpoint. Permissions are enforced here
// and in the services they call, never by the prompt. There is no file-writing tool and nothing that pushes: merge_ticket
// asks the app to merge an eligible change into the project's base branch in its own clone (§8 O4); the app re-checks.
import type { ToolSpec } from '../../providers/types.ts';
import type { Roadmap, TreeNode } from '../../core/roadmap.ts';
import { renderTree, renderWaiting } from '../../core/roadmapTools.ts';
import { untrusted } from '../../core/tools.ts';
import type { AgentStore } from '../store.ts';
import type { Tickets } from '../tickets.ts';
import type { Harness } from '../types.ts';
import { agentLine, openTicketFiles, renderChangedFiles, sharedFiles, ticketLine } from './brief.ts';
import type { CtoMemory } from './memory.ts';
import { arg, clip, count, join, label, quoted, type ToolLabel, type ToolOutcome } from '../../core/toolLabel.ts';
import type { BuildDocuments } from '../documents.ts';

export interface CtoToolCtx { projectId: string; turnId: string | null; eventSeqs: number[] }

/**
 * `describe` is the call's Activity label (core/toolLabel.ts), built from the tool's own arguments and the records they
 * name (ticket → title, run → agent name, item → title); never from model prose or tool output.
 */
export interface CtoTool { spec: ToolSpec; act: boolean; run(args: any, ctx: CtoToolCtx): string | Promise<string>; describe(args: any, ctx: CtoToolCtx, outcome?: ToolOutcome): ToolLabel }

/**
 * Typed refusal codes from worker_spawn (§3.3). `concurrency_full` is never returned (no cap, §6.2); `budget_exhausted`:
 * the owner's Work budget for the project (or all projects) is reached (usage/budgets.ts).
 */
export type SpawnRefusalCode = 'concurrency_full' | 'budget_exhausted' | 'rate_limited' | 'ticket_locked' | 'work_mode_off' | 'no_repository' | 'invalid'
  // O3: no reviewers selected; no OS sandbox for the worker or its checks.
  | 'not_configured' | 'sandbox_unavailable'
  // S4: QA is on and the ticket's acceptance tests are being written, failed, or were never started.
  | 'qa_pending' | 'qa_failed' | 'qa_missing'
  // The app's own Codex profile is not signed in (codexProfile.ts): Codex agents do not start until the owner signs in.
  | 'codex_signed_out';

export interface CtoActions {
  spawnWorker(projectId: string, a: { ticketId: string; harness: Harness; model?: string; effort?: string; instructions: string; budget?: { maxTurns?: number; tokenCap?: number }; withoutQaReason?: string }, ctx: CtoToolCtx):
    Promise<{ ok: true; nodeId: string; attempt: number; branch: string; worktree: string; note?: string } | { ok: false; code: SpawnRefusalCode; message: string }>;
  messageWorker(projectId: string, nodeId: string, text: string): string;
  /** §3.7g: changes to an output awaiting merge (the candidate is withdrawn; the findings are the worker's next output). */
  reworkTicket(projectId: string, ticketId: string, findings: string, ctx: CtoToolCtx): string;
  stopWorker(projectId: string, nodeId: string): Promise<string>;
  discussionReply(projectId: string, messageId: string, text: string, ctx: CtoToolCtx): string;
  usage(): Record<string, unknown>;
  /** The owner's reviews-and-merging settings for the project, rendered. */
  projectSettings(projectId: string): string;
  requestReview(projectId: string, ticketId: string, r: { kind: 'gpt' | 'claude' | 'openrouter'; model: string; effort?: string }): Promise<string>;
  resumeTicket(projectId: string, ticketId: string): string;
  branchStatus(projectId: string, branch?: string): Promise<string>;
  /** Merges a ready_to_merge ticket (O4); a refusal comes back as text with its code and reasons. */
  mergeTicket(projectId: string, ticketId: string): Promise<string>;
  changed(projectId: string, what: 'questions' | 'memory' | 'tickets'): void;
  /** S4: start a QA run for a ticket (it must have no worker running). */
  requestQa(projectId: string, ticketId: string): Promise<string>;
  /** S4: let workers change specific QA test files of a ticket (audited, with a reason). */
  approveTestChange(projectId: string, ticketId: string, paths: string[], reason: string, ctx: CtoToolCtx): string;
  /** S4: make the security reviewer required on a ticket's outputs. */
  requestSecurityReview(projectId: string, ticketId: string, reason: string): string;
  /** §3.7c: ask the owner to change the approved design linked to a ticket's item (an owner question with fixed options). */
  requestDesignChange(projectId: string, ticketId: string, change: string, reason: string, ctx: CtoToolCtx): string;
  /** §2.2a: raise an issue with a linked document section from Build (orchestrator/feedback.ts). */
  raiseSpecIssue(projectId: string, a: { itemId: string; target: 'spec' | 'design' | 'tech'; documentId: string; section?: string | null; text: string }): string;
}

const S = (description: string) => ({ type: 'string', description });
const I = (description: string) => ({ type: 'integer', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (v: unknown, name: string, max = 20_000): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} is required.`);
  if (v.length > max) throw new Error(`${name} is limited to ${max} characters.`);
  return v;
};
/** "· title, instructions" from the fields a call changes ('' when none). */
const changedFields = (fields: (string | false)[]) => { const f = fields.filter(Boolean); return f.length ? `· ${f.join(', ')}` : ''; };
const optStr = (v: unknown, name: string, max = 200): string | undefined => (v === undefined || v === null || v === '' ? undefined : str(v, name, max));

/** How a document's kind is named in labels. */
const DOC_NOUN: Record<string, string> = { spec: 'spec', design: 'design', tech: 'technical design' };

export function ctoTools(deps: { roadmap: Roadmap; tickets: Tickets; agents: AgentStore; memory: CtoMemory; actions: CtoActions; documents?: BuildDocuments }): CtoTool[] {
  const { roadmap, tickets, agents, memory, actions, documents } = deps;
  const docObj = (projectId: string, id: unknown) => {
    const d = documents?.doc(projectId, arg(id));
    return d ? { noun: DOC_NOUN[d.kind] ?? 'document', object: clip(d.title), link: { kind: 'document' as const, documentId: d.id } } : { noun: 'document', object: arg(id), mono: true };
  };
  const ownTicket = (projectId: string, id: unknown) => {
    const t = tickets.get(String(id));
    if (!t || t.projectId !== projectId) throw new Error(`Ticket ${String(id)} not found in this project.`);
    return t;
  };
  const ownNode = (projectId: string, id: unknown) => {
    const n = agents.node(String(id));
    if (!n || n.projectId !== projectId) throw new Error(`Agent ${String(id)} not found in this project.`);
    return n;
  };
  // Labels name records by their titles, looked up from ids in the arguments (an unknown id is shown as itself).
  const ticketObj = (projectId: string, id: unknown) => {
    const t = tickets.get(arg(id));
    return t && t.projectId === projectId ? { object: clip(t.title), link: { kind: 'ticket' as const, id: t.id } } : { object: arg(id) || 'ticket', mono: !!arg(id) };
  };
  const runObj = (projectId: string, id: unknown) => {
    const n = agents.node(arg(id));
    return n && n.projectId === projectId ? { object: n.name } : { object: arg(id) || 'agent', mono: !!arg(id) };
  };
  const itemObj = (projectId: string, id: unknown) => {
    const i = roadmap.item(arg(id));
    return i && i.projectId === projectId ? { noun: i.level, object: clip(i.title), link: { kind: 'roadmap' as const, itemId: i.id } } : { noun: 'roadmap item', object: arg(id), mono: true };
  };
  const findNode = (nodes: TreeNode[], id: string): TreeNode | undefined => {
    for (const n of nodes) { if (n.id === id) return n; const f = findNode(n.children, id); if (f) return f; }
    return undefined;
  };

  return [
    // ------------------------------------------------------------------------------------------- read
    {
      act: false,
      describe: (a, c) => (arg(a.item_id) ? label('read', itemObj(c.projectId, a.item_id)) : label('read', { object: 'roadmap' })),
      spec: { name: 'roadmap_get', description: 'The roadmap tree with ids, statuses and progress, and Next up. Pass item_id for one branch in full detail.',
        parameters: obj({ item_id: S('Optional item id') }) },
      run(a, c) {
        const tree = roadmap.tree(c.projectId);
        if (a.item_id) { const n = findNode(tree, String(a.item_id)); return n ? untrusted('roadmap', renderTree([n], 0, true)) : `Roadmap item ${a.item_id} not found.`; }
        if (!tree.length) return 'The roadmap is empty.';
        const next = roadmap.nextUp(c.projectId);
        const waiting = renderWaiting(tree);
        return untrusted('roadmap', `${renderTree(tree)}${next.length ? `\n\nNext up: ${next.map(n => `${n.title} [${n.id}]`).join('; ')}` : ''}${waiting ? `\n\n${waiting}` : ''}`);
      },
    },
    {
      act: false,
      describe: () => label('list', { object: 'tickets' }),
      spec: { name: 'tickets_list', description: 'Every ticket in the project with its phase, attempt and output; then the files each open ticket\'s latest output changes (exact, from git) and the files more than one open ticket changes.', parameters: obj({}) },
      run(_a, c) {
        const ts = tickets.list(c.projectId);
        return ts.length ? `${ts.map(t => `- ${ticketLine(t)}`).join('\n')}\n\n${renderChangedFiles(tickets.db, ts)}` : 'No tickets yet. Cut one from a Ready leaf item with ticket_create.';
      },
    },
    {
      act: false,
      describe: (a, c) => label('read', { noun: 'ticket', ...ticketObj(c.projectId, a.ticket_id) }),
      spec: { name: 'ticket_get', description: 'One ticket: state, instructions, attempts (branch, worker, outcome, findings) and its procedure log.',
        parameters: obj({ ticket_id: S('Ticket id') }, ['ticket_id']) },
      run(a, c) {
        const t = ownTicket(c.projectId, a.ticket_id);
        const att = tickets.attempts(t.id).map(x => `- attempt ${x.number}: ${x.outcome ?? 'active'}${x.branch ? ` · branch ${x.branch}` : ''}${x.workerNodeId ? ` · worker ${x.workerNodeId}` : ''}` +
          `${x.failureReason ? ` · ${x.failureReason}` : ''}${x.findings.length ? `\n  findings: ${x.findings.join(' | ')}` : ''}`);
        const log = tickets.log(t.id).slice(-20).map(l => `- ${l.at} ${l.event.type}: ${l.before.phase} → ${l.after.phase}`);
        const item = t.kind === 'docs' ? undefined : roadmap.item(t.roadmapItemId);
        const docs = item && documents ? `Linked documents (approved versions; the worker and reviewers get them as files; read them with document_read):\n${documents.listing(item).join('\n')}` : '';
        // §3.7g: this ticket's changed files (exact) and which other open tickets change the same files.
        const files = openTicketFiles(tickets.db, tickets.list(c.projectId));
        const mine = files.find(f => f.ticket.id === t.id);
        const shared = mine ? sharedFiles(files).filter(s => s.tickets.some(x => x.id === t.id)) : [];
        const changed = mine
          ? `Changed files (attempt ${mine.attempt}, output ${mine.output}; exact, from git): ${mine.paths.join(', ')}` +
            (shared.length ? `\nAlso changed by other open tickets:\n${shared.map(s => `- ${s.path}: ${s.tickets.filter(x => x.id !== t.id).map(x => `[${x.id}] "${x.title}"`).join(', ')}`).join('\n')}` : '\nNo other open ticket changes these files.')
          : 'Changed files: none recorded (no output yet, or the ticket is closed).';
        const conflictNote = t.state.conflictReworks ? `Conflict reworks this attempt: ${t.state.conflictReworks} (not counted toward its outputs; ${t.state.conflictStreak} in a row).` : '';
        return [ticketLine(t), t.instructions ? `Instructions:\n${t.instructions}` : 'Instructions: none yet.', docs, att.length ? `Attempts:\n${att.join('\n')}` : 'Attempts: none.',
          changed, conflictNote, log.length ? `Log (latest 20):\n${log.join('\n')}` : ''].filter(Boolean).join('\n\n') + (t.escalation ? `\n\nEscalated: ${t.escalation.reason}` : '');
      },
    },
    {
      act: false,
      describe: a => label('list', { object: 'agent runs', detail: a.include_finished ? '· including finished' : '' }),
      spec: { name: 'runs_list', description: 'Agent processes (workers, reviewers, you) in this project with state, model, effort, ticket and tokens. Sub-agents are listed under their parent.',
        parameters: obj({ include_finished: { type: 'boolean', description: 'Include completed, failed and stopped runs (default false)' } }) },
      run(a, c) {
        const all = agents.nodes(c.projectId);
        const roots = all.filter(n => n.externalKey === 'root' && (a.include_finished || !['completed', 'failed', 'stopped', 'interrupted'].includes(n.state)));
        if (!roots.length) return 'No agent runs.';
        return roots.map(r => [`- ${agentLine(r)}`, ...all.filter(n => n.rootId === r.id && n.id !== r.id).map(n => `  - ${agentLine(n)}`)].join('\n')).join('\n');
      },
    },
    {
      act: false,
      describe: (a, c) => label('read', { noun: 'run', ...runObj(c.projectId, a.run_id) }),
      spec: { name: 'run_get', description: 'One agent run in detail: state, error, tokens, worktree, branch, model-written summary.', parameters: obj({ run_id: S('Agent id') }, ['run_id']) },
      run(a, c) {
        const n = ownNode(c.projectId, a.run_id);
        return [agentLine(n), n.error ? `Error: ${n.error}` : '', n.waitingFor ? `Waiting for: ${n.waitingFor}` : '', n.branch ? `Branch: ${n.branch}` : '',
          n.worktreePath ? `Worktree: ${n.worktreePath}` : '', n.lastToolName ? `Last tool: ${n.lastToolName}` : '',
          n.modelSummary ? `Summary written by the agent:\n${untrusted('agent-output', n.modelSummary)}` : ''].filter(Boolean).join('\n');
      },
    },
    {
      act: false,
      describe: (a, c) => label('read', { noun: 'transcript of', ...runObj(c.projectId, a.run_id) }),
      spec: { name: 'run_transcript_tail', description: 'The last messages an agent run wrote (its own text and tool calls), newest last.',
        parameters: obj({ run_id: S('Agent id'), max_items: I('How many items (default 20, max 100)') }, ['run_id']) },
      run(a, c) {
        const n = ownNode(c.projectId, a.run_id);
        const max = Math.min(100, Math.max(1, Number(a.max_items) || 20));
        const items: string[] = [];
        let after = 0;
        for (;;) {
          const evs = agents.events(n.rootId, after, 2000);
          if (!evs.length) break;
          after = evs.at(-1)!.seq;
          for (const e of evs) {
            if (e.type === 'assistant') {
              const m = e.payload.message as { content?: { type: string; text?: string; name?: string }[] } | undefined;
              for (const b of m?.content ?? []) {
                if (b.type === 'text' && b.text) items.push(`text: ${b.text}`);
                else if (b.type === 'tool_use') items.push(`tool: ${b.name}`);
              }
            } else if (e.type === 'codex' && e.subtype === 'item/completed') {
              const it = (e.payload.item ?? {}) as { type?: string; text?: string; command?: string };
              if (it.type === 'agentMessage' && it.text) items.push(`text: ${it.text}`);
              else if (it.type) items.push(`item: ${it.type}${it.command ? ` ${it.command}` : ''}`);
            } else if (e.type === 'al' && (e.subtype === 'failed' || e.subtype === 'stop_requested' || e.subtype === 'exit')) {
              items.push(`app: ${e.subtype}${e.payload.error ? ` — ${e.payload.error}` : ''}`);
            }
          }
          if (evs.length < 2000) break;
        }
        return items.length ? untrusted('agent-transcript', items.slice(-max).join('\n')) : 'No messages yet.';
      },
    },
    {
      act: false,
      describe: a => (arg(a.branch) ? label('check', { noun: 'branch', object: arg(a.branch), mono: true }) : label('list', { object: 'attempt branches' })),
      spec: { name: 'git_branch_status', description: 'Without a branch: every Assembly Line attempt branch (al/*) with its last commit. With a branch: commits ahead/behind the project branch and the files it changes.',
        parameters: obj({ branch: S('Optional branch, e.g. al/t_abc-1') }) },
      run(a, c) { return actions.branchStatus(c.projectId, optStr(a.branch, 'branch')); },
    },
    {
      act: false,
      describe: () => label('read', { object: 'reviews and merging settings' }),
      spec: { name: 'settings_get', description: 'The owner\'s reviews-and-merging settings for this project: reviewers, merge policy, check commands, protected paths, worker network and turn limit. Only the owner changes them.', parameters: obj({}) },
      run(_a, c) { return actions.projectSettings(c.projectId); },
    },
    {
      act: false,
      describe: () => label('list', { object: 'documents' }),
      spec: { name: 'documents_list', description: 'Every document of the project (spec, design, technical design, other) with its id, kind and approved version, and whether a newer unapproved draft exists.', parameters: obj({}) },
      run(_a, c) { return documents ? documents.list(c.projectId) : 'Documents are not available.'; },
    },
    {
      act: false,
      describe: (a, c) => label('read', { ...docObj(c.projectId, a.document_id), detail: arg(a.section) ? `› ${clip(arg(a.section), 80)}` : '' }),
      spec: { name: 'document_read', description: 'Read a project document at its APPROVED version (never a draft; Build works only from approved versions), or one section of it by its heading path (e.g. "Units > Conversion"). Says when a newer draft exists. Workers and reviewers get the approved documents linked to their ticket\'s item as files; use this to read them yourself.',
        parameters: obj({ document_id: S('Document id (documents_list, roadmap_get item links, ticket_get)'), section: S('Optional section heading path') }, ['document_id']) },
      run(a, c) {
        if (!documents) return 'Documents are not available.';
        return documents.read(c.projectId, str(a.document_id, 'document_id', 100), optStr(a.section, 'section', 500));
      },
    },
    {
      act: false,
      describe: () => label('check', { object: 'plan usage' }),
      spec: { name: 'usage_get', description: 'Plan limits exactly as Claude, ChatGPT and OpenRouter last reported them, and whether new Claude Code / Codex agents may start now.', parameters: obj({}) },
      run() { return JSON.stringify(actions.usage(), null, 2); },
    },

    // ------------------------------------------------------------------------------------------- act
    {
      act: true,
      describe: (a, c) => label('create', { noun: 'ticket', object: clip(arg(a.title)) || itemObj(c.projectId, a.item_id).object, detail: arg(a.title) ? join('for', itemObj(c.projectId, a.item_id).object) : '' }),
      spec: { name: 'ticket_create', description: 'Cut a ticket from a Ready leaf roadmap item that has no open ticket and whose dependencies are all Done (refused otherwise, with the unfinished dependencies named).',
        parameters: obj({ item_id: S('Roadmap item id (must be Ready and a leaf)'), title: S('Optional ticket title (default: the item title)'), instructions: S('Optional instructions for the worker') }, ['item_id']) },
      run(a, c) {
        const t = tickets.create(c.projectId, String(a.item_id), optStr(a.title, 'title'));
        if (a.instructions) tickets.setInstructions(t.id, str(a.instructions, 'instructions'));
        actions.changed(c.projectId, 'tickets');
        return `Created ticket ${ticketLine(tickets.get(t.id)!)}`;
      },
    },
    {
      act: true,
      describe: (a, c) => label('update', { noun: 'ticket', ...ticketObj(c.projectId, a.ticket_id),
        detail: changedFields([arg(a.title) && 'title', a.instructions !== undefined && 'instructions', a.needs_owner === true && 'needs owner', arg(a.escalate_reason) && 'escalated to the owner']) }),
      spec: { name: 'ticket_update', description: 'Revise a ticket: its title or the instructions the worker gets, mark it "needs owner" (never merge-eligible; only the owner clears it), or escalate it to the owner (allowed at any time). Procedure steps (start, revise after a failed attempt) happen through worker_spawn.',
        parameters: obj({ ticket_id: S('Ticket id'), title: S('New title'), instructions: S('Full replacement instructions'), needs_owner: { type: 'boolean', description: 'true: the owner must approve its merge' },
          escalate_reason: S('Escalate to the owner, with this reason') }, ['ticket_id']) },
      run(a, c) {
        const t = ownTicket(c.projectId, a.ticket_id);
        if (['merged', 'cancelled'].includes(t.state.phase)) throw new Error(`Ticket ${t.id} is ${t.state.phase}.`);
        if (a.needs_owner === false) throw new Error('Only the owner can clear "needs owner".');
        if (a.needs_owner === true) tickets.setNeedsOwner(t.id, true);
        const title = optStr(a.title, 'title');
        if (title !== undefined || a.instructions !== undefined) tickets.setInstructions(t.id, a.instructions !== undefined ? String(a.instructions) : t.instructions, title);
        if (a.escalate_reason) tickets.apply(t.id, { type: 'escalate', reason: str(a.escalate_reason, 'escalate_reason', 2000) }, `cto:${c.turnId ?? 'chat'}`);
        actions.changed(c.projectId, 'tickets');
        return `Updated ${ticketLine(tickets.get(t.id)!)}`;
      },
    },
    {
      act: true,
      describe: (a, c) => label('start', { noun: 'worker on', ...ticketObj(c.projectId, a.ticket_id), detail: `· ${[arg(a.harness) === 'codex' ? 'Codex' : 'Claude Code', arg(a.model)].filter(Boolean).join(' · ')}${arg(a.effort) ? ` (${arg(a.effort)})` : ''}` }),
      spec: { name: 'worker_spawn', description: 'Start a worker on a ticket in a fresh worktree and branch. Starts attempt 1 of an open ticket, or the next attempt after a failed one (after you revised it). With QA on, the worker starts from the ticket\'s acceptance tests once they are ready. Docs tickets restart their technical writer. Returns the run, or a typed refusal: rate_limited, budget_exhausted, ticket_locked, work_mode_off, no_repository, qa_pending, qa_failed, qa_missing, invalid.',
        parameters: obj({
          ticket_id: S('Ticket id'), harness: { type: 'string', enum: ['claude_code', 'codex'] }, model: S('Model id (default: the harness default)'),
          effort: S('Reasoning effort, e.g. medium or high'), instructions: S('What the worker should do; it also gets the ticket and its acceptance criteria'),
          max_turns: I('Optional turn limit'), token_cap: I('Optional token cap for this attempt; the worker is stopped if the reported usage of the attempt\'s workers exceeds it (kept across restarts)'),
          without_qa_reason: S('Only when QA failed or has no tests for this ticket: why the worker should start without acceptance tests (recorded; tell the owner)'),
        }, ['ticket_id', 'harness', 'instructions']) },
      async run(a, c) {
        if (a.harness !== 'claude_code' && a.harness !== 'codex') return 'refused: invalid — harness must be claude_code or codex.';
        const r = await actions.spawnWorker(c.projectId, { ticketId: String(a.ticket_id), harness: a.harness, model: optStr(a.model, 'model'), effort: optStr(a.effort, 'effort', 20),
          instructions: str(a.instructions, 'instructions'), budget: { maxTurns: a.max_turns, tokenCap: a.token_cap }, withoutQaReason: optStr(a.without_qa_reason, 'without_qa_reason', 2000) }, c);
        return r.ok ? `Started worker ${r.nodeId} (attempt ${r.attempt}) on branch ${r.branch} in ${r.worktree}.${r.note ? ` Note: ${r.note}` : ''}` : `refused: ${r.code} — ${r.message}`;
      },
    },
    {
      act: true,
      describe: (a, c) => label('request', { noun: 'acceptance tests for', ...ticketObj(c.projectId, a.ticket_id) }),
      spec: { name: 'qa_request', description: 'Start the QA / test engineer on a ticket that has no worker running: it writes acceptance tests (test files only) that must fail on the current code. Use it to retry after qa_failed, or when QA is off and you want tests for one ticket. You are woken with qa_ready or qa_failed.',
        parameters: obj({ ticket_id: S('Ticket id') }, ['ticket_id']) },
      async run(a, c) { return actions.requestQa(c.projectId, ownTicket(c.projectId, a.ticket_id).id); },
    },
    {
      act: true,
      describe: (a, c) => label('approve', { noun: 'test changes on', ...ticketObj(c.projectId, a.ticket_id), detail: Array.isArray(a.paths) ? `· ${count(a.paths.length, 'file')}` : '', note: clip(arg(a.reason), 120) }),
      spec: { name: 'qa_test_change_approve', description: 'Allow the worker on a ticket to change specific QA acceptance test files (for example a test that is wrong). Recorded with your reason; without it, the app undoes the worker\'s changes to those files.',
        parameters: obj({ ticket_id: S('Ticket id'), paths: { type: 'array', items: { type: 'string' }, description: 'QA test file paths' }, reason: S('Why the tests must change') }, ['ticket_id', 'paths', 'reason']) },
      run(a, c) { return actions.approveTestChange(c.projectId, ownTicket(c.projectId, a.ticket_id).id, Array.isArray(a.paths) ? a.paths.map(String) : [], str(a.reason, 'reason', 2000), c); },
    },
    {
      act: true,
      describe: (a, c) => label('request', { noun: 'security review of', ...ticketObj(c.projectId, a.ticket_id), note: clip(arg(a.reason), 120) }),
      spec: { name: 'security_review_request', description: 'Make the security reviewer required on every output of a ticket from now on (it is already required when an output touches the owner\'s security paths).',
        parameters: obj({ ticket_id: S('Ticket id'), reason: S('Why this ticket needs a security review') }, ['ticket_id', 'reason']) },
      run(a, c) { return actions.requestSecurityReview(c.projectId, ownTicket(c.projectId, a.ticket_id).id, str(a.reason, 'reason', 2000)); },
    },
    {
      act: true,
      describe: (a, c) => label('request', { noun: 'design change for', ...ticketObj(c.projectId, a.ticket_id), detail: quoted(a.change) }),
      spec: { name: 'design_change_request', description: 'Ask the owner to change the approved design for a ticket whose roadmap item links one. The approved design is binding for the worker: your instructions and messages cannot change it, only the owner can. The owner gets a question with two options (approve this change / keep the approved design); an approved change becomes part of the binding design the worker and reviewers get. You are woken with the answer.',
        parameters: obj({ ticket_id: S('Ticket id'), change: S('The exact change to the design, stated so the worker and the designer can follow it'), reason: S('Why the design should change') }, ['ticket_id', 'change', 'reason']) },
      run(a, c) { const r = actions.requestDesignChange(c.projectId, ownTicket(c.projectId, a.ticket_id).id, str(a.change, 'change', 2000), str(a.reason, 'reason', 2000), c); actions.changed(c.projectId, 'questions'); return r; },
    },
    {
      act: true,
      describe: (a, c) => label('send', { noun: 'message to', ...runObj(c.projectId, a.run_id), detail: quoted(a.text) }),
      spec: { name: 'worker_message', description: 'Send a message to a running worker (answers, clarifications, revision requests). A ticket\'s worker gets messages only while its ticket is working (producing an output): what it changes afterwards would be recorded nowhere. Refused otherwise, with the reason; for an output that awaits merge use ticket_rework.', parameters: obj({ run_id: S('Worker agent id'), text: S('Message') }, ['run_id', 'text']) },
      run(a, c) { return actions.messageWorker(c.projectId, String(a.run_id), str(a.text, 'text')); },
    },
    {
      act: true,
      describe: (a, c) => label('request', { noun: 'changes to', ...ticketObj(c.projectId, a.ticket_id), detail: quoted(a.findings) }),
      spec: { name: 'ticket_rework', description: 'Ask for changes to a ticket\'s output that awaits merge (approved, not merged yet). Its merge candidate is withdrawn and your findings go to the same worker as its next output, which is checked and reviewed again before it can merge. Counts as an output like any review finding (the attempt fails after output 3). Refused unless the ticket awaits merge.',
        parameters: obj({ ticket_id: S('Ticket id'), findings: S('What must change, stated so the worker can act on it') }, ['ticket_id', 'findings']) },
      run(a, c) { const r = actions.reworkTicket(c.projectId, ownTicket(c.projectId, a.ticket_id).id, str(a.findings, 'findings', 8000), c); actions.changed(c.projectId, 'tickets'); return r; },
    },
    {
      act: true,
      describe: (a, c) => label('stop', runObj(c.projectId, a.run_id)),
      spec: { name: 'worker_stop', description: 'Stop a running worker. Recorded as stopped, not as a failure.', parameters: obj({ run_id: S('Worker agent id') }, ['run_id']) },
      run(a, c) { return actions.stopWorker(c.projectId, String(a.run_id)); },
    },
    {
      act: true,
      describe: (a, c) => label('request', { noun: 'review of', ...ticketObj(c.projectId, a.ticket_id), detail: join('by', arg(a.model)) }),
      spec: { name: 'review_request', description: 'Run an extra review of a ticket\'s latest output now. Any model may review; a reviewer from another provider than the author usually catches more. Advisory: the owner\'s selected reviewers decide each output; this verdict comes back to you as an event.',
        parameters: obj({ ticket_id: S('Ticket id'), harness: { type: 'string', enum: ['claude_code', 'codex', 'openrouter'] }, model: S('Reviewer model id'), effort: S('Optional effort') }, ['ticket_id', 'harness', 'model']) },
      async run(a, c) {
        const t = ownTicket(c.projectId, a.ticket_id);
        if (!['claude_code', 'codex', 'openrouter'].includes(a.harness)) throw new Error('harness must be claude_code, codex or openrouter.');
        const model = str(a.model, 'model', 200);
        const attempt = tickets.attempts(t.id).at(-1);
        const author = attempt?.workerNodeId ? agents.node(attempt.workerNodeId) : undefined;
        if (!author) throw new Error(`Ticket ${t.id} has no worker output to review yet.`);
        const effort = optStr(a.effort, 'effort', 20);
        const rr = memory.requestReview(c.projectId, { ticketId: t.id, harness: a.harness, model, effort, turnId: c.turnId });
        const kind = a.harness === 'claude_code' ? 'claude' : a.harness === 'codex' ? 'gpt' : 'openrouter';
        const reviewId = await actions.requestReview(c.projectId, t.id, { kind, model, ...(effort ? { effort } : {}) });
        memory.db.prepare("UPDATE cto_review_requests SET status='running' WHERE id=?").run(rr.id);
        actions.changed(c.projectId, 'tickets');
        return `Review requested [${rr.id}] (review ${reviewId}): ${rr.harness} ${rr.model} on ticket ${t.id}. The verdict comes back as an event.`;
      },
    },
    {
      act: true,
      describe: (a, c) => label('merge', { noun: 'ticket', ...ticketObj(c.projectId, a.ticket_id) }),
      spec: { name: 'merge_ticket', description: 'Merge a ticket whose approved output is ready to merge (only under the owner\'s "CTO merges eligible changes" policy; anything waiting for the owner is theirs). Refused while the ticket\'s roadmap item is blocked (e.g. an open spec issue): the change waits until the owner resolves the block. The app re-checks eligibility against the current base branch, merges in its own copy of the repository (never pushed), runs the checks on the merge result and marks the roadmap item Done. Otherwise it refuses with the reasons; conflicts or failing checks on the merge result send the ticket back to its worker.',
        parameters: obj({ ticket_id: S('Ticket id') }, ['ticket_id']) },
      async run(a, c) { const r = await actions.mergeTicket(c.projectId, ownTicket(c.projectId, a.ticket_id).id); actions.changed(c.projectId, 'tickets'); return r; },
    },
    {
      act: true,
      describe: (a, c) => label('resume', { noun: 'ticket', ...ticketObj(c.projectId, a.ticket_id) }),
      spec: { name: 'ticket_resume', description: 'Resume a ticket paused because reviews could not complete or a usage limit (after it reset). Pauses for the owner (stopped by them, waiting for their answer) are resumed only by the owner.',
        parameters: obj({ ticket_id: S('Ticket id') }, ['ticket_id']) },
      run(a, c) { const r = actions.resumeTicket(c.projectId, ownTicket(c.projectId, a.ticket_id).id); actions.changed(c.projectId, 'tickets'); return r; },
    },
    {
      act: true,
      describe: a => label('post', { object: 'status update', detail: quoted(a.text) }),
      spec: { name: 'status_post', description: 'Post a short status update for the owner. It is linked to the events that woke you this turn.', parameters: obj({ text: S('Status update') }, ['text']) },
      run(a, c) { const p = memory.post(c.projectId, str(a.text, 'text', 4000), c.turnId, c.eventSeqs); actions.changed(c.projectId, 'memory'); return `Posted [${p.id}].`; },
    },
    {
      act: true,
      describe: a => label('ask', { object: 'the owner', detail: quoted(a.text) }),
      spec: { name: 'question_ask', description: 'Ask the owner a question. It appears in their Needs you inbox with your options; the answer wakes you.',
        parameters: obj({ text: S('The question'), options: { type: 'array', items: { type: 'string' }, description: 'Up to 6 answer options' },
          blocks_tickets: { type: 'array', items: { type: 'string' }, description: 'Ticket ids that wait on the answer' } }, ['text']) },
      run(a, c) {
        const blocks = Array.isArray(a.blocks_tickets) ? a.blocks_tickets.map((id: unknown) => ownTicket(c.projectId, id).id) : [];
        const q = memory.ask(c.projectId, { text: str(a.text, 'text', 4000), options: Array.isArray(a.options) ? a.options : [], blocksTickets: blocks, turnId: c.turnId });
        actions.changed(c.projectId, 'questions');
        return `Asked [${q.id}]. You will be woken with the answer.`;
      },
    },
    {
      act: true,
      describe: a => label('record', { noun: 'decision', object: clip(arg(a.text)) }),
      spec: { name: 'decision_record', description: 'Record a technical decision with its rationale in the decision log. To change an earlier decision of yours, pass supersedes. Owner decisions can only be changed by the owner.',
        parameters: obj({ text: S('The decision'), rationale: S('Why'), supersedes: S('Optional id of the decision this replaces') }, ['text', 'rationale']) },
      run(a, c) {
        const d = memory.recordDecision(c.projectId, { text: str(a.text, 'text', 2000), rationale: str(a.rationale, 'rationale', 4000), decidedBy: 'cto', supersedes: optStr(a.supersedes, 'supersedes'), turnId: c.turnId });
        actions.changed(c.projectId, 'memory');
        return `Recorded decision [${d.id}].`;
      },
    },
    {
      act: true,
      describe: a => label(typeof a.body === 'string' && !a.body.trim() ? 'delete' : 'write', { noun: 'note', object: arg(a.key), mono: true }),
      spec: { name: 'notes_write', description: 'Write one of your notes (max 2000 characters each; an empty body deletes it). Notes are in every fresh session\'s brief and the owner can read and edit them.',
        parameters: obj({ key: S('Note key, e.g. "conventions" or "risks"'), body: S('Full replacement text') }, ['key', 'body']) },
      run(a, c) {
        if (typeof a.body !== 'string') throw new Error('body is required (empty to delete).');
        const n = memory.writeNote(c.projectId, String(a.key ?? ''), a.body, 'cto', c.turnId);
        actions.changed(c.projectId, 'memory');
        return n ? `Saved note "${n.key}" (${n.body.length}/2000).` : `Deleted note "${a.key}".`;
      },
    },
    {
      act: true,
      describe: (a, c) => label('post', { ...itemObj(c.projectId, a.item_id), noun: `${arg(a.target) === 'design' ? 'design' : arg(a.target) === 'tech' ? 'technical design' : 'spec'} issue on`, detail: quoted(a.text) }),
      spec: { name: 'spec_issue_raise', description: 'Take a problem in a linked document back to where it is fixed: when the spec, design or technical design of a roadmap item in Build is missing, ambiguous or contradictory (yours or a worker\'s spec_gaps). Posts the issue, attributed to you, in the room that owns the document (spec → Product, design → Design, tech → Engineering), links that message on the item, marks the item blocked (no new ticket until the owner answers) and asks the owner in their Inbox (Clarify / Relax a criterion / Change approach / Drop). The document and section must be one of the item\'s own links (roadmap_get item_id shows them). Refused if the item is already blocked or not in Build.',
        parameters: obj({
          item_id: S('Roadmap item id (Ready, In progress or In review)'),
          target: { type: 'string', enum: ['spec', 'design', 'tech'], description: 'Which linked document: the spec, the design or the technical design' },
          document_id: S('The document id of one of the item\'s links of that type'),
          section: S('Optional section path in that document: the link\'s section or one inside it (default: the link\'s section)'),
          text: S('The issue: what is missing or unclear, and what Build needs to know (at most 4000 characters)'),
        }, ['item_id', 'target', 'document_id', 'text']) },
      run(a, c) {
        if (!['spec', 'design', 'tech'].includes(a.target)) throw new Error('target must be spec, design or tech.');
        return actions.raiseSpecIssue(c.projectId, { itemId: str(a.item_id, 'item_id', 100), target: a.target, documentId: str(a.document_id, 'document_id', 100),
          section: optStr(a.section, 'section', 500) ?? null, text: str(a.text, 'text', 4000) });
      },
    },
    {
      act: true,
      describe: a => label('reply', { object: 'in the discussion', detail: quoted(a.text) }),
      spec: { name: 'discussion_reply', description: 'Answer the owner in the discussion where they asked you with @CTO. One reply per question.',
        parameters: obj({ message_id: S('The owner\'s message id from the event'), text: S('Your answer') }, ['message_id', 'text']) },
      run(a, c) { return actions.discussionReply(c.projectId, String(a.message_id), str(a.text, 'text'), c); },
    },
  ];
}

/** Same model when the ids match after dropping a provider prefix (e.g. "openai/gpt-5" vs "gpt-5"). Exact ids only, no families. */
export function sameModel(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/^[a-z0-9-]+\//, '');
  return norm(a) === norm(b);
}
