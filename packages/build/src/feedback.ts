/** The feedback a worker is owed: how it is assembled, confirmed once the worker shows it has it, and taken back if not. */
import { reviewCommentLine, type InboxItem, type ReviewComment, type Task } from '#shared';
import { emitEvent, type RunDeps } from './run-context.ts';

export const NOT_STARTED = 'The worker did not start; the feedback was not delivered';

/** The worker of `run` shows that it has its feedback: what was sent with it stays sent. */
export function confirmFeedback(deps: RunDeps, taskId: string, run: number): void {
  const { store } = deps;
  store.transaction(() => {
    const owed = store.getOwedFeedback(taskId);
    if (!owed?.pending || owed.run !== run) return;
    store.comments.confirmSent(owed.pending.comments.map((c) => c.id), run);
    store.setOwedFeedback(taskId, { ...owed, pending: null });
  });
}

/** Takes back a send that no worker confirmed: everything is as it was before it, and the feedback is still owed. */
export function returnFeedback(deps: RunDeps, taskId: string, why: string): void {
  const { store } = deps;
  const returned = store.transaction(() => {
    const owed = store.getOwedFeedback(taskId);
    if (!owed?.pending) return null;
    store.comments.returnSent(owed.pending.comments);
    store.setOwedFeedback(taskId, { ...owed, run: owed.pending.run, pending: null });
    return store.taskEvents.append(taskId, owed.run, {
      kind: 'feedback_returned',
      level: 'warn',
      text: why,
      data: { requestRun: owed.requestRun },
    });
  });
  if (!returned) return;
  emitEvent(deps, returned);
  deps.hooks.onTaskUpdated?.(returned.projectId, taskId);
}

/**
 * The one place feedback is assembled, for the Inbox and for `request-changes` alike. A dismissed sign-off
 * (`item` null) reads like the sign-off it was.
 */
export function buildFeedback(
  task: Task,
  reason: 'retry' | 'changes',
  item: InboxItem | null,
  note: string | null,
  comments: readonly ReviewComment[],
): string {
  const lines: string[] = [];
  if (reason === 'retry') {
    const failed = task.verifications.filter((v) => !v.passed);
    if (failed.length > 0) {
      lines.push('The previous attempt failed verification:');
      for (const v of failed) {
        lines.push(`- \`${v.command}\`: ${v.summary}${v.vaultHandle ? ` (full log: context_query(handle="${v.vaultHandle}"))` : ''}`);
      }
    } else if (item?.payload?.type !== 'worktree_setup_failed') {
      // Stopped before verification (e.g. it changed no files): what the blocker said is what went wrong. A setup
      // failure is not: no worker ran, and its text (host paths, install logs) is not for one.
      lines.push(`The previous attempt was blocked: ${item?.title ?? 'it did not finish'}`);
      if (item?.body.trim()) lines.push(item.body.trim());
    }
  } else if (item === null || item.kind === 'signoff') {
    lines.push('The founder requested changes before merging.');
  } else {
    const review = task.reviews.at(-1);
    if (review) {
      lines.push(`Cross-model reviewer (${review.reviewerFamily} · ${review.reviewerModel}) requested changes: ${review.summary}`);
      for (const f of review.findings) {
        const where = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : '';
        lines.push(`- [${f.severity}/${f.category}]${where} ${f.message}${f.suggestion ? ` → ${f.suggestion}` : ''}`);
      }
    }
  }
  if (note?.trim()) lines.push(`Founder note: ${note.trim()}`);
  for (const comment of comments) lines.push(reviewCommentLine(comment));
  return lines.join('\n');
}
