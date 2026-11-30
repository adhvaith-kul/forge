import type { InboxItem, MergeStepKind, ReviewComment, Task, TaskEvent, TaskStatus } from '#shared';
import type { TaskAction } from '../shell/taskActions.ts';
import type { TaskLog } from '../shell/taskEvents.ts';
import type { PrTab } from '../shell/taskPages.ts';

const WORKING: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['building', 'verifying', 'reviewing']);

/** A run is in flight. */
export function isWorking(status: TaskStatus): boolean {
  return WORKING.has(status);
}

/** The one primary action of a task's page. */
export function primaryAction(status: TaskStatus): 'merge' | 'run' | 'run_again' | null {
  switch (status) {
    case 'pr_open':
      return 'merge';
    case 'ready':
      return 'run';
    case 'blocked':
      return 'run_again';
    default:
      return null;
  }
}

/** Changes can be requested while it awaits merge, or while its review blocks it with an open blocker offering rework. */
export function canRequestChanges(task: Pick<Task, 'id' | 'status'>, inbox: readonly InboxItem[]): boolean {
  if (task.status === 'pr_open') return true;
  if (task.status !== 'blocked') return false;
  return inbox.some(
    (i) =>
      i.status === 'open' &&
      i.kind === 'blocker' &&
      (i.entityType === 'task' || i.entityType === 'pr') &&
      i.entityId === task.id &&
      i.options.some((o) => o.id === 'rework'),
  );
}

/** Whether the task is being merged, or was begun to be and nobody knows what came of it. */
export function mergeState(task: Pick<Task, 'mergeIntent'>): 'merging' | 'unknown' | null {
  if (task.mergeIntent === null) return null;
  return task.mergeIntent.problem === null ? 'merging' : 'unknown';
}

/** A step after the merge that failed, in words. */
export const STEP_FAILED: Record<MergeStepKind, string> = {
  inbox: 'Its Inbox items could not be closed',
  worktree: 'The worktree could not be cleaned up',
  branch: 'The remote branch could not be deleted',
  map: 'The codebase map could not be updated',
};

/** What settling an Inbox item asks of its task. The option ids are the server's. */
export function resolutionAction(option: string | null): TaskAction {
  switch (option) {
    case 'merge':
    case 'override_merge':
      return 'merge';
    case 'request_changes':
    case 'rework':
      return 'changes';
    case 'retry':
      return 'run';
    default:
      return 'resolve';
  }
}

/** Available, disabled with a reason (it will apply later), or not for this task. */
export type TabState = 'available' | 'hidden' | { disabledReason: string };

/** What each tab of a task's page is. `log` and `comments` as far as they are loaded. */
export function tabStates(task: Task, log: TaskLog, comments: readonly ReviewComment[] | null): Record<PrTab, TabState> {
  const later = (reason: string): TabState => (task.status === 'merged' ? 'hidden' : { disabledReason: reason });
  // Until its log is loaded, whether anything has happened is not known.
  const happened = !log.loaded || log.events.length > 0 || (comments?.length ?? 0) > 0 || task.reviews.length > 0;
  return {
    summary: 'available',
    diffmap: task.diffmap ? 'available' : later('Drawn after the worker finishes'),
    timeline: happened ? 'available' : { disabledReason: 'Nothing has happened yet' },
    code: task.branch ? 'available' : later('No branch yet'),
  };
}

/** When the run in flight started and what it is doing, from the events loaded so far. */
export function workingOn(events: readonly TaskEvent[]): { since: string | null; line: string | null } {
  const started = events.findLast((e) => e.kind === 'run_started');
  const latest = events.at(-1);
  return { since: started?.at ?? null, line: latest ? eventLine(latest) : null };
}

/** An event as one line: its last line with text. */
export function eventLine(event: TaskEvent): string {
  return event.text.split('\n').findLast((l) => l.trim() !== '')?.trim() ?? '';
}

export interface Overlap {
  readonly taskId: string;
  readonly title: string;
  readonly files: string[];
}

/** Other active tasks that change the same files, each with those files. */
export function overlapsOf(taskId: string, overlaps: ReadonlyArray<{ file: string; taskIds: string[]; taskTitles: string[] }>): Overlap[] {
  const out = new Map<string, Overlap>();
  for (const o of overlaps) {
    if (!o.taskIds.includes(taskId)) continue;
    o.taskIds.forEach((id, i) => {
      if (id === taskId) return;
      const entry = out.get(id) ?? { taskId: id, title: o.taskTitles[i] ?? id, files: [] };
      entry.files.push(o.file);
      out.set(id, entry);
    });
  }
  return [...out.values()];
}

/** The worker of this task: the latest recorded run's, else its session's, else the one configured for the project. */
export function workerOf(
  events: readonly TaskEvent[],
  session: { provider: string; model: string } | undefined,
  configured: { provider: string; model: string } | undefined,
): { provider: string; model: string } | null {
  const started = events.findLast((e) => e.kind === 'run_started');
  if (started?.kind === 'run_started') return { provider: started.data.provider, model: started.data.model };
  return session ?? configured ?? null;
}
