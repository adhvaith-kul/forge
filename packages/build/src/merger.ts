import {
  MERGE_STEPS,
  assert,
  type MergeIntent,
  type MergeResolution,
  type MergeStepKind,
  type Project,
  type Task,
  type TaskEvent,
  type TaskEventInput,
  type WorktreeContents,
} from '#shared';
import type { BlueprintWriter } from '#blueprint';
import {
  branchContains,
  deleteRemoteBranch,
  describeTaskWorktree,
  forceRemoveTaskWorktree,
  inspectRepo,
  localMergeProblem,
  mergeBranchLocally,
  removeTaskWorktree,
  revParse,
  type GitHubClient,
} from '#git';
import type { Store } from '#store';
import type { PreviewManager } from './preview.ts';

const MAP_TITLE = 'Codebase Architecture Map';
const MAX_ERROR = 1_000;

/** A place between two steps of a merge, for tests that end the process there. */
export type MergePoint = 'checked' | 'intended' | 'merged' | 'recorded' | `${MergeStepKind}:begin` | `${MergeStepKind}:acted` | `${MergeStepKind}:done`;

export interface MergeOptions {
  /** The head the caller reviewed; null where the task has no recorded commit. */
  headSha: string | null;
  override?: boolean;
  /** The Inbox item that asked for it, and how it is resolved by it. */
  resolution?: MergeResolution | null;
}

type Outcome = { state: 'merged' } | { state: 'not_merged' | 'unknown'; why: string };

export interface TaskMergerDeps {
  store: Store;
  github: GitHubClient;
  blueprint: BlueprintWriter;
  previews?: PreviewManager;
  isRunning: (taskId: string) => boolean;
  /** Adds an event to the task's latest run and announces it. */
  recordEvent: (taskId: string, input: TaskEventInput) => void;
  /** Announces an event that was added. */
  emitEvent: (event: TaskEvent) => void;
  onTaskUpdated: (projectId: string, taskId: string) => void;
  onInboxUpdated: (projectId: string) => void;
  onPoint?: (point: MergePoint) => void;
}

function reason(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR);
}

const short = (sha: string) => sha.slice(0, 7);

/**
 * Merges tasks. What is about to be done is stored before git is asked to do it (the intent), and what git did is
 * recorded in one transaction, with the steps that follow it. So a process that ends anywhere in between leaves either
 * an intent, whose outcome git is asked for, or steps, which are done again: a task is merged when git merged it, and
 * never otherwise.
 */
export class TaskMerger {
  private readonly deps: TaskMergerDeps;
  private readonly store: Store;
  /** In-process lock: a merge, its outcome, a step after it, or the removal of a worktree. */
  private readonly active = new Set<string>();

  constructor(deps: TaskMergerDeps) {
    this.deps = deps;
    this.store = deps.store;
  }

  /** Something here owns the task, or a merge of it was begun whose outcome is not known. */
  isBusy(taskId: string): boolean {
    return this.active.has(taskId) || (this.store.getTask(taskId)?.mergeIntent ?? null) !== null;
  }

  /**
   * Merge a reviewed task. Preconditions (fail fast, nothing changes on failure):
   *  - `headSha` is the head recorded now (null: none is): what is merged is what the caller reviewed;
   *  - status is `pr_open`, or `blocked` with an explicit `override`;
   *  - a task that has a branch or a head is merged by git alone, exactly at that head: on GitHub (a PR exists, `gh` is
   *    authenticated, the PR's head is the reviewed one, `gh pr merge --match-head-commit`), or locally, into the
   *    default branch of a clean checkout.
   * What follows the merge never fails it.
   */
  async merge(taskId: string, opts: MergeOptions): Promise<Task> {
    this.assertMergeable(this.requireTask(taskId), opts);
    return this.lock(taskId, async () => {
      if (this.requireTask(taskId).mergeIntent !== null) {
        const outcome = await this.settle(taskId, opts.resolution ?? null);
        if (outcome.state === 'merged') return this.requireTask(taskId);
        this.assertKnown(outcome);
        // Nothing happened the last time; what holds now is checked again.
        this.assertMergeable(this.requireTask(taskId), opts, { locked: true });
      }
      const task = this.requireTask(taskId);
      const project = this.requireProject(task.projectId);
      const githubBacked = Boolean(project.githubRepo) || task.prNumber !== null;
      if (task.branch === null && task.headSha === null && !githubBacked) {
        // Nothing of it is in git, so there is nothing for git to merge.
        this.record(task, 'none', { override: opts.override === true, resolution: opts.resolution ?? null });
      } else {
        await this.mergeInGit(project, task, githubBacked, opts);
      }
      await this.runSteps(taskId);
      return this.requireTask(taskId);
    });
  }

