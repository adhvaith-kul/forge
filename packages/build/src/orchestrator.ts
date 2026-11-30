import fs from 'node:fs';
import {
  DiffmapSchema,
  InboxOptionSchema,
  InvariantError,
  LIMITS,
  ReviewVerdictSchema,
  assert,
  assertMemoryWithinCap,
  type ContextSnapshot,
  type Diffmap,
  type InboxItem,
  type InboxPayload,
  type Project,
  type ProviderKind,
  type ReviewVerdict,
  type Task,
  type TaskStatus,
  type VerificationResult,
} from '#shared';
import type { ContextEngine } from '#context';
import {
  GitHubClient,
  commitWorktreeChanges,
  createTaskWorktree,
  detectFileOverlaps,
  getChangedFiles,
  getMergeBase,
  getUnifiedDiff,
  inspectRepo,
  mergeBranchLocally,
  pushBranch,
  removeTaskWorktree,
  resolveTaskWorktreePath,
  revParse,
  writeBlueprintToRepo,
} from '#git';
import type { RuntimeRegistry, RuntimeToolSpec, RuntimeTurnResult } from '#runtime';
import { newId, type Store } from '#store';
import { DIFFMAP_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT, WORKER_SYSTEM_PROMPT } from './prompts.ts';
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
const DEFAULT_MEMORY_DOC = '# Project Memory & Conventions\n';

export interface BuildHooks {
  onTaskUpdated?: (projectId: string, taskId: string) => void;
  onInboxUpdated?: (projectId: string) => void;
  onContextUpdated?: (projectId: string, sessionId: string) => void;
  onLog?: (projectId: string, taskId: string, line: string, level?: 'info' | 'warn' | 'error') => void;
}

/**
 * What a Tier 2 agent session is allowed to act as through the local MCP endpoint. Exactly one of
 * `taskId` (Build) or `initiativeId` (Studio) scopes the Inbox items it may raise.
 */
export interface McpSessionRequest {
  projectId: string;
  taskId?: string;
  initiativeId?: string;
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
  private readonly hooks: BuildHooks;
  private readonly getApiKeys: () => Partial<Record<string, string>>;
  private readonly createMcpSession?: (req: McpSessionRequest) => McpSessionHandle;
  private readonly browserCheck?: BrowserCheck;
  /** In-process locks (TigerStyle: one build, one merge, one resolution per entity at a time). */
  private readonly runningTasks = new Set<string>();
  private readonly mergingTasks = new Set<string>();
  private readonly resolvingInbox = new Set<string>();

