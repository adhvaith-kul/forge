import fs from 'node:fs';
import path from 'node:path';
import { assert, assertNonEmpty } from '#shared';
import { execBin, type ExecResult } from './exec.ts';
import { assertRealPathInside, assertSafeRelativeDir, isWithin } from './paths.ts';
import { worktreeIdentity } from './worktree-identity.ts';

/** Trusted git invocations (worktree, commit, push) keep git credentials; untrusted commands never do. */
function git(args: string[], opts: { cwd: string; timeoutMs?: number }) {
  return execBin('git', args, { ...opts, allowGitCredentials: true });
}

export const WORKTREES_DIRNAME = '.assembly-line-worktrees';

/**
 * Real, symlink-free location of `<repo>/.assembly-line-worktrees`, proven strictly inside
 * `fs.realpathSync(repoPath)`. Optionally creates it.
 */
export function resolveWorktreesRoot(repoPath: string, opts: { create: boolean }): { realRepo: string; root: string } {
  const realRepo = fs.realpathSync(repoPath);
  const candidate = path.join(realRepo, WORKTREES_DIRNAME);
  if (fs.existsSync(candidate)) {
    assert(!fs.lstatSync(candidate).isSymbolicLink(), 'WORKTREE_SAFETY', `${candidate} must be a real directory, not a symlink`);
  } else if (opts.create) {
    fs.mkdirSync(candidate);
  }
  const root = assertRealPathInside(realRepo, candidate, 'WORKTREE_SAFETY');
  return { realRepo, root };
}

/**
 * Resolve a stored task worktree path to its real location and prove it lies strictly inside
 * `<realRepo>/.assembly-line-worktrees`. Throws `WORKTREE_SAFETY` otherwise.
 */
export function resolveTaskWorktreePath(repoPath: string, worktreePath: string): string {
  const { root } = resolveWorktreesRoot(repoPath, { create: false });
  const resolved = assertRealPathInside(root, worktreePath, 'WORKTREE_SAFETY');
  assert(isWithin(root, resolved), 'WORKTREE_SAFETY', `Refusing worktree outside ${root}: ${worktreePath}`);
  return resolved;
}

/**
 * The task's worktree when it is on disk, proved like {@link resolveTaskWorktreePath}; null when the task has
 * none or it is gone. A path that fails the proof throws.
 */
export function existingTaskWorktree(repoPath: string, worktreePath: string | null): string | null {
  if (worktreePath === null || !fs.existsSync(repoPath)) return null;
  const resolved = resolveTaskWorktreePath(repoPath, worktreePath);
  return fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory() ? resolved : null;
}

/** Keep task worktrees out of the founder's `git status` (they live inside the primary checkout). */
async function excludeWorktreesDir(realRepo: string): Promise<void> {
  const res = await git(['rev-parse', '--git-path', 'info/exclude'], { cwd: realRepo });
  if (res.code !== 0) return;
  const excludePath = path.resolve(realRepo, res.stdout.trim());
  const line = `/${WORKTREES_DIRNAME}/`;
  const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  if (current.split('\n').includes(line)) return;
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  fs.appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
}

export interface RepoInspection {
  exists: boolean;
  isGitRepo: boolean;
  /** Null when HEAD is detached. */
  currentBranch: string | null;
  /** The local branches, by name. */
  branches: string[];
  /** The branch tasks start from and merge into, where the repo says which: the remote's default, or the only one. */
  defaultBranch: string | null;
  remoteUrl: string | null;
  githubRepo: string | null;
  dirty: boolean;
}

export function parseGitHubSlug(remoteUrl: string | null): string | null {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  const ssh = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (ssh?.[1]) return ssh[1];
  const https = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (https?.[1]) return https[1];
  return null;
}

const NO_REPO = { isGitRepo: false, currentBranch: null, branches: [], defaultBranch: null, remoteUrl: null, githubRepo: null, dirty: false };

/** The name of a full ref below `prefix`; null for another one. */
const nameBelow = (prefix: string, ref: string): string | null => (ref.startsWith(prefix) ? ref.slice(prefix.length) : null);