  /** Finds out what came of a merge that was begun. Throws `MERGE_UNKNOWN` while that cannot be told. */
  async check(taskId: string): Promise<Task> {
    this.requireTask(taskId);
    return this.lock(taskId, async () => {
      if (this.requireTask(taskId).mergeIntent !== null) {
        const outcome = await this.settle(taskId, null);
        this.assertKnown(outcome);
      }
      return this.requireTask(taskId);
    });
  }

  /** Does one step after a merge again. */
  async retryStep(taskId: string, kind: MergeStepKind): Promise<Task> {
    this.requireTask(taskId);
    return this.lock(taskId, async () => {
      await this.runStep(taskId, kind);
      return this.requireTask(taskId);
    });
  }

  /** At server start: settles what an earlier process began, and does the steps it left. */
  async recover(): Promise<void> {
    for (const { id } of this.store.listUnsettledMerges()) {
      if (this.active.has(id)) continue;
      try {
        await this.lock(id, async () => {
          if (this.store.getTask(id)?.mergeIntent) await this.settle(id, null);
          else await this.runSteps(id);
        });
      } catch {
        // deleted meanwhile, or the database is closed: there is nothing left to settle
      }
    }
  }

  /** What removing a merged task's worktree would lose; null when it has none. */
  async describeWorktree(taskId: string): Promise<WorktreeContents | null> {
    const task = this.requireTask(taskId);
    if (task.worktreePath === null) return null;
    try {
      return await describeTaskWorktree(this.requireProject(task.projectId).repoPath, task.worktreePath, task.headSha);
    } catch (err) {
      return { files: [], fileCount: 0, commits: [], commitCount: 0, missing: false, problem: reason(err), fingerprint: '' };
    }
  }

  /** Removes a merged task's worktree with everything in it. `fingerprint`: what the person was shown it holds. */
  async removeWorktree(taskId: string, fingerprint: string | null): Promise<Task> {
    const { status } = this.requireTask(taskId);
    assert(status === 'merged', 'TASK_NOT_MERGED', `The worktree of a task that is ${status} holds its work; only a merged task's can be removed`);
    return this.lock(taskId, async () => {
      const task = this.requireTask(taskId);
      if (task.worktreePath === null) return task;
      const { repoPath } = this.requireProject(task.projectId);
      await this.deps.previews?.stop(taskId);
      const contents = await describeTaskWorktree(repoPath, task.worktreePath, task.headSha);
      assert(
        fingerprint === null || contents.missing || contents.fingerprint === fingerprint,
        'WORKTREE_CHANGED',
        'The worktree changed since it was listed. Look at what would be lost again.',
      );
      await forceRemoveTaskWorktree(repoPath, task.worktreePath);
      this.store.transaction(() => {
        this.store.updateTask(taskId, { worktreePath: null });
        this.dropStep(taskId, 'worktree');
      });
      const { fileCount: files, commitCount: commits } = contents;
      this.deps.recordEvent(taskId, { kind: 'worktree_removed', text: 'Worktree removed', data: { files, commits } });
      return this.requireTask(taskId);
    });
  }

  // ---- Merging -----------------------------------------------------------------

