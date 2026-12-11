/**
 * Resolving a Sacred Inbox item and executing the state transition it triggers. What starts a run, or merges, is
 * the orchestrator's: it is handed in through {@link InboxResolutionDeps}.
 */
import { assert, type InboxItem, type InboxPayload, type Project, type Task, type TaskStatus } from '#shared';
import type { BlueprintWriter } from '#blueprint';
import type { Store } from '#store';
import type { MergeOptions } from './merger.ts';
import type { RunRequest, StartedRun } from './orchestrator.ts';

const DEFAULT_MEMORY_DOC = '# Project Memory & Conventions\n';

export interface InboxResolution {
  chosenOption?: string | null;
  note?: string | null;
  dismiss?: boolean;
  /** The reviewed revision; required when the chosen option merges (see `BuildOrchestrator.mergeTask`). */
  headSha?: string | null;
  resolvedBy?: string;
}

export interface InboxResolutionDeps {
  store: Store;
  blueprint: BlueprintWriter;
  onInboxUpdated?: (projectId: string) => void;
  /** The items being resolved right now (one resolution per item at a time). */
  resolving: Set<string>;
  isRunning: (taskId: string) => boolean;
  merge: (taskId: string, opts: MergeOptions) => Promise<Task>;
  /** Accepts a run for the task, which must be in `expected`, recording it together with `inTx`; throws if it cannot be. */
  acceptRun: (taskId: string, expected: TaskStatus, request: RunRequest, inTx: () => void) => StartedRun;
}

/** The state transition an Inbox resolution triggers. Derived by explicit rules in {@link inboxAction}. */
type InboxAction = 'none' | 'merge' | 'override_merge' | 'retry' | 'rework' | 'add_memory';

/**
 * Explicit mapping from (kind, chosen option) to an action. Only server-created kinds (`signoff`,
 * `blocker`) can ever merge; agent-raised `decision` items can never trigger a merge or a build.
 */
function inboxAction(item: InboxItem, chosen: string | null, dismiss: boolean): InboxAction {
  if (dismiss || chosen === null) return 'none';
  const taskEntity = item.entityType === 'task' || item.entityType === 'pr';
  if (taskEntity && item.kind === 'signoff') {
    if (chosen === 'merge') return 'merge';
    if (chosen === 'request_changes') return 'rework';
  }
  if (taskEntity && item.kind === 'blocker') {
    if (chosen === 'override_merge') return 'override_merge';
    if (chosen === 'rework') return 'rework';
    if (chosen === 'retry') return 'retry';
  }
  if (item.kind === 'decision' && item.payload?.type === 'memory_proposal' && chosen === 'add_memory') return 'add_memory';
  return 'none';
}

/** Append an accepted memory proposal to `.assembly-line/memory.md`, enforcing the size cap first. */
function applyMemoryProposal(deps: InboxResolutionDeps, project: Project, payload: Extract<InboxPayload, { type: 'memory_proposal' }>, resolvedBy: string): void {
  const approved = deps.store.getApprovedBlueprintDocBySlug(project.id, 'memory', 'memory');
  const current = approved?.content ?? DEFAULT_MEMORY_DOC;
  const line = `- ${payload.convention.trim().replace(/\s+/g, ' ')}`;
  if (current.split('\n').some((l) => l.trim() === line)) return; // already recorded
  const next = `${current.trimEnd()}\n${line}\n`;
  deps.blueprint.save({
    projectId: project.id,
    kind: 'memory',
    slug: 'memory',
    title: approved?.title ?? 'Project Memory & Conventions',
    content: next,
    summary: `Accepted memory proposal: ${payload.convention.slice(0, 80)}`,
    authorId: resolvedBy,
  });
}

/** Append a resolved decision to `.assembly-line/decisions.md`. */
function logDecision(deps: InboxResolutionDeps, project: Project, item: InboxItem, chosen: string | null, note: string | null, resolvedBy: string): void {
  const existing = deps.store.getBlueprintDocBySlug(project.id, 'decisions', 'decisions');
  const choiceLabel = item.options.find((o) => o.id === chosen)?.label ?? 'No option (note only)';
  const entry = `\n## ${item.title} (${new Date().toISOString().slice(0, 10)})\n- **Choice:** ${choiceLabel}\n${note ? `- **Note:** ${note}\n` : ''}- **Context:** ${item.entityType}:${item.entityId}\n`;
  deps.blueprint.save({
    projectId: project.id,
    kind: 'decisions',
    slug: 'decisions',
    title: 'Decision Log',
    content: `${existing?.content ?? '# Decision Log\n'}${entry}`.trim(),
    summary: `Decision: ${item.title}`,
    authorId: resolvedBy,
  });
}

