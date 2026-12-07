import fs from 'node:fs';
import path from 'node:path';
import {
  DiffmapSchema,
  InboxOptionSchema,
  ReviewVerdictSchema,
  assert,
  TASK_EVENT_LIMITS,
  clipText,
  commitDiffText,
  reviewCommentLine,
  type CommitDiff,
  type ContextSnapshot,
  type DiffPair,
  type Diffmap,
  type InboxItem,
  type InboxPayload,
  type Project,
  type ReviewComment,
  type ProviderKind,
  type ReviewVerdict,
  type Task,
  type TaskEvent,
  type TaskEventInput,
  type TaskStatus,
  type VerificationResult,
} from '#shared';
import { BlueprintWriter } from '#blueprint';
import type { ContextEngine } from '#context';
import {
  GitHubClient,
  assertOnBranch,
  attachTaskWorktree,
  commitWorktreeChanges,
  createTaskWorktree,
  detectFileOverlaps,
  execBin,
  getMergeBase,
  inspectRepo,
  isWithin,
  pushBranch,
  requireBaseBranch,
  resolveTaskWorktreePath,
  revParse,
  type PullRequestStatus,
} from '#git';
import type { RuntimeRegistry, RuntimeToolSpec, RuntimeTurnResult } from '#runtime';
import { newId, type Store } from '#store';
import { readPair } from './commit-diffs.ts';
import { dropMalformedTourFields, normalizeDiffmap } from './diffmap-normalize.ts';
import { TaskMerger, type MergeLimits, type MergeOptions, type MergePoint } from './merger.ts';
import { resolveBrowserMcpServer } from './browser-mcp.ts';
import type { PreviewManager } from './preview.ts';
import { DIFFMAP_SYSTEM_PROMPT, WORKER_SYSTEM_PROMPT, reviewerSystemPrompt } from './prompts.ts';
import { RunLog } from './run-log.ts';
import { parseSetupCommand } from './setup-command.ts';
import { runVerificationSuite, verifyHttpEndpoint, type BrowserCheck } from './verifier.ts';
import { createWorkspaceTools } from './workspace-tools.ts';

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  return JSON.parse(candidate);
}

/** Only these statuses may start a build run. */
const RUNNABLE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['ready', 'blocked']);
/** A task in one of these statuses has a build in flight. */
const IN_FLIGHT_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['building', 'verifying', 'reviewing']);
const MAX_DECISION_OPTIONS = 6;
const NOT_STARTED = 'The worker did not start; the feedback was not delivered';
const DEFAULT_MEMORY_DOC = '# Project Memory & Conventions\n';
const CANCELLED = 'Cancelled by user';
const NO_CHANGES = 'Worker completed without making any file changes';
/** How long a project's worktree setup command (e.g. `npm ci`) may run. */
const WORKTREE_SETUP_TIMEOUT_MS = 180_000;

/** In a worktree's private git dir (never in its working tree): written once the worktree's setup passed. */
const SETUP_MARKER = 'assembly-line-setup-done';

/** Where a task worktree's setup marker is: its own git dir, which `git status` and diffs never show. */
async function setupMarkerPath(worktreePath: string): Promise<string> {
  const res = await execBin('git', ['rev-parse', '--path-format=absolute', '--git-dir'], { cwd: worktreePath, allowGitCredentials: false });
  const gitDir = res.stdout.trim();
  assert(res.code === 0 && gitDir !== '', 'WORKTREE_GIT_DIR', `Cannot find the git dir of ${worktreePath}: ${res.stderr.trim()}`);
  const real = fs.realpathSync(gitDir);
  assert(!isWithin(fs.realpathSync(worktreePath), real, { allowEqual: true }), 'WORKTREE_SAFETY', `${worktreePath} has its git dir inside its working tree`);
  return path.join(real, SETUP_MARKER);
}

/** What a turn's usage adds to its obs record: where its figures came from, and the agent's own context figures. */
function usageMeta(usage: RuntimeTurnResult['usage']): Record<string, unknown> {
  return {
    ...(usage.usageSource ? { usageSource: usage.usageSource } : {}),
    ...(usage.contextUsed !== undefined ? { contextUsed: usage.contextUsed } : {}),
    ...(usage.contextWindow !== undefined ? { contextWindow: usage.contextWindow } : {}),
    ...(usage.sessionCostUsd !== undefined ? { sessionCostUsd: usage.sessionCostUsd } : {}),
  };
}

/** Thrown at the first checkpoint after {@link BuildOrchestrator.cancelTask}; the task has recorded it already. */
class RunCancelled extends Error {
  constructor() {
    super(CANCELLED);
    this.name = 'RunCancelled';
  }
}

export interface BuildHooks {
  onTaskUpdated?: (projectId: string, taskId: string) => void;
  onInboxUpdated?: (projectId: string) => void;
  onContextUpdated?: (projectId: string, sessionId: string) => void;
  /** An event was added to the task's persistent log. */
  onTaskEvent?: (projectId: string, taskId: string, event: TaskEvent) => void;
}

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

interface ActiveRun {
  run: number;
  request: RunRequest;
  /** The open comments were read and handed to the worker. */
  commentsTaken: boolean;
  /** Aborted by {@link BuildOrchestrator.cancelTask}: every model turn of the run gets its signal. */
  controller: AbortController;
  /** Where the run is now. */
  phase: { current: string };
  /** The run's log: a cancel writes the worker's buffered text before its own event. */
  log: RunLog;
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

export interface InboxResolution {
  chosenOption?: string | null;
  note?: string | null;
  dismiss?: boolean;
  /** The reviewed revision; required when the chosen option merges (see {@link BuildOrchestrator.mergeTask}). */
  headSha?: string | null;
  resolvedBy?: string;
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