export async function inspectRepo(repoPath: string): Promise<RepoInspection> {
  if (!fs.existsSync(repoPath)) {
    return { exists: false, ...NO_REPO };
  }
  const top = await execBin('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repoPath });
  if (top.code !== 0 || top.stdout.trim() !== 'true') {
    return { exists: true, ...NO_REPO };
  }
  const [headRes, refsRes, remoteRes, statusRes, symRes] = await Promise.all([
    execBin('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd: repoPath }),
    execBin('git', ['for-each-ref', '--format=%(refname)', 'refs/heads'], { cwd: repoPath }),
    execBin('git', ['remote', 'get-url', 'origin'], { cwd: repoPath }),
    execBin('git', ['status', '--porcelain'], { cwd: repoPath }),
    execBin('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: repoPath }),
  ]);
  const currentBranch = headRes.code === 0 ? nameBelow('refs/heads/', headRes.stdout.trim()) : null;
  const branches = refsRes.code === 0 ? refsRes.stdout.split('\n').flatMap((ref) => nameBelow('refs/heads/', ref.trim()) ?? []) : [];
  const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() : null;
  const originDefault = symRes.code === 0 ? nameBelow('refs/remotes/origin/', symRes.stdout.trim()) : null;
  const only = branches.length === 0 ? currentBranch : branches.length === 1 ? branches[0]! : null;
  const defaultBranch = originDefault !== null && branches.includes(originDefault) ? originDefault : only;
  return {
    exists: true,
    isGitRepo: true,
    currentBranch,
    branches,
    defaultBranch,
    remoteUrl,
    githubRepo: parseGitHubSlug(remoteUrl),
    dirty: statusRes.stdout.trim().length > 0,
  };
}

export async function initRepo(repoPath: string, defaultBranch = 'main'): Promise<void> {
  fs.mkdirSync(repoPath, { recursive: true });
  const init = await execBin('git', ['init', '-b', defaultBranch], { cwd: repoPath });
  assert(init.code === 0, 'GIT_INIT_FAILED', `git init failed: ${init.stderr}`);
}

/** The commit the project's base branch is at. Only a branch of exactly that name will do. */
export async function requireBaseBranch(repoPath: string, baseBranch: string): Promise<string> {
  const sha = await revParse(repoPath, `refs/heads/${baseBranch}`);
  assert(sha, 'BASE_BRANCH_MISSING', `The project's base branch "${baseBranch}" is not in ${repoPath}`);
  return sha;
}

export interface WorktreeInfo {
  branch: string;
  worktreePath: string;
  baseSha: string;
  /** The worktree's commit now: `baseSha`, or what an earlier attempt left on the branch. */
  headSha: string;
}

export async function createTaskWorktree(
  repoPath: string,
  taskId: string,
  baseBranch = 'main',
): Promise<WorktreeInfo> {
  assertNonEmpty(taskId, 'WORKTREE_TASK_ID', 'taskId');
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '-');
  const branch = `al/${safeId}`;
  const { realRepo, root: worktreesRoot } = resolveWorktreesRoot(repoPath, { create: true });
  await excludeWorktreesDir(realRepo);
  const worktreePath = path.join(worktreesRoot, safeId);
  assert(isWithin(worktreesRoot, worktreePath), 'WORKTREE_SAFETY', `Worktree path escapes ${worktreesRoot}: ${worktreePath}`);

  const baseSha = await requireBaseBranch(realRepo, baseBranch);

  // Left over from an earlier attempt: continued when it is this task's worktree on its branch, never replaced.
  const there = fs.lstatSync(worktreePath, { throwIfNoEntry: false }) !== undefined;
  if (there || (await revParse(realRepo, `refs/heads/${branch}`))) {
    if (there) await assertTaskWorktree(realRepo, worktreePath);
    else await attachTaskWorktree(realRepo, taskId, branch);
    await assertOnBranch(worktreePath, branch);
    const [mergeBase, headSha] = await Promise.all([getMergeBase(worktreePath, baseSha), revParse(worktreePath, 'HEAD')]);
    assert(mergeBase && headSha, 'WORKTREE_NO_BASE', `${branch} has no commit in common with its base; fix the branch, then run again`);
    return { branch, worktreePath, baseSha: mergeBase, headSha };
  }

  // From exactly the commit that is returned as the base, wherever the base branch has moved meanwhile.
  const add = await git(['worktree', 'add', '-b', branch, worktreePath, baseSha], { cwd: realRepo });
  assert(add.code === 0, 'GIT_WORKTREE_ADD', `git worktree add failed: ${add.stderr}`);
  return { branch, worktreePath, baseSha, headSha: baseSha };
}

/** The directory is a registered worktree of this repo itself (not, say, a plain folder inside the main checkout). */
async function assertTaskWorktree(realRepo: string, worktreePath: string): Promise<void> {
  assert(fs.lstatSync(worktreePath).isDirectory(), 'WORKTREE_IN_THE_WAY', `${worktreePath} is not this task's worktree; move it, then run again`);
  const top = await git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { cwd: worktreePath });
  const own = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: realRepo });
  const [root, common] = top.stdout.trim().split('\n');
  assert(
    top.code === 0 && own.code === 0 && root === fs.realpathSync(worktreePath) && common === own.stdout.trim(),
    'WORKTREE_IN_THE_WAY',
    `${worktreePath} is not this task's worktree; move it, then run again`,
  );
}