/**
 * Resolve a Sacred Inbox item and execute its state transition. Explicit rules:
 *  - only `open` items resolve; the chosen option must be one of the item's own options;
 *  - dismissing never triggers an action;
 *  - merges only from server-created `signoff` (`merge`) or `blocker` (`override_merge`) items, and only the
 *    revision the caller names;
 *  - `retry` / `rework` / `request_changes` re-run the worker with the findings as feedback;
 *  - `add_memory` on a memory proposal appends its stored convention to memory.md.
 * A merge runs BEFORE the item is resolved, and memory and the Decision Log are written together with it, so a
 * failure leaves it open. A run that cannot be accepted leaves it open too; a run that fails later has recorded
 * that on its task.
 * Returns as soon as a run it started is accepted.
 */
export async function startInboxResolution(
  deps: InboxResolutionDeps,
  inboxId: string,
  input: InboxResolution,
): Promise<{ item: InboxItem; started: StartedRun | null }> {
  const { store } = deps;
  const item = store.getInboxItem(inboxId);
  assert(item, 'INBOX_NOT_FOUND', `Inbox item ${inboxId} not found`);
  assert(item.status === 'open', 'INBOX_NOT_OPEN', `Inbox item ${inboxId} is already ${item.status}`);
  assert(!deps.resolving.has(inboxId), 'INBOX_RESOLUTION_IN_PROGRESS', `Inbox item ${inboxId} is already being resolved`);
  const project = store.getProject(item.projectId);
  assert(project, 'PROJECT_NOT_FOUND', `Project ${item.projectId} not found`);

  const dismiss = input.dismiss === true;
  const chosen = dismiss ? null : (input.chosenOption ?? null);
  if (!dismiss) {
    assert(
      item.options.length === 0 ? chosen === null : chosen !== null && item.options.some((o) => o.id === chosen),
      'INBOX_BAD_OPTION',
      item.options.length === 0
        ? `Inbox item ${inboxId} has no options; resolve it without one or dismiss it`
        : `chosenOption must be one of: ${item.options.map((o) => o.id).join(', ')}`,
    );
  }
  const action = inboxAction(item, chosen, dismiss);
  const resolvedBy = input.resolvedBy ?? 'human:local';
  const note = input.note ?? null;

  let resolved: InboxItem | undefined;
  let started: StartedRun | null = null;
  const resolve = () => {
    resolved = store.resolveInboxItem(inboxId, {
      status: dismiss ? 'dismissed' : 'resolved',
      chosenOption: chosen,
      note,
      resolvedBy,
    })!;
  };
  deps.resolving.add(inboxId);
  try {
    if (action === 'merge' || action === 'override_merge') {
      const { headSha } = input;
      assert(headSha !== undefined, 'HEAD_REQUIRED', 'Merging needs the commit that was reviewed (headSha)');
      // Resolved in the transaction that records the merge.
      await deps.merge(item.entityId, {
        headSha,
        override: action === 'override_merge',
        resolution: { inboxId: item.id, chosenOption: chosen, note, resolvedBy },
      });
      resolved = store.getInboxItem(inboxId)!;
    } else if (action === 'retry' || action === 'rework') {
      const task = store.getTask(item.entityId);
      assert(task, 'TASK_NOT_FOUND', `Task ${item.entityId} not found`);
      const expected: TaskStatus = item.kind === 'signoff' ? 'pr_open' : 'blocked';
      assert(
        task.status === expected && !deps.isRunning(task.id),
        'INBOX_TASK_STATE',
        `Task "${task.title}" is ${task.status}; this ${chosen} expects it to be ${expected}`,
      );
      // Accepted before the item is resolved, and recorded together with it.
      started = deps.acceptRun(task.id, expected, { reason: action === 'retry' ? 'retry' : 'changes', item, note }, resolve);
    }
    if (started === null && resolved === undefined) {
      // What a decision changes in the Blueprint is kept together with its resolution, or not at all.
      deps.blueprint.unit(() => {
        if (action === 'add_memory') {
          assert(item.payload?.type === 'memory_proposal', 'INBOX_BAD_PAYLOAD', 'Memory proposal payload missing');
          applyMemoryProposal(deps, project, item.payload, resolvedBy);
        }
        resolve();
        if (item.kind === 'decision' && !dismiss) logDecision(deps, project, item, chosen, note, resolvedBy);
      });
    }

    store.recordObs({
      projectId: project.id,
      sessionId: null,
      kind: 'decision',
      provider: null,
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      durationMs: 0,
      meta: { inboxId, kind: item.kind, chosenOption: chosen, action },
    });
  } finally {
    deps.resolving.delete(inboxId);
  }
  deps.onInboxUpdated?.(project.id);
  return { item: resolved!, started };
}
