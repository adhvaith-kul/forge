import type { GitHubClient, PullRequestStatus } from '#git';
import type { InboxItem, Project, Task, TaskEvent, TaskEventInput } from '#shared';
import type { Store } from '#store';

/** How often open PRs are read by default: every two minutes keeps a handful of tasks well inside GitHub's rate limit. */
export const PR_WATCH_INTERVAL_MS = 120_000;
/** PRs read by one poll at most (TigerStyle: bounded); the rest wait for the next one. */
export const PR_WATCH_MAX_TASKS = 20;

export interface PrWatcherDeps {
  store: Store;
  github: Pick<GitHubClient, 'getPullRequestStatus'>;
  /** Milliseconds between polls; 0 never polls on its own (tests call `pollOnce`). Default {@link PR_WATCH_INTERVAL_MS}. */
  intervalMs?: number;
  maxTasksPerPoll?: number;
  /** True while a run or merge owns the task: what it records is not raced. */
  isTaskBusy?: (taskId: string) => boolean;
  onTaskUpdated?: (projectId: string, taskId: string) => void;
  onInboxUpdated?: (projectId: string) => void;
  onTaskEvent?: (projectId: string, taskId: string, event: TaskEvent) => void;
  /** A poll of one task failed; by default it is written to the console. */
  onError?: (taskId: string, err: unknown) => void;
}

/** What a poll did, for tests and logs. */
export interface PrPollResult {
  checked: number;
  updated: string[];
  blockers: string[];
  skipped: number;
}

const REQUESTED_BY = 'system:pr-watch';

/**
 * The title of the blocker raised for one task, PR head and kind. The same three always give the same title, and only
 * the watcher writes it: an open blocker with it is that blocker (an exact rule, never a match on words).
 */
export function prBlockerTitle(kind: 'ci_failed' | 'conflict', prNumber: number, headSha: string): string {
  const head = headSha.slice(0, 12);
  return kind === 'ci_failed' ? `CI failed on PR #${prNumber} (${head})` : `Merge conflict on PR #${prNumber} (${head})`;
}

/**
 * The line logged when a task's PR was merged or closed on GitHub outside Assembly Line. The same state and PR always
 * give the same text, and only the watcher writes it: a log event with it is that line (an exact rule, never a match on
 * words), so it is not logged again after a restart.
 */
export function prEndLogText(state: 'MERGED' | 'CLOSED', prNumber: number): string {
  return state === 'MERGED'
    ? `PR #${prNumber} was merged on GitHub outside Assembly Line. The task was left as it is; merge it here to record the merge and finish what follows it.`
    : `PR #${prNumber} was closed on GitHub without being merged. The task was left as it is; reopen the PR, or run the task again.`;
}

/**
 * Reads the PRs of open tasks (`pr_open`, a PR number, a reviewed head, a project on GitHub) every `intervalMs` and
 * records what changed on GitHub, only for the commit that was reviewed: a PR whose head is another commit is left
 * alone. CI that newly failed raises one blocker; CI that newly passed is recorded; a merge conflict raises one
 * blocker; a PR merged or closed outside Assembly Line is written to the task's log (the task itself is left as it is:
 * only a merge here settles what follows a merge), and that PR is not read again. A poll reads at most `maxTasksPerPoll`
 * PRs, those read least recently first, so every watched PR is read in turn. Polls never overlap, and `dispose()` waits
 * for the one under way.
 */
export class PrWatcher {
  private readonly deps: PrWatcherDeps;
  private readonly intervalMs: number;
  private readonly maxTasks: number;
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<PrPollResult> | null = null;
  private disposed = false;
  /** Conflict blockers raised by this process (`task:head`), so one resolved while the conflict stays is not raised again each poll. */
  private readonly conflictsRaised = new Set<string>();
  /** Conflicts (`task:head`) this process saw go away: one that comes back is a new conflict, raised again. */
  private readonly conflictsCleared = new Set<string>();
  /** PRs (`task:prNumber`) seen merged or closed on GitHub: they are not read again. */
  private readonly ended = new Set<string>();
  /** The poll each watched task was last read in, so the least recently read go first. */
  private readonly lastPolled = new Map<string, number>();
  private polls = 0;

  constructor(deps: PrWatcherDeps) {
    this.deps = deps;
    this.intervalMs = deps.intervalMs ?? PR_WATCH_INTERVAL_MS;
    this.maxTasks = deps.maxTasksPerPoll ?? PR_WATCH_MAX_TASKS;
  }