  constructor(deps: {
    store: Store;
    runtime: RuntimeRegistry;
    context: ContextEngine;
    github?: GitHubClient;
    hooks?: BuildHooks;
    getApiKeys?: () => Partial<Record<string, string>>;
    /** Provided by the server so Tier 2 CLIs can reach Assembly Line tools; packages/build never imports the server. */
    createMcpSession?: (req: McpSessionRequest) => McpSessionHandle;
    /** Optional browser check run against `project.settings.verifyUrl` when `playwrightEnabled`. */
    browserCheck?: BrowserCheck;
  }) {
    this.store = deps.store;
    this.runtime = deps.runtime;
    this.context = deps.context;
    this.github = deps.github ?? new GitHubClient();
    this.hooks = deps.hooks ?? {};
    this.getApiKeys = deps.getApiKeys ?? (() => ({}));
    this.createMcpSession = deps.createMcpSession;
    this.browserCheck = deps.browserCheck;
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
  private pickCrossFamilyReviewer(projectId: string, workerProvider: ProviderKind): { provider: ProviderKind; model: string } {
    const workerFamily = this.runtime.familyOf(workerProvider);
    const configuredReviewer = this.resolveRole(projectId, 'reviewer');
    if (this.runtime.familyOf(configuredReviewer.provider) !== workerFamily) {
      return configuredReviewer;
    }
    const project = this.store.getProject(projectId);
    const roles = project?.settings.roles ?? {};
    for (const key of ['architect', 'pm', 'orchestrator']) {
      const cfg = roles[key];
      if (cfg && this.runtime.familyOf(cfg.provider) !== workerFamily) return cfg;
    }
    return configuredReviewer;
  }

  /**
   * In-memory build locks do not survive a restart. Any task persisted mid-build is moved to
   * `blocked` with an explicit reason so it can be re-run instead of stranding forever.
   */
  recoverInterruptedTasks(): string[] {
    const recovered: string[] = [];
    for (const project of this.store.listProjects()) {
      for (const task of this.store.listTasks(project.id)) {
        if (!IN_FLIGHT_STATUSES.has(task.status) || this.runningTasks.has(task.id)) continue;
        this.store.updateTask(task.id, {
          status: 'blocked',
          blockedReason: `Interrupted while ${task.status} (server restarted). Run the task again.`,
        });
        recovered.push(task.id);
        this.hooks.onTaskUpdated?.(project.id, task.id);
      }
    }
    return recovered;
  }

  isTaskRunning(taskId: string): boolean {
    return this.runningTasks.has(taskId);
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
   * Guarded by an in-memory lock + status guard (only `ready`/`blocked` tasks start). Any unexpected
   * error moves the task to `blocked` with the reason recorded, then rethrows; the lock always releases.
   */
  async runTask(taskId: string, opts: { feedback?: string } = {}): Promise<Task> {
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    const project = this.store.getProject(task.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${task.projectId} not found`);
    assert(!this.runningTasks.has(taskId), 'TASK_ALREADY_RUNNING', `Task "${task.title}" is already building`);
    assert(!IN_FLIGHT_STATUSES.has(task.status), 'TASK_ALREADY_RUNNING', `Task "${task.title}" is already ${task.status}`);
    assert(
      RUNNABLE_STATUSES.has(task.status),
      'TASK_NOT_RUNNABLE',
      `Task "${task.title}" is ${task.status}; only ready or blocked tasks can be built`,
    );
    assert(!this.mergingTasks.has(taskId), 'TASK_MERGE_IN_PROGRESS', `Task "${task.title}" is being merged`);

    // Guard dependencies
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

    this.runningTasks.add(taskId);
    const phase = { current: 'starting' };
    try {
      return await this.executeTask(task, project, opts, phase);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.hooks.onLog?.(project.id, taskId, `Build failed during ${phase.current}: ${message}`, 'error');
      this.store.updateTask(taskId, {
        status: 'blocked',
        blockedReason: `Build failed during ${phase.current}: ${message}`.slice(0, 2_000),
      });
      this.hooks.onTaskUpdated?.(project.id, taskId);
      throw err;
    } finally {
      this.runningTasks.delete(taskId);
    }
  }

  private async executeTask(initial: Task, project: Project, opts: { feedback?: string }, phase: { current: string }): Promise<Task> {
    let task = initial;
    const log = (line: string, level: 'info' | 'warn' | 'error' = 'info') => {
      this.hooks.onLog?.(project.id, task.id, line, level);
    };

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
    // Resume a Tier 2 CLI session when one exists; otherwise feed the epoch's compiled working context.
    const resumeExternal = workerTier === 'managed_cli' && session.externalSessionId ? session.externalSessionId : undefined;
    const priorContext = resumeExternal
      ? null
      : this.context.buildEpochContext(session.id, { excludeCategories: ['system', 'task'] });

    // 1. Prepare isolated git worktree when repoPath is a real git repository (reused on retry/rework)
    phase.current = 'worktree setup';
    const repoInfo = await inspectRepo(project.repoPath);
    let workCwd = project.repoPath;
    let branch = task.branch;
    let worktreePath = task.worktreePath;
    let baseSha = project.settings.defaultBranch;

    if (repoInfo.isGitRepo) {
      const reused = await this.reusableWorktree(project.repoPath, task, repoInfo.defaultBranch);
      if (reused) {
        log(`Reusing worktree ${reused.worktreePath} on ${task.branch} (continuing the previous attempt).`);
        workCwd = reused.worktreePath;
        worktreePath = reused.worktreePath;
        baseSha = reused.baseSha;
      } else {
        log(`Creating isolated git worktree from ${repoInfo.defaultBranch}...`);
        const wt = await createTaskWorktree(project.repoPath, task.id, repoInfo.defaultBranch);
        workCwd = wt.worktreePath;
        branch = wt.branch;
        worktreePath = wt.worktreePath;
        baseSha = wt.baseSha;
      }
    }

    task = this.store.updateTask(task.id, {
      status: 'building',
      branch,
      worktreePath,
      blockedReason: null,
    })!;
    this.supersedeOpenTaskItems(project.id, task.id, 'Superseded by a new build run');
    this.hooks.onTaskUpdated?.(project.id, task.id);

    // 2. Assemble authoritative Blueprint + Memory context — APPROVED snapshots only, never draft heads.
    phase.current = 'brief assembly';
    const docs = this.store.listApprovedBlueprintDocs(project.id);
    const memoryDoc = docs.find((d) => d.kind === 'memory');
    const mapDoc = docs.find((d) => d.kind === 'map');
    const approvedDocs = docs.filter((d) => d.kind !== 'memory' && d.kind !== 'map');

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
      opts.feedback ? `## Feedback From The Previous Attempt (address every point)\n${opts.feedback}` : '',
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
      label: `Task Brief: ${task.title}${opts.feedback ? ' (rework)' : ''}`,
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
    let workerRes: RuntimeTurnResult;
    try {
      workerRes = await this.runtime.runTurn({
        mcpServerUrl: mcp?.url,
        mcpBearerToken: mcp?.token,
        provider: workerCfg.provider,
        model: workerCfg.model,
        systemPrompt: WORKER_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
        cwd: workCwd,
        // Workers edit their isolated worktree; every other role is read-only.
        permissionPolicy: 'workspace_write',
        externalSessionId: resumeExternal,
        apiKeys: this.getApiKeys(),
        tools: [
          ...this.workerCoreTools(project.id, task),
          // Tier 1 owned loops get jailed file tools so they can actually implement code.
          ...(workerTier === 'owned' ? createWorkspaceTools(workCwd) : []),
        ],
      });
    } finally {
      mcp?.close();
    }
    if (workerRes.externalSessionId) {
      this.store.updateSession(session.id, { externalSessionId: workerRes.externalSessionId });
    }

    this.context.recordItem({
      sessionId: session.id,
      category: 'conversation',
      label: 'Worker Completion Report',
      content: workerRes.text,
    });
    this.hooks.onContextUpdated?.(project.id, session.id);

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
      meta: { scope: 'build_worker', taskId: task.id },
    });

    // 3. Commit worktree changes & capture changed files + diff + the exact head that gets reviewed
    phase.current = 'commit';
    let changedFiles: string[] = [];
    let unifiedDiff = '';
    let headSha: string | null = null;
    if (repoInfo.isGitRepo && worktreePath) {
      const commitRes = await commitWorktreeChanges(worktreePath, `feat(${task.track}): ${task.title}`);
      changedFiles = await getChangedFiles(worktreePath, baseSha);
      unifiedDiff = await getUnifiedDiff(worktreePath, baseSha);
      headSha = commitRes.sha;
      log(commitRes.committed ? `Committed ${changedFiles.length} file(s) at ${commitRes.sha?.slice(0, 7)}` : 'No new file changes committed.');
    }

    // 4. Verification Runner (commands vaulted in ContextVault)
    phase.current = 'verification';
    task = this.store.updateTask(task.id, { status: 'verifying', changedFiles, headSha })!;
    this.hooks.onTaskUpdated?.(project.id, task.id);

    const verifications: VerificationResult[] = project.settings.checkCommands.length > 0 && repoInfo.exists
      ? await runVerificationSuite({
          projectId: project.id,
          sessionId: session.id,
          cwd: workCwd,
          commands: project.settings.checkCommands,
          context: this.context,
        })
      : [];

    if (project.settings.verifyUrl) {
      verifications.push(
        ...(await verifyHttpEndpoint({
          projectId: project.id,
          sessionId: session.id,
          url: project.settings.verifyUrl,
          context: this.context,
          browserCheck: project.settings.playwrightEnabled ? this.browserCheck : undefined,
        })),
      );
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
      if (retries >= LIMITS.MAX_TASK_RETRIES || task.track === 'quick') {
        this.store.createInboxItem({
          projectId: project.id,
          kind: 'blocker',
          title: `Verification failed on "${task.title}"`,
          body: verifications
            .filter((v) => !v.passed)
            .map((v) => `- \`${v.command}\`: ${v.summary}`)
            .join('\n'),
          entityType: 'task',
          entityId: task.id,
          options: [
            { id: 'retry', label: 'Retry build with failure output', consequence: 'Re-runs worker with vaulted check logs', recommended: true },
            { id: 'inspect', label: 'Pause and inspect manually', consequence: 'Keeps worktree intact for local debugging' },
          ],
          requestedBy: 'system',
        });
        this.hooks.onInboxUpdated?.(project.id);
      }
      this.hooks.onTaskUpdated?.(project.id, task.id);
      return task;
    }

    // 5. Generate Visual Diffmap (Productdoc-style architectural walkthrough) — read-only, in the worktree
    phase.current = 'diffmap';
    task = this.store.updateTask(task.id, { status: 'reviewing', verifications })!;
    this.hooks.onTaskUpdated?.(project.id, task.id);

    const reviewCwd = worktreePath ?? project.repoPath;
    log('Generating Visual Diffmap walkthrough...');
    const diffmap = await this.generateDiffmap(project.id, task, changedFiles, unifiedDiff, workerRes.text, reviewCwd);

    // 6. Cross-Family Simplicity & TigerStyle Safety Review — read-only, in the worktree
    phase.current = 'cross-model review';
    const reviewerCfg = this.pickCrossFamilyReviewer(project.id, workerCfg.provider);
    log(`Running cross-family review (${reviewerCfg.provider} · ${reviewerCfg.model})...`);
    const review = await this.runCrossModelReview(
      project.id,
      task,
      reviewerCfg,
      workerCfg.provider,
      unifiedDiff,
      workerRes.text,
      verifications.map((v) => `${v.command}: ${v.summary}`).join('\n'),
      reviewCwd,
    );

    const reviews = [...task.reviews, review];

    // 7. Push branch & open (or update) the real GitHub PR when remote + gh auth exist
    phase.current = 'pull request';
    let prNumber = task.prNumber;
    let prUrl = task.prUrl;
    let ciStatus = task.ciStatus;
    if (repoInfo.isGitRepo && repoInfo.githubRepo && branch && worktreePath) {
      const ghAuth = await this.github.isAuthenticated();
      if (!ghAuth.available) {
        log(`GitHub CLI not authenticated; PR not opened (${ghAuth.reason ?? 'unknown'}). Merging will fail until it is.`, 'warn');
      } else {
        const pushed = await pushBranch(worktreePath, branch);
        if (!pushed.ok) {
          log(`git push failed: ${pushed.error}`, 'warn');
        } else if (prNumber) {
          ciStatus = 'pending';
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
            base: repoInfo.defaultBranch,
            head: branch,
          });
          if (pr.ok && pr.number) {
            prNumber = pr.number;
            prUrl = pr.url ?? null;
            ciStatus = 'pending';
            log(`Opened GitHub PR #${pr.number}: ${pr.url}`);
          } else {
            log(`gh pr create failed: ${pr.error ?? 'unknown error'}`, 'warn');
          }
        }
      }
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
    this.store.createInboxItem({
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

    this.hooks.onInboxUpdated?.(project.id);
    this.hooks.onTaskUpdated?.(project.id, task.id);
    return task;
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
   * (and pushes fast-forward to an already-open PR). Returns null when there is nothing to reuse.
   */
  private async reusableWorktree(repoPath: string, task: Task, defaultBranch: string): Promise<{ worktreePath: string; baseSha: string } | null> {
    if (!task.worktreePath || !task.branch || !fs.existsSync(task.worktreePath)) return null;
    const real = resolveTaskWorktreePath(repoPath, task.worktreePath);
    const [head, branchHead] = await Promise.all([revParse(real, 'HEAD'), revParse(real, task.branch)]);
    if (!head || head !== branchHead) return null;
    const baseSha = await getMergeBase(real, defaultBranch);
    return baseSha ? { worktreePath: real, baseSha } : null;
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
    });

    const parsed = DiffmapSchema.parse({
      ...(extractJsonObject(res.text) as Record<string, unknown>),
      generatedAt: new Date().toISOString(),
    });
    return parsed;
  }

  private async runCrossModelReview(
    projectId: string,
    task: Task,
    reviewerCfg: { provider: ProviderKind; model: string },
    workerProvider: ProviderKind,
    unifiedDiff: string,
    workerSummary: string,
    verificationSummary: string,
    cwd: string,
  ): Promise<ReviewVerdict> {
    const res = await this.runtime.runTurn({
      provider: reviewerCfg.provider,
      model: reviewerCfg.model,
      systemPrompt: REVIEWER_SYSTEM_PROMPT,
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
    const workerFamily = this.runtime.familyOf(workerProvider);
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
      },
    });

    return verdict;
  }

