import { commitDiff, commitDiffFiles, withoutPatches } from '#build';
import { getMergeBase, inspectRepo, readBranchDiff, resolveTaskWorktreePath, revParse } from '#git';
import { assert, type CommitDiff, type DiffPair, type Project, type Task } from '#shared';
import type { Store } from '#store';

/** `GET /api/tasks/:id/diff`. `commentable`: `files` are exactly the diff `baseSha..headSha`, which comments name. */
export interface TaskDiff extends CommitDiff {
  totalAdditions: number;
  totalDeletions: number;
  baseRef: string;
  headRef: string;
  baseSha: string | null;
  headSha: string | null;
  commentable: boolean;
  /** Every file's `patch` is empty because it was not asked for. */
  patchesOmitted: boolean;
}

/**
 * The task's recorded pair, or null when it has none. A head recorded before bases were gets today's merge base,
 * once, unless the default branch already contains it: what it was measured against can no longer be told then.
 */
export async function taskDiffPair(store: Store, project: Project, task: Task): Promise<DiffPair | null> {
  const { headSha, baseSha } = task;
  if (headSha === null) return null;
  if (baseSha !== null) return { baseSha, headSha };
  const found = await revParse(project.repoPath, headSha);
  assert(found === headSha, 'COMMITS_MISSING', `The commit ${headSha.slice(0, 7)} is no longer in ${project.repoPath}`);
  const mergeBase = await getMergeBase(project.repoPath, `refs/heads/${project.settings.defaultBranch}`, headSha);
  if (mergeBase === null || mergeBase === headSha) return null;
  store.saveTaskBase(task.id, headSha, mergeBase);
  const now = store.getTask(task.id); // another request or a run may have recorded a pair meanwhile
  return now && now.headSha !== null && now.baseSha !== null ? { baseSha: now.baseSha, headSha: now.headSha } : null;
}

/** Without a recorded pair: the branch against the default branch, or the working tree while nothing is committed. */
async function branchDiff(project: Project, task: Task, headRef: string): Promise<CommitDiff> {
  if (!headRef || !(await inspectRepo(project.repoPath)).isGitRepo) return { files: [], truncated: false };
  let cwd = project.repoPath;
  if (task.worktreePath) {
    try {
      cwd = resolveTaskWorktreePath(project.repoPath, task.worktreePath);
    } catch {
      // A stored worktree path that fails the safety proof is never used; the main repo holds the same branch.
    }
  }
  return readBranchDiff(cwd, `refs/heads/${project.settings.defaultBranch}`, headRef);
}

async function readFiles(store: Store, project: Project, task: Task, pair: DiffPair | null, headRef: string, patches: boolean): Promise<CommitDiff> {
  if (pair) return patches ? commitDiff(store, project, pair) : commitDiffFiles(store, project, pair);
  const diff = await branchDiff(project, task, headRef);
  return patches ? diff : withoutPatches(diff);
}

export async function readTaskDiff(store: Store, project: Project, task: Task, patches: boolean): Promise<TaskDiff> {
  const pair = await taskDiffPair(store, project, task);
  const headSha = pair?.headSha ?? task.headSha;
  const headRef = headSha || task.branch || '';
  const { files, truncated } = await readFiles(store, project, task, pair, headRef, patches);
  return {
    files,
    truncated,
    totalAdditions: files.reduce((n, f) => n + f.additions, 0),
    totalDeletions: files.reduce((n, f) => n + f.deletions, 0),
    baseRef: project.settings.defaultBranch,
    headRef,
    baseSha: pair?.baseSha ?? null,
    headSha,
    commentable: pair !== null,
    patchesOmitted: !patches,
  };
}