/** A branch is checked out, by name: at the same commit but detached, new commits would not be on the branch. */
export async function assertOnBranch(worktreePath: string, branch: string): Promise<void> {
  const ref = await git(['symbolic-ref', '-q', 'HEAD'], { cwd: worktreePath });
  assert(
    ref.code === 0 && ref.stdout.trim() === `refs/heads/${branch}`,
    'WORKTREE_OFF_BRANCH',
    `The worktree is not on ${branch} (${worktreePath}); check that branch out there, then run again`,
  );
}

/** Checks a task's existing branch out again, when its worktree directory is gone. */
export async function attachTaskWorktree(repoPath: string, taskId: string, branch: string): Promise<string> {
  assertNonEmpty(taskId, 'WORKTREE_TASK_ID', 'taskId');
  assert(branch.startsWith('al/'), 'WORKTREE_BRANCH', `${branch} is not a task branch`);
  const { realRepo, root } = resolveWorktreesRoot(repoPath, { create: true });
  await excludeWorktreesDir(realRepo);
  const worktreePath = path.join(root, taskId.replace(/[^a-zA-Z0-9_-]/g, '-'));
  assert(isWithin(root, worktreePath), 'WORKTREE_SAFETY', `Worktree path escapes ${root}: ${worktreePath}`);
  assert(!fs.lstatSync(worktreePath, { throwIfNoEntry: false }), 'WORKTREE_IN_THE_WAY', `${worktreePath} is in the way; move it, then run again`);
  // Clears the registration of the folder that is gone, where it is this task's own (another worktree may just not be there now).
  const identity = await worktreeIdentity({ repoPath: realRepo, worktreePath, branch });
  if (identity.state === 'missing' && identity.registered) await git(['worktree', 'remove', worktreePath], { cwd: realRepo });
  const add = await git(['worktree', 'add', worktreePath, branch], { cwd: realRepo });
  assert(add.code === 0, 'GIT_WORKTREE_ADD', `git worktree add failed: ${add.stderr}`);
  return worktreePath;
}

