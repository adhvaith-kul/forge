// One git worktree per ticket attempt, outside the owner's checkout:
//   <dataDir>/worktrees/<projectId>/<ticketId>-<attempt>   on branch   al/<ticketId>-<attempt>
// Every attempt starts from a recorded base commit; failed attempts keep their branch for the record.
// All git calls go through git() (no shell, hooks off, sanitized env). Nothing here pushes or merges.
import fs from 'node:fs';
import path from 'node:path';
import { git, gitOk } from '../repos/git.ts';

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * `gitDir` is the worktree's own metadata directory inside the clone (<clone>/.git/worktrees/<name>), recorded when the
 * worktree is created. The app always passes it explicitly (--git-dir/--work-tree) and never reads the worktree's
 * `.git` file, which the worker could otherwise point at a config of its choosing.
 */
export interface Worktree { path: string; branch: string; baseSha: string; gitDir?: string }

const IDENTITY = ['-c', 'user.name=Assembly Line', '-c', 'user.email=assembly-line@localhost', '-c', 'commit.gpgsign=false'];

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

  /** git in a worker's worktree, with its metadata dir passed explicitly. */
  private wtGit(wt: { path: string; gitDir: string }, args: string[], timeoutMs = 120_000) {
    if (!path.resolve(wt.path).startsWith(this.root + path.sep)) throw new WorktreeError('Not an Assembly Line worktree.');
    return gitOk([`--git-dir=${wt.gitDir}`, `--work-tree=${wt.path}`, ...args], { cwd: wt.path, timeoutMs });
  }

  /** Commits everything in the worktree as one output (the app commits; workers cannot run git). Returns the commit SHA. */
  async commitOutput(wt: { path: string; gitDir: string }, message: string): Promise<string> {
    await this.wtGit(wt, ['add', '-A', '--', '.']);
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

  /** The diff a reviewer gets: stat, then the patch, cut at `maxBytes` with an explicit marker. */
  async diffText(repoPath: string, base: string, sha: string, maxBytes = 200_000): Promise<{ text: string; truncated: boolean }> {
    if (base.startsWith('-') || sha.startsWith('-')) throw new WorktreeError('Invalid ref.');
    const stat = await gitOk(['diff', '--stat', base, sha, '--'], { cwd: repoPath });
    const r = await git(['diff', '--no-ext-diff', '--no-textconv', base, sha, '--'], { cwd: repoPath, maxStdout: maxBytes });
    if (r.code !== 0 && !r.truncated) throw new WorktreeError(`git diff failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
    return { text: `${stat.trim()}\n\n${r.stdout}${r.truncated ? `\n[diff truncated at ${maxBytes} bytes; read the files for the rest]` : ''}`, truncated: r.truncated };
  }

  /** Repo-relative paths changed in the worktree since its base (committed, staged, unstaged and untracked). */
  async changedPaths(worktreePath: string, baseSha: string): Promise<string[]> {
    const diff = await gitOk(['diff', '--name-only', '-z', baseSha, '--'], { cwd: worktreePath });
    const untracked = await gitOk(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: worktreePath });
    return [...new Set([...diff.split('\0'), ...untracked.split('\0')].filter(Boolean))].sort();
  }

  /** Whether `branch` merges into `target` without conflicts (git merge-tree; nothing is written to any branch). */
  async appliesCleanly(repoPath: string, target: string, branch: string): Promise<boolean> {
    if (target.startsWith('-') || branch.startsWith('-')) throw new WorktreeError('Invalid ref.');
    const r = await git(['merge-tree', '--write-tree', '--quiet', target, branch], { cwd: repoPath, timeoutMs: 120_000 });
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new WorktreeError(`git merge-tree failed: ${r.stderr.trim().split('\n')[0] || `exit ${r.code}`}`);
  }

  /** Undoes a worktree that was never used (its worker could not start): removes the directory and deletes its branch. */
  async discard(repoPath: string, wt: Worktree) {
    await this.remove(repoPath, wt.path);
    if (!/^al\/[A-Za-z0-9_-]+$/.test(wt.branch)) throw new WorktreeError('Not an Assembly Line branch.');
    await gitOk(['branch', '-D', '--', wt.branch], { cwd: repoPath });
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