  private assertMergeable(task: Task, { headSha, override }: MergeOptions, { locked = false } = {}): void {
    assert(locked || !this.active.has(task.id), 'TASK_MERGE_IN_PROGRESS', `Task "${task.title}" is already being merged`);
    assert(!this.deps.isRunning(task.id), 'TASK_ALREADY_RUNNING', `Task "${task.title}" is still building`);
    assert(
      task.status === 'pr_open' || (task.status === 'blocked' && override === true),
      'TASK_NOT_MERGEABLE',
      `Task "${task.title}" is ${task.status}; only a pr_open task (or a blocked one with an explicit override) can be merged`,
    );
    // In the same step as the lock: no run can record another head in between.
    assert(headSha === task.headSha, 'HEAD_CHANGED', 'This change has a new commit. Review it before merging.');
  }

  private assertKnown(outcome: Outcome): void {
    assert(outcome.state !== 'unknown', 'MERGE_UNKNOWN', outcome.state === 'unknown' ? `It is not known whether this was merged: ${outcome.why}` : '');
  }

  private async mergeInGit(project: Project, task: Task, githubBacked: boolean, opts: MergeOptions): Promise<void> {
    const repo = await inspectRepo(project.repoPath);
    assert(repo.isGitRepo, 'REPO_UNAVAILABLE', `${project.repoPath} ${repo.exists ? 'is not a git repository' : 'is not there'}; nothing was merged`);
    assert(!githubBacked || task.prNumber !== null, 'PR_MISSING', `Project is GitHub-backed (${project.githubRepo ?? 'origin'}) but no PR was opened for "${task.title}". Fix gh auth/push and run the task again.`);
    const { headSha } = task;
    assert(headSha, 'TASK_HEAD_UNKNOWN', `Task "${task.title}" has no reviewed commit recorded; run it again before merging`);
    const common = { headSha, override: opts.override === true, resolution: opts.resolution ?? null, startedAt: new Date().toISOString(), problem: null };
    if (githubBacked) await this.mergeOnGitHub(project, task, { ...common, mode: 'github', baseBranch: repo.defaultBranch, baseHead: null });
    else await this.mergeLocally(project, task, { ...common, mode: 'local', baseBranch: repo.defaultBranch, baseHead: await revParse(project.repoPath, `refs/heads/${repo.defaultBranch}`) });
  }

  private async mergeLocally(project: Project, task: Task, intent: MergeIntent): Promise<void> {
    const input = { repoPath: project.repoPath, baseBranch: intent.baseBranch, branch: task.branch, expectedHead: intent.headSha, blueprintDir: project.settings.blueprintDir };
    const problem = await localMergeProblem(input);
    const failed = (why: string) => `Failed to merge ${task.branch ?? short(intent.headSha)} into ${intent.baseBranch}: ${why}`;
    assert(problem === null, 'LOCAL_MERGE_FAILED', failed(problem ?? ''));
    this.point('checked');
    this.intend(task, intent);
    const res = await mergeBranchLocally({ ...input, message: `Merge ${task.branch ?? short(intent.headSha)}: ${task.title}` });
    if (res.ok) this.settleMerged(task.id, intent);
    else await this.settleFailed(task.id, 'LOCAL_MERGE_FAILED', failed(res.error ?? 'git merge failed'));
  }

