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
  githubRefusal,
  inspectRepo,
  localMergeCommands,
  localMergeProblem,
  mergedAtHead,
  removeTaskWorktree,
  requireBaseBranch,
  scrubbedEnv,
  type GitCheck,
  type GitCommand,
  type GitHubClient,
  type TaskWorktree,
} from '#git';
import type { Store } from '#store';
import { MergeProcess, runnerState, type MergeCommand, type MergeRunResult } from './merge-process.ts';
import type { PreviewManager } from './preview.ts';

const MAP_TITLE = 'Codebase Architecture Map';
const MAX_ERROR = 1_000;

export interface MergeLimits {
  /** What the command may take before it is ended. */
  localMs: number;
  githubMs: number;
  /** Between asking a command to end and ending it. */
  graceMs: number;
  /** How often a merge that an earlier server left running is looked at. */
  pollMs: number;
}

const LIMITS: MergeLimits = { localMs: 120_000, githubMs: 60_000, graceMs: 5_000, pollMs: 1_000 };

/** A place between two steps of a merge, for tests that end the process there. */
export type MergePoint = 'checked' | 'intended' | 'merged' | 'recorded' | `${MergeStepKind}:begin` | `${MergeStepKind}:acted` | `${MergeStepKind}:done`;

export interface MergeOptions {
  /** The head the caller reviewed; null where the task has no recorded commit. */
  headSha: string | null;
  override?: boolean;
  /** The Inbox item that asked for it, and how it is resolved by it. */
  resolution?: MergeResolution | null;
}

/** `elsewhere`: it was merged, but not as this merge would have: at another commit, or into another branch. */
type Outcome = { state: 'merged' } | { state: 'unknown'; why: string } | { state: 'not_merged'; why: string; elsewhere?: true };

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
  /** Time limits, shorter in tests. */
  limits?: Partial<MergeLimits>;
}

function reason(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR);
}

const short = (sha: string) => sha.slice(0, 7);

/**
 * Merges tasks. What is about to be done is stored before git is asked to do it (the intent), and what git did is
 * recorded in one transaction, with the steps that follow it. So a process that ends anywhere in between leaves either
 * an intent, whose outcome git is asked for, or steps, which are done again: a task is merged when git merged it, and
 * never otherwise. The command itself runs in a process of its own, which the intent names: while that is alive, the
 * outcome is not known.
 */
export class TaskMerger {
  private readonly deps: TaskMergerDeps;
  private readonly store: Store;
  private readonly limits: MergeLimits;
  /** In-process lock: a merge, its outcome, a step after it, or the removal of a worktree. */
  private readonly active = new Set<string>();
  /** Tasks whose merge is still running in a process of an earlier server. */
  private readonly watched = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(deps: TaskMergerDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.limits = { ...LIMITS, ...deps.limits };
  }

