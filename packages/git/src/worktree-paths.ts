import fs from 'node:fs';
import path from 'node:path';
import { assert } from '#shared';
import { assertRealPathInside } from './paths.ts';

// Where task worktrees live. A leaf module: `repo.ts` and `worktree-identity.ts` both need it, and neither imports the other for it.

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
