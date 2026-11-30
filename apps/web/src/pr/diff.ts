import type { Task } from '#shared';
import type { TaskDiff, TaskDiffFile } from '../api.ts';
import { utf8Bytes } from '../shell/utf8.ts';

/** Files with more changed lines than this start collapsed. */
const COLLAPSE_LINES = 500;
/** Split view needs a diff at least this wide. */
export const SPLIT_MIN_WIDTH = 900;

export function startsCollapsed(file: TaskDiffFile): boolean {
  return fileNote(file) === null && file.additions + file.deletions > COLLAPSE_LINES;
}

/** What stands in the place of a file's lines when there are none to show (or to comment on). */
export function fileNote(file: Pick<TaskDiffFile, 'binary' | 'tooLarge' | 'additions' | 'deletions'>): string | null {
  if (file.binary) return 'Binary file';
  if (file.tooLarge) return 'Too large to show';
  return file.additions + file.deletions === 0 ? 'No lines changed' : null;
}

/** `3 files`; `2000+ files` when more changed than are listed. */
export function filesLabel(diff: Pick<TaskDiff, 'files' | 'truncated'>): string {
  const n = diff.files.length;
  return `${n}${diff.truncated ? '+' : ''} file${n === 1 && !diff.truncated ? '' : 's'}`;
}

/** A renamed or copied file as `old → new`. */
export function pathLabel(file: Pick<TaskDiffFile, 'path' | 'oldPath'>): string {
  return file.oldPath === null ? file.path : `${file.oldPath} → ${file.path}`;
}

/** Whether the shown diff is (still) the task's. A pair of commits never changes, so its diff is never loaded twice. */
export function isTaskDiff(shown: TaskDiff, task: Pick<Task, 'headSha' | 'baseSha'>): boolean {
  // The server may record the base of an older task after this client loaded it.
  return shown.commentable && shown.headSha === task.headSha && (task.baseSha === null || shown.baseSha === task.baseSha);
}

/** What to do about a task's diff: nothing, load it, or keep it on screen (text is being written on it) and say so. */
export function diffStep(shown: TaskDiff | null, task: Pick<Task, 'headSha' | 'baseSha'>, writing: boolean): 'keep' | 'load' | 'stale' {
  if (shown === null) return 'load';
  if (isTaskDiff(shown, task)) return 'keep';
  return writing ? 'stale' : 'load';
}

/** What merging names: the commit that is shown. `blocked`: why it has to be reviewed first. */
export function mergeTarget(
  task: Pick<Task, 'headSha'>,
  shown: Pick<TaskDiff, 'headSha' | 'commentable'> | null,
): { headSha: string | null; blocked: string | null } {
  // Without a recorded pair the diff is the branch as it is now, not a commit's: the header's commit counts.
  if (shown === null || !shown.commentable) return { headSha: task.headSha, blocked: null };
  return { headSha: shown.headSha, blocked: shown.headSha === task.headSha ? null : 'Reload the changes to review the new commit' };
}

/** What a diff's text takes. */
export function patchBytes(diff: Pick<TaskDiff, 'files'>): number {
  return diff.files.reduce((n, f) => n + utf8Bytes(f.patch), 0);
}

/** Comments can be written on this diff now. */
export function canComment(task: Pick<Task, 'status'>, diff: TaskDiff | null): boolean {
  return diff !== null && diff.commentable && (task.status === 'pr_open' || task.status === 'blocked');
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** A full commit id in its 7-character form; anything else as it is. */
export function shortSha(ref: string): string {
  return FULL_SHA.test(ref) ? ref.slice(0, 7) : ref;
}
