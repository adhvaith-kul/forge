/**
 * What the worker is told, and what it may call: the brief assembled from the task, the approved Blueprint, the
 * founder's answers and the feedback it is owed, and the in-process tools every worker gets. Also the Inbox
 * `decision` items a run is gated on.
 */
import {
  InboxOptionSchema,
  assert,
  clipText,
  type InboxItem,
  type OwedFeedback,
  type Project,
  type ReviewComment,
  type Task,
} from '#shared';
import type { RuntimeToolSpec } from '#runtime';
import type { AgentSessionRow } from '#store';
import { WORKER_SYSTEM_PROMPT } from './prompts.ts';
import { buildFeedback } from './feedback.ts';
import type { RunDeps } from './run-context.ts';

const MAX_DECISION_OPTIONS = 6;

/** The task's `decision` items (raised by its worker, in process or through MCP) that are open, or were answered. */
export function taskDecisions(deps: RunDeps, projectId: string, taskId: string, status: 'open' | 'resolved'): InboxItem[] {
  return deps.store
    .listInbox(projectId, status === 'resolved')
    .filter((i) => i.kind === 'decision' && i.entityType === 'task' && i.entityId === taskId && i.status === status)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * What the founder answered, and what is still open, for the worker's brief. Tracks exactly which resolved
 * decision IDs fit inside the 8,000-character budget (newest first) so a clipped answer is never treated as delivered.
 */
export function decisionsBrief(answered: InboxItem[], open: InboxItem[]): { text: string; includedIds: Set<string> } {
  const MAX_CHARS = 8_000;
  const includedIds = new Set<string>();
  const openSection =
    open.length > 0
      ? `## Open Questions (not answered yet: do not guess; do only the work that does not depend on them)\n${open.map((d) => `- ${d.title}`).join('\n')}`
      : '';
  const openBudget = openSection ? Math.min(openSection.length + 2, 2_000) : 0;
  const answeredBudget = MAX_CHARS - openBudget;

  const answeredHeader = '## Founder Decisions (follow these; do not ask again)';
  const keptBlocks: string[] = [];
  let used = answeredHeader.length;
  // Prioritise most recently answered decisions first (by resolvedAt) with per-entry caps so older verbose notes can never push out recent answers.
  const byAnsweredNewest = [...answered].sort((a, b) => (b.resolvedAt ?? b.createdAt).localeCompare(a.resolvedAt ?? a.createdAt));
  for (const d of byAnsweredNewest) {
    const option = d.options.find((o) => o.id === d.chosenOption);
    const note = d.resolutionNote?.trim();
    const block = [
      `### ${clipText(d.title, 200)}`,
      `- **Choice:** ${option ? clipText(`${option.label} (${option.consequence})`, 300) : 'No option chosen'}`,
      note ? `- **Note:** ${clipText(note, 600)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const needed = 2 + block.length;
    if (used + needed > answeredBudget) continue;
    used += needed;
    keptBlocks.unshift(block);
    includedIds.add(d.id);
  }

  const sections: string[] = [];
  if (keptBlocks.length > 0) sections.push(`${answeredHeader}\n${keptBlocks.join('\n\n')}`);
  if (openSection) sections.push(clipText(openSection, Math.max(0, MAX_CHARS - (sections[0]?.length ?? 0) - (sections.length ? 2 : 0))));
  return { text: sections.join('\n\n'), includedIds };
}

/**
 * Decisions answered while the worker ran (also a question asked and answered in this run), or the most recently
 * answered one that did not fit in the brief: the worker did not see these answers.
 */
export function decisionsAnsweredLate(deps: RunDeps, projectId: string, taskId: string, resolvedBeforeTurn: ReadonlySet<string>, briefAnswers: ReadonlySet<string>): InboxItem[] {
  const resolvedNow = taskDecisions(deps, projectId, taskId, 'resolved');
  const latestResolved = [...resolvedNow].sort((a, b) => (a.resolvedAt ?? a.createdAt).localeCompare(b.resolvedAt ?? b.createdAt)).at(-1);
  return resolvedNow.filter((d) => !resolvedBeforeTurn.has(d.id) || (d.id === latestResolved?.id && !briefAnswers.has(d.id)));
}

export interface WorkerBrief {
  /** The brief alone (what a resumed CLI session is sent). */
  brief: string;
  /** The brief behind the epoch's prior working context. */
  prompt: string;
  /** The feedback the worker is owed, rendered; empty when none. */
  feedback: string;
  /** The open review comments that go with it, read now and marked sent with exactly this text. */
  comments: ReviewComment[];
  owed: OwedFeedback | null;
  /** The earlier run whose feedback is sent again because its worker did not finish; null when this is its first send. */
  againFrom: number | null;
  /** The answered decisions the worker's brief had, and which of them fit in it. */
  resolvedBeforeTurn: Set<string>;
  briefAnswers: Set<string>;
}

/**
 * Assembles the authoritative Blueprint + Memory context for the worker (APPROVED snapshots only, never draft heads)
 * and records it in the worker's session. Synchronous on purpose: from the comments read here to the worker's turn
 * nothing is awaited, so the comments are exactly the ones marked sent, with exactly the text the worker gets.
 */
export function assembleWorkerBrief(
  deps: RunDeps,
  args: {
    project: Project;
    task: Task;
    /** The task as the run started (what the feedback is built from). */
    taskAtStart: Task;
    run: number;
    session: AgentSessionRow;
    priorContextText: string | undefined;
    log: (text: string, level?: 'info' | 'warn' | 'error') => void;
  },
): WorkerBrief {
  const { project, task, taskAtStart, run, session, priorContextText, log } = args;
  const { store } = deps;
  const docs = store.listApprovedBlueprintDocs(project.id);
  const memoryDoc = docs.find((d) => d.kind === 'memory' && d.slug === 'memory');
  const mapDoc = docs.find((d) => d.kind === 'map' && d.slug === 'map');
  const approvedDocs = docs.filter((d) => d.kind !== 'memory' && d.kind !== 'map');

  const owed = store.getOwedFeedback(task.id);
  const againFrom = owed !== null && owed.run !== run ? owed.run : null;
  const comments = owed?.reason === 'changes' ? store.comments.toSend(task.id, againFrom) : [];
  const feedback = owed ? buildFeedback(taskAtStart, owed.reason, owed.inboxId ? (store.getInboxItem(owed.inboxId) ?? null) : null, owed.note, comments) : '';
  if (owed && againFrom !== null) log(`Sending the feedback of run ${againFrom} again: its worker did not finish.`);
  // Newest answers are placed first with per-entry bounds so older notes can never push out recent answers.
  const answeredInBrief = taskDecisions(deps, project.id, task.id, 'resolved');
  const resolvedBeforeTurn = new Set(answeredInBrief.map((d) => d.id));
  const decisions = decisionsBrief(answeredInBrief, taskDecisions(deps, project.id, task.id, 'open'));
  const briefAnswers = decisions.includedIds;

  const brief = [
    `# Task: ${task.title} (${task.track} track)`,
    task.description,
    task.acceptanceCriteria.length
      ? `## Acceptance Criteria\n${task.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`
      : '',
    task.verificationOracle ? `## Verification Oracle\n${task.verificationOracle}` : '',
    memoryDoc?.content ? `## Project Memory (.assembly-line/memory.md)\n${memoryDoc.content}` : '',
    mapDoc?.content ? `## Codebase Map\n${mapDoc.content.slice(0, 2000)}` : '',
    approvedDocs.length
      ? `## Approved Blueprint\n${approvedDocs.map((d) => `### [${d.kind}] ${d.title} (approved v${d.approvedVersion})\n${d.content.slice(0, 2000)}`).join('\n\n')}`
      : '',
    feedback ? `## Feedback From The Previous Attempt (address every point)\n${feedback}` : '',
    decisions.text,
  ]
    .filter(Boolean)
    .join('\n\n');

  const hasSystemItem = store.listContextItems(session.id, session.epoch).some((i) => i.category === 'system');
  if (!hasSystemItem) {
    deps.context.recordItem({
      sessionId: session.id,
      category: 'system',
      label: 'Worker Policy & TigerStyle Rules',
      content: WORKER_SYSTEM_PROMPT,
      pinned: true,
    });
  }
  deps.context.recordItem({
    sessionId: session.id,
    category: 'task',
    label: `Task Brief: ${task.title}${feedback ? ' (rework)' : ''}`,
    content: brief,
    pinned: true,
  });
  deps.hooks.onContextUpdated?.(project.id, session.id);

  const prompt = [priorContextText ? `# Prior Working Context\n${priorContextText}` : '', brief].filter(Boolean).join('\n\n');
  return { brief, prompt, feedback, comments, owed, againFrom, resolvedBeforeTurn, briefAnswers };
}

/** In-process tools every worker gets (Tier 2 gets the same through MCP). */
export function workerCoreTools(deps: RunDeps, projectId: string, task: Task): RuntimeToolSpec[] {
  return [
    {
      name: 'context_query',
      description: 'Query vaulted tool outputs or logs without polluting your context window.',
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string' },
          query: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' },
        },
      },
      execute: (args) =>
        deps.context.vault.query(projectId, {
          handle: typeof args.handle === 'string' ? args.handle : undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
          startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
          endLine: typeof args.endLine === 'number' ? args.endLine : undefined,
        }),
    },
    {
      name: 'request_decision',
      description: 'Surface an ambiguous product or architecture fork to the Sacred Inbox instead of guessing.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          body: { type: 'string' },
          options: { type: 'array', items: { type: 'object' } },
        },
        required: ['title', 'body'],
      },
      execute: (args) => {
        const options = InboxOptionSchema.array().max(MAX_DECISION_OPTIONS).safeParse(args.options ?? []);
        assert(options.success, 'DECISION_BAD_OPTIONS', 'options must be [{ id, label, consequence, recommended? }] (max 6)');
        const item = deps.store.createInboxItem({
          projectId,
          kind: 'decision',
          title: String(args.title ?? `Question on ${task.title}`).slice(0, 200),
          body: String(args.body ?? '').slice(0, 8_000),
          entityType: 'task',
          entityId: task.id,
          options: options.data,
          requestedBy: `agent:worker:${task.id}`,
        });
        deps.hooks.onInboxUpdated?.(projectId);
        return `Raised Inbox decision ${item.id}`;
      },
    },
  ];
}