  /**
   * Merge a reviewed task. Preconditions (fail fast, nothing is deleted or marked merged on failure):
   *  - status is `pr_open`, or `blocked` with an explicit `override`;
   *  - GitHub-backed projects: a PR exists, `gh` is authenticated, the PR head equals the reviewed
   *    `headSha`, and `gh pr merge --match-head-commit <headSha>` succeeds;
   *  - local git projects: the reviewed branch head is merged into the default branch of a clean checkout.
   */
  async mergeTask(taskId: string, opts: { override?: boolean; resolvingInboxId?: string } = {}): Promise<Task> {
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    const project = this.store.getProject(task.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${task.projectId} not found`);
    assert(!this.mergingTasks.has(taskId), 'TASK_MERGE_IN_PROGRESS', `Task "${task.title}" is already being merged`);
    assert(!this.runningTasks.has(taskId), 'TASK_ALREADY_RUNNING', `Task "${task.title}" is still building`);
    assert(
      task.status === 'pr_open' || (task.status === 'blocked' && opts.override === true),
      'TASK_NOT_MERGEABLE',
      `Task "${task.title}" is ${task.status}; only a pr_open task (or a blocked one with an explicit override) can be merged`,
    );

    this.mergingTasks.add(taskId);
    try {
      const githubBacked = Boolean(project.githubRepo) || task.prNumber !== null;
      let mergeMode: 'github' | 'local' | 'none' = 'none';
      if (githubBacked) {
        await this.mergeOnGitHub(project, task);
        mergeMode = 'github';
      } else if (task.branch) {
        const repoInfo = await inspectRepo(project.repoPath);
        if (repoInfo.isGitRepo) {
          assert(task.headSha, 'TASK_HEAD_UNKNOWN', `Task "${task.title}" has no reviewed commit recorded; run it again before merging`);
          const res = await mergeBranchLocally({
            repoPath: project.repoPath,
            baseBranch: repoInfo.defaultBranch,
            branch: task.branch,
            expectedHead: task.headSha,
            message: `Merge ${task.branch}: ${task.title}`,
          });
          assert(res.ok, 'LOCAL_MERGE_FAILED', `Failed to merge ${task.branch} into ${repoInfo.defaultBranch}: ${res.error}`);
          mergeMode = 'local';
        }
      }

      // Only after a successful merge: clean up the worktree (a cleanup failure never un-merges).
      if (task.worktreePath) {
        try {
          await removeTaskWorktree(project.repoPath, task.worktreePath);
        } catch (err) {
          this.hooks.onLog?.(project.id, task.id, `Merged, but worktree cleanup failed: ${(err as Error).message}`, 'warn');
        }
      }

      // Update compiled Codebase Map (.assembly-line/map.md) from the task's Diffmap
      if (task.diffmap) {
        const existingMap = this.store.getBlueprintDocBySlug(project.id, 'map', 'map');
        const addition = `\n### ${task.title}${task.prNumber ? ` (PR #${task.prNumber})` : ''}\n${task.diffmap.summary}\n${task.diffmap.nodes.map((n) => `- **${n.title}** (${n.kind}): ${n.summary}`).join('\n')}\n`;
        const nextContent = `${existingMap?.content ?? '# Codebase Architecture Map\n'}\n${addition}`.trim();
        const updatedMap = this.store.upsertBlueprintDoc({
          projectId: project.id,
          kind: 'map',
          slug: 'map',
          title: 'Codebase Architecture Map',
          content: nextContent,
          summary: `Updated after merging ${task.title}`,
          authorId: 'system',
          approve: true,
        });
        this.syncDocToRepo(project, updatedMap);
      }

      const updated = this.store.updateTask(task.id, {
        status: 'merged',
        worktreePath: null,
        blockedReason: null,
      })!;
      this.supersedeOpenTaskItems(project.id, task.id, 'Task merged', opts.resolvingInboxId);

      this.store.recordObs({
        projectId: project.id,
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
        meta: { taskId: task.id, prNumber: task.prNumber, headSha: task.headSha, mergeMode, override: opts.override === true },
      });

      this.hooks.onTaskUpdated?.(project.id, task.id);
      return updated;
    } finally {
      this.mergingTasks.delete(taskId);
    }
  }

  private async mergeOnGitHub(project: Project, task: Task): Promise<void> {
    assert(
      task.prNumber !== null,
      'PR_MISSING',
      `Project is GitHub-backed (${project.githubRepo ?? 'origin'}) but no PR was opened for "${task.title}". Fix gh auth/push and run the task again.`,
    );
    assert(task.headSha, 'TASK_HEAD_UNKNOWN', `Task "${task.title}" has no reviewed commit recorded; run it again before merging`);
    const ghAuth = await this.github.isAuthenticated();
    assert(ghAuth.available, 'GH_NOT_AUTHENTICATED', `GitHub CLI is not authenticated; cannot merge PR #${task.prNumber}: ${ghAuth.reason ?? ''}`.trim());
    const cwd = task.worktreePath && fs.existsSync(task.worktreePath) ? task.worktreePath : project.repoPath;
    const head = await this.github.getPullRequestHead(cwd, task.prNumber);
    assert(head.ok && head.headSha, 'PR_VIEW_FAILED', `Cannot read PR #${task.prNumber}: ${head.error ?? 'unknown error'}`);
    assert(
      head.headSha.toLowerCase() === task.headSha.toLowerCase(),
      'PR_HEAD_MISMATCH',
      `PR #${task.prNumber} head is ${head.headSha.slice(0, 7)} but the verified & reviewed commit is ${task.headSha.slice(0, 7)}. Run the task again so new commits are verified and reviewed.`,
    );
    const res = await this.github.mergePullRequest(cwd, task.prNumber, 'squash', { matchHeadCommit: task.headSha });
    assert(res.ok, 'PR_MERGE_FAILED', `Failed to merge PR #${task.prNumber}: ${res.error}`);
  }

  /** Write a Blueprint doc to `<repo>/<blueprintDir>`. Invariant violations surface; a missing repo dir is tolerated. */
  private syncDocToRepo(project: Project, doc: Parameters<typeof writeBlueprintToRepo>[2]): void {
    try {
      writeBlueprintToRepo(project.repoPath, project.settings.blueprintDir, doc);
    } catch (err) {
      if (err instanceof InvariantError) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // repo path not created (demo mode)
      throw err;
    }
  }

  /** Append an accepted memory proposal to `.assembly-line/memory.md`, enforcing the size cap first. */
  private applyMemoryProposal(project: Project, payload: Extract<InboxPayload, { type: 'memory_proposal' }>, resolvedBy: string): void {
    const approved = this.store.getApprovedBlueprintDocBySlug(project.id, 'memory', 'memory');
    const current = approved?.content ?? DEFAULT_MEMORY_DOC;
    const line = `- ${payload.convention.trim().replace(/\s+/g, ' ')}`;
    if (current.split('\n').some((l) => l.trim() === line)) return; // already recorded
    const next = `${current.trimEnd()}\n${line}\n`;
    assertMemoryWithinCap(next);
    const doc = this.store.upsertBlueprintDoc({
      projectId: project.id,
      kind: 'memory',
      slug: 'memory',
      title: approved?.title ?? 'Project Memory & Conventions',
      content: next,
      summary: `Accepted memory proposal: ${payload.convention.slice(0, 80)}`,
      authorId: resolvedBy,
      approve: true,
    });
    this.syncDocToRepo(project, doc);
  }

  private buildFeedback(task: Task, action: 'retry' | 'rework', item: InboxItem, note: string | null): string {
    const lines: string[] = [];
    if (action === 'retry') {
      const failed = task.verifications.filter((v) => !v.passed);
      lines.push('The previous attempt failed verification:');
      for (const v of failed) {
        lines.push(`- \`${v.command}\`: ${v.summary}${v.vaultHandle ? ` (full log: context_query(handle="${v.vaultHandle}"))` : ''}`);
      }
    } else if (item.kind === 'signoff') {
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
    return lines.join('\n');
  }

  /**
   * Resolve a Sacred Inbox item and execute its state transition. Explicit rules:
   *  - only `open` items resolve; the chosen option must be one of the item's own options;
   *  - dismissing never triggers an action;
   *  - merges only from server-created `signoff` (`merge`) or `blocker` (`override_merge`) items;
   *  - `retry` / `rework` / `request_changes` re-run the worker with the findings as feedback;
   *  - `add_memory` on a memory proposal appends its stored convention to memory.md.
   * Fallible actions (merge, memory apply) run BEFORE the item is resolved, so a failure leaves it open.
   */
  async resolveInbox(
    inboxId: string,
    input: { chosenOption?: string | null; note?: string | null; dismiss?: boolean; resolvedBy?: string },
  ): Promise<InboxItem> {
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

    let rerun: { taskId: string; feedback: string } | null = null;
    let resolved: InboxItem;
    this.resolvingInbox.add(inboxId);
    try {
      if (action === 'merge' || action === 'override_merge') {
        await this.mergeTask(item.entityId, { override: action === 'override_merge', resolvingInboxId: item.id });
      } else if (action === 'add_memory') {
        assert(item.payload?.type === 'memory_proposal', 'INBOX_BAD_PAYLOAD', 'Memory proposal payload missing');
        this.applyMemoryProposal(project, item.payload, resolvedBy);
      } else if (action === 'retry' || action === 'rework') {
        const task = this.store.getTask(item.entityId);
        assert(task, 'TASK_NOT_FOUND', `Task ${item.entityId} not found`);
        const expected: TaskStatus = item.kind === 'signoff' ? 'pr_open' : 'blocked';
        assert(
          task.status === expected && !this.runningTasks.has(task.id),
          'INBOX_TASK_STATE',
          `Task "${task.title}" is ${task.status}; this ${chosen} expects it to be ${expected}`,
        );
        rerun = { taskId: task.id, feedback: this.buildFeedback(task, action, item, note) };
      }

      resolved = this.store.resolveInboxItem(inboxId, {
        status: dismiss ? 'dismissed' : 'resolved',
        chosenOption: chosen,
        note,
        resolvedBy,
      })!;

      // Record decisions permanently into .assembly-line/decisions.md
      if (item.kind === 'decision' && !dismiss) {
        const existing = this.store.getBlueprintDocBySlug(project.id, 'decisions', 'decisions');
        const choiceLabel = item.options.find((o) => o.id === chosen)?.label ?? 'No option (note only)';
        const entry = `\n## ${item.title} (${new Date().toISOString().slice(0, 10)})\n- **Choice:** ${choiceLabel}\n${note ? `- **Note:** ${note}\n` : ''}- **Context:** ${item.entityType}:${item.entityId}\n`;
        const doc = this.store.upsertBlueprintDoc({
          projectId: project.id,
          kind: 'decisions',
          slug: 'decisions',
          title: 'Decision Log',
          content: `${existing?.content ?? '# Decision Log\n'}${entry}`.trim(),
          summary: `Decision: ${item.title}`,
          authorId: resolvedBy,
          approve: true,
        });
        this.syncDocToRepo(project, doc);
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

    if (rerun) {
      // Clean transition: the task goes back to `ready` (findings carried as feedback) and re-runs.
      this.store.updateTask(rerun.taskId, { status: 'ready', blockedReason: null });
      this.hooks.onTaskUpdated?.(project.id, rerun.taskId);
      try {
        await this.runTask(rerun.taskId, { feedback: rerun.feedback });
      } catch {
        // runTask already moved the task to `blocked` with the reason and logged it; the item stays resolved.
      }
    }
    return resolved;
  }
}