  private resolveRole(
    projectId: string,
    role: 'orchestrator' | 'worker' | 'reviewer',
  ): { provider: ProviderKind; model: string } {
    const project = this.store.getProject(projectId);
    const configured = project?.settings.roles?.[role];
    if (configured) return configured;
    return { provider: 'fake', model: 'fake-studio-v2' };
  }

  /** Pick a reviewer from a DIFFERENT model family than the worker whenever configured. */
  private pickCrossFamilyReviewer(projectId: string, workerProvider: ProviderKind, workerModel?: string): { provider: ProviderKind; model: string } {
    const workerFamily = this.runtime.familyOf(workerProvider, workerModel);
    const configuredReviewer = this.resolveRole(projectId, 'reviewer');
    if (this.runtime.familyOf(configuredReviewer.provider, configuredReviewer.model) !== workerFamily) {
      return configuredReviewer;
    }
    const project = this.store.getProject(projectId);
    const roles = project?.settings.roles ?? {};
    for (const key of ['architect', 'pm', 'orchestrator']) {
      const cfg = roles[key];
      if (cfg && this.runtime.familyOf(cfg.provider, cfg.model) !== workerFamily) return cfg;
    }
    return configuredReviewer;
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
        this.returnFeedback(task.id, 'The server ended before the worker showed any activity; the feedback was not delivered');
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

  /** The worker of `run` shows that it has its feedback: what was sent with it stays sent. */
  private confirmFeedback(taskId: string, run: number): void {
    this.store.transaction(() => {
      const owed = this.store.getOwedFeedback(taskId);
      if (!owed?.pending || owed.run !== run) return;
      this.store.comments.confirmSent(owed.pending.comments.map((c) => c.id), run);
      this.store.setOwedFeedback(taskId, { ...owed, pending: null });
    });
  }

  /** Takes back a send that no worker confirmed: everything is as it was before it, and the feedback is still owed. */
  private returnFeedback(taskId: string, why: string): void {
    const returned = this.store.transaction(() => {
      const owed = this.store.getOwedFeedback(taskId);
      if (!owed?.pending) return null;
      this.store.comments.returnSent(owed.pending.comments);
      this.store.setOwedFeedback(taskId, { ...owed, run: owed.pending.run, pending: null });
      return this.store.taskEvents.append(taskId, owed.run, {
        kind: 'feedback_returned',
        level: 'warn',
        text: why,
        data: { requestRun: owed.requestRun },
      });
    });
    if (!returned) return;
    this.emitEvent(returned);
    this.hooks.onTaskUpdated?.(returned.projectId, taskId);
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
    this.returnFeedback(taskId, `${CANCELLED} before the worker showed any activity; the feedback was not delivered`);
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
    this.hooks.onTaskEvent?.(event.projectId, event.taskId, event);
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
    this.returnFeedback(task.id, NOT_STARTED);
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
    let workCwd = project.repoPath;
    let branch = task.branch;
    let worktreePath = task.worktreePath;
    /** What the run's diff is measured against, and the worktree's head before the worker. Set with a worktree. */
    let baseSha = '';
    let startSha = '';

    if (repoInfo.isGitRepo) {
      const { defaultBranch } = project.settings;
      // A stored setup command that cannot be run blocks the run before any worktree is made for it.
      let setupArgv: string[] | null;
      try {
        setupArgv = parseSetupCommand(project.settings.setupCommand);
      } catch (err) {
        const command = project.settings.setupCommand.trim();
        runLog.write({
          kind: 'verification',
          level: 'error',
          text: `${clipText(command, 300)}: Not run: ${(err as Error).message}`,
          data: { command, checkKind: 'shell', passed: false, skipped: false, exitCode: 1, vaultHandle: null, durationMs: 0 },
        });
        return this.blockOnSetupFailure(project, task, runLog, phase, `Worktree setup failed: ${(err as Error).message}`, task.worktreePath);
      }

      const reused = await this.reusableWorktree(project.repoPath, task, defaultBranch);
      let wt: { worktreePath: string; baseSha: string; headSha: string };
      if (reused) {
        log(`Reusing worktree ${reused.worktreePath} on ${task.branch} (continuing the previous attempt).`);
        wt = reused;
      } else {
        log(`Creating isolated git worktree from ${defaultBranch}...`);
        const created = await createTaskWorktree(project.repoPath, task.id, defaultBranch);
        branch = created.branch;
        wt = created;
      }
      workCwd = wt.worktreePath;
      worktreePath = wt.worktreePath;
      baseSha = wt.baseSha;
      startSha = wt.headSha;

      // Recorded also when the run was cancelled meanwhile, or its setup fails below: the next run reuses this
      // worktree, and until then it can be inspected, opened and cleaned up with its task.
      task = this.store.updateTask(task.id, { branch, worktreePath })!;
      checkpoint();

      // Each worktree is set up once: its marker (in its private git dir) is written only once its setup passed.
      const marker = await setupMarkerPath(wt.worktreePath);
      checkpoint();
      if (!fs.existsSync(marker)) {
        if (setupArgv !== null) {
          const moved = await this.refreshUnstartedWorktree(project.repoPath, wt, defaultBranch, runLog);
          checkpoint();
          if (moved !== null) {
            baseSha = moved;
            startSha = moved;
          }
          const setupFailure = await this.runWorktreeSetup(project, task, setupArgv, wt.worktreePath, runLog, signal);
          checkpoint();
          if (setupFailure !== null) return this.blockOnSetupFailure(project, task, runLog, phase, setupFailure, wt.worktreePath);
        }
        // With no setup command it needs none: one added to the project later is not run in it in the middle of its task.
        fs.writeFileSync(marker, `${new Date().toISOString()} ${setupArgv === null ? '(no setup command)' : project.settings.setupCommand.trim()}\n`);
      }
    } else {
      task = this.store.updateTask(task.id, { branch, worktreePath })!;
      checkpoint();
    }

    this.supersedeOpenTaskItems(project.id, task.id, 'Superseded by a new build run');
    this.hooks.onTaskUpdated?.(project.id, task.id);

    // 2. Assemble authoritative Blueprint + Memory context — APPROVED snapshots only, never draft heads.
    phase.current = 'brief assembly';
    const docs = this.store.listApprovedBlueprintDocs(project.id);
    const memoryDoc = docs.find((d) => d.kind === 'memory' && d.slug === 'memory');
    const mapDoc = docs.find((d) => d.kind === 'map' && d.slug === 'map');
    const approvedDocs = docs.filter((d) => d.kind !== 'memory' && d.kind !== 'map');

    // From here to the worker's turn nothing is awaited: the comments read here are exactly the ones that are
    // marked sent, with exactly the text the worker gets.
    const owed = this.store.getOwedFeedback(task.id);
    const againFrom = owed !== null && owed.run !== active.run ? owed.run : null;
    const comments = owed?.reason === 'changes' ? this.store.comments.toSend(task.id, againFrom) : [];
    const feedback = owed ? this.buildFeedback(initial, owed.reason, owed.inboxId ? (this.store.getInboxItem(owed.inboxId) ?? null) : null, owed.note, comments) : '';
    if (owed && againFrom !== null) log(`Sending the feedback of run ${againFrom} again: its worker did not finish.`);
    // Newest answers are placed first with per-entry bounds so older notes can never push out recent answers.
    const answeredInBrief = this.taskDecisions(project.id, task.id, 'resolved');
    const resolvedBeforeTurn = new Set(answeredInBrief.map((d) => d.id));
    const decisions = this.decisionsBrief(answeredInBrief, this.taskDecisions(project.id, task.id, 'open'));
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

    const hasSystemItem = this.store.listContextItems(session.id, session.epoch).some((i) => i.category === 'system');
    if (!hasSystemItem) {
      this.context.recordItem({
        sessionId: session.id,
        category: 'system',
        label: 'Worker Policy & TigerStyle Rules',
        content: WORKER_SYSTEM_PROMPT,
        pinned: true,
      });
    }
    this.context.recordItem({
      sessionId: session.id,
      category: 'task',
      label: `Task Brief: ${task.title}${feedback ? ' (rework)' : ''}`,
      content: brief,
      pinned: true,
    });
    this.hooks.onContextUpdated?.(project.id, session.id);

    const prompt = [priorContext?.text ? `# Prior Working Context\n${priorContext.text}` : '', brief].filter(Boolean).join('\n\n');

    phase.current = 'worker turn';
    log(`Running worker (${workerCfg.provider} · ${workerCfg.model})...`);
    // Tier 2 CLIs cannot receive in-process tools; hand them a per-turn MCP endpoint, revoked in `finally`.
    const mcp =
      this.createMcpSession && workerTier === 'managed_cli'
        ? this.createMcpSession({ projectId: project.id, taskId: task.id, actor: `agent:worker:${task.id}` })
        : undefined;
    // Tier 2 workers with Playwright on get browser tools for the project's verify URL, and only its loopback origin.
    // Not the task's preview: the run stopped it above, and it cannot be started again while the run owns the task.
    const appUrl = project.settings.verifyUrl;
    const browser = workerTier === 'managed_cli' && project.settings.playwrightEnabled && appUrl ? resolveBrowserMcpServer({ url: appUrl }) : null;
    if (browser?.server) log(`Browser tools attached for ${browser.server.args.at(-1)}.`);
    else if (browser) log(browser.reason, 'warn');
    const commentIds = comments.map((c) => c.id);
    /** Until the worker shows activity, or completes its turn, the send is pending; the turn over, nothing confirms it. */
    let awaitingActivity = false;
    const onActivity = () => {
      if (!awaitingActivity || signal.aborted) return;
      this.confirmFeedback(task.id, active.run);
      awaitingActivity = false;
    };
    let workerRes: RuntimeTurnResult;
    try {
      const sentEvent = this.store.transaction(() => {
        if (!owed) return null;
        const before = this.store.comments.markSent(commentIds, active.run, againFrom);
        this.store.setOwedFeedback(task.id, { ...owed, run: active.run, pending: { run: owed.run, comments: before } });
        return this.store.taskEvents.append(task.id, active.run, {
          kind: 'feedback_sent',
          text: 'Feedback sent to the worker',
          data: { requestRun: owed.requestRun, inboxId: owed.inboxId, hasNote: owed.note !== null, commentIds },
        });
      });
      awaitingActivity = owed !== null;
      active.commentsTaken = true;
      if (sentEvent) this.emitEvent(sentEvent);
      if (commentIds.length > 0) {
        log(`Sent ${commentIds.length} review comment(s) to the worker.`);
        this.hooks.onTaskUpdated?.(project.id, task.id);
      }
      workerRes = await this.runtime.runTurn({
        mcpServerUrl: mcp?.url,
        mcpBearerToken: mcp?.token,
        extraMcpServers: browser?.server ? [browser.server] : undefined,
        provider: workerCfg.provider,
        model: workerCfg.model,
        systemPrompt: WORKER_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
        resumeMessages: resumeExternal ? [{ role: 'user', content: brief }] : undefined,
        cwd: workCwd,
        // Workers edit their isolated worktree; every other role is read-only.
        permissionPolicy: 'workspace_write',
        externalSessionId: resumeExternal,
        apiKeys: this.getApiKeys(),
        signal,
        tools: [
          ...this.workerCoreTools(project.id, task),
          // Tier 1 owned loops get jailed file tools so they can actually implement code.
          ...(workerTier === 'owned' ? createWorkspaceTools(workCwd, { signal }) : []),
        ],
        onTextDelta: (delta) => {
          if (signal.aborted) return;
          if (delta.length > 0) onActivity();
          runLog.text(delta);
        },
        onThoughtDelta: (delta) => {
          if (signal.aborted) return;
          if (delta.length > 0) onActivity();
          runLog.thought(delta);
        },
        onToolEvent: (ev) => {
          // A stop still ends the calls it cut short (the runtime settles them as `cancelled`), so no call is left running.
          if (signal.aborted) {
            if (ev.phase === 'end' && ev.status === 'cancelled') runLog.tool(ev);
            return;
          }
          onActivity();
          runLog.tool(ev);
        },
      });
      checkpoint();
      onActivity(); // a completed turn has read its feedback
    } catch (err) {
      if (signal.aborted && session.externalSessionId !== null) {
        // An aborted CLI turn may have half-persisted state; force a fresh session on the next run.
        this.store.updateSession(session.id, { externalSessionId: null });
      }
      if (awaitingActivity) {
        awaitingActivity = false;
        active.commentsTaken = false;
        this.returnFeedback(task.id, NOT_STARTED);
      }
      throw err;
    } finally {
      mcp?.close();
      runLog.endAgent();
    }
    this.store.setOwedFeedback(task.id, null);
    if (workerRes.externalSessionId) {
      this.store.updateSession(session.id, { externalSessionId: workerRes.externalSessionId });
    }
    // The CLI's own figures for its context, when it reported them, drive the fill meter and the next handoff.
    this.context.recordReportedUsage(session.id, workerRes.usage);

    this.context.recordItem({
      sessionId: session.id,
      category: 'conversation',
      label: 'Worker Completion Report',
      content: workerRes.text,
    });
    this.hooks.onContextUpdated?.(project.id, session.id);

    if (workerRes.modelNote) log(workerRes.modelNote, 'warn');
    this.store.recordObs({
      projectId: project.id,
      sessionId: session.id,
      kind: 'turn',
      provider: workerRes.provider,
      model: workerRes.model,
      inputTokens: workerRes.usage.inputTokens,
      outputTokens: workerRes.usage.outputTokens,
      cacheReadTokens: workerRes.usage.cacheReadTokens,
      cacheWriteTokens: workerRes.usage.cacheWriteTokens,
      costUsd: workerRes.usage.costUsd,
      durationMs: workerRes.durationMs,
      meta: {
        scope: 'build_worker',
        taskId: task.id,
        ...(workerRes.modelNote ? { modelNote: workerRes.modelNote } : {}),
        ...usageMeta(workerRes.usage),
      },
    });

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
    const openDecisions = this.taskDecisions(project.id, task.id, 'open');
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
    const resolvedNow = this.taskDecisions(project.id, task.id, 'resolved');
    const latestResolved = [...resolvedNow].sort((a, b) => (a.resolvedAt ?? a.createdAt).localeCompare(b.resolvedAt ?? b.createdAt)).at(-1);
    const answeredLate = resolvedNow.filter(
      (d) => !resolvedBeforeTurn.has(d.id) || (d.id === latestResolved?.id && !briefAnswers.has(d.id)),
    );
    if (answeredLate.length > 0) {
      for (const d of answeredLate) log(`Inbox decision ${d.id} was answered while the worker ran; it did not see the answer: ${d.title}`, 'warn');
      const titles = answeredLate.map((d) => `"${d.title}"`).join(', ');
      const reason = `Answered after the worker started: ${titles}. The worker did not see ${answeredLate.length === 1 ? 'the answer' : 'the answers'}; run the task again to build with ${answeredLate.length === 1 ? 'it' : 'them'}.`;
      task = this.store.updateTask(task.id, { status: 'blocked', blockedReason: reason.slice(0, 2_000) })!;
      runLog.write({ kind: 'failed', level: 'warn', text: task.blockedReason!, data: { phase: 'decision' } });
      this.raiseBlocker(project.id, task, runLog, { title: `Decision answered during the run of "${task.title}"`, body: task.blockedReason! });
      this.hooks.onTaskUpdated?.(project.id, task.id);
      return task;
    }

    // Gate: a worker that changed nothing has nothing to verify, review or open a PR for.
    if (pair !== null && changedFiles.length === 0) {
      task = this.store.updateTask(task.id, { status: 'blocked', verifications: [], blockedReason: NO_CHANGES })!;
      runLog.write({ kind: 'failed', level: 'error', text: NO_CHANGES, data: { phase: phase.current } });
      this.raiseBlocker(project.id, task, runLog, {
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

    const verifications: VerificationResult[] = project.settings.checkCommands.length > 0 && repoInfo.exists
      ? await runVerificationSuite({
          projectId: project.id,
          sessionId: session.id,
          cwd: workCwd,
          commands: project.settings.checkCommands,
          context: this.context,
          signal,
        })
      : [];
    checkpoint();

    if (project.settings.verifyUrl) {
      verifications.push(
        ...(await verifyHttpEndpoint({
          projectId: project.id,
          sessionId: session.id,
          url: project.settings.verifyUrl,
          context: this.context,
          browserCheck: project.settings.playwrightEnabled ? this.browserCheck : undefined,
          signal,
        })),
      );
      checkpoint();
    }

    for (const v of verifications) {
      runLog.write({
        kind: 'verification',
        level: v.passed ? (v.skipped ? 'warn' : 'info') : 'error',
        text: `${v.command}: ${v.summary}`,
        data: {
          command: v.command,
          checkKind: v.kind,
          passed: v.passed,
          skipped: v.skipped === true,
          exitCode: v.exitCode,
          vaultHandle: v.vaultHandle ?? null,
          durationMs: v.durationMs,
        },
      });
    }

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
      this.raiseBlocker(project.id, task, runLog, {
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
    const diffmap = await this.generateDiffmap(project.id, task, changedFiles, unifiedDiff, workerRes.text, reviewCwd, signal, diff, headSha);
    checkpoint();
    runLog.write({ kind: 'diffmap', text: diffmap.summary, data: { nodes: diffmap.nodes.length } });

    // 6. Cross-Family Simplicity & TigerStyle Safety Review — read-only, in the worktree
    phase.current = 'cross-model review';
    const reviewerCfg = this.pickCrossFamilyReviewer(project.id, workerCfg.provider, workerRes.model);
    log(`Running cross-family review (${reviewerCfg.provider} · ${reviewerCfg.model})...`);
    const review = await this.runCrossModelReview(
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
    let prNumber = task.prNumber;
    let prUrl = task.prUrl;
    let ciStatus = task.ciStatus;
    if (repoInfo.isGitRepo && repoInfo.githubRepo && branch && worktreePath && headSha) {
      const ghAuth = await this.github.isAuthenticated();
      checkpoint();
      if (!ghAuth.available) {
        log(`GitHub CLI not authenticated; PR not opened (${ghAuth.reason ?? 'unknown'}). Merging will fail until it is.`, 'warn');
      } else {
        const pushed = await pushBranch(worktreePath, branch, headSha);
        if (pushed.ok && signal.aborted) {
          // Stopped while pushing: a PR it has is at the new commit now (its CI is not known); none is opened.
          if (prNumber) this.store.updateTask(task.id, { ciStatus: 'pending' });
          checkpoint();
        }
        if (!pushed.ok) {
          log(`git push failed: ${pushed.error}`, 'warn');
        } else if (prNumber) {
          ciStatus = 'pending';
          runLog.write({ kind: 'pr', text: `Pushed to PR #${prNumber}`, data: { action: 'pushed', number: prNumber, url: prUrl } });
          log(`Pushed ${headSha?.slice(0, 7) ?? 'HEAD'} to existing PR #${prNumber}.`);
        } else {
          const prBody = [
            `## Summary`,
            diffmap.summary,
            '',
            `## Goals`,
            ...diffmap.goals.map((g) => `- ${g}`),
            '',
            `## Cross-Model Review (${review.reviewerFamily} · ${review.reviewerModel})`,
            `- **Verdict:** \`${review.verdict}\` · Intent ${review.intentScore}/5 · Simplicity ${review.simplicityScore}/5`,
            `- ${review.summary}`,
            '',
            `\`\`\`mermaid\n${diffmap.mermaidDiagram}\n\`\`\``,
          ].join('\n');
          const pr = await this.github.createPullRequest({
            cwd: worktreePath,
            title: `${task.title}`,
            body: prBody,
            base: project.settings.defaultBranch,
            head: branch,
          });
          if (pr.ok && pr.number) {
            prNumber = pr.number;
            prUrl = pr.url ?? null;
            ciStatus = 'pending';
            // Kept also when the run was cancelled meanwhile: the next run pushes to this PR instead of opening another.
            if (signal.aborted) this.store.updateTask(task.id, { prNumber, prUrl, ciStatus });
            runLog.write({ kind: 'pr', text: `Opened PR #${pr.number}`, data: { action: 'opened', number: pr.number, url: prUrl } });
            log(`Opened GitHub PR #${pr.number}: ${pr.url}`);
          } else {
            log(`gh pr create failed: ${pr.error ?? 'unknown error'}`, 'warn');
          }
        }
      }
      checkpoint();
    }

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
    const inboxItem = this.store.createInboxItem({
      projectId: project.id,
      kind: review.verdict === 'request_changes' ? 'blocker' : 'signoff',
      title:
        review.verdict === 'request_changes'
          ? `Reviewer requested changes on "${task.title}"`
          : `Ready to merge: "${task.title}"${prNumber ? ` (PR #${prNumber})` : ''}`,
      body: [
        diffmap.summary,
        '',
        `**Cross-model review (${review.reviewerFamily}):** ${review.summary} (Intent ${review.intentScore}/5 · Simplicity ${review.simplicityScore}/5)`,
        ...review.findings.filter((f) => f.severity !== 'info').map((f) => `- **${f.severity}** (${f.category}): ${f.message}`),
        prUrl ? `\nPR: ${prUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      entityType: prNumber ? 'pr' : 'task',
      entityId: task.id,
      options:
        review.verdict === 'request_changes'
          ? [
              { id: 'rework', label: 'Send findings back to worker', consequence: 'Re-runs worker with reviewer findings', recommended: true },
              { id: 'override_merge', label: 'Override and merge anyway', consequence: 'Merges PR despite reviewer objections' },
            ]
          : [
              { id: 'merge', label: 'Approve & Merge', consequence: 'Merges the reviewed commit, cleans up worktree, and updates Codebase Map', recommended: true },
              { id: 'request_changes', label: 'Request changes', consequence: 'Re-runs the worker on the same branch with your note as feedback' },
            ],
      requestedBy: `agent:reviewer:${review.reviewerFamily}`,
    });
    runLog.write({
      kind: 'signoff',
      level: inboxItem.kind === 'blocker' ? 'warn' : 'info',
      text: inboxItem.title,
      data: { inboxId: inboxItem.id, itemKind: inboxItem.kind === 'blocker' ? 'blocker' : 'signoff' },
    });

    this.hooks.onInboxUpdated?.(project.id);
    this.hooks.onTaskUpdated?.(project.id, task.id);
    return task;
  }

  /** A `retry` / `inspect` blocker in the Inbox for a run that stopped in `blocked`, and its line in the run log. */
  private raiseBlocker(
    projectId: string,
    task: Task,
    runLog: RunLog,
    { title, body, payload = null }: { title: string; body: string; payload?: InboxPayload | null },
  ): void {
    const blocker = this.store.createInboxItem({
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
    this.hooks.onInboxUpdated?.(projectId);
  }

  /** The task's `decision` items (raised by its worker, in process or through MCP) that are open, or were answered. */
  private taskDecisions(projectId: string, taskId: string, status: 'open' | 'resolved'): InboxItem[] {
    return this.store
      .listInbox(projectId, status === 'resolved')
      .filter((i) => i.kind === 'decision' && i.entityType === 'task' && i.entityId === taskId && i.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * What the founder answered, and what is still open, for the worker's brief. Tracks exactly which resolved
   * decision IDs fit inside the 8,000-character budget (newest first) so a clipped answer is never treated as delivered.
   */
  private decisionsBrief(answered: InboxItem[], open: InboxItem[]): { text: string; includedIds: Set<string> } {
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

  /** In-process tools every worker gets (Tier 2 gets the same through MCP). */
  private workerCoreTools(projectId: string, task: Task): RuntimeToolSpec[] {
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
          this.context.vault.query(projectId, {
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
          const item = this.store.createInboxItem({
            projectId,
            kind: 'decision',
            title: String(args.title ?? `Question on ${task.title}`).slice(0, 200),
            body: String(args.body ?? '').slice(0, 8_000),
            entityType: 'task',
            entityId: task.id,
            options: options.data,
            requestedBy: `agent:worker:${task.id}`,
          });
          this.hooks.onInboxUpdated?.(projectId);
          return `Raised Inbox decision ${item.id}`;
        },
      },
    ];
  }

  /**
   * Reuse the task's existing worktree on retry/rework so the worker builds on its previous commits
   * (and pushes fast-forward to an already-open PR). Null when there is nothing to reuse; a worktree or branch that
   * cannot be reused as it is stops the run, because replacing it could lose commits.
   */
  private async reusableWorktree(
    repoPath: string,
    task: Task,
    defaultBranch: string,
  ): Promise<{ worktreePath: string; baseSha: string; headSha: string } | null> {
    if (!task.branch) return null;
    const base = await requireBaseBranch(repoPath, defaultBranch);
    let real: string;
    if (task.worktreePath && fs.existsSync(task.worktreePath)) real = resolveTaskWorktreePath(repoPath, task.worktreePath);
    else if (await revParse(repoPath, task.branch)) real = await attachTaskWorktree(repoPath, task.id, task.branch);
    else return null;
    // Never replaced from here: the branch may hold the only copy of the previous attempts.
    await assertOnBranch(real, task.branch);
    const head = await revParse(real, 'HEAD');
    assert(head, 'WORKTREE_OFF_BRANCH', `${task.branch} has no commit (${real})`);
    const baseSha = await getMergeBase(real, base);
    assert(baseSha, 'WORKTREE_NO_BASE', `${task.branch} has no commit in common with ${defaultBranch}; fix the branch, then run again`);
    return { worktreePath: real, baseSha, headSha: head };
  }

  /**
   * The project's worktree setup command (e.g. `npm ci`, as checked by {@link parseSetupCommand}), run in a task
   * worktree that has not been set up yet: without a shell or git credentials, bounded in time, its output vaulted
   * when large and its outcome in the run log. Null when it passed; otherwise why it failed. An aborted run ends it;
   * what it returns then is not a verdict.
   */
  private async runWorktreeSetup(project: Project, task: Task, argv: string[], cwd: string, runLog: RunLog, signal: AbortSignal): Promise<string | null> {
    const command = project.settings.setupCommand.trim();
    if (signal.aborted) return null;
    runLog.log(`Running worktree setup: ${command}`);
    const [bin, ...args] = argv;
    const res = await execBin(bin!, args, { cwd, timeoutMs: WORKTREE_SETUP_TIMEOUT_MS, allowGitCredentials: false, signal });
    if (signal.aborted) return null;
    const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
    const captured = this.context.vault.captureIfLarge({
      projectId: project.id,
      sessionId: null,
      sourceTool: 'worktree_setup',
      label: `${command} (${task.title})`,
      rawContent: combined || '(no output)',
      inlineLimit: 1200,
    });
    const passed = res.code === 0;
    const summary = passed ? `Passed (${res.durationMs}ms)` : `Failed (exit ${res.code}): ${captured.inlineText.slice(0, 300)}`;
    runLog.write({
      kind: 'verification',
      level: passed ? 'info' : 'error',
      text: `Worktree setup \`${command}\`: ${summary}`,
      data: { command, checkKind: 'shell', passed, skipped: false, exitCode: res.code, vaultHandle: captured.handle ?? null, durationMs: res.durationMs },
    });
    return passed ? null : `Worktree setup failed: \`${command}\` ${summary}`;
  }

  /**
   * A worktree whose setup has not passed yet, with no commit of its own (its head is its merge base) and no edit to a
   * tracked file, is moved (fast-forward) to the project's base branch where that has moved on since it was made:
   * what was fixed there (a broken lockfile, say) is what the retried setup runs on. Returns the new head, or null
   * where nothing moved; a fast-forward git refuses leaves it as it is.
   */
  private async refreshUnstartedWorktree(
    repoPath: string,
    wt: { worktreePath: string; baseSha: string; headSha: string },
    defaultBranch: string,
    runLog: RunLog,
  ): Promise<string | null> {
    if (wt.headSha !== wt.baseSha) return null;
    const tip = await requireBaseBranch(repoPath, defaultBranch);
    if (tip === wt.headSha) return null;
    const localGit = (args: string[]) => execBin('git', args, { cwd: wt.worktreePath, allowGitCredentials: false });
    const status = await localGit(['status', '--porcelain', '--untracked-files=no']);
    if (status.code !== 0 || status.stdout.trim() !== '') return null;
    const ff = await localGit(['merge', '--ff-only', '--quiet', tip]);
    if (ff.code !== 0) {
      runLog.log(`Could not bring the worktree up to ${defaultBranch} (${tip.slice(0, 7)}): ${ff.stderr.trim()}`, 'warn');
      return null;
    }
    runLog.log(`The worktree had no work yet; brought it up to ${defaultBranch} (${tip.slice(0, 7)}) before its setup.`);
    return tip;
  }

  /**
   * The run stops before its worker: the setup command could not be run or failed. The task keeps its branch and
   * worktree (to inspect, open, clean up with it, and to set up again on retry) and gets a retry/inspect blocker
   * marked as a setup failure, which is not feedback for a worker.
   */
  private blockOnSetupFailure(project: Project, task: Task, runLog: RunLog, phase: { current: string }, reason: string, worktreePath: string | null): Task {
    this.supersedeOpenTaskItems(project.id, task.id, 'Superseded by a new build run');
    const blocked = this.store.updateTask(task.id, { status: 'blocked', blockedReason: reason.slice(0, 2_000) })!;
    runLog.write({ kind: 'failed', level: 'error', text: blocked.blockedReason!, data: { phase: phase.current } });
    this.raiseBlocker(project.id, blocked, runLog, {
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

  /** Close stale sign-offs/blockers for a task whose state just moved on (new run or merge). */
  private supersedeOpenTaskItems(projectId: string, taskId: string, note: string, exceptInboxId?: string): void {
    const stale = this.store
      .listInbox(projectId)
      .filter((i) => i.entityId === taskId && i.id !== exceptInboxId && (i.kind === 'signoff' || i.kind === 'blocker'));
    for (const item of stale) {
      this.store.resolveInboxItem(item.id, { status: 'dismissed', note, resolvedBy: 'system' });
    }
    if (stale.length > 0) this.hooks.onInboxUpdated?.(projectId);
  }

  private async generateDiffmap(
    projectId: string,
    task: Task,
    changedFiles: string[],
    unifiedDiff: string,
    workerSummary: string,
    cwd: string,
    signal: AbortSignal,
    diff: CommitDiff,
    headSha: string | null,
  ): Promise<Diffmap> {
    const cfg = this.resolveRole(projectId, 'orchestrator');
    const diffSnippet = unifiedDiff.slice(0, 12_000) || '(diff empty or demo run)';

    const res = await this.runtime.runTurn({
      provider: cfg.provider,
      model: cfg.model,
      systemPrompt: DIFFMAP_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [
            `Task: ${task.title}`,
            `Description: ${task.description}`,
            `Changed files: ${changedFiles.join(', ') || '(none)'}`,
            `Worker summary:\n${workerSummary.slice(0, 2000)}`,
            `Diff:\n${diffSnippet}`,
          ].join('\n\n'),
        },
      ],
      cwd,
      permissionPolicy: 'read_only',
      apiKeys: this.getApiKeys(),
      signal,
    });

    const parsed = DiffmapSchema.parse({
      ...(dropMalformedTourFields(extractJsonObject(res.text)) as Record<string, unknown>),
      generatedAt: new Date().toISOString(),
    });
    // Excerpts are checked against the diff the walkthrough is of: a line range the diff does not show is dropped.
    return normalizeDiffmap(parsed, diff, headSha);
  }

  private async runCrossModelReview(
    projectId: string,
    task: Task,
    reviewerCfg: { provider: ProviderKind; model: string },
    workerProvider: ProviderKind,
    workerModel: string,
    unifiedDiff: string,
    workerSummary: string,
    verificationSummary: string,
    cwd: string,
    tigerStyle: boolean,
    signal: AbortSignal,
  ): Promise<ReviewVerdict> {
    const res = await this.runtime.runTurn({
      provider: reviewerCfg.provider,
      model: reviewerCfg.model,
      systemPrompt: reviewerSystemPrompt({ tigerStyle }),
      messages: [
        {
          role: 'user',
          content: [
            `Task: ${task.title} (${task.track} track)`,
            `Intent & Description: ${task.description}`,
            `Verification Oracle: ${task.verificationOracle || 'Project check suite'}`,
            `Verification Results:\n${verificationSummary || '(no shell checks configured)'}`,
            `Worker Report:\n${workerSummary.slice(0, 2000)}`,
            `Unified Diff:\n${unifiedDiff.slice(0, 14_000) || '(no diff)'}`,
          ].join('\n\n'),
        },
      ],
      cwd,
      permissionPolicy: 'read_only',
      apiKeys: this.getApiKeys(),
      signal,
    });

    const verdict = ReviewVerdictSchema.parse({
      ...(extractJsonObject(res.text) as Record<string, unknown>),
      id: newId('rev_'),
      taskId: task.id,
      reviewerProvider: res.provider,
      reviewerModel: res.model,
      reviewerFamily: res.family,
      createdAt: new Date().toISOString(),
    });

    // Never let a same-family or simulated review pass itself off as a cross-family gate.
    const workerFamily = this.runtime.familyOf(workerProvider, workerModel);
    const crossFamily = res.family !== workerFamily && res.family !== 'fake';
    if (!crossFamily) {
      verdict.findings.unshift({
        severity: 'warning',
        category: 'correctness',
        message:
          res.family === 'fake'
            ? 'This review ran on the offline simulator, not a real model: it is NOT a cross-family gate.'
            : `Reviewer fell back to the worker's own model family (${res.family}): this is NOT a cross-family gate. Configure a reviewer from a different family.`,
      });
    }

    this.store.recordObs({
      projectId,
      sessionId: null,
      kind: 'review',
      provider: res.provider,
      model: res.model,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      cacheReadTokens: res.usage.cacheReadTokens,
      cacheWriteTokens: res.usage.cacheWriteTokens,
      costUsd: res.usage.costUsd,
      durationMs: res.durationMs,
      meta: {
        taskId: task.id,
        family: res.family,
        crossFamily,
        verdict: verdict.verdict,
        intentScore: verdict.intentScore,
        simplicityScore: verdict.simplicityScore,
        findingsCount: verdict.findings.length,
        ...(res.modelNote ? { modelNote: res.modelNote } : {}),
      },
    });

    return verdict;
  }

  /** Merges a reviewed task (see {@link TaskMerger.merge}). */
  mergeTask(taskId: string, opts: MergeOptions): Promise<Task> {
    return this.merger.merge(taskId, opts);
  }

  /** Append an accepted memory proposal to `.assembly-line/memory.md`, enforcing the size cap first. */
  private applyMemoryProposal(project: Project, payload: Extract<InboxPayload, { type: 'memory_proposal' }>, resolvedBy: string): void {
    const approved = this.store.getApprovedBlueprintDocBySlug(project.id, 'memory', 'memory');
    const current = approved?.content ?? DEFAULT_MEMORY_DOC;
    const line = `- ${payload.convention.trim().replace(/\s+/g, ' ')}`;
    if (current.split('\n').some((l) => l.trim() === line)) return; // already recorded
    const next = `${current.trimEnd()}\n${line}\n`;
    this.blueprint.save({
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
  private logDecision(project: Project, item: InboxItem, chosen: string | null, note: string | null, resolvedBy: string): void {
    const existing = this.store.getBlueprintDocBySlug(project.id, 'decisions', 'decisions');
    const choiceLabel = item.options.find((o) => o.id === chosen)?.label ?? 'No option (note only)';
    const entry = `\n## ${item.title} (${new Date().toISOString().slice(0, 10)})\n- **Choice:** ${choiceLabel}\n${note ? `- **Note:** ${note}\n` : ''}- **Context:** ${item.entityType}:${item.entityId}\n`;
    this.blueprint.save({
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
   * The one place feedback is assembled, for the Inbox and for `request-changes` alike. A dismissed sign-off
   * (`item` null) reads like the sign-off it was.
   */
  private buildFeedback(
    task: Task,
    reason: 'retry' | 'changes',
    item: InboxItem | null,
    note: string | null,
    comments: readonly ReviewComment[],
  ): string {
    const lines: string[] = [];
    if (reason === 'retry') {
      const failed = task.verifications.filter((v) => !v.passed);
      if (failed.length > 0) {
        lines.push('The previous attempt failed verification:');
        for (const v of failed) {
          lines.push(`- \`${v.command}\`: ${v.summary}${v.vaultHandle ? ` (full log: context_query(handle="${v.vaultHandle}"))` : ''}`);
        }
      } else if (item?.payload?.type !== 'worktree_setup_failed') {
        // Stopped before verification (e.g. it changed no files): what the blocker said is what went wrong. A setup
        // failure is not: no worker ran, and its text (host paths, install logs) is not for one.
        lines.push(`The previous attempt was blocked: ${item?.title ?? 'it did not finish'}`);
        if (item?.body.trim()) lines.push(item.body.trim());
      }
    } else if (item === null || item.kind === 'signoff') {
      lines.push('The founder requested changes before merging.');
    } else {
      const review = task.reviews.at(-1);
      if (review) {
        lines.push(`Cross-model reviewer (${review.reviewerFamily} · ${review.reviewerModel}) requested changes: ${review.summary}`);
        for (const f of review.findings) {
          const where = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : '';
          lines.push(`- [${f.severity}/${f.category}]${where} ${f.message}${f.suggestion ? ` → ${f.suggestion}` : ''}`);
        }
      }
    }
    if (note?.trim()) lines.push(`Founder note: ${note.trim()}`);
    for (const comment of comments) lines.push(reviewCommentLine(comment));
    return lines.join('\n');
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
    const item = this.store.getInboxItem(inboxId);
    assert(item, 'INBOX_NOT_FOUND', `Inbox item ${inboxId} not found`);
    assert(item.status === 'open', 'INBOX_NOT_OPEN', `Inbox item ${inboxId} is already ${item.status}`);
    assert(!this.resolvingInbox.has(inboxId), 'INBOX_RESOLUTION_IN_PROGRESS', `Inbox item ${inboxId} is already being resolved`);
    const project = this.store.getProject(item.projectId);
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
      resolved = this.store.resolveInboxItem(inboxId, {
        status: dismiss ? 'dismissed' : 'resolved',
        chosenOption: chosen,
        note,
        resolvedBy,
      })!;
    };
    this.resolvingInbox.add(inboxId);
    try {
      if (action === 'merge' || action === 'override_merge') {
        const { headSha } = input;
        assert(headSha !== undefined, 'HEAD_REQUIRED', 'Merging needs the commit that was reviewed (headSha)');
        // Resolved in the transaction that records the merge.
        await this.mergeTask(item.entityId, {
          headSha,
          override: action === 'override_merge',
          resolution: { inboxId: item.id, chosenOption: chosen, note, resolvedBy },
        });
        resolved = this.store.getInboxItem(inboxId)!;
      } else if (action === 'retry' || action === 'rework') {
        const task = this.store.getTask(item.entityId);
        assert(task, 'TASK_NOT_FOUND', `Task ${item.entityId} not found`);
        const expected: TaskStatus = item.kind === 'signoff' ? 'pr_open' : 'blocked';
        assert(
          task.status === expected && !this.activeRuns.has(task.id),
          'INBOX_TASK_STATE',
          `Task "${task.title}" is ${task.status}; this ${chosen} expects it to be ${expected}`,
        );
        // Accepted before the item is resolved, and recorded together with it.
        const ready = this.assertCanRun(task.id, new Set([expected]));
        started = this.beginRun(ready.task, ready.project, { reason: action === 'retry' ? 'retry' : 'changes', item, note }, resolve);
      }
      if (started === null && resolved === undefined) {
        // What a decision changes in the Blueprint is kept together with its resolution, or not at all.
        this.blueprint.unit(() => {
          if (action === 'add_memory') {
            assert(item.payload?.type === 'memory_proposal', 'INBOX_BAD_PAYLOAD', 'Memory proposal payload missing');
            this.applyMemoryProposal(project, item.payload, resolvedBy);
          }
          resolve();
          if (item.kind === 'decision' && !dismiss) this.logDecision(project, item, chosen, note, resolvedBy);
        });
      }

      this.store.recordObs({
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
      this.resolvingInbox.delete(inboxId);
    }
    this.hooks.onInboxUpdated?.(project.id);
    return { item: resolved!, started };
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
