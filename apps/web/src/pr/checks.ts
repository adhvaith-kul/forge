import type { ReviewVerdict, Task, VerificationResult } from '#shared';

export type CheckState = 'pass' | 'fail' | 'skip' | 'pending';

export function verificationState(v: Pick<VerificationResult, 'passed' | 'skipped'>): CheckState {
  return v.skipped ? 'skip' : v.passed ? 'pass' : 'fail';
}

export const REVIEW_STATE: Record<ReviewVerdict['verdict'], CheckState> = {
  approve: 'pass',
  request_changes: 'fail',
  flag_human: 'pending',
};

export const REVIEW_WORD: Record<ReviewVerdict['verdict'], string> = {
  approve: 'approved',
  request_changes: 'requested changes',
  flag_human: 'flagged for you',
};

/** The checks as one line: each verification, and the latest review (an earlier one is superseded by it). */
export function checksStatus(task: Pick<Task, 'verifications' | 'reviews'>): { state: CheckState; label: string } | null {
  const latest = task.reviews.at(-1);
  const states = [...task.verifications.map(verificationState), ...(latest ? [REVIEW_STATE[latest.verdict]] : [])];
  const total = states.length;
  if (total === 0) return null;
  const count = (state: CheckState) => states.filter((s) => s === state).length;
  if (count('fail') > 0) return { state: 'fail', label: `${count('fail')} of ${total} failing` };
  if (count('pending') > 0) return { state: 'pending', label: `${count('pending')} of ${total} pending` };
  if (count('skip') > 0) return { state: 'skip', label: `${count('pass')} of ${total} passed, ${count('skip')} skipped` };
  return { state: 'pass', label: total === 1 ? '1 check passed' : `All ${total} checks passed` };
}

/** The CI status GitHub reported for the task's PR, as a check. */
export const CI_STATE: Record<Task['ciStatus'], { state: CheckState; word: string; tone: 'approved' | 'danger' | 'draft' | 'neutral' }> = {
  passed: { state: 'pass', word: 'CI passed', tone: 'approved' },
  failed: { state: 'fail', word: 'CI failed', tone: 'danger' },
  pending: { state: 'pending', word: 'CI pending', tone: 'draft' },
  none: { state: 'skip', word: 'No CI checks', tone: 'neutral' },
};