  private async mergeOnGitHub(project: Project, task: Task, intent: MergeIntent): Promise<void> {
    const prNumber = task.prNumber!;
    const { github } = this.deps;
    const cwd = project.repoPath;
    const ghAuth = await github.isAuthenticated();
    assert(ghAuth.available, 'GH_NOT_AUTHENTICATED', `GitHub CLI is not authenticated; cannot merge PR #${prNumber}: ${ghAuth.reason ?? ''}`.trim());
    const head = await github.getPullRequestHead(cwd, prNumber);
    assert(head.ok && head.headSha, 'PR_VIEW_FAILED', `Cannot read PR #${prNumber}: ${head.error ?? 'unknown error'}`);
    assert(
      head.headSha.toLowerCase() === intent.headSha.toLowerCase(),
      'PR_HEAD_MISMATCH',
      `PR #${prNumber} head is ${short(head.headSha)} but the verified & reviewed commit is ${short(intent.headSha)}. Run the task again so new commits are verified and reviewed.`,
    );
    this.point('checked');
    this.intend(task, intent);
    // Merged on GitHub already, at exactly this head: what is left is to record it.
    if (head.state === 'MERGED') return this.settleMerged(task.id, intent);
    const res = await github.mergePullRequest(cwd, prNumber, 'squash', { matchHeadCommit: intent.headSha });
    if (!res.ok) return this.settleFailed(task.id, 'PR_MERGE_FAILED', `Failed to merge PR #${prNumber}: ${res.error}`);
    // "Success" can also mean that it was put in a merge queue.
    const now = await this.outcomeOf(project, task, intent);
    if (now.state === 'merged') return this.settleMerged(task.id, intent);
    const why = now.state === 'unknown' ? now.why : `GitHub accepted it, but PR #${prNumber} is not merged yet`;
    this.unknown(task, intent, why);
    this.assertKnown({ state: 'unknown', why });
  }

  private intend(task: Task, intent: MergeIntent): void {
    this.store.setMergeIntent(task.id, intent);
    this.deps.onTaskUpdated(task.projectId, task.id);
    this.point('intended');
  }

  private unknown(task: Task, intent: MergeIntent, why: string): void {
    this.store.setMergeIntent(task.id, { ...intent, problem: why.slice(0, MAX_ERROR) });
    this.deps.onTaskUpdated(task.projectId, task.id);
  }

  private settleMerged(taskId: string, intent: MergeIntent): void {
    this.point('merged');
    this.record(this.requireTask(taskId), intent.mode, intent);
  }

  /** The merge command failed. It may have merged all the same; only when it did not is that what failed. */
  private async settleFailed(taskId: string, code: string, message: string): Promise<void> {
    const outcome = await this.settle(taskId, null, { steps: false, failure: message });
    if (outcome.state === 'merged') return;
    this.assertKnown(outcome);
    assert(false, code, message);
  }

  /** Asks git what came of the task's intent and records it. `resolution`: of the item that asks now. */
  private async settle(taskId: string, resolution: MergeResolution | null, { steps = true, failure = null as string | null } = {}): Promise<Outcome> {
    const task = this.requireTask(taskId);
    const intent = task.mergeIntent!;
    const outcome = await this.outcomeOf(this.requireProject(task.projectId), task, intent);
    if (outcome.state === 'merged') {
      this.record(this.requireTask(taskId), intent.mode, { override: intent.override, resolution: resolution ?? intent.resolution });
      if (steps) await this.runSteps(taskId);
    } else if (outcome.state === 'unknown') {
      this.unknown(task, intent, outcome.why);
    } else {
      const { mode, headSha } = intent;
      this.store.setMergeIntent(taskId, null);
      this.deps.recordEvent(taskId, { kind: 'merge_dropped', level: 'warn', text: failure ?? `The merge of ${short(headSha)} did not happen: ${outcome.why}`, data: { mode, headSha } });
      this.deps.onTaskUpdated(task.projectId, taskId);
    }
    return outcome;
  }

  private async outcomeOf(project: Project, task: Task, intent: MergeIntent): Promise<Outcome> {
    if (intent.mode === 'local') {
      const contained = await branchContains(project.repoPath, intent.baseBranch, intent.headSha);
      if (contained === null) return { state: 'unknown', why: `${project.repoPath} could not be read` };
      return contained ? { state: 'merged' } : { state: 'not_merged', why: `${intent.baseBranch} does not contain it` };
    }
    const prNumber = task.prNumber;
    if (prNumber === null) return { state: 'not_merged', why: 'the task has no PR' };
    const pr = await this.deps.github.getPullRequestHead(project.repoPath, prNumber);
    if (!pr.ok || !pr.headSha) return { state: 'unknown', why: `PR #${prNumber} could not be read: ${pr.error ?? 'unknown error'}` };
    if (pr.state === 'MERGED') {
      return pr.headSha.toLowerCase() === intent.headSha.toLowerCase()
        ? { state: 'merged' }
        : { state: 'not_merged', why: `PR #${prNumber} was merged at ${short(pr.headSha)}, not at the reviewed commit` };
    }
    if (pr.state === 'OPEN') return { state: 'not_merged', why: `PR #${prNumber} is still open` };
    if (pr.state === 'CLOSED') return { state: 'not_merged', why: `PR #${prNumber} was closed without merging` };
    return { state: 'unknown', why: `PR #${prNumber} is ${pr.state ?? 'in a state that was not told'}` };
  }

