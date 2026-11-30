import { getBranchDiffFiles, getCommitDiffFiles, getMergeBase, inspectRepo, resolveTaskWorktreePath, revParse, type DiffFileEntry } from '#git';
import { assert, type Project, type Task } from '#shared';
import type { Store } from '#store';

/** The two commits a task's diff is made of. They never change; a new run records a new pair. */
export interface DiffPair {
  baseSha: string;
  headSha: string;
}

/** `GET /api/tasks/:id/diff`. `commentable`: `files` are exactly the diff `baseSha..headSha`, which comments name. */
export interface TaskDiff {
  files: DiffFileEntry[];
  totalAdditions: number;
  totalDeletions: number;
  baseRef: string;
  headRef: string;
  baseSha: string | null;
  headSha: string | null;
  commentable: boolean;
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
  const mergeBase = await getMergeBase(project.repoPath, project.settings.defaultBranch, headSha);
  if (mergeBase === null || mergeBase === headSha) return null;
  store.saveTaskBase(task.id, headSha, mergeBase);
  const now = store.getTask(task.id); // another request or a run may have recorded a pair meanwhile
  return now && now.headSha !== null && now.baseSha !== null ? { baseSha: now.baseSha, headSha: now.headSha } : null;
}

/** The one reading of a pair's diff: what is displayed is what comments are checked against. */
export function pairDiffFiles(project: Project, pair: DiffPair): Promise<DiffFileEntry[]> {
  return getCommitDiffFiles(project.repoPath, pair.baseSha, pair.headSha);
}

/** Without a recorded pair: the branch against the default branch, or the working tree while nothing is committed. */
async function branchDiffFiles(project: Project, task: Task, headRef: string): Promise<DiffFileEntry[]> {
  if (!headRef || !(await inspectRepo(project.repoPath)).isGitRepo) return [];
  let cwd = project.repoPath;
  if (task.worktreePath) {
    try {
      cwd = resolveTaskWorktreePath(project.repoPath, task.worktreePath);
    } catch {
      // A stored worktree path that fails the safety proof is never used; the main repo holds the same branch.
    }
  }
  return getBranchDiffFiles(cwd, project.settings.defaultBranch, headRef);
}

export async function readTaskDiff(store: Store, project: Project, task: Task): Promise<TaskDiff> {
  const pair = await taskDiffPair(store, project, task);
  const headSha = pair?.headSha ?? task.headSha;
  const headRef = headSha || task.branch || '';
  const files = pair ? await pairDiffFiles(project, pair) : await branchDiffFiles(project, task, headRef);
  return {
    files,
    totalAdditions: files.reduce((n, f) => n + f.additions, 0),
    totalDeletions: files.reduce((n, f) => n + f.deletions, 0),
    baseRef: project.settings.defaultBranch,
    headRef,
    baseSha: pair?.baseSha ?? null,
    headSha,
    commentable: pair !== null,
  };
}