/** `git merge-base <ref> <head>` (the base a task's diff is measured against); null when there is none. */
export async function getMergeBase(cwd: string, ref: string, head = 'HEAD'): Promise<string | null> {
  assert(!ref.startsWith('-') && !head.startsWith('-'), 'GIT_DIFF_REF', 'Refs may not start with "-"');
  const res = await git(['merge-base', ref, head], { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}

export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const res = await git(['rev-parse', '--verify', `${ref}^{commit}`], { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}

/** What of `sha`'s history is not in `branch`, as output: an exit code cannot tell "no" from "could not be run". */
const notInBranch = (branch: string, sha: string): string[] => ['rev-list', '--max-count=1', sha, '--not', `refs/heads/${branch}`, '--'];

/** Whether `branch` has `sha` in its history; null when that cannot be told. */
export async function branchContains(repoPath: string, branch: string, sha: string): Promise<boolean | null> {
  const res = await git(notInBranch(branch, sha), { cwd: repoPath });
  return res.code === 0 ? res.stdout.trim() === '' : null;
}

/** The branch that is checked out ("HEAD" when none is), where its last commit is a merge of `sha`; null where it is not. */
export async function mergedAtHead(repoPath: string, sha: string): Promise<string | null> {
  if ((await revParse(repoPath, 'HEAD^2')) !== sha) return null;
  const head = await git(['symbolic-ref', '--quiet', 'HEAD'], { cwd: repoPath });
  return nameBelow('refs/heads/', head.stdout.trim()) ?? 'HEAD';
}

export interface LocalMerge {
  repoPath: string;
  baseBranch: string;
  /** The task's branch, which has to be exactly at `expectedHead`; null when it has none. */
  branch: string | null;
  expectedHead: string;
  /**
   * The repo directory Assembly Line writes its Blueprint to. Its own changes there do not stand in the way of a
   * merge; git still refuses one that would overwrite them.
   */
  blueprintDir: string;
}

/** Why a local merge cannot be made now; null when it can. */
export async function localMergeProblem({ repoPath, baseBranch, branch, expectedHead, blueprintDir }: LocalMerge): Promise<string | null> {
  const realRepo = fs.realpathSync(repoPath);
  const current = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: realRepo });
  if (current.stdout.trim() === 'HEAD') return 'Primary checkout is on no branch; check out the one to merge into.';
  if (current.code !== 0 || current.stdout.trim() !== baseBranch) {
    return `Primary checkout must be on "${baseBranch}" to merge (currently "${current.stdout.trim()}").`;
  }
  if (await revParse(realRepo, 'MERGE_HEAD')) return 'A merge is in progress in the primary checkout; finish or abort it first.';
  assertSafeRelativeDir(blueprintDir, 'BLUEPRINT_PATH_ESCAPE', 'blueprintDir');
  const dirty = await git(['status', '--porcelain', '--untracked-files=no', '--', ':/', `:(top,exclude,literal)${blueprintDir}`], { cwd: realRepo });
  if (dirty.code !== 0 || dirty.stdout.trim()) {
    return 'Primary checkout has uncommitted changes to tracked files; commit or stash them first.';
  }
  const head = await revParse(realRepo, branch === null ? expectedHead : `refs/heads/${branch}`);
  if (head !== expectedHead) {
    return `${branch === null ? 'The repo' : `Branch ${branch}`} is at ${head ?? 'nothing'}, not the reviewed commit ${expectedHead}.`;
  }
  return null;
}

export interface GitCommand {
  bin: 'git' | 'gh';
  args: string[];
  cwd: string;
}

/** A command, and what it prints where what it asks is so. */
export interface GitCheck {
  command: GitCommand;
  equals: string;
}

/**
 * The command that merges a reviewed commit into the base branch, when {@link localMergeProblem} has nothing against
 * it, and what has to be so right before it: the base branch is checked out, and has the commit it was reviewed
 * against. When it fails, `abort` takes back what it began: `check` then prints `expectedHead`, as no merge was in
 * progress.
 */
export function localMergeCommands(input: LocalMerge & { message: string; baseSha: string | null }): { onBase: GitCheck; hasBase: GitCheck | null; merge: GitCommand; check: GitCommand; abort: GitCommand } {
  const cwd = fs.realpathSync(input.repoPath);
  const of = (...args: string[]): GitCommand => ({ bin: 'git', args, cwd });
  return {
    onBase: { command: of('symbolic-ref', 'HEAD'), equals: `refs/heads/${input.baseBranch}` },
    hasBase: input.baseSha === null ? null : { command: of(...notInBranch(input.baseBranch, input.baseSha)), equals: '' },
    merge: of('merge', '--no-ff', '-m', input.message, input.expectedHead),
    check: of('rev-parse', '--verify', 'MERGE_HEAD^{commit}'),
    abort: of('merge', '--abort'),
  };
}

/** Deletes a branch on the remote, only while it is exactly at `sha`: what was pushed to it since stays. */
export async function deleteRemoteBranch(repoPath: string, branch: string, sha: string): Promise<'deleted' | 'gone' | 'kept'> {
  const ref = `refs/heads/${branch}`;
  if ((await git(['remote', 'get-url', 'origin'], { cwd: repoPath })).code !== 0) return 'gone';
  const there = await git(['ls-remote', 'origin', ref], { cwd: repoPath });
  assert(there.code === 0, 'REMOTE_UNAVAILABLE', `The remote could not be read: ${failureOf(there)}`);
  const at = there.stdout.split('\t')[0]?.trim() ?? '';
  if (at === '') return 'gone';
  if (at !== sha) return 'kept';
  const res = await git(['push', `--force-with-lease=${ref}:${sha}`, 'origin', `:${ref}`], { cwd: repoPath, timeoutMs: 120_000 });
  assert(res.code === 0, 'REMOTE_BRANCH_DELETE', `${branch} could not be deleted on the remote: ${failureOf(res)}`);
  return 'deleted';
}

const failureOf = (res: ExecResult): string => res.stderr.trim() || res.stdout.trim() || 'it could not be run, or not to its end';

/**
 * Commits everything in the worktree, if there is anything to commit. `sha` is its head right after that; whatever
 * git cannot do is an error, never "nothing changed". With `branch`, only while that branch is checked out, before
 * and after.
 */
export async function commitWorktreeChanges(worktreePath: string, message: string, branch?: string): Promise<{ committed: boolean; sha: string }> {
  if (branch !== undefined) await assertOnBranch(worktreePath, branch);
  const add = await git(['add', '-A'], { cwd: worktreePath });
  assert(add.code === 0, 'GIT_COMMIT_FAILED', `git add failed: ${failureOf(add)}`);
  const quiet = ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'];
  const staged = await git(quiet, { cwd: worktreePath }); // 1 = there are changes
  assert(staged.code === 0 || staged.code === 1, 'GIT_COMMIT_FAILED', `git diff --cached failed: ${failureOf(staged)}`);
  const committed = staged.code === 1;
  if (committed) {
    const commit = await git(['commit', '-m', message], { cwd: worktreePath });
    assert(commit.code === 0, 'GIT_COMMIT_FAILED', `git commit failed: ${failureOf(commit)}`);
  }
  const head = await git(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: worktreePath });
  assert(head.code === 0, 'GIT_COMMIT_FAILED', `git rev-parse failed: ${failureOf(head)}`);
  if (branch !== undefined) await assertOnBranch(worktreePath, branch);
  return { committed, sha: head.stdout.trim() };
}

