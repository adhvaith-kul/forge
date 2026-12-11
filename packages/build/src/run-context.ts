/**
 * What the phases of a build run share: the orchestrator's collaborators ({@link RunDeps}), the run's own record
 * ({@link ActiveRun}) and the few helpers more than one phase needs. The phases (`worktree-prep.ts`, `worker-brief.ts`,
 * `worker-turn.ts`, `review-phase.ts`, `pr-publish.ts`) take these explicitly; run ownership, the cancellation
 * checkpoints and the task's status transitions stay in `BuildOrchestrator`.
 */
import type { BlueprintWriter } from '#blueprint';
import type { ContextEngine } from '#context';
import type { GitHubClient } from '#git';
import type { RuntimeRegistry } from '#runtime';
import type { Store } from '#store';
import type { InboxPayload, ProviderKind, Task, TaskEvent } from '#shared';
import type { BrowserCheck } from './verifier.ts';
import type { McpSessionHandle, McpSessionRequest, RunRequest } from './orchestrator.ts';
import type { PreviewManager } from './preview.ts';
import type { RunLog } from './run-log.ts';

export const CANCELLED = 'Cancelled by user';

export interface BuildHooks {
  onTaskUpdated?: (projectId: string, taskId: string) => void;
  onInboxUpdated?: (projectId: string) => void;
  onContextUpdated?: (projectId: string, sessionId: string) => void;
  /** An event was added to the task's persistent log. */
  onTaskEvent?: (projectId: string, taskId: string, event: TaskEvent) => void;
}

/** The orchestrator's collaborators, as the phases of a run see them. */
export interface RunDeps {
  store: Store;
  runtime: RuntimeRegistry;
  context: ContextEngine;
  github: GitHubClient;
  blueprint: BlueprintWriter;
  hooks: BuildHooks;
  getApiKeys: () => Partial<Record<string, string>>;
  createMcpSession?: (req: McpSessionRequest) => McpSessionHandle;
  browserCheck?: BrowserCheck;
  previews?: PreviewManager;
}

/** Thrown at the first checkpoint after `BuildOrchestrator.cancelTask`; the task has recorded it already. */
export class RunCancelled extends Error {
  constructor() {
    super(CANCELLED);
    this.name = 'RunCancelled';
  }
}

export interface ActiveRun {
  run: number;
  request: RunRequest;
  /** The open comments were read and handed to the worker. */
  commentsTaken: boolean;
  /** Aborted by `BuildOrchestrator.cancelTask`: every model turn of the run gets its signal. */
  controller: AbortController;
  /** Where the run is now. */
  phase: { current: string };
  /** The run's log: a cancel writes the worker's buffered text before its own event. */
  log: RunLog;
}

export function emitEvent(deps: RunDeps, event: TaskEvent): void {
  deps.hooks.onTaskEvent?.(event.projectId, event.taskId, event);
}

export function resolveRole(
  deps: RunDeps,
  projectId: string,
  role: 'orchestrator' | 'worker' | 'reviewer',
): { provider: ProviderKind; model: string } {
  const project = deps.store.getProject(projectId);
  const configured = project?.settings.roles?.[role];
  if (configured) return configured;
  return { provider: 'fake', model: 'fake-studio-v2' };
}

/** A `retry` / `inspect` blocker in the Inbox for a run that stopped in `blocked`, and its line in the run log. */
export function raiseBlocker(
  deps: RunDeps,
  projectId: string,
  task: Task,
  runLog: RunLog,
  { title, body, payload = null }: { title: string; body: string; payload?: InboxPayload | null },
): void {
  const blocker = deps.store.createInboxItem({
    projectId,
    kind: 'blocker',
    title,
    body,
    payload,
    entityType: 'task',
    entityId: task.id,
    options: [
      { id: 'retry', label: 'Retry build with this feedback', consequence: 'Re-runs the worker on the same branch with what went wrong', recommended: true },
      { id: 'inspect', label: 'Pause and inspect manually', consequence: 'Keeps the worktree intact for local debugging' },
    ],
    requestedBy: 'system',
  });
  runLog.write({ kind: 'signoff', level: 'warn', text: blocker.title, data: { inboxId: blocker.id, itemKind: 'blocker' } });
  deps.hooks.onInboxUpdated?.(projectId);
}

/** Close stale sign-offs/blockers for a task whose state just moved on (new run or merge). */
export function supersedeOpenTaskItems(deps: RunDeps, projectId: string, taskId: string, note: string, exceptInboxId?: string): void {
  const stale = deps.store
    .listInbox(projectId)
    .filter((i) => i.entityId === taskId && i.id !== exceptInboxId && (i.kind === 'signoff' || i.kind === 'blocker'));
  for (const item of stale) {
    deps.store.resolveInboxItem(item.id, { status: 'dismissed', note, resolvedBy: 'system' });
  }
  if (stale.length > 0) deps.hooks.onInboxUpdated?.(projectId);
}
