import {
  assert,
  TASK_EVENT_LIMITS,
  clipText,
  commitDiffText,
  type CommitDiff,
  type ContextSnapshot,
  type DiffPair,
  type InboxItem,
  type Project,
  type ProviderKind,
  type Task,
  type TaskEvent,
  type TaskEventInput,
  type TaskStatus,
} from '#shared';
import { BlueprintWriter } from '#blueprint';
import type { ContextEngine } from '#context';
import { GitHubClient, commitWorktreeChanges, detectFileOverlaps, inspectRepo, type PullRequestStatus } from '#git';
import type { RuntimeRegistry } from '#runtime';
import type { Store } from '#store';
import { readPair } from './commit-diffs.ts';
import { startInboxResolution, type InboxResolution } from './inbox-resolution.ts';
import { TaskMerger, type MergeLimits, type MergeOptions, type MergePoint } from './merger.ts';
import type { PreviewManager } from './preview.ts';
import { publishPullRequest, raiseSignoff } from './pr-publish.ts';
import { returnFeedback, NOT_STARTED } from './feedback.ts';
import { RunLog } from './run-log.ts';
import { generateDiffmap, pickCrossFamilyReviewer, runCrossModelReview, runVerification } from './review-phase.ts';
import {
  CANCELLED,
  RunCancelled,
  emitEvent,
  raiseBlocker,
  resolveRole,
  supersedeOpenTaskItems,
  type ActiveRun,
  type BuildHooks,
  type RunDeps,
} from './run-context.ts';
import type { BrowserCheck } from './verifier.ts';
import { assembleWorkerBrief, decisionsAnsweredLate, taskDecisions } from './worker-brief.ts';
import { runWorkerTurn } from './worker-turn.ts';
import { prepareWorktree } from './worktree-prep.ts';

export type { BuildHooks, InboxResolution };

/** Only these statuses may start a build run. */
const RUNNABLE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['ready', 'blocked']);
/** A task in one of these statuses has a build in flight. */
const IN_FLIGHT_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['building', 'verifying', 'reviewing']);
const NO_CHANGES = 'Worker completed without making any file changes';


/**
 * What asked for a run. Only `changes` (Request Changes, rework) sends the open review comments along. A plain run
 * of a task that still owes its worker feedback (see `OwedFeedback`) sends that again.
 */
export type RunRequest =
  | { reason: 'run' }
  | {
      reason: 'retry' | 'changes';
      /** The Inbox item it came from; null when the sign-off had been dismissed. */
      item: InboxItem | null;
      note: string | null;
    };

/** An accepted run. `done` ends with the task's final state; its rejection is always handled, so it may be ignored. */
export interface StartedRun {
  task: Task;
  run: number;
  done: Promise<Task>;
}

/**
 * What a Tier 2 agent session is allowed to act as through the local MCP endpoint. Exactly one of `taskId` (Build) or
 * `initiativeId` (Studio), which scope the Inbox items it may raise, or `sideChatId`, which raises none.
 */
export interface McpSessionRequest {
  projectId: string;
  taskId?: string;
  initiativeId?: string;
  /** A side chat's session: it may read that side chat's vault entries. */
  sideChatId?: string;
  /** The tools it is offered; all of them when absent. */
  tools?: readonly string[];
  /** Inbox `requestedBy` actor, e.g. `agent:worker:<taskId>`. */
  actor: string;
}

/** A short-lived per-turn MCP endpoint. `close()` MUST revoke the token and is idempotent. */
export interface McpSessionHandle {
  url: string;
  token: string;
  close: () => void;
}

export interface OrchestratorOverview {
  projectId: string;
  orchestratorContext: ContextSnapshot;
  readyTasks: Task[];
  activeTasks: Task[];
  fileOverlaps: Array<{ file: string; taskIds: string[]; taskTitles: string[] }>;
  recommendation: string;
}

export class BuildOrchestrator {
  private readonly store: Store;
  private readonly runtime: RuntimeRegistry;
  private readonly context: ContextEngine;
  private readonly github: GitHubClient;
  private readonly blueprint: BlueprintWriter;
  private readonly hooks: BuildHooks;
  private readonly getApiKeys: () => Partial<Record<string, string>>;
  private readonly createMcpSession?: (req: McpSessionRequest) => McpSessionHandle;
  private readonly browserCheck?: BrowserCheck;
  private readonly previews?: PreviewManager;
  /** What the phases of a run (`run-context.ts` and the modules it serves) are handed. */
  private readonly deps: RunDeps;
  /** Merges, and what follows them. */
  readonly merger: TaskMerger;
  /** In-process locks (TigerStyle: one build, one resolution per entity at a time). */
  private readonly activeRuns = new Map<string, ActiveRun>();
  /** The latest CI read of each task's PR: an answer to an earlier one, arriving later, is not recorded. */
  private readonly ciReads = new Map<string, number>();
  private ciReadSeq = 0;
  private readonly resolvingInbox = new Set<string>();