/** Pushes exactly `sha` to the remote branch: commits made after it was verified and reviewed stay local. */
export async function pushBranch(worktreePath: string, branch: string, sha: string): Promise<{ ok: boolean; error?: string }> {
  assert(/^[0-9a-f]{40,64}$/.test(sha), 'GIT_PUSH_SHA', `Not a full commit id: ${sha}`);
  // `^{commit}`: a plain id would be taken for a branch of that name, if there is one.
  const res = await git(['push', 'origin', `${sha}^{commit}:refs/heads/${branch}`], { cwd: worktreePath, timeoutMs: 120_000 });
  return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() || res.stdout.trim() };
}

/** Pure overlap detector: gives the Orchestrator exact visibility into colliding files across parallel tasks. */
export function detectFileOverlaps(
  tasks: Array<{ id: string; title: string; changedFiles: string[] }>,
): Array<{ file: string; taskIds: string[]; taskTitles: string[] }> {
  const byFile = new Map<string, Array<{ id: string; title: string }>>();
  for (const t of tasks) {
    for (const file of t.changedFiles) {
      const list = byFile.get(file) ?? [];
      list.push({ id: t.id, title: t.title });
      byFile.set(file, list);
    }
  }
  const overlaps: Array<{ file: string; taskIds: string[]; taskTitles: string[] }> = [];
  for (const [file, list] of byFile.entries()) {
    if (list.length > 1) {
      overlaps.push({
        file,
        taskIds: list.map((x) => x.id),
        taskTitles: list.map((x) => x.title),
      });
    }
  }
  return overlaps.sort((a, b) => a.file.localeCompare(b.file));
}
