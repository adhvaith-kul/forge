/**
 * The worker's model turn, and what the run records of it. The feedback the worker is owed is sent in this turn:
 * pending until the worker shows activity or completes the turn, and taken back when the turn fails without either.
 */
import type { RuntimeRegistry, RuntimeTurnResult } from '#runtime';
import type { Project, ProviderKind, Task } from '#shared';
import type { AgentSessionRow } from '#store';
import { resolveBrowserMcpServer } from './browser-mcp.ts';
import { NOT_STARTED, confirmFeedback, returnFeedback } from './feedback.ts';
import { WORKER_SYSTEM_PROMPT } from './prompts.ts';
import type { ActiveRun, RunDeps } from './run-context.ts';
import { emitEvent } from './run-context.ts';
import type { RunLog } from './run-log.ts';
import { createWorkspaceTools } from './workspace-tools.ts';
import { workerCoreTools, type WorkerBrief } from './worker-brief.ts';

/** What a turn's usage adds to its obs record: where its figures came from, and the agent's own context figures. */
function usageMeta(usage: RuntimeTurnResult['usage']): Record<string, unknown> {
  return {
    ...(usage.usageSource ? { usageSource: usage.usageSource } : {}),
    ...(usage.contextUsed !== undefined ? { contextUsed: usage.contextUsed } : {}),
    ...(usage.contextWindow !== undefined ? { contextWindow: usage.contextWindow } : {}),
    ...(usage.sessionCostUsd !== undefined ? { sessionCostUsd: usage.sessionCostUsd } : {}),
  };
}

/**
 * Runs the worker in `workCwd` with its brief. Ends the run's agent log in every case. Throws what the turn throws
 * (also on a stop, via `checkpoint`): the feedback it had not confirmed is returned first.
 */
export async function runWorkerTurn(
  deps: RunDeps,
  args: {
    project: Project;
    task: Task;
    active: ActiveRun;
    runLog: RunLog;
    session: AgentSessionRow;
    workerCfg: { provider: ProviderKind; model: string };
    workerTier: ReturnType<RuntimeRegistry['tierOf']>;
    /** The Tier 2 CLI session to resume, when there is one. */
    resumeExternal: string | undefined;
    workBrief: WorkerBrief;
    workCwd: string;
    checkpoint: () => void;
  },
): Promise<RuntimeTurnResult> {
  const { project, task, active, runLog, session, workerCfg, workerTier, resumeExternal, workBrief, workCwd, checkpoint } = args;
  const { store, context, hooks } = deps;
  const { signal } = active.controller;
  const log = runLog.log.bind(runLog);
  const { owed, againFrom, comments, brief, prompt } = workBrief;

  log(`Running worker (${workerCfg.provider} · ${workerCfg.model})...`);
  // Tier 2 CLIs cannot receive in-process tools; hand them a per-turn MCP endpoint, revoked in `finally`.
  const mcp =
    deps.createMcpSession && workerTier === 'managed_cli'
      ? deps.createMcpSession({ projectId: project.id, taskId: task.id, actor: `agent:worker:${task.id}` })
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
    confirmFeedback(deps, task.id, active.run);
    awaitingActivity = false;
  };
  let workerRes: RuntimeTurnResult;
  try {
    const sentEvent = store.transaction(() => {
      if (!owed) return null;
      const before = store.comments.markSent(commentIds, active.run, againFrom);
      store.setOwedFeedback(task.id, { ...owed, run: active.run, pending: { run: owed.run, comments: before } });
      return store.taskEvents.append(task.id, active.run, {
        kind: 'feedback_sent',
        text: 'Feedback sent to the worker',
        data: { requestRun: owed.requestRun, inboxId: owed.inboxId, hasNote: owed.note !== null, commentIds },
      });
    });
    awaitingActivity = owed !== null;
    active.commentsTaken = true;
    if (sentEvent) emitEvent(deps, sentEvent);
    if (commentIds.length > 0) {
      log(`Sent ${commentIds.length} review comment(s) to the worker.`);
      hooks.onTaskUpdated?.(project.id, task.id);
    }
    workerRes = await deps.runtime.runTurn({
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
      apiKeys: deps.getApiKeys(),
      signal,
      tools: [
        ...workerCoreTools(deps, project.id, task),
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
      store.updateSession(session.id, { externalSessionId: null });
    }
    if (awaitingActivity) {
      awaitingActivity = false;
      active.commentsTaken = false;
      returnFeedback(deps, task.id, NOT_STARTED);
    }
    throw err;
  } finally {
    mcp?.close();
    runLog.endAgent();
  }
  store.setOwedFeedback(task.id, null);
  if (workerRes.externalSessionId) {
    store.updateSession(session.id, { externalSessionId: workerRes.externalSessionId });
  }
  // The CLI's own figures for its context, when it reported them, drive the fill meter and the next handoff.
  context.recordReportedUsage(session.id, workerRes.usage);

  context.recordItem({
    sessionId: session.id,
    category: 'conversation',
    label: 'Worker Completion Report',
    content: workerRes.text,
  });
  hooks.onContextUpdated?.(project.id, session.id);

  if (workerRes.modelNote) log(workerRes.modelNote, 'warn');
  store.recordObs({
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
  return workerRes;
}