  constructor(deps: {
    store: Store;
    runtime: RuntimeRegistry;
    context: ContextEngine;
    github?: GitHubClient;
    /** The server's one Blueprint writer; by default the orchestrator has its own. */
    blueprint?: BlueprintWriter;
    hooks?: BuildHooks;
    getApiKeys?: () => Partial<Record<string, string>>;
    /** Provided by the server so Tier 2 CLIs can reach Assembly Line tools; packages/build never imports the server. */
    createMcpSession?: (req: McpSessionRequest) => McpSessionHandle;
    /** Optional browser check run against `project.settings.verifyUrl` when `playwrightEnabled`. */
    browserCheck?: BrowserCheck;
    /** A run or merge ends the task's app preview before it touches the worktree. */
    previews?: PreviewManager;
    /** Called between the steps of a merge, for tests. */
    onMergePoint?: (point: MergePoint) => void;
    /** Merge time limits, shorter in tests. */
    mergeLimits?: Partial<MergeLimits>;
  }) {
    this.store = deps.store;
    this.runtime = deps.runtime;
    this.context = deps.context;
    this.github = deps.github ?? new GitHubClient();
    this.blueprint = deps.blueprint ?? new BlueprintWriter({ store: deps.store });
    this.hooks = deps.hooks ?? {};
    this.getApiKeys = deps.getApiKeys ?? (() => ({}));
    this.createMcpSession = deps.createMcpSession;
    this.browserCheck = deps.browserCheck;
    this.previews = deps.previews;
    this.deps = {
      store: this.store,
      runtime: this.runtime,
      context: this.context,
      github: this.github,
      blueprint: this.blueprint,
      hooks: this.hooks,
      getApiKeys: this.getApiKeys,
      createMcpSession: this.createMcpSession,
      browserCheck: this.browserCheck,
      previews: this.previews,
    };
    this.merger = new TaskMerger({
      store: this.store,
      github: this.github,
      blueprint: this.blueprint,
      previews: this.previews,
      isRunning: (taskId) => this.activeRuns.has(taskId),
      recordEvent: (taskId, input) => this.recordEvent(taskId, input),
      emitEvent: (event) => this.emitEvent(event),
      onTaskUpdated: (projectId, taskId) => this.hooks.onTaskUpdated?.(projectId, taskId),
      onInboxUpdated: (projectId) => this.hooks.onInboxUpdated?.(projectId),
      onPoint: deps.onMergePoint,
      limits: deps.mergeLimits,
    });
  }

  private resolveRole(projectId: string, role: 'orchestrator' | 'worker' | 'reviewer'): { provider: ProviderKind; model: string } {
    return resolveRole(this.deps, projectId, role);
  }

  /**
   * In-memory build locks do not survive a restart. Any task persisted mid-build is moved to
   * `blocked` with an explicit reason so it can be re-run instead of stranding forever. Feedback that was being
   * sent to a worker is returned.
   */
  recoverInterruptedTasks(): string[] {
    const recovered: string[] = [];
    for (const project of this.store.listProjects()) {
      for (const task of this.store.listTasks(project.id)) {
        if (this.activeRuns.has(task.id)) continue;
        returnFeedback(this.deps, task.id, 'The server ended before the worker showed any activity; the feedback was not delivered');
        if (!IN_FLIGHT_STATUSES.has(task.status)) continue;
        const reason = `Interrupted while ${task.status} (server restarted). Run the task again.`;
        this.store.updateTask(task.id, { status: 'blocked', blockedReason: reason });
        this.recordEvent(task.id, { kind: 'failed', level: 'error', text: reason, data: { phase: task.status } });
        recovered.push(task.id);
        this.hooks.onTaskUpdated?.(project.id, task.id);
      }
    }
    return recovered;
  }

  isTaskRunning(taskId: string): boolean {
    return this.activeRuns.has(taskId);
  }

  /** A run or a merge (also one whose outcome is not known) owns the task's worktree. */
  isTaskBusy(taskId: string): boolean {
    return this.activeRuns.has(taskId) || this.merger.isBusy(taskId);
  }

