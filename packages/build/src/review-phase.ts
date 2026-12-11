/**
 * What a run does with the worker's commit before it can be signed off: the verification oracle, the visual diffmap
 * and the cross-family review. Each returns its result; the orchestrator moves the task's status around them.
 */
import {
  DiffmapSchema,
  ReviewVerdictSchema,
  type CommitDiff,
  type Diffmap,
  type Project,
  type ProviderKind,
  type ReviewVerdict,
  type Task,
  type VerificationResult,
} from '#shared';
import { newId } from '#store';
import { dropMalformedTourFields, normalizeDiffmap } from './diffmap-normalize.ts';
import { DIFFMAP_SYSTEM_PROMPT, reviewerSystemPrompt } from './prompts.ts';
import { resolveRole, type RunDeps } from './run-context.ts';
import type { RunLog } from './run-log.ts';
import { runVerificationSuite, verifyHttpEndpoint } from './verifier.ts';

export function extractJsonObject(raw: string): unknown {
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

/**
 * The Verification Runner (commands vaulted in ContextVault): the project's check commands in the worktree, then its
 * verify URL. Every result is in the run log; `checkpoint` follows every wait.
 */
export async function runVerification(
  deps: RunDeps,
  args: { project: Project; sessionId: string; cwd: string; repoExists: boolean; runLog: RunLog; signal: AbortSignal; checkpoint: () => void },
): Promise<VerificationResult[]> {
  const { project, sessionId, cwd, repoExists, runLog, signal, checkpoint } = args;
  const verifications: VerificationResult[] = project.settings.checkCommands.length > 0 && repoExists
    ? await runVerificationSuite({
        projectId: project.id,
        sessionId,
        cwd,
        commands: project.settings.checkCommands,
        context: deps.context,
        signal,
      })
    : [];
  checkpoint();

  if (project.settings.verifyUrl) {
    verifications.push(
      ...(await verifyHttpEndpoint({
        projectId: project.id,
        sessionId,
        url: project.settings.verifyUrl,
        context: deps.context,
        browserCheck: project.settings.playwrightEnabled ? deps.browserCheck : undefined,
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
  return verifications;
}

/** Pick a reviewer from a DIFFERENT model family than the worker whenever configured. */
export function pickCrossFamilyReviewer(deps: RunDeps, projectId: string, workerProvider: ProviderKind, workerModel?: string): { provider: ProviderKind; model: string } {
  const workerFamily = deps.runtime.familyOf(workerProvider, workerModel);
  const configuredReviewer = resolveRole(deps, projectId, 'reviewer');
  if (deps.runtime.familyOf(configuredReviewer.provider, configuredReviewer.model) !== workerFamily) {
    return configuredReviewer;
  }
  const project = deps.store.getProject(projectId);
  const roles = project?.settings.roles ?? {};
  for (const key of ['architect', 'pm', 'orchestrator']) {
    const cfg = roles[key];
    if (cfg && deps.runtime.familyOf(cfg.provider, cfg.model) !== workerFamily) return cfg;
  }
  return configuredReviewer;
}

export async function generateDiffmap(
  deps: RunDeps,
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
  const cfg = resolveRole(deps, projectId, 'orchestrator');
  const diffSnippet = unifiedDiff.slice(0, 12_000) || '(diff empty or demo run)';

  const res = await deps.runtime.runTurn({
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
    apiKeys: deps.getApiKeys(),
    signal,
  });

  const parsed = DiffmapSchema.parse({
    ...(dropMalformedTourFields(extractJsonObject(res.text)) as Record<string, unknown>),
    generatedAt: new Date().toISOString(),
  });
  // Excerpts are checked against the diff the walkthrough is of: a line range the diff does not show is dropped.
  return normalizeDiffmap(parsed, diff, headSha);
}

export async function runCrossModelReview(
  deps: RunDeps,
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
  const res = await deps.runtime.runTurn({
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
    apiKeys: deps.getApiKeys(),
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
  const workerFamily = deps.runtime.familyOf(workerProvider, workerModel);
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

  deps.store.recordObs({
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
