import fs from 'node:fs';
import path from 'node:path';
import { InvariantError } from '#shared';
import { execBin } from './exec.ts';
import { isWithin } from './paths.ts';
import { WORKTREES_DIRNAME, resolveWorktreesRoot } from './worktree-paths.ts';

// Whether what is at a task's recorded path is the task's own worktree. Everything else there is somebody else's.

export interface TaskWorktree {
  repoPath: string;
  worktreePath: string;
  /** The task's branch; a worktree on another one, or on none, is not the task's. */
  branch: string | null;
}

export type WorktreeIdentity =
  /** `token` is what {@link identityToken} reads as long as it stays this worktree. */
  | { state: 'own'; repo: string; dir: string; token: string }
  /** Nothing is on disk. `registered`: git still has a record of it there, on the task's branch. */
  | { state: 'missing'; repo: string; dir: string; registered: boolean }
  | { state: 'other'; why: string };

interface Registration {
  path: string;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

/** git's worktrees of the repo, or null when they cannot be read. */
async function registrations(repo: string): Promise<Registration[] | null> {
  const res = await execBin('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repo });
  if (res.code !== 0) return null;
  return res.stdout
    .split('\0\0')
    .filter((record) => record !== '')
    .map((record) => {
      const lines = record.split('\0');
      const value = (name: string) => lines.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
      const has = (name: string) => lines.some((l) => l === name || l.startsWith(`${name} `));
      return { path: value('worktree') ?? '', branch: value('branch'), locked: has('locked'), prunable: has('prunable') };
    });
}

/** The recorded path below the real worktrees folder; null when it is not there. */
function canonicalPath({ repoPath, worktreePath }: TaskWorktree, root: string): string | null {
  const recorded = path.resolve(worktreePath);
  for (const base of [root, path.join(path.resolve(repoPath), WORKTREES_DIRNAME)]) {
    if (isWithin(base, recorded)) return path.join(root, path.relative(base, recorded));
  }
  return null;
}

/** Why a folder is not a plain one at exactly this place below `root`; 'missing' when nothing is there. */
function pathProblem(root: string, dir: string): string | null {
  let at = root;
  for (const part of path.relative(root, dir).split(path.sep)) {
    at = path.join(at, part);
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (stat.isSymbolicLink()) return `${at} is a link`;
    if (!stat.isDirectory()) return `${at} is not a folder`;
  }
  return fs.realpathSync(dir) === dir ? null : `${dir} is really ${fs.realpathSync(dir)}`;
}

function readLine(file: string): string | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? fs.readFileSync(file, 'utf8').replace(/\n+$/, '') : null;
}

/**
 * What makes the folder the worktree it is: its own inode, and that its `.git` file and git's record point at each
 * other, on the branch. Null when they do not. Reads only files, at once: nothing can change in between.
 */
export function identityToken(repo: string, dir: string, branch: string): string | null {
  const root = path.join(repo, WORKTREES_DIRNAME);
  if (!isWithin(root, dir) || fs.lstatSync(root).isSymbolicLink() || pathProblem(root, dir) !== null) return null;
  const pointer = readLine(path.join(dir, '.git'));
  if (pointer === null || !pointer.startsWith('gitdir: ')) return null;
  const admin = path.resolve(dir, pointer.slice('gitdir: '.length));
  if (path.basename(path.dirname(admin)) !== 'worktrees') return null;
  const [back, head, common] = ['gitdir', 'HEAD', 'commondir'].map((name) => readLine(path.join(admin, name)));
  if (back == null || common == null || path.resolve(admin, back) !== path.join(dir, '.git')) return null;
  if (head !== `ref: refs/heads/${branch}`) return null;
  const { dev, ino } = fs.lstatSync(dir, { bigint: true });
  return JSON.stringify([dir, branch, admin, fs.realpathSync(path.resolve(admin, common)), String(dev), String(ino)]);
}

export async function worktreeIdentity(worktree: TaskWorktree): Promise<WorktreeIdentity> {
  const { branch } = worktree;
  const other = (why: string): WorktreeIdentity => ({ state: 'other', why });
  let repo: string;
  let root: string;
  try {
    ({ realRepo: repo, root } = resolveWorktreesRoot(worktree.repoPath, { create: false }));
  } catch (err) {
    if (err instanceof InvariantError) return other(err.message);
    throw err;
  }
  const dir = canonicalPath(worktree, root);
  if (dir === null) return other(`${worktree.worktreePath} is not in the repo’s worktrees folder`);
  if (branch === null) return other('the task has no branch, so no worktree can be told to be its own');

  const problem = pathProblem(root, dir);
  if (problem !== null && problem !== 'missing') return other(problem);
  const all = await registrations(repo);
  if (all === null) return other('git could not list the repo’s worktrees');
  const here = all.filter((r) => r.path === dir);
  if (here.length > 1) return other('git has a record of more than one worktree there');
  const [own] = here;
  if (own && own.branch !== `refs/heads/${branch}`) return other(`the worktree there is not on ${branch}`);
  if (own?.locked) return other('the worktree is locked');
  if (problem === 'missing') {
    if (own && !own.prunable) return other('git does not say that the worktree’s folder is gone');
    return { state: 'missing', repo, dir, registered: own !== undefined };
  }
  const token = identityToken(repo, dir, branch);
  if (!own || token === null) return other('this folder is not this task’s worktree');
  const common = await execBin('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo });
  if (common.code !== 0 || (JSON.parse(token) as unknown[])[3] !== fs.realpathSync(common.stdout.trim())) return other('this folder is another repo’s worktree');
  return { state: 'own', repo, dir, token };
}