  /**
   * Stops the task's running build. Synchronous: the task is `blocked` ("Cancelled by user") when this returns, with
   * that in its log, and feedback no worker confirmed is owed again. The run's model turn is aborted; the run itself
   * ends at its next checkpoint, which releases its lock (until then a new run is refused: one worktree, one writer).
   * Stopping a run that is already stopping changes nothing. With `run`, only that run is stopped: a Stop pressed on
   * a run that has ended since does not stop the next one (`TASK_RUN_CHANGED`).
   */
  cancelTask(taskId: string, opts: { run?: number } = {}): Task {
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    const active = this.activeRuns.get(taskId);
    assert(active, 'TASK_NOT_RUNNING', `Task "${task.title}" is ${task.status}; only a running build can be stopped`);
    assert(
      opts.run === undefined || opts.run === active.run,
      'TASK_RUN_CHANGED',
      `Run ${opts.run} of "${task.title}" has ended; run ${active.run} is running now and was not stopped`,
    );
    if (active.controller.signal.aborted) return task;
    active.controller.abort(new RunCancelled());
    // What the worker said before the cancel comes before it in the log, and nothing it says after is kept.
    active.log.endAgent();
    returnFeedback(this.deps, taskId, `${CANCELLED} before the worker showed any activity; the feedback was not delivered`);
    const { updated, event } = this.store.transaction(() => ({
      updated: this.store.updateTask(taskId, { status: 'blocked', blockedReason: CANCELLED })!,
      event: this.store.taskEvents.append(taskId, active.run, { kind: 'failed', level: 'warn', text: CANCELLED, data: { phase: active.phase.current } }),
    }));
    if (event) this.emitEvent(event);
    this.hooks.onTaskUpdated?.(task.projectId, taskId);
    return updated;
  }

