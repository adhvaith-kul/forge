// One git worktree per ticket attempt, outside the owner's checkout:
//   <dataDir>/worktrees/<projectId>/<ticketId>-<attempt>   on branch   al/<ticketId>-<attempt>
// Every attempt starts from a recorded base commit; failed attempts keep their branch for the record.
// All git calls go through git() (no shell, hooks off, sanitized env). Nothing here pushes or fetches.
//
// Merging (§8 O4) happens only in the app's own clone (<dataDir>/repos/<id>), never in the owner's checkout:
// the project's base branch there (refs/heads/<branch>) receives no-fast-forward merge commits made in a throwaway
// worktree, and the ref moves with a compare-and-swap. The owner brings merged work into their checkout themselves.
import fs from 'node:fs';
import path from 'node:path';
import { git, gitOk } from '../repos/git.ts';
import { validBranch } from '../repos/repos.ts';
import { FILE_DIFF_LIMIT, parseDiffFiles, type DiffFileEntry } from './ticketDiff.ts';
import { CONTEXT_DIR, isContextPath } from './documents.ts';

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * `gitDir` is the worktree's own metadata directory inside the clone (<clone>/.git/worktrees/<name>), recorded when the
 * worktree is created. The app always passes it explicitly (--git-dir/--work-tree) and never reads the worktree's
 * `.git` file, which the worker could otherwise point at a config of its choosing.
 */
export interface Worktree { path: string; branch: string; baseSha: string; gitDir?: string }

const IDENTITY = ['-c', 'user.name=Assembly Line', '-c', 'user.email=assembly-line@localhost', '-c', 'commit.gpgsign=false'];
const SHA = /^[0-9a-f]{7,64}$/;
const ZERO = '0'.repeat(40);

export class WorktreeError extends Error {}

export class Worktrees {
  readonly root: string;
  constructor(dataDir: string) { this.root = path.join(dataDir, 'worktrees'); }

  pathFor(projectId: string, ticketId: string, attempt: number) {
    check(projectId, ticketId, attempt);
    return path.join(this.root, projectId, `${ticketId}-${attempt}`);
  }
  branchFor(ticketId: string, attempt: number) { check('p', ticketId, attempt); return `al/${ticketId}-${attempt}`; }

