import type { Task } from '#shared';
import type { TaskDiff, TaskDiffFile } from '../api.ts';
import { hasDraftText, type CommentDraft } from '../shell/commentDrafts.ts';

/** Files with more changed lines than this start collapsed. */
const COLLAPSE_LINES = 500;
/** Split view needs a diff at least this wide. */
export const SPLIT_MIN_WIDTH = 900;

export function startsCollapsed(file: Pick<TaskDiffFile, 'additions' | 'deletions'>): boolean {
  return file.additions + file.deletions > COLLAPSE_LINES;
}

/** Whether the shown diff is (still) the task's. A pair of commits never changes, so its diff is never loaded twice. */
export function isTaskDiff(shown: TaskDiff, task: Pick<Task, 'headSha' | 'baseSha'>): boolean {
  // The server may record the base of an older task after this client loaded it.
  return shown.commentable && shown.headSha === task.headSha && (task.baseSha === null || shown.baseSha === task.baseSha);
}

/** What to do about a task's diff: nothing, load it, or keep it on screen (text is being written on it) and say so. */
export function diffStep(shown: TaskDiff | null, task: Pick<Task, 'headSha' | 'baseSha'>, drafts: readonly CommentDraft[]): 'keep' | 'load' | 'stale' {
  if (shown === null) return 'load';
  if (isTaskDiff(shown, task)) return 'keep';
  return hasDraftText(drafts) ? 'stale' : 'load';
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