  /**
   * Reads the CI status of the task's PR from GitHub and records it on the task, only as the CI of the commit that
   * was reviewed: a PR whose head is another commit is refused (`PR_HEAD_MISMATCH`), and so is nothing recorded. An
   * answer that a later read has overtaken, or that is about a PR or a head the task no longer has, is not recorded.
   */
  async refreshPrStatus(taskId: string): Promise<Task> {
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    const { prNumber, headSha } = task;
    assert(prNumber !== null, 'TASK_NO_PR', `Task "${task.title}" has no pull request`);
    const project = this.store.getProject(task.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${task.projectId} not found`);
    const read = ++this.ciReadSeq;
    this.ciReads.set(taskId, read);
    let overtaken = false;
    let status: PullRequestStatus;
    try {
      status = await this.github.getPullRequestStatus(project.repoPath, prNumber);
    } finally {
      // A later read started meanwhile (it may have ended already): what it finds is what is recorded.
      overtaken = this.ciReads.get(taskId) !== read;
      if (!overtaken) this.ciReads.delete(taskId);
    }
    const now = this.store.getTask(taskId);
    assert(now, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    if (overtaken) return now;
    assert(status.state !== 'UNKNOWN', 'PR_VIEW_FAILED', `Cannot read PR #${prNumber} from GitHub; check that gh is installed and signed in`);
    // A run may have opened another PR, or pushed another commit, meanwhile: this answer is not about it.
    if (now.prNumber !== prNumber || now.headSha !== headSha) return now;
    if (headSha !== null && (status.headSha === null || status.headSha.toLowerCase() !== headSha.toLowerCase())) {
      assert(
        false,
        'PR_HEAD_MISMATCH',
        status.headSha === null
          ? `GitHub did not report the head commit for PR #${prNumber}; its CI cannot be verified against reviewed commit ${headSha.slice(0, 7)}.`
          : `PR #${prNumber} is at ${status.headSha.slice(0, 7)} on GitHub, not at the reviewed commit ${headSha.slice(0, 7)}: its CI is not this commit's, and was not recorded. Run the task again so the new commits are verified and reviewed.`,
      );
    }
    if (now.ciStatus === status.ciStatus) return now;
    const updated = this.store.updateTask(taskId, { ciStatus: status.ciStatus })!;
    this.hooks.onTaskUpdated?.(project.id, taskId);
    return updated;
  }

  private emitEvent(event: TaskEvent): void {
    emitEvent(this.deps, event);
  }


  /** Adds an event that no active run writes (recovery, merge) to the task's latest run. */
  private recordEvent(taskId: string, input: TaskEventInput): void {
    const event = this.store.taskEvents.append(taskId, this.store.taskEvents.latestRun(taskId), input);
    if (event) this.emitEvent(event);
  }

  /**
   * Smart Orchestrator Overview: surfaces live file overlaps, dependency readiness,
   * and orchestrator context health—letting the orchestrator parallelize intelligently
   * instead of using brittle hardcoded concurrency caps.
   */
  getOverview(projectId: string): OrchestratorOverview {
    const project = this.store.getProject(projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${projectId} not found`);

    const orch = this.resolveRole(projectId, 'orchestrator');
    const session = this.context.ensureSession({
      projectId,
      agentRole: 'build:orchestrator',
      scopeType: 'project',
      scopeId: projectId,
      provider: orch.provider,
      model: orch.model,
      tier: this.runtime.tierOf(orch.provider),
      handoffThreshold: project.settings.handoffThreshold,
    });

    const allTasks = this.store.listTasks(projectId);
    const mergedIds = new Set(allTasks.filter((t) => t.status === 'merged').map((t) => t.id));
    const readyTasks = allTasks.filter(
      (t) => t.status === 'ready' && t.dependsOn.every((dep) => mergedIds.has(dep)),
    );
    const activeTasks = allTasks.filter((t) =>
      t.status === 'building' || t.status === 'verifying' || t.status === 'reviewing' || t.status === 'pr_open',
    );
    const fileOverlaps = detectFileOverlaps(activeTasks);

    let recommendation = 'Idle — queue Ready tasks to begin building.';
    if (fileOverlaps.length > 0) {
      recommendation = `Serialize merges: ${fileOverlaps.length} overlapping file(s) across active tasks (${fileOverlaps.map((o) => o.file).join(', ')}).`;
    } else if (readyTasks.length > 0) {
      recommendation = `${readyTasks.length} independent Ready task(s) can run safely in parallel worktrees.`;
    } else if (activeTasks.length > 0) {
      recommendation = `${activeTasks.length} active task(s) progressing with zero file collisions.`;
    }

    return {
      projectId,
      orchestratorContext: this.context.snapshot(session.id),
      readyTasks,
      activeTasks,
      fileOverlaps,
      recommendation,
    };
  }

  /**
   * Execute a single Task end-to-end through the adaptive-rigor pipeline:
   *   Worktree → Worker → Verification Oracle (Vaulted) → Visual Diffmap → Cross-Model Review → GitHub PR → Inbox Sign-off
   *
   * Resolves when the run ends. {@link startTask} returns as soon as it is accepted.
   */
  async runTask(taskId: string): Promise<Task> {
    return this.startTask(taskId).done;
  }

  /**
   * Accepts a run or throws, synchronously. Guarded by an in-memory lock + status guard (only `ready`/`blocked`
   * tasks start). Any later error moves the task to `blocked` with the reason recorded; the lock always releases.
   */
  startTask(taskId: string): StartedRun {
    const { task, project } = this.assertCanRun(taskId, RUNNABLE_STATUSES);
    return this.beginRun(task, project, { reason: 'run' });
  }

  /** Everything that must hold before a run is accepted. */
  private assertCanRun(taskId: string, statuses: ReadonlySet<TaskStatus>): { task: Task; project: Project } {
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    const project = this.store.getProject(task.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${task.projectId} not found`);
    const active = this.activeRuns.get(taskId);
    assert(
      active === undefined,
      'TASK_ALREADY_RUNNING',
      active?.controller.signal.aborted ? `Task "${task.title}" is still stopping; run it again in a moment` : `Task "${task.title}" is already building`,
    );
    assert(!IN_FLIGHT_STATUSES.has(task.status), 'TASK_ALREADY_RUNNING', `Task "${task.title}" is already ${task.status}`);
    assert(
      statuses.has(task.status),
      'TASK_NOT_RUNNABLE',
      `Task "${task.title}" is ${task.status}; only ${[...statuses].join(' or ')} tasks can be built`,
    );
    assert(!this.merger.isBusy(taskId), 'TASK_MERGE_IN_PROGRESS', `Task "${task.title}" is being merged`);

    const allTasks = this.store.listTasks(project.id);
    const unfinishedDeps = task.dependsOn.filter((depId) => {
      const dep = allTasks.find((t) => t.id === depId);
      return dep && dep.status !== 'merged';
    });
    assert(
      unfinishedDeps.length === 0,
      'TASK_DEPS_UNMET',
      `Task "${task.title}" is waiting on unfinished dependencies: ${unfinishedDeps.join(', ')}`,
    );
    return { task, project };
  }

  /**
   * Records an accepted run in one transaction (together with `inTx`, e.g. resolving the Inbox item that asked
   * for it) and starts it. Synchronous: two requests can never both get past {@link assertCanRun}.
   */
  private beginRun(task: Task, project: Project, request: RunRequest, inTx?: () => void): StartedRun {
    const worker = this.resolveRole(project.id, 'worker');
    const inboxId = request.reason === 'run' ? null : (request.item?.id ?? null);
    // Only when an earlier run's send could not be taken back when its turn failed.
    returnFeedback(this.deps, task.id, NOT_STARTED);
    const { run, events, started } = this.store.transaction(() => {
      inTx?.();
      const run = this.store.taskEvents.latestRun(task.id) + 1;
      const events: Array<TaskEvent | null> = [];
      if (request.reason === 'changes') {
        const note = request.note?.trim() || null;
        events.push(
          this.store.taskEvents.append(task.id, run, {
            kind: 'changes_requested',
            text: 'Changes requested',
            data: { inboxId, note: note === null ? null : clipText(note, TASK_EVENT_LIMITS.maxText) },
          }),
        );
      }
      events.push(
        this.store.taskEvents.append(task.id, run, {
          kind: 'run_started',
          text: `Run ${run} started (${worker.provider} · ${worker.model})`,
          data: { reason: request.reason, inboxId, provider: worker.provider, model: worker.model },
        }),
      );
      if (request.reason !== 'run') {
        this.store.setOwedFeedback(task.id, { run, requestRun: run, reason: request.reason, inboxId, note: request.note?.trim() || null, pending: null });
      }
      return { run, events, started: this.store.updateTask(task.id, { status: 'building', blockedReason: null })! };
    });
    const log = new RunLog({ store: this.store, taskId: task.id, run, emit: (event) => this.emitEvent(event) });
    const active: ActiveRun = { run, request, commentsTaken: false, controller: new AbortController(), phase: { current: 'starting' }, log };
    this.activeRuns.set(task.id, active);
    const done = this.executeRun(started, project, active, log, () => {
      for (const event of events) if (event) this.emitEvent(event);
      this.hooks.onTaskUpdated?.(project.id, task.id);
    });
    done.catch(() => {}); // recorded on the task by executeRun; callers that await `done` still see it
    return { task: started, run, done };
  }

  private async executeRun(task: Task, project: Project, active: ActiveRun, log: RunLog, announce: () => void): Promise<Task> {
    const { phase } = active;
    try {
      announce();
      return await this.executeTask(task, project, active, log, phase);
    } catch (err) {
      if (active.controller.signal.aborted) {
        // `cancelTask` recorded it on the task and in its log; what stopped the run is only how.
        log.log(`Run stopped during ${phase.current}.`, 'warn');
        return this.store.getTask(task.id) ?? task;
      }
      const reason = `Build failed during ${phase.current}: ${err instanceof Error ? err.message : String(err)}`;
      // The task first: it must end up blocked even if its log cannot be written.
      this.store.updateTask(task.id, { status: 'blocked', blockedReason: reason.slice(0, 2_000) });
      log.log(reason, 'error');
      log.write({ kind: 'failed', level: 'error', text: reason, data: { phase: phase.current } });
      this.hooks.onTaskUpdated?.(project.id, task.id);
      throw err;
    } finally {
      if (this.activeRuns.get(task.id) === active) this.activeRuns.delete(task.id);
      try {
        log.close();
      } catch {
        // the run's own outcome, above, is what counts
      }
    }
  }

  private async executeTask(initial: Task, project: Project, active: ActiveRun, runLog: RunLog, phase: { current: string }): Promise<Task> {
    let task = initial;
    const log = runLog.log.bind(runLog);
    const { signal } = active.controller;
    /** After every wait: a cancelled run writes nothing more to its task. */
    const checkpoint = () => {
      if (signal.aborted) throw new RunCancelled();
    };

    // The app preview runs from this worktree; it ends before anything here touches it.
    phase.current = 'worktree setup';
    await this.previews?.stop(task.id);
    checkpoint();

    const workerCfg = this.resolveRole(project.id, 'worker');
    const workerTier = this.runtime.tierOf(workerCfg.provider);
    let session = this.context.ensureSession({
      projectId: project.id,
      agentRole: `worker:${task.id}`,
      scopeType: 'task',
      scopeId: task.id,
      provider: workerCfg.provider,
      model: workerCfg.model,
      tier: workerTier,
      handoffThreshold: project.settings.handoffThreshold,
    });
    // "Compile, Don't Compact": rotate before the window bloats (also clears the external ACP session).
    if (this.context.shouldAutoRotate(session.id)) {
      this.context.rotateHandoff(session.id);
      session = this.store.getSession(session.id)!;
      this.hooks.onContextUpdated?.(project.id, session.id);
    }
    // Resume a Tier 2 CLI session when one exists; also build the epoch's compiled working context so an ACP
    // resume fallback (`session/new`) still receives prior context without duplicating it on a successful resume.
    const resumeExternal = workerTier === 'managed_cli' && session.externalSessionId ? session.externalSessionId : undefined;
    const priorContext = this.context.buildEpochContext(session.id, { excludeCategories: ['system', 'task'] });

    // 1. Prepare isolated git worktree when repoPath is a real git repository (reused on retry/rework)
    const repoInfo = await inspectRepo(project.repoPath);
    checkpoint();
    const prepared = await prepareWorktree(this.deps, { project, task, isGitRepo: repoInfo.isGitRepo, runLog, signal, checkpoint });
    task = prepared.task;
    // The run stops before its worker: its setup could not be run or failed.
    if (!prepared.ok) return this.blockOnSetupFailure(project, task, runLog, phase, prepared.reason, prepared.worktreePath);
    /** `baseSha` is what the run's diff is measured against, `startSha` the worktree's head before the worker. */
    const { workCwd, branch, worktreePath, baseSha, startSha } = prepared;

    supersedeOpenTaskItems(this.deps, project.id, task.id, 'Superseded by a new build run');
    this.hooks.onTaskUpdated?.(project.id, task.id);

    // 2. Assemble authoritative Blueprint + Memory context — APPROVED snapshots only, never draft heads.
    phase.current = 'brief assembly';
    const workBrief = assembleWorkerBrief(this.deps, { project, task, taskAtStart: initial, run: active.run, session, priorContextText: priorContext?.text, log });

    phase.current = 'worker turn';
    const workerRes = await runWorkerTurn(this.deps, { project, task, active, runLog, session, workerCfg, workerTier, resumeExternal, workBrief, workCwd, checkpoint });

    // 3. Commit, and record the one diff that everything after this reads: the pair `baseSha..headSha`
    phase.current = 'commit';
    const worktree = repoInfo.isGitRepo ? worktreePath : null;
    const pair: DiffPair | null =
      worktree === null
        ? null
        : { baseSha, headSha: (await commitWorktreeChanges(worktree, `feat(${task.track}): ${task.title}`, branch ?? undefined)).sha };
    let diff: CommitDiff = { files: [], truncated: false };
    if (pair) diff = await readPair(this.store, project, pair);
    const headSha = pair?.headSha ?? null;
    let changedFiles: string[] = [];
    // What was committed is recorded also when the run was cancelled meanwhile; only the status is not moved on.
    const stopped = signal.aborted;
    task = this.store.transaction(() => {
      if (pair) diff = this.store.diffs.save(project.id, pair, diff);
      // From what is stored: another reader may have stored this pair first.
      changedFiles = diff.files.map((f) => f.path);
      // Clear stale CI when the head commit moved: the new commit has not been verified on GitHub yet.
      const headMoved = headSha !== null && headSha !== task.headSha;
      const updated = this.store.updateTask(task.id, {
        ...(stopped ? {} : { status: 'verifying' as const }),
        ...(headMoved ? { ciStatus: 'none' as const } : {}),
        changedFiles,
        headSha,
        baseSha: pair?.baseSha ?? null,
      })!;
      this.store.diffs.prune(project.id);
      return updated;
    });
    checkpoint();
    let unifiedDiff = commitDiffText(diff);
    if (headSha !== null) {
      const committed = headSha !== startSha;
      if (!committed) unifiedDiff = `(The worker changed nothing in this run; this is what was there before.)\n${unifiedDiff}`;
      runLog.write({
        kind: 'commit',
        text: committed ? `Commit ${headSha.slice(0, 7)} · ${changedFiles.length} file(s)` : `No changes · still ${headSha.slice(0, 7)}`,
        data: { sha: headSha, committed, files: changedFiles.length },
      });
      log(committed ? `Committed ${changedFiles.length} file(s) at ${headSha.slice(0, 7)}` : 'No new file changes committed.');
    }
    this.hooks.onTaskUpdated?.(project.id, task.id);

    // Gate: the worker asked the founder something. Nothing advances until it is answered; the next run gets the answer.
    const openDecisions = taskDecisions(this.deps, project.id, task.id, 'open');
    if (openDecisions.length > 0) {
      for (const d of openDecisions) log(`Waiting on Inbox decision ${d.id}: ${d.title}`, 'warn');
      const titles = openDecisions.map((d) => `"${d.title}"`).join(', ');
      const reason = `Waiting on ${openDecisions.length === 1 ? 'a decision' : `${openDecisions.length} decisions`}: ${titles}. Answer it in the Inbox, then run the task again.`;
      task = this.store.updateTask(task.id, { status: 'blocked', blockedReason: reason.slice(0, 2_000) })!;
      runLog.write({ kind: 'failed', level: 'warn', text: task.blockedReason!, data: { phase: 'decision' } });
      this.hooks.onTaskUpdated?.(project.id, task.id);
      return task;
    }
    // Gate: answered while the worker ran (also a question asked and answered in this run), or the most recently answered did not fit in the brief.
    const answeredLate = decisionsAnsweredLate(this.deps, project.id, task.id, workBrief.resolvedBeforeTurn, workBrief.briefAnswers);
    if (answeredLate.length > 0) {
      for (const d of answeredLate) log(`Inbox decision ${d.id} was answered while the worker ran; it did not see the answer: ${d.title}`, 'warn');
      const titles = answeredLate.map((d) => `"${d.title}"`).join(', ');
      const reason = `Answered after the worker started: ${titles}. The worker did not see ${answeredLate.length === 1 ? 'the answer' : 'the answers'}; run the task again to build with ${answeredLate.length === 1 ? 'it' : 'them'}.`;
      task = this.store.updateTask(task.id, { status: 'blocked', blockedReason: reason.slice(0, 2_000) })!;
      runLog.write({ kind: 'failed', level: 'warn', text: task.blockedReason!, data: { phase: 'decision' } });
      raiseBlocker(this.deps, project.id, task, runLog, { title: `Decision answered during the run of "${task.title}"`, body: task.blockedReason! });
      this.hooks.onTaskUpdated?.(project.id, task.id);
      return task;
    }

    // Gate: a worker that changed nothing has nothing to verify, review or open a PR for.
    if (pair !== null && changedFiles.length === 0) {
      task = this.store.updateTask(task.id, { status: 'blocked', verifications: [], blockedReason: NO_CHANGES })!;
      runLog.write({ kind: 'failed', level: 'error', text: NO_CHANGES, data: { phase: phase.current } });
      raiseBlocker(this.deps, project.id, task, runLog, {
        title: `No changes from the worker on "${task.title}"`,
        body: [
          `${NO_CHANGES}: \`${pair.baseSha.slice(0, 7)}..${pair.headSha.slice(0, 7)}\` has no changed files, so there is nothing to verify, review or merge.`,
          workerRes.text.trim() ? `\n**Worker report:**\n${clipText(workerRes.text.trim(), 2_000)}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      });
      this.hooks.onTaskUpdated?.(project.id, task.id);
      return task;
    }

    // 4. Verification Runner (commands vaulted in ContextVault)
    phase.current = 'verification';
    const verifications = await runVerification(this.deps, { project, sessionId: session.id, cwd: workCwd, repoExists: repoInfo.exists, runLog, signal, checkpoint });

    const checksPassed = verifications.every((v) => v.passed);
    if (!checksPassed) {
      const retries = task.retryCount + 1;
      task = this.store.updateTask(task.id, {
        status: 'blocked',
        verifications,
        retryCount: retries,
        blockedReason: `Verification failed (${verifications.filter((v) => !v.passed).map((v) => v.command).join(', ')})`,
      })!;
      runLog.write({ kind: 'failed', level: 'error', text: task.blockedReason ?? 'Verification failed', data: { phase: phase.current } });
      // Always in the Inbox: a blocked task nobody is told about is stranded.
      raiseBlocker(this.deps, project.id, task, runLog, {
        title: `Verification failed on "${task.title}"${retries > 1 ? ` (attempt ${retries})` : ''}`,
        body: verifications
          .filter((v) => !v.passed)
          .map((v) => `- \`${v.command}\`: ${v.summary}`)
          .join('\n'),
      });
      this.hooks.onTaskUpdated?.(project.id, task.id);
      return task;
    }

    // 5. Generate Visual Diffmap (Productdoc-style architectural walkthrough) — read-only, in the worktree
    phase.current = 'diffmap';
    task = this.store.updateTask(task.id, { status: 'reviewing', verifications })!;
    this.hooks.onTaskUpdated?.(project.id, task.id);

    const reviewCwd = worktreePath ?? project.repoPath;
    log('Generating Visual Diffmap walkthrough...');
    const diffmap = await generateDiffmap(this.deps, project.id, task, changedFiles, unifiedDiff, workerRes.text, reviewCwd, signal, diff, headSha);
    checkpoint();
    runLog.write({ kind: 'diffmap', text: diffmap.summary, data: { nodes: diffmap.nodes.length } });

    // 6. Cross-Family Simplicity & TigerStyle Safety Review — read-only, in the worktree
    phase.current = 'cross-model review';
    const reviewerCfg = pickCrossFamilyReviewer(this.deps, project.id, workerCfg.provider, workerRes.model);
    log(`Running cross-family review (${reviewerCfg.provider} · ${reviewerCfg.model})...`);
    const review = await runCrossModelReview(
      this.deps,
      project.id,
      task,
      reviewerCfg,
      workerCfg.provider,
      workerRes.model,
      unifiedDiff,
      workerRes.text,
      verifications.map((v) => `${v.command}: ${v.summary}`).join('\n'),
      reviewCwd,
      project.settings.tigerStyleReview,
      signal,
    );
    checkpoint();

    runLog.write({
      kind: 'review',
      level: review.verdict === 'approve' ? 'info' : 'warn',
      text: review.summary,
      data: {
        reviewId: review.id,
        verdict: review.verdict,
        provider: review.reviewerProvider,
        model: review.reviewerModel,
        family: review.reviewerFamily,
        findings: review.findings.length,
      },
    });

    const reviews = [...task.reviews, review];

    // 7. Push branch & open (or update) the real GitHub PR when remote + gh auth exist
    phase.current = 'pull request';
    const publishable = repoInfo.isGitRepo && repoInfo.githubRepo && branch && worktreePath && headSha ? { branch, worktreePath, headSha } : null;
    const { prNumber, prUrl, ciStatus } = await publishPullRequest(this.deps, { project, task, publishable, diffmap, review, runLog, signal, checkpoint });

    phase.current = 'sign-off';
    task = this.store.updateTask(task.id, {
      status: review.verdict === 'request_changes' ? 'blocked' : 'pr_open',
      diffmap,
      reviews,
      prNumber,
      prUrl,
      ciStatus,
      headSha,
      blockedReason: review.verdict === 'request_changes' ? review.summary : null,
    })!;

    // 8. Surface Sacred Inbox Sign-off (or Blocker if reviewer requested changes)
    raiseSignoff(this.deps, { project, task, diffmap, review, prNumber, prUrl, runLog });
    this.hooks.onTaskUpdated?.(project.id, task.id);
    return task;
  }

  /**
   * The run stops before its worker: the setup command could not be run or failed. The task keeps its branch and
   * worktree (to inspect, open, clean up with it, and to set up again on retry) and gets a retry/inspect blocker
   * marked as a setup failure, which is not feedback for a worker.
   */
  private blockOnSetupFailure(project: Project, task: Task, runLog: RunLog, phase: { current: string }, reason: string, worktreePath: string | null): Task {
    supersedeOpenTaskItems(this.deps, project.id, task.id, 'Superseded by a new build run');
    const blocked = this.store.updateTask(task.id, { status: 'blocked', blockedReason: reason.slice(0, 2_000) })!;
    runLog.write({ kind: 'failed', level: 'error', text: blocked.blockedReason!, data: { phase: phase.current } });
    raiseBlocker(this.deps, project.id, blocked, runLog, {
      title: `Worktree setup failed for "${blocked.title}"`,
      body: [
        reason,
        '',
        worktreePath
          ? `The worker was not started. The worktree is left at \`${worktreePath}\` for inspection; retrying runs the setup command in it again.`
          : 'The worker was not started and no worktree was made. Fix the setup command in the project settings, then retry.',
      ].join('\n'),
      payload: { type: 'worktree_setup_failed' },
    });
    this.hooks.onTaskUpdated?.(project.id, task.id);
    return blocked;
  }

  /** Merges a reviewed task (see {@link TaskMerger.merge}). */
  mergeTask(taskId: string, opts: MergeOptions): Promise<Task> {
    return this.merger.merge(taskId, opts);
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
   * Resolves when the run it started ends. {@link startInboxResolution} returns as soon as it is accepted.
   */
  async resolveInbox(inboxId: string, input: InboxResolution): Promise<InboxItem> {
    const { item, started } = await this.startInboxResolution(inboxId, input);
    await started?.done.catch(() => undefined);
    return item;
  }

  async startInboxResolution(inboxId: string, input: InboxResolution): Promise<{ item: InboxItem; started: StartedRun | null }> {
    return startInboxResolution(
      {
        store: this.store,
        blueprint: this.blueprint,
        onInboxUpdated: (projectId) => this.hooks.onInboxUpdated?.(projectId),
        resolving: this.resolvingInbox,
        isRunning: (taskId) => this.activeRuns.has(taskId),
        merge: (taskId, opts) => this.mergeTask(taskId, opts),
        acceptRun: (taskId, expected, request, inTx) => {
          const ready = this.assertCanRun(taskId, new Set([expected]));
          return this.beginRun(ready.task, ready.project, request, inTx);
        },
      },
      inboxId,
      input,
    );
  }

  /**
   * Send a task back to its worker with a note and/or its open review comments. Resolves the open sign-off or
   * rework blocker through {@link startInboxResolution}; when the sign-off was dismissed, starts the same run
   * directly. Repeating a call whose run is still in flight starts nothing and answers with that run.
   */
  async requestChanges(taskId: string, input: { note?: string | null } = {}): Promise<{ task: Task; run: number; started: boolean }> {
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    const note = input.note?.trim() || null;
    const openComments = this.store.comments.list(taskId, 'open').length;

    const active = this.activeRuns.get(taskId);
    const request = active?.request;
    if (active && request?.reason === 'changes' && (request.note?.trim() || null) === note && (!active.commentsTaken || openComments === 0)) {
      return { task, run: active.run, started: false };
    }
    assert(!this.isTaskBusy(taskId), 'TASK_BUSY', `Task "${task.title}" is ${active ? 'already building' : 'being merged'}`);
    assert(
      task.status === 'pr_open' || task.status === 'blocked',
      'CHANGES_NOT_ALLOWED',
      `Task "${task.title}" is ${task.status}; changes can be requested while it is pr_open or blocked by its review`,
    );
    assert(note !== null || openComments > 0, 'CHANGES_EMPTY', 'Write a note or leave a comment on the code first');

    const option = task.status === 'pr_open' ? 'request_changes' : 'rework';
    const kind = task.status === 'pr_open' ? 'signoff' : 'blocker';
    const item = this.store
      .listInbox(task.projectId)
      .find(
        (i) =>
          i.entityId === taskId && (i.entityType === 'task' || i.entityType === 'pr') && i.kind === kind && i.options.some((o) => o.id === option),
      );
    if (item) {
      const { started } = await this.startInboxResolution(item.id, { chosenOption: option, note });
      assert(started, 'CHANGES_NOT_ALLOWED', `Inbox item ${item.id} did not start a run`);
      return { task: started.task, run: started.run, started: true };
    }
    assert(task.status === 'pr_open', 'CHANGES_NOT_ALLOWED', `Task "${task.title}" is blocked, but not by a review that can be sent back to the worker`);
    const ready = this.assertCanRun(taskId, new Set<TaskStatus>(['pr_open']));
    const started = this.beginRun(ready.task, ready.project, { reason: 'changes', item: null, note });
    return { task: started.task, run: started.run, started: true };
  }
}