  /** Records a merge, whole: the task, the item that asked for it, the event, and what is still to do. */
  private record(task: Task, mode: 'github' | 'local' | 'none', { override, resolution }: Pick<MergeIntent, 'override' | 'resolution'>): void {
    const needed: Record<MergeStepKind, boolean> = { inbox: true, worktree: task.worktreePath !== null, branch: mode === 'github' && task.branch !== null, map: task.diffmap !== null };
    const event = this.store.transaction(() => {
      this.store.updateTask(task.id, { status: 'merged', blockedReason: null });
      this.store.setMergeIntent(task.id, null);
      this.store.setMergeSteps(task.id, MERGE_STEPS.filter((kind) => needed[kind]).map((kind) => ({ kind, attempts: 0, error: null })));
      if (resolution && this.store.getInboxItem(resolution.inboxId)?.status === 'open') {
        const { inboxId, ...rest } = resolution;
        this.store.resolveInboxItem(inboxId, { status: 'resolved', ...rest });
      }
      const merged = this.store.taskEvents.append(task.id, this.store.taskEvents.latestRun(task.id), {
        kind: 'merged',
        text: task.prNumber !== null ? `Merged PR #${task.prNumber}` : 'Merged',
        data: { mode, headSha: task.headSha, override },
      });
      this.store.recordObs({
        projectId: task.projectId,
        sessionId: null,
        kind: 'pr_merge',
        provider: null,
        model: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        durationMs: 0,
        meta: { taskId: task.id, prNumber: task.prNumber, headSha: task.headSha, mergeMode: mode, override },
      });
      return merged;
    });
    this.point('recorded');
    if (event) this.deps.emitEvent(event);
    this.deps.onTaskUpdated(task.projectId, task.id);
    this.deps.onInboxUpdated(task.projectId);
  }

  // ---- After the merge ---------------------------------------------------------

  private async runSteps(taskId: string): Promise<void> {
    for (const { kind } of this.requireTask(taskId).mergeSteps) await this.runStep(taskId, kind);
  }

  /** Does one step that is still to do. A failure is shown on the task, and is the step's alone. */
  private async runStep(taskId: string, kind: MergeStepKind): Promise<void> {
    const task = this.requireTask(taskId);
    if (!task.mergeSteps.some((s) => s.kind === kind)) return;
    this.point(`${kind}:begin`);
    try {
      await this.steps[kind](task, this.requireProject(task.projectId));
    } catch (err) {
      const error = reason(err);
      this.store.setMergeSteps(
        taskId,
        this.requireTask(taskId).mergeSteps.map((s) => (s.kind === kind ? { ...s, attempts: s.attempts + 1, error } : s)),
      );
      this.deps.recordEvent(taskId, { kind: 'log', level: 'warn', text: `After the merge: ${STEP_FAILED[kind]}: ${error}`, data: {} });
    }
    this.point(`${kind}:done`);
    this.deps.onTaskUpdated(task.projectId, taskId);
  }

  private dropStep(taskId: string, kind: MergeStepKind): void {
    this.store.setMergeSteps(taskId, (this.store.getTask(taskId)?.mergeSteps ?? []).filter((s) => s.kind !== kind));
  }