  async create(o: { repoPath: string; projectId: string; ticketId: string; attempt: number; baseRef: string }): Promise<Worktree> {
    const wt = this.pathFor(o.projectId, o.ticketId, o.attempt);
    const branch = this.branchFor(o.ticketId, o.attempt);
    if (o.baseRef.startsWith('-')) throw new WorktreeError('Invalid base ref.');
    if (fs.existsSync(wt)) throw new WorktreeError(`Worktree already exists: ${wt}`);
    const baseSha = (await gitOk(['rev-parse', '--verify', '--end-of-options', `${o.baseRef}^{commit}`], { cwd: o.repoPath })).trim();
    const exists = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: o.repoPath });
    if (exists.code === 0) throw new WorktreeError(`Branch ${branch} already exists.`);
    fs.mkdirSync(path.dirname(wt), { recursive: true, mode: 0o700 });
    await gitOk(['worktree', 'add', '-b', branch, '--', wt, baseSha], { cwd: o.repoPath, timeoutMs: 120_000 });
    const gitDir = (await gitOk(['rev-parse', '--absolute-git-dir'], { cwd: wt })).trim();
    return { path: wt, branch, baseSha, gitDir };
  }

  /**
   * A worktree for a specialist's own work (the QA engineer's tests): <root>/<projectId>/<name> on branch al/<name>,
   * from `baseRef`. `name` is an explicit safe id (e.g. <ticketId>-qa-<n>).
   */
  async createNamed(o: { repoPath: string; projectId: string; name: string; baseRef: string }): Promise<Worktree> {
    if (!SAFE_ID.test(o.projectId) || !SAFE_ID.test(o.name)) throw new WorktreeError('Invalid worktree name.');
    if (o.baseRef.startsWith('-')) throw new WorktreeError('Invalid base ref.');
    const wt = path.join(this.root, o.projectId, o.name);
    const branch = `al/${o.name}`;
    if (fs.existsSync(wt)) throw new WorktreeError(`Worktree already exists: ${wt}`);
    const baseSha = (await gitOk(['rev-parse', '--verify', '--end-of-options', `${o.baseRef}^{commit}`], { cwd: o.repoPath })).trim();
    const exists = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: o.repoPath });
    if (exists.code === 0) throw new WorktreeError(`Branch ${branch} already exists.`);
    fs.mkdirSync(path.dirname(wt), { recursive: true, mode: 0o700 });
    await gitOk(['worktree', 'add', '-b', branch, '--', wt, baseSha], { cwd: o.repoPath, timeoutMs: 120_000 });
    const gitDir = (await gitOk(['rev-parse', '--absolute-git-dir'], { cwd: wt })).trim();
    return { path: wt, branch, baseSha, gitDir };
  }

  /** Of `paths`, those whose content in the worktree differs from `sha` (changed or deleted since that commit). */
  async differFrom(wt: { path: string; gitDir: string }, sha: string, paths: string[]): Promise<string[]> {
    if (!SHA.test(sha)) throw new WorktreeError('Invalid commit.');
    if (!paths.length) return [];
    const out = await this.wtGit(wt, ['diff', '--name-only', '-z', sha, '--', ...paths]);
    return out.split('\0').filter(Boolean).sort();
  }

  /** Restores `paths` in the worktree to their content at `sha` (the app undoing a forbidden change). */
  async restorePaths(wt: { path: string; gitDir: string }, sha: string, paths: string[]) {
    if (!SHA.test(sha)) throw new WorktreeError('Invalid commit.');
    if (!paths.length) return;
    await this.wtGit(wt, ['checkout', sha, '--', ...paths]);
  }

  /** Paths changed in the worktree (committed, staged, unstaged, untracked) since `base`, with its metadata dir passed explicitly. */
  async changedSince(wt: { path: string; gitDir: string }, base: string): Promise<string[]> {
    if (!SHA.test(base)) throw new WorktreeError('Invalid commit.');
    const diff = await this.wtGit(wt, ['diff', '--name-only', '-z', base, '--']);
    const untracked = await this.wtGit(wt, ['ls-files', '--others', '--exclude-standard', '-z']);
    return [...new Set([...diff.split('\0'), ...untracked.split('\0')].filter(p => p && !isContextPath(p)))].sort();
  }

  /** git in a worker's worktree, with its metadata dir passed explicitly. */
  private wtGit(wt: { path: string; gitDir: string }, args: string[], timeoutMs = 120_000) {
    if (!path.resolve(wt.path).startsWith(this.root + path.sep)) throw new WorktreeError('Not an Assembly Line worktree.');
    return gitOk([`--git-dir=${wt.gitDir}`, `--work-tree=${wt.path}`, ...args], { cwd: wt.path, timeoutMs });
  }

  /**
   * Commits everything in the worktree as one output (the app commits; workers cannot run git). Returns the commit SHA.
   * The app's context files (CONTEXT_DIR, documents.ts) are never part of an output: that path is reserved for the app.
   */
  async commitOutput(wt: { path: string; gitDir: string }, message: string): Promise<string> {
    await this.wtGit(wt, ['add', '-A', '--', '.', `:(exclude)${CONTEXT_DIR}`]);
    await this.wtGit(wt, [...IDENTITY, 'commit', '--allow-empty', '--no-verify', '-q', '-m', message]);
    return (await this.wtGit(wt, ['rev-parse', 'HEAD'])).trim();
  }

  /** A detached, throwaway checkout of one commit for a reviewer: the reviewer reads exactly what it judges. */
  async addReviewTree(repoPath: string, projectId: string, reviewId: string, sha: string): Promise<string> {
    if (!SAFE_ID.test(projectId) || !SAFE_ID.test(reviewId) || !/^[0-9a-f]{7,64}$/.test(sha)) throw new WorktreeError('Invalid review checkout.');
    const p = path.join(this.root, projectId, `review-${reviewId}`);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    await gitOk(['worktree', 'add', '--detach', '--', p, sha], { cwd: repoPath, timeoutMs: 120_000 });
    return p;
  }

  /** Paths changed between two commits (git diff --name-only). */
  async changedBetween(repoPath: string, base: string, sha: string): Promise<string[]> {
    if (base.startsWith('-') || sha.startsWith('-')) throw new WorktreeError('Invalid ref.');
    const out = await gitOk(['diff', '--name-only', '-z', base, sha, '--'], { cwd: repoPath });
    return out.split('\0').filter(Boolean).sort();
  }

  /**
   * Paths an output would change if merged into `base`: the three-dot diff from their merge base (`git diff --name-only
   * base...sha`). Empty = the output changes nothing, and it is never reviewed or offered for merge (ORCHESTRATOR.md §3.7d).
   */
  async changedFromMergeBase(repoPath: string, base: string, sha: string): Promise<string[]> {
    if (!SHA.test(base) || !SHA.test(sha)) throw new WorktreeError('Invalid commit.');
    const out = await gitOk(['diff', '--name-only', '-z', `${base}...${sha}`, '--'], { cwd: repoPath });
    return out.split('\0').filter(Boolean).sort();
  }

  /** The diff a reviewer gets: stat, then the patch, cut at `maxBytes` with an explicit marker. */
  async diffText(repoPath: string, base: string, sha: string, maxBytes = 200_000): Promise<{ text: string; truncated: boolean }> {
    if (base.startsWith('-') || sha.startsWith('-')) throw new WorktreeError('Invalid ref.');
    const stat = await gitOk(['diff', '--stat', base, sha, '--'], { cwd: repoPath });
    const r = await git(['diff', '--no-ext-diff', '--no-textconv', base, sha, '--'], { cwd: repoPath, maxStdout: maxBytes });
    if (r.code !== 0 && !r.truncated) throw new WorktreeError(`git diff failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
    return { text: `${stat.trim()}\n\n${r.stdout}${r.truncated ? `\n[diff truncated at ${maxBytes} bytes; read the files for the rest]` : ''}`, truncated: r.truncated };
  }

  /**
   * The owner's view of a change (ticketDiff.ts): the files `sha` changes against its merge base with `base`
   * (`git diff base...sha`, three-dot), one entry per file from git's fixed -z formats, and that merge base.
   */
  async diffFiles(repoPath: string, base: string, sha: string): Promise<{ mergeBase: string; files: DiffFileEntry[] }> {
    if (!SHA.test(base) || !SHA.test(sha)) throw new WorktreeError('Invalid commit.');
    const range = `${base}...${sha}`;
    const mergeBase = (await gitOk(['merge-base', base, sha], { cwd: repoPath })).trim();
    const numstat = await gitOk(['diff', '--no-ext-diff', '--no-renames', '--numstat', '-z', range, '--'], { cwd: repoPath });
    const names = await gitOk(['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', range, '--'], { cwd: repoPath });
    return { mergeBase, files: parseDiffFiles(numstat, names) };
  }

  /** One file's patch of `git diff base...sha`, cut at `maxBytes` (explicitly flagged as truncated). */
  async diffFile(repoPath: string, base: string, sha: string, file: string, maxBytes = FILE_DIFF_LIMIT): Promise<{ patch: string; truncated: boolean }> {
    if (!SHA.test(base) || !SHA.test(sha)) throw new WorktreeError('Invalid commit.');
    const r = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', `${base}...${sha}`, '--', file], { cwd: repoPath, maxStdout: maxBytes });
    if (r.code !== 0 && !r.truncated) throw new WorktreeError(`git diff failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
    return { patch: r.stdout, truncated: r.truncated };
  }

  /** The full SHA a revision names (e.g. `<merge>^1`, the base just before a merge). */
  async resolve(repoPath: string, rev: string): Promise<string> {
    if (rev.startsWith('-')) throw new WorktreeError('Invalid ref.');
    return (await gitOk(['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`], { cwd: repoPath })).trim();
  }

  /** Repo-relative paths changed in the worktree since its base (committed, staged, unstaged and untracked). */
  async changedPaths(worktreePath: string, baseSha: string): Promise<string[]> {
    const diff = await gitOk(['diff', '--name-only', '-z', baseSha, '--'], { cwd: worktreePath });
    const untracked = await gitOk(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: worktreePath });
    return [...new Set([...diff.split('\0'), ...untracked.split('\0')].filter(p => p && !isContextPath(p)))].sort();
  }

  /** Whether `branch` merges into `target` without conflicts (git merge-tree; nothing is written to any branch). */
  async appliesCleanly(repoPath: string, target: string, branch: string): Promise<boolean> {
    if (target.startsWith('-') || branch.startsWith('-')) throw new WorktreeError('Invalid ref.');
    const r = await git(['merge-tree', '--write-tree', '--quiet', target, branch], { cwd: repoPath, timeoutMs: 120_000 });
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new WorktreeError(`git merge-tree failed: ${r.stderr.trim().split('\n')[0] || `exit ${r.code}`}`);
  }

  /**
   * The paths that conflict when `branch` is merged into `target` (git merge-tree's conflicted-file list; nothing is
   * written to any branch or worktree). Empty = it merges cleanly.
   */
  async conflictsWith(repoPath: string, target: string, branch: string): Promise<string[]> {
    if (target.startsWith('-') || branch.startsWith('-')) throw new WorktreeError('Invalid ref.');
    const r = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', target, branch], { cwd: repoPath, timeoutMs: 120_000 });
    if (r.code === 0) return [];
    if (r.code !== 1) throw new WorktreeError(`git merge-tree failed: ${r.stderr.trim().split('\n')[0] || `exit ${r.code}`}`);
    // -z output: the tree id, then each conflicted path, NUL-terminated.
    const paths = r.stdout.split('\0').slice(1).filter(Boolean);
    if (!paths.length) throw new WorktreeError('git merge-tree reported a conflict without naming a file.');
    return [...new Set(paths)].sort();
  }

  // ------------------------------------------------------------------------------------------- merging (O4)

  /**
   * The tip of the project's base branch in the clone, where merges land. Created at the synced commit when missing,
   * and fast-forwarded to the synced commit when that descends from it (the owner pulled merged work and the sync
   * brought it back). Never rewinds: merged work that is not upstream yet stays. `aheadOfSynced` counts those commits.
   */
  async baseTip(repoPath: string, branch: string, syncedSha: string): Promise<{ sha: string; aheadOfSynced: number; behindSynced: number }> {
    if (!validBranch(branch)) throw new WorktreeError('Invalid base branch.');
    if (!SHA.test(syncedSha)) throw new WorktreeError('Invalid synced commit.');
    const ref = `refs/heads/${branch}`;
    const cur = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: repoPath });
    let tip = cur.code === 0 ? cur.stdout.trim() : '';
    if (!tip) {
      await gitOk(['update-ref', '-m', 'Assembly Line: base branch', ref, syncedSha, ZERO], { cwd: repoPath });
      tip = syncedSha;
    } else if (tip !== syncedSha) {
      const ff = await git(['merge-base', '--is-ancestor', tip, syncedSha], { cwd: repoPath });
      if (ff.code === 0) { await gitOk(['update-ref', '-m', 'Assembly Line: fast-forward to the synced commit', ref, syncedSha, tip], { cwd: repoPath }); tip = syncedSha; }
    }
    const counts = (await gitOk(['rev-list', '--left-right', '--count', `${syncedSha}...${tip}`], { cwd: repoPath })).trim().split(/\s+/).map(Number);
    return { sha: tip, behindSynced: counts[0] ?? 0, aheadOfSynced: counts[1] ?? 0 };
  }

  /** Runs `fn` in a throwaway detached worktree of `sha` (removed afterwards, whatever happens). */
  async withScratch<T>(repoPath: string, projectId: string, label: string, sha: string, fn: (dir: string) => Promise<T>): Promise<T> {
    if (!SAFE_ID.test(projectId) || !SAFE_ID.test(label) || !SHA.test(sha)) throw new WorktreeError('Invalid scratch checkout.');
    const dir = path.join(this.root, projectId, `scratch-${label}`);
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    if (fs.existsSync(dir)) await this.remove(repoPath, dir).catch(() => fs.rmSync(dir, { recursive: true, force: true }));
    await git(['worktree', 'prune'], { cwd: repoPath });
    await gitOk(['worktree', 'add', '--detach', '--', dir, sha], { cwd: repoPath, timeoutMs: 120_000 });
    try { return await fn(dir); }
    finally { await this.remove(repoPath, dir).catch(() => fs.rmSync(dir, { recursive: true, force: true })); }
  }

  /**
   * In a scratch worktree at the base tip: a no-fast-forward merge of `commit`. Returns the merge commit, or the
   * conflicting paths (nothing is committed then).
   */
  async mergeCommit(dir: string, commit: string, message: string): Promise<{ ok: true; sha: string } | { ok: false; conflicts: string[]; error?: string }> {
    if (!SHA.test(commit)) throw new WorktreeError('Invalid commit.');
    const r = await git([...IDENTITY, 'merge', '--no-ff', '--no-edit', '-m', message, commit], { cwd: dir, timeoutMs: 120_000 });
    if (r.code === 0) return { ok: true, sha: (await gitOk(['rev-parse', 'HEAD'], { cwd: dir })).trim() };
    const u = await git(['diff', '--name-only', '-z', '--diff-filter=U'], { cwd: dir });
    const conflicts = u.stdout.split('\0').filter(Boolean).sort();
    return { ok: false, conflicts, ...(conflicts.length ? {} : { error: r.stderr.trim().split('\n').slice(-2).join(' ') || `exit ${r.code}` }) };
  }

  /**
   * In a scratch worktree at the base tip: reverts a merge commit (mainline 1). Returns the revert commit, or the paths
   * that conflict (from git's unmerged-path list; the revert is aborted and nothing is committed).
   */
  async revertMerge(dir: string, mergeSha: string): Promise<{ ok: true; sha: string } | { ok: false; conflicts: string[] }> {
    if (!SHA.test(mergeSha)) throw new WorktreeError('Invalid commit.');
    const r = await git([...IDENTITY, 'revert', '-m', '1', '--no-edit', mergeSha], { cwd: dir, timeoutMs: 120_000 });
    if (r.code === 0) return { ok: true, sha: (await gitOk(['rev-parse', 'HEAD'], { cwd: dir })).trim() };
    const u = await git(['diff', '--name-only', '-z', '--diff-filter=U'], { cwd: dir });
    const conflicts = u.stdout.split('\0').filter(Boolean).sort();
    await git(['revert', '--abort'], { cwd: dir });
    if (!conflicts.length) throw new WorktreeError(`git revert failed (exit ${r.code}).`);
    return { ok: false, conflicts };
  }

  /** Paths a merge commit changed against its first parent (what merging it brought into the base branch). */
  async mergeChanged(repoPath: string, mergeSha: string): Promise<string[]> {
    if (!SHA.test(mergeSha)) throw new WorktreeError('Invalid commit.');
    const out = await gitOk(['diff', '--name-only', '-z', `${mergeSha}^1`, mergeSha, '--'], { cwd: repoPath });
    return out.split('\0').filter(Boolean).sort();
  }

  /** Moves the base branch from `expected` to `next`; fails if it moved meanwhile (compare-and-swap). */
  async moveBase(repoPath: string, branch: string, next: string, expected: string, why: string) {
    if (!validBranch(branch) || !SHA.test(next) || !SHA.test(expected)) throw new WorktreeError('Invalid ref update.');
    await gitOk(['update-ref', '-m', why, `refs/heads/${branch}`, next, expected], { cwd: repoPath });
  }

  /** Whether two commits have the same tree (the merge result is exactly the reviewed output). */
  async sameTree(repoPath: string, a: string, b: string): Promise<boolean> {
    if (!SHA.test(a) || !SHA.test(b)) return false;
    const [x, y] = await Promise.all([gitOk(['rev-parse', `${a}^{tree}`], { cwd: repoPath }), gitOk(['rev-parse', `${b}^{tree}`], { cwd: repoPath })]);
    return x.trim() === y.trim();
  }

  /** `git diff --shortstat` between two commits, e.g. "3 files changed, 40 insertions(+), 2 deletions(-)". */
  async shortStat(repoPath: string, base: string, sha: string): Promise<string> {
    if (base.startsWith('-') || sha.startsWith('-')) throw new WorktreeError('Invalid ref.');
    return (await gitOk(['diff', '--shortstat', base, sha, '--'], { cwd: repoPath })).trim();
  }

  /**
   * Brings a new base into a worker's worktree before its next output: `git merge --no-commit` of `baseSha`. Conflicts
   * are left in the files (with markers) for the worker to resolve; the app's next output commit records the merge.
   */
  async mergeBaseIntoWorktree(wt: { path: string; gitDir: string }, baseSha: string): Promise<{ conflicts: string[] }> {
    if (!SHA.test(baseSha)) throw new WorktreeError('Invalid base commit.');
    if (!path.resolve(wt.path).startsWith(this.root + path.sep)) throw new WorktreeError('Not an Assembly Line worktree.');
    const g = (args: string[]) => git([`--git-dir=${wt.gitDir}`, `--work-tree=${wt.path}`, ...args], { cwd: wt.path, timeoutMs: 120_000 });
    const r = await g([...IDENTITY, 'merge', '--no-ff', '--no-commit', baseSha]);
    if (r.code === 0) return { conflicts: [] };
    const u = await g(['diff', '--name-only', '-z', '--diff-filter=U']);
    const conflicts = u.stdout.split('\0').filter(Boolean).sort();
    if (!conflicts.length) throw new WorktreeError(`git merge failed: ${r.stderr.trim().split('\n').slice(-2).join(' ') || `exit ${r.code}`}`);
    return { conflicts };
  }

  /** Deletes an Assembly Line attempt branch (after its change was merged). */
  async deleteBranch(repoPath: string, branch: string) {
    if (!/^al\/[A-Za-z0-9_-]+$/.test(branch)) throw new WorktreeError('Not an Assembly Line branch.');
    await gitOk(['branch', '-D', '--', branch], { cwd: repoPath });
  }

  /** Undoes a worktree that was never used (its worker could not start): removes the directory and deletes its branch. */
  async discard(repoPath: string, wt: Worktree) {
    await this.remove(repoPath, wt.path);
    if (!/^al\/[A-Za-z0-9_-]+$/.test(wt.branch)) throw new WorktreeError('Not an Assembly Line branch.');
    await gitOk(['branch', '-D', '--', wt.branch], { cwd: repoPath });
  }

  /**
   * Brings back an attempt's removed worktree on its kept branch, at exactly `sha` (its recorded output), e.g. when the
   * owner's Relax sends a failed attempt's finished output back through checks and review (§2.2a).
   */
  async restore(repoPath: string, worktreePath: string, branch: string, sha: string): Promise<{ gitDir: string }> {
    if (!path.resolve(worktreePath).startsWith(this.root + path.sep)) throw new WorktreeError('Not an Assembly Line worktree.');
    if (!/^al\/[A-Za-z0-9_-]+$/.test(branch) || !/^[0-9a-f]{7,64}$/.test(sha)) throw new WorktreeError('Invalid branch or commit.');
    await git(['worktree', 'prune'], { cwd: repoPath });
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
    await gitOk(['worktree', 'add', '--', worktreePath, branch], { cwd: repoPath, timeoutMs: 120_000 });
    const head = (await gitOk(['rev-parse', 'HEAD'], { cwd: worktreePath })).trim();
    if (head !== sha) await gitOk(['reset', '--hard', sha], { cwd: worktreePath });
    return { gitDir: (await gitOk(['rev-parse', '--absolute-git-dir'], { cwd: worktreePath })).trim() };
  }

  /** Removes the worktree directory; the branch is kept. */
  async remove(repoPath: string, worktreePath: string) {
    if (!path.resolve(worktreePath).startsWith(this.root + path.sep)) throw new WorktreeError('Not an Assembly Line worktree.');
    await gitOk(['worktree', 'remove', '--force', '--', worktreePath], { cwd: repoPath, timeoutMs: 120_000 });
  }
}

function check(projectId: string, ticketId: string, attempt: number) {
  if (!SAFE_ID.test(projectId) || !SAFE_ID.test(ticketId) || !Number.isInteger(attempt) || attempt < 1 || attempt > 99) {
    throw new WorktreeError('Invalid project, ticket or attempt id.');
  }
}