  /** Starts polling every `intervalMs` (not at once); nothing when it is 0 or already started. */
  start(): void {
    if (this.disposed || this.timer !== null || this.intervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        if (this.deps.onError) this.deps.onError('*', err);
        else console.error('PR watch failed:', err);
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  /** One poll; while one is under way, that one. */
  pollOnce(): Promise<PrPollResult> {
    if (this.disposed) return Promise.resolve({ checked: 0, updated: [], blockers: [], skipped: 0 });
    if (this.polling) return this.polling;
    this.polling = this.poll().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  /** Stops polling and waits for the poll under way, which records nothing more. */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.polling?.catch(() => undefined);
  }

  /** The open tasks with a reviewed PR on GitHub, without those whose PR was seen merged or closed. */
  private watched(): Array<{ project: Project; task: Task }> {
    const out: Array<{ project: Project; task: Task }> = [];
    const live = new Set<string>();
    for (const project of this.deps.store.listProjects()) {
      if (!project.githubRepo) continue;
      for (const task of this.deps.store.listTasks(project.id, 'pr_open')) {
        if (task.prNumber === null || task.headSha === null || task.mergeIntent !== null) continue;
        const endKey = `${task.id}:${task.prNumber}`;
        live.add(endKey);
        if (!this.ended.has(endKey)) out.push({ project, task });
      }
    }
    // What is kept is about the tasks watched now, nothing more (TigerStyle: bounded).
    for (const key of this.ended) if (!live.has(key)) this.ended.delete(key);
    const ids = new Set(out.map(({ task }) => task.id));
    for (const id of this.lastPolled.keys()) if (!ids.has(id)) this.lastPolled.delete(id);
    for (const keys of [this.conflictsRaised, this.conflictsCleared]) {
      for (const key of keys) if (!ids.has(key.slice(0, key.lastIndexOf(':')))) keys.delete(key);
    }
    return out;
  }

  private async poll(): Promise<PrPollResult> {
    const result: PrPollResult = { checked: 0, updated: [], blockers: [], skipped: 0 };
    const poll = ++this.polls;
    // Least recently read first (never read: first of all); a stable sort keeps the store's order among equals.
    const all = this.watched().sort((a, b) => (this.lastPolled.get(a.task.id) ?? 0) - (this.lastPolled.get(b.task.id) ?? 0));
    result.skipped = Math.max(0, all.length - this.maxTasks);
    for (const { project, task } of all.slice(0, this.maxTasks)) {
      if (this.disposed) break;
      this.lastPolled.set(task.id, poll);
      if (this.deps.isTaskBusy?.(task.id)) continue;
      try {
        const status = await this.deps.github.getPullRequestStatus(project.repoPath, task.prNumber!);
        if (this.disposed) break;
        result.checked++;
        this.record(project, task, status, result);
      } catch (err) {
        if (this.deps.onError) this.deps.onError(task.id, err);
        else console.error(`PR watch of task ${task.id} failed:`, err);
      }
    }
    return result;
  }

  /** What `status` says about `seen` (the task when it was asked about), recorded only if the task is still that one. */
  private record(project: Project, seen: Task, status: PullRequestStatus, result: PrPollResult): void {
    if (status.state === 'UNKNOWN') return;
    const task = this.deps.store.getTask(seen.id);
    // A run, a merge or an edit came meanwhile: this answer is not about the task as it is now.
    if (
      !task ||
      task.status !== 'pr_open' ||
      task.prNumber !== seen.prNumber ||
      task.headSha !== seen.headSha ||
      // A rerun (or a refresh) set CI meanwhile: this answer is older than it, and must not undo it.
      task.ciStatus !== seen.ciStatus ||
      task.mergeIntent !== null ||
      this.deps.isTaskBusy?.(task.id)
    ) {
      return;
    }
    const prNumber = task.prNumber!;
    const headSha = task.headSha!;

    if (status.state === 'MERGED' || status.state === 'CLOSED') {
      // Not read again: a merged or closed PR does not change, and this one is logged once.
      this.ended.add(`${task.id}:${prNumber}`);
      const text = prEndLogText(status.state, prNumber);
      // Logged before this process started (the watcher ran before a restart): not again.
      if (this.hasLogged(task.id, text)) return;
      this.event(task, { kind: 'log', level: 'warn', data: {}, text });
      this.deps.onTaskUpdated?.(project.id, task.id);
      return;
    }

    // Only the reviewed commit's checks and conflicts are this task's.
    if (status.headSha === null || status.headSha.toLowerCase() !== headSha.toLowerCase()) return;

    if (status.ciStatus !== task.ciStatus) {
      this.deps.store.updateTask(task.id, { ciStatus: status.ciStatus });
      result.updated.push(task.id);
      if (status.ciStatus === 'failed') {
        // Raised on CI turning failed only (a restart finds it failed already), so a failure after a rerun raises again.
        const item = this.raiseOnce(project, task, 'ci_failed', prNumber, headSha, false, {
          body: `GitHub CI failed on PR #${prNumber} at the reviewed commit ${headSha.slice(0, 7)}. The failing logs, and a button that reruns the failed jobs, are under the task's Checks.`,
          options: [
            {
              id: 'inspect',
              label: 'Inspect the failing logs',
              consequence: "Closes this blocker. The logs and Rerun failed CI are under the task's Checks; nothing is rerun from here.",
              recommended: true,
            },
          ],
        });
        if (item) result.blockers.push(item.id);
      }
      this.deps.onTaskUpdated?.(project.id, task.id);
    }

    const conflictKey = `${task.id}:${headSha}`;
    if (status.mergeable === 'CONFLICTING') {
      if (!this.conflictsRaised.has(conflictKey)) {
        this.conflictsRaised.add(conflictKey);
        // A conflict this process saw go away is a new one; otherwise (first seen since a restart) a blocker already
        // raised for this head, even one resolved, is this conflict's.
        const comeBack = this.conflictsCleared.delete(conflictKey);
        const item = this.raiseOnce(project, task, 'conflict', prNumber, headSha, !comeBack, {
          body: `PR #${prNumber} conflicts with its base branch at the reviewed commit ${headSha.slice(0, 7)}. It cannot be merged until the conflict is resolved and the new commit is reviewed.`,
          options: [
            {
              id: 'acknowledge',
              label: 'Acknowledge',
              consequence: 'Closes this blocker. Resolve the conflict (or run the task again) so a new commit is verified and reviewed.',
              recommended: true,
            },
          ],
        });
        if (item) result.blockers.push(item.id);
      }
    } else if (status.mergeable === 'MERGEABLE') {
      if (this.conflictsRaised.delete(conflictKey)) this.conflictsCleared.add(conflictKey);
    }
  }

  /** A blocker, unless one with the same task, kind and head is open (or was ever raised, with `evenResolved`). */
  private raiseOnce(
    project: Project,
    task: Task,
    kind: 'ci_failed' | 'conflict',
    prNumber: number,
    headSha: string,
    evenResolved: boolean,
    content: { body: string; options: InboxItem['options'] },
  ): InboxItem | null {
    const title = prBlockerTitle(kind, prNumber, headSha);
    const raised = this.deps.store
      .listInbox(project.id, evenResolved)
      .some((i) => i.kind === 'blocker' && i.entityType === 'task' && i.entityId === task.id && i.title === title);
    if (raised) return null;
    const item = this.deps.store.createInboxItem({
      projectId: project.id,
      kind: 'blocker',
      title,
      body: content.body,
      entityType: 'task',
      entityId: task.id,
      options: content.options,
      requestedBy: REQUESTED_BY,
    });
    this.event(task, { kind: 'signoff', text: title, level: 'warn', data: { inboxId: item.id, itemKind: 'blocker' } });
    this.deps.onInboxUpdated?.(project.id);
    return item;
  }

  /** True when the task's log has a `log` event with exactly `text` (read a page at a time; the log is bounded). */
  private hasLogged(taskId: string, text: string): boolean {
    let after = 0;
    for (;;) {
      const page = this.deps.store.taskEvents.page(taskId, { after });
      if (page.events.some((e) => e.kind === 'log' && e.text === text)) return true;
      if (!page.hasMore || page.events.length === 0) return false;
      after = page.events.at(-1)!.seq;
    }
  }

  private event(task: Task, input: TaskEventInput): void {
    const event = this.deps.store.taskEvents.append(task.id, this.deps.store.taskEvents.latestRun(task.id), input);
    if (event) this.deps.onTaskEvent?.(task.projectId, task.id, event);
  }
}