  /** Looks at nothing any more. What is running goes on. */
  close(): void {
    this.closed = true;
    for (const timer of this.watched.values()) clearTimeout(timer);
    this.watched.clear();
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
   *    authenticated, the PR's head is the reviewed one, its base has what that was reviewed against, GitHub is told to
   *    merge no other head), or locally, into the default branch of a clean checkout.
   *  - on GitHub, the PR's CI has not failed, unless `override` (see {@link assertCiNotFailed}).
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
      if (this.closed) return;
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
      return await describeTaskWorktree(this.worktreeOf(task, task.worktreePath), task.headSha);
    } catch (err) {
      return { files: [], fileCount: 0, commits: [], commitCount: 0, missing: false, problem: reason(err), fingerprint: '' };
    }
  }

  /** Removes a merged task's worktree with everything in it. `fingerprint`: of what the person was shown it holds. */
  async removeWorktree(taskId: string, fingerprint: string): Promise<Task> {
    const { status } = this.requireTask(taskId);
    assert(status === 'merged', 'TASK_NOT_MERGED', `The worktree of a task that is ${status} holds its work; only a merged task's can be removed`);
    return this.lock(taskId, async () => {
      const task = this.requireTask(taskId);
      if (task.worktreePath === null) return task;
      await this.deps.previews?.stop(taskId);
      const contents = await forceRemoveTaskWorktree(this.worktreeOf(task, task.worktreePath), task.headSha, fingerprint);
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
    const baseBranch = project.settings.defaultBranch;
    const baseHead = await requireBaseBranch(project.repoPath, baseBranch);
    const { override = false, resolution = null } = opts;
    const intent = { headSha, baseBranch, override, resolution, startedAt: new Date().toISOString(), runner: null, accepted: false, problem: null };
    if (githubBacked) await this.mergeOnGitHub(project, task, { ...intent, mode: 'github', baseHead: null });
    else await this.mergeLocally(project, task, { ...intent, mode: 'local', baseHead });
  }

  private async mergeLocally(project: Project, task: Task, begun: MergeIntent): Promise<void> {
    const input = { repoPath: project.repoPath, baseBranch: begun.baseBranch, branch: task.branch, expectedHead: begun.headSha, blueprintDir: project.settings.blueprintDir };
    const { baseBranch, headSha } = begun;
    const { baseSha } = task;
    // Only what was reviewed goes in: what comes before it has to be in the base branch already.
    const baseChanged = (read: boolean) =>
      `Nothing was merged: ${read ? 'it is not true that' : 'it could not be read whether'} ${baseBranch} contains ${short(baseSha!)}, which this change was reviewed against. Run the task again.`;
    if (baseSha !== null) {
      const contained = await branchContains(project.repoPath, baseBranch, baseSha);
      assert(contained === true, 'BASE_CHANGED', baseChanged(contained !== null));
    }
    const problem = await localMergeProblem(input);
    const what = task.branch ?? short(headSha);
    const failed = (why: string) => `Failed to merge ${what} into ${baseBranch}: ${why}`;
    assert(problem === null, 'LOCAL_MERGE_FAILED', failed(problem ?? ''));
    this.point('checked');
    const { onBase, hasBase, merge, check, abort } = localMergeCommands({ ...input, baseSha, message: `Merge ${what}: ${task.title}` });
    const { intent, result } = await this.run(task, begun, merge, { check, equals: headSha, command: abort }, this.limits.localMs, hasBase === null ? [onBase] : [onBase, hasBase]);
    const { unmet } = result;
    if (unmet?.index === 0) return this.settleFailed(task.id, 'LOCAL_MERGE_FAILED', failed(`Primary checkout must be on "${baseBranch}" to merge (git says: ${unmet.said}).`));
    if (unmet) return this.settleFailed(task.id, 'BASE_CHANGED', baseChanged(unmet.code === 0));
    if (result.code !== 0) return this.settleFailed(task.id, 'LOCAL_MERGE_FAILED', failed(result.said || 'git merge failed'));
    // Merged, but into what was checked out right then.
    const now = await this.outcomeOf(project, task, intent);
    if (now.state === 'merged') return this.settleMerged(task.id, intent);
    if (now.state === 'unknown') this.unknown(task, intent, now.why);
    this.assertKnown(now);
    const elsewhere = await mergedAtHead(project.repoPath, headSha);
    const message =
      elsewhere === null
        ? `git said that it merged, but ${baseBranch} does not contain ${short(headSha)}.`
        : `git merged into ${elsewhere}, not into ${baseBranch}, because the checkout was switched meanwhile. Undo it there.`;
    this.drop(task, intent, message, 'error');
    assert(false, 'LOCAL_MERGE_FAILED', message);
  }

  private async mergeOnGitHub(project: Project, task: Task, begun: MergeIntent): Promise<void> {
    const prNumber = task.prNumber!;
    const { github } = this.deps;
    const cwd = project.repoPath;
    const ghAuth = await github.isAuthenticated();
    assert(ghAuth.available, 'GH_NOT_AUTHENTICATED', `GitHub CLI is not authenticated; cannot merge PR #${prNumber}: ${ghAuth.reason ?? ''}`.trim());
    const seen = await github.getPullRequest(cwd, prNumber);
    assert(seen.ok, 'PR_VIEW_FAILED', seen.ok ? '' : `Cannot read PR #${prNumber}: ${seen.error}`);
    const { pr } = seen;
    assert(
      pr.headSha.toLowerCase() === begun.headSha.toLowerCase(),
      'PR_HEAD_MISMATCH',
      `PR #${prNumber} head is ${short(pr.headSha)} but the verified & reviewed commit is ${short(begun.headSha)}. Run the task again so new commits are verified and reviewed.`,
    );
    assert(
      pr.baseBranch === begun.baseBranch,
      'PR_BASE_MISMATCH',
      `PR #${prNumber} merges into ${pr.baseBranch}, but the project's base branch is ${begun.baseBranch}. Change the PR's base; nothing was merged.`,
    );
    if (pr.state === 'MERGED') {
      // Merged on GitHub already, at exactly this head: what is left is to record it.
      this.point('checked');
      this.intend(task, begun);
      return this.settleMerged(task.id, begun);
    }
    assert(!pr.autoMerge, 'PR_AUTO_MERGE', `Auto-merge is on for PR #${prNumber}: GitHub would merge whatever is pushed to it. Turn it off on GitHub first.`);
    if (!begun.override) await this.assertCiNotFailed(task, prNumber, cwd, begun.headSha);
    // Only what was reviewed goes in: what comes before it has to be in GitHub's base already, wherever the local one is.
    if (task.baseSha !== null) {
      const base = pr.baseSha === null ? ({ ok: true, contained: false } as const) : await github.containsCommit(cwd, pr.baseSha, task.baseSha);
      assert(base.ok, 'PR_VIEW_FAILED', base.ok ? '' : `Cannot read the base of PR #${prNumber}: ${base.error}`);
      assert(base.contained, 'BASE_CHANGED', `Nothing was merged: GitHub's ${begun.baseBranch} does not contain ${short(task.baseSha)}, which this change was reviewed against. Push ${begun.baseBranch}, or run the task again.`);
    }
    this.point('checked');
    const command = pr.hasQueue ? github.enqueueCommand(cwd, pr.id, begun.headSha) : github.mergeCommand(cwd, prNumber, begun.headSha);
    const { intent, result } = await this.run(task, begun, command, null, this.limits.githubMs);
    if (result.code !== 0) {
      const refusal = githubRefusal(result.stdout);
      return this.settleFailed(task.id, 'PR_MERGE_FAILED', `Failed to merge PR #${prNumber}: ${refusal ?? result.said}`, { answered: refusal !== null });
    }
    // "Success" can also mean that GitHub will merge it later.
    const now = await this.outcomeOf(project, task, { ...intent, accepted: true });
    if (now.state === 'merged') return this.settleMerged(task.id, intent);
    if (now.state === 'not_merged' && now.elsewhere) {
      const message = `${now.why}. Undo it there.`;
      this.drop(task, intent, message, 'error');
      assert(false, 'PR_MERGE_FAILED', message);
    }
    const why = now.state === 'unknown' ? now.why : `GitHub accepted it, but PR #${prNumber} is not merged yet`;
    this.unknown(task, { ...intent, accepted: true }, why);
    this.assertKnown({ state: 'unknown', why });
  }

  /**
   * Reads the CI status of the PR's head, which must be `headSha` (the reviewed one, checked before this: a PR moved
   * since is refused with `PR_HEAD_MISMATCH`, never judged by another commit's checks), and records it on the task.
   * Refuses with `CI_FAILED` when CI failed; an explicit override skips this. A status that cannot be read refuses
   * nothing: GitHub still enforces its own required checks.
   */
  private async assertCiNotFailed(task: Task, prNumber: number, cwd: string, headSha: string): Promise<void> {
    const status = await this.deps.github.getPullRequestStatus(cwd, prNumber);
    if (status.state === 'UNKNOWN') return;
    assert(
      status.headSha !== null && status.headSha.toLowerCase() === headSha.toLowerCase(),
      'PR_HEAD_MISMATCH',
      status.headSha === null
        ? `GitHub did not report the head commit for PR #${prNumber}; its CI cannot be verified against reviewed commit ${short(headSha)}.`
        : `PR #${prNumber} head is ${short(status.headSha)} but the verified & reviewed commit is ${short(headSha)}; nothing was merged. Run the task again so new commits are verified and reviewed.`,
    );
    const now = this.requireTask(task.id);
    if (status.ciStatus !== now.ciStatus && now.headSha?.toLowerCase() === headSha.toLowerCase()) {
      this.store.updateTask(task.id, { ciStatus: status.ciStatus });
      this.deps.onTaskUpdated(task.projectId, task.id);
    }
    assert(
      status.ciStatus !== 'failed',
      'CI_FAILED',
      `CI failed on PR #${prNumber} at ${short(headSha)}; nothing was merged. Fix the failing checks (Request Changes, or run the task again), then merge once CI passes.`,
    );
  }

  /** Runs a command that can merge, in a process that is stored in the intent before it is told to go. */
  private async run(
    task: Task,
    begun: MergeIntent,
    command: GitCommand,
    cleanup: { check: GitCommand; equals: string; command: GitCommand } | null,
    timeoutMs: number,
    checks: GitCheck[] = [],
  ): Promise<{ intent: MergeIntent; result: MergeRunResult }> {
    const of = ({ bin, args, cwd }: GitCommand): MergeCommand => ({ bin, args, cwd, env: scrubbedEnv({}, { allowGitCredentials: true }) });
    const runner = await MergeProcess.start();
    const intent = { ...begun, runner: runner.identity };
    try {
      this.intend(task, intent);
    } catch (err) {
      await runner.cancel();
      throw err;
    }
    const after = cleanup && { check: of(cleanup.check), equals: cleanup.equals, command: of(cleanup.command) };
    const before = checks.map(({ command: check, equals }) => ({ command: of(check), equals }));
    return { intent, result: await runner.run(of(command), after, { timeoutMs, graceMs: this.limits.graceMs }, before) };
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

  private drop(task: Task, { mode, headSha }: MergeIntent, text: string, level: 'warn' | 'error'): void {
    this.store.setMergeIntent(task.id, null);
    this.deps.recordEvent(task.id, { kind: 'merge_dropped', level, text, data: { mode, headSha } });
    this.deps.onTaskUpdated(task.projectId, task.id);
  }

  /** The merge command failed. It may have merged all the same; only when it did not is that what failed. */
  private async settleFailed(taskId: string, code: string, message: string, { answered = true } = {}): Promise<void> {
    const outcome = await this.settle(taskId, null, { steps: false, failure: message, answered });
    if (outcome.state === 'merged') return;
    this.assertKnown(outcome);
    assert(false, code, message);
  }

  /** Asks git what came of the task's intent and records it. `resolution`: of the item that asks now. */
  private async settle(taskId: string, resolution: MergeResolution | null, { steps = true, failure = null as string | null, answered = true } = {}): Promise<Outcome> {
    const task = this.requireTask(taskId);
    const intent = task.mergeIntent!;
    const outcome = await this.outcomeOf(this.requireProject(task.projectId), task, intent, { answered });
    if (outcome.state === 'merged') {
      this.record(this.requireTask(taskId), intent.mode, { override: intent.override, resolution: resolution ?? intent.resolution });
      if (steps) await this.runSteps(taskId);
    } else if (outcome.state === 'unknown') {
      this.unknown(task, intent, outcome.why);
    } else {
      const { why, elsewhere = false } = outcome;
      this.drop(task, intent, elsewhere ? why : (failure ?? `The merge of ${short(intent.headSha)} did not happen: ${why}`), elsewhere ? 'error' : 'warn');
    }
    return outcome;
  }

  /** `answered`: false right after a command that GitHub did not answer: what it has not done by now it can still do. */
  private async outcomeOf(project: Project, task: Task, intent: MergeIntent, { answered = true } = {}): Promise<Outcome> {
    if (intent.runner !== null) {
      const { pid } = intent.runner;
      const state = await runnerState(intent.runner);
      if (state === 'alive') {
        this.watch(task.id);
        return { state: 'unknown', why: `The merge is still running (process ${pid})` };
      }
      if (state === 'unknown') return { state: 'unknown', why: `It cannot be told whether the merge is still running (process ${pid})` };
    }
    if (intent.mode === 'local') {
      const contained = await branchContains(project.repoPath, intent.baseBranch, intent.headSha);
      if (contained === null) return { state: 'unknown', why: `${project.repoPath} could not be read` };
      return contained ? { state: 'merged' } : { state: 'not_merged', why: `${intent.baseBranch} does not contain it` };
    }
    const prNumber = task.prNumber;
    if (prNumber === null) return { state: 'not_merged', why: 'the task has no PR' };
    const seen = await this.deps.github.getPullRequest(project.repoPath, prNumber);
    if (!seen.ok) return { state: 'unknown', why: `PR #${prNumber} could not be read: ${seen.error}` };
    const { pr } = seen;
    if (pr.state === 'MERGED') {
      const elsewhere = (why: string): Outcome => ({ state: 'not_merged', why: `PR #${prNumber} was merged ${why}`, elsewhere: true });
      if (pr.headSha.toLowerCase() !== intent.headSha.toLowerCase()) return elsewhere(`at ${short(pr.headSha)}, not at the reviewed commit`);
      return pr.baseBranch === intent.baseBranch ? { state: 'merged' } : elsewhere(`into ${pr.baseBranch}, not into ${intent.baseBranch}`);
    }
    // GitHub may have taken it on, whether the command got to say so or not. An older build's intent has neither, and keeps its rule.
    const taken = intent.accepted || intent.runner !== null;
    if (pr.state === 'OPEN' && taken) {
      if (pr.queued) return { state: 'unknown', why: `In GitHub's merge queue` };
      if (pr.autoMerge) return { state: 'unknown', why: 'Auto-merge is on' };
    }
    if (!answered) return { state: 'unknown', why: 'GitHub did not answer whether it was merged' };
    if (pr.state === 'CLOSED') return { state: 'not_merged', why: `PR #${prNumber} was closed without merging` };
    return { state: 'not_merged', why: `PR #${prNumber} is still open${taken ? ', and GitHub will not merge it any more' : ''}` };
  }

  /** Settles the task's merge by itself once the process it runs in has ended. */
  private watch(taskId: string): void {
    if (this.closed || this.watched.has(taskId)) return;
    const look = async () => {
      const runner = this.store.getTask(taskId)?.mergeIntent?.runner ?? null;
      const state = runner === null ? null : await runnerState(runner);
      this.watched.delete(taskId);
      if (this.closed || state === null) return;
      if (state !== 'ended' || this.active.has(taskId)) return this.watch(taskId);
      await this.lock(taskId, async () => {
        if (this.store.getTask(taskId)?.mergeIntent) await this.settle(taskId, null);
      });
    };
    const timer = setTimeout(() => void look().catch(() => this.watched.delete(taskId)), this.limits.pollMs);
    timer.unref();
    this.watched.set(taskId, timer);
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
      const result = await removeTaskWorktree({ repoPath: project.repoPath, worktreePath: task.worktreePath, branch: task.branch }, task.headSha);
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

  private worktreeOf(task: Task, worktreePath: string): TaskWorktree {
    return { repoPath: this.requireProject(task.projectId).repoPath, worktreePath, branch: task.branch };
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
