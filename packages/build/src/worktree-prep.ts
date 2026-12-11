/**
 * The first phase of a build run: the isolated git worktree the worker builds in. Made (or reused from the task's
 * previous attempt), brought up to date while it has no work yet, and set up once with the project's setup command.
 * Nothing here moves the task's status: a failed setup is returned as such, and the orchestrator blocks the task.
 */
import fs from 'node:fs';
import path from 'node:path';
import { assert, clipText, type Project, type Task } from '#shared';
import {
  assertOnBranch,
  attachTaskWorktree,
  createTaskWorktree,
  execBin,
  getMergeBase,
  isWithin,
  requireBaseBranch,
  resolveTaskWorktreePath,
  revParse,
} from '#git';
import type { RunDeps } from './run-context.ts';
import type { RunLog } from './run-log.ts';
import { parseSetupCommand } from './setup-command.ts';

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

interface Worktree {
  worktreePath: string;
  baseSha: string;
  headSha: string;
}

/**
 * Reuse the task's existing worktree on retry/rework so the worker builds on its previous commits
 * (and pushes fast-forward to an already-open PR). Null when there is nothing to reuse; a worktree or branch that
 * cannot be reused as it is stops the run, because replacing it could lose commits.
 */
async function reusableWorktree(repoPath: string, task: Task, defaultBranch: string): Promise<Worktree | null> {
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
async function runWorktreeSetup(deps: RunDeps, project: Project, task: Task, argv: string[], cwd: string, runLog: RunLog, signal: AbortSignal): Promise<string | null> {
  const command = project.settings.setupCommand.trim();
  if (signal.aborted) return null;
  runLog.log(`Running worktree setup: ${command}`);
  const [bin, ...args] = argv;
  const res = await execBin(bin!, args, { cwd, timeoutMs: WORKTREE_SETUP_TIMEOUT_MS, allowGitCredentials: false, signal });
  if (signal.aborted) return null;
  const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
  const captured = deps.context.vault.captureIfLarge({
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
async function refreshUnstartedWorktree(repoPath: string, wt: Worktree, defaultBranch: string, runLog: RunLog): Promise<string | null> {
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

/** Where the worker builds, and what the run's diff is measured against. */
export type PreparedWorktree =
  | {
      ok: true;
      task: Task;
      /** The worktree; the project's repo itself when it is not a git repository. */
      workCwd: string;
      branch: string | null;
      worktreePath: string | null;
      /** What the run's diff is measured against, and the worktree's head before the worker. Empty without a worktree. */
      baseSha: string;
      startSha: string;
    }
  | {
      /** The setup command could not be run or failed: the worker must not start. */
      ok: false;
      task: Task;
      reason: string;
      worktreePath: string | null;
    };

/**
 * Prepares the task's worktree for a run, with `checkpoint` after every wait. The task row records its branch and
 * worktree path as soon as they exist, also when the run is cancelled meanwhile or its setup fails below: the next run
 * reuses this worktree, and until then it can be inspected, opened and cleaned up with its task.
 */
export async function prepareWorktree(
  deps: RunDeps,
  args: { project: Project; task: Task; isGitRepo: boolean; runLog: RunLog; signal: AbortSignal; checkpoint: () => void },
): Promise<PreparedWorktree> {
  const { project, runLog, signal, checkpoint, isGitRepo } = args;
  let task = args.task;
  const log = runLog.log.bind(runLog);
  let workCwd = project.repoPath;
  let branch = task.branch;
  let worktreePath = task.worktreePath;
  let baseSha = '';
  let startSha = '';

  if (!isGitRepo) {
    task = deps.store.updateTask(task.id, { branch, worktreePath })!;
    checkpoint();
    return { ok: true, task, workCwd, branch, worktreePath, baseSha, startSha };
  }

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
    return { ok: false, task, reason: `Worktree setup failed: ${(err as Error).message}`, worktreePath: task.worktreePath };
  }

  const reused = await reusableWorktree(project.repoPath, task, defaultBranch);
  let wt: Worktree;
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

  task = deps.store.updateTask(task.id, { branch, worktreePath })!;
  checkpoint();

  // Each worktree is set up once: its marker (in its private git dir) is written only once its setup passed.
  const marker = await setupMarkerPath(wt.worktreePath);
  checkpoint();
  if (!fs.existsSync(marker)) {
    if (setupArgv !== null) {
      const moved = await refreshUnstartedWorktree(project.repoPath, wt, defaultBranch, runLog);
      checkpoint();
      if (moved !== null) {
        baseSha = moved;
        startSha = moved;
      }
      const setupFailure = await runWorktreeSetup(deps, project, task, setupArgv, wt.worktreePath, runLog, signal);
      checkpoint();
      if (setupFailure !== null) return { ok: false, task, reason: setupFailure, worktreePath: wt.worktreePath };
    }
    // With no setup command it needs none: one added to the project later is not run in it in the middle of its task.
    fs.writeFileSync(marker, `${new Date().toISOString()} ${setupArgv === null ? '(no setup command)' : project.settings.setupCommand.trim()}\n`);
  }
  return { ok: true, task, workCwd, branch, worktreePath, baseSha, startSha };
}