  /** Each ends with its own record that it is done, together with what it changed. */
  private readonly steps: Record<MergeStepKind, (task: Task, project: Project) => Promise<void>> = {
    inbox: async (task) => {
      this.store.transaction(() => {
        for (const item of this.store.listInbox(task.projectId)) {
          if (item.entityId !== task.id || (item.kind !== 'signoff' && item.kind !== 'blocker')) continue;
          this.store.resolveInboxItem(item.id, { status: 'dismissed', note: 'Task merged', resolvedBy: 'system' });
        }
        this.dropStep(task.id, 'inbox');
      });
      this.deps.onInboxUpdated(task.projectId);
    },
    worktree: async (task, project) => {
      if (task.worktreePath === null) return this.dropStep(task.id, 'worktree');
      // The app preview runs from it.
      await this.deps.previews?.stop(task.id);
      const result = await removeTaskWorktree(project.repoPath, task.worktreePath, task.headSha);
      this.point('worktree:acted');
      this.store.transaction(() => {
        if (result.removed) this.store.updateTask(task.id, { worktreePath: null });
        this.dropStep(task.id, 'worktree');
      });
      if (result.removed) return;
      const { files, commits, why } = result;
      this.deps.recordEvent(task.id, { kind: 'worktree_kept', level: 'warn', text: `Worktree kept: ${why}`, data: { files, commits } });
    },
    branch: async (task, project) => {
      const { branch, headSha } = task;
      const result = branch === null || headSha === null ? 'gone' : await deleteRemoteBranch(project.repoPath, branch, headSha);
      this.point('branch:acted');
      this.dropStep(task.id, 'branch');
      if (result === 'kept') {
        this.deps.recordEvent(task.id, { kind: 'log', level: 'warn', text: `Remote branch ${branch} kept: it is not at the merged commit`, data: {} });
      }
    },
    map: async (task, project) => {
      this.deps.blueprint.unit(() => {
        if (task.diffmap) {
          const { diffmap, title, prNumber } = task;
          const existing = this.store.getBlueprintDocBySlug(project.id, 'map', 'map');
          const addition = `\n### ${title}${prNumber ? ` (PR #${prNumber})` : ''}\n${diffmap.summary}\n${diffmap.nodes.map((n) => `- **${n.title}** (${n.kind}): ${n.summary}`).join('\n')}\n`;
          this.deps.blueprint.save({
            projectId: project.id,
            kind: 'map',
            slug: 'map',
            title: MAP_TITLE,
            content: `${existing?.content ?? '# Codebase Architecture Map\n'}\n${addition}`.trim(),
            summary: `Updated after merging ${title}`,
            authorId: 'system',
          });
        }
        this.dropStep(task.id, 'map');
      });
    },
  };

  // ---- Shared ------------------------------------------------------------------

  private async lock<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    assert(!this.active.has(taskId), 'TASK_BUSY', `Task "${this.store.getTask(taskId)?.title ?? taskId}" is being merged`);
    this.active.add(taskId);
    try {
      return await work();
    } catch (err) {
      // Whatever went wrong: a merge that was begun is not going on any more, and can be asked about.
      const task = this.store.getTask(taskId);
      if (task?.mergeIntent && task.mergeIntent.problem === null) this.unknown(task, task.mergeIntent, reason(err));
      throw err;
    } finally {
      this.active.delete(taskId);
      const task = this.store.getTask(taskId);
      if (task) this.deps.onTaskUpdated(task.projectId, taskId);
    }
  }

  private point(point: MergePoint): void {
    this.deps.onPoint?.(point);
  }

  private requireTask(taskId: string): Task {
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    return task;
  }

  private requireProject(projectId: string): Project {
    const project = this.store.getProject(projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${projectId} not found`);
    return project;
  }
}

const STEP_FAILED: Record<MergeStepKind, string> = {
  inbox: 'its Inbox items could not be closed',
  worktree: 'the worktree could not be cleaned up',
  branch: 'the remote branch could not be deleted',
  map: 'the codebase map could not be updated',
};
