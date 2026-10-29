// One git worktree per ticket attempt, outside the owner's checkout:
//   <dataDir>/worktrees/<projectId>/<ticketId>-<attempt>   on branch   al/<ticketId>-<attempt>
// Every attempt starts from a recorded base commit; failed attempts keep their branch for the record.
// All git calls go through git() (no shell, hooks off, sanitized env). Nothing here pushes or merges.
import fs from 'node:fs';
import path from 'node:path';
import { git, gitOk } from '../repos/git.ts';

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

export interface Worktree { path: string; branch: string; baseSha: string }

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
    return { path: wt, branch, baseSha };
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
