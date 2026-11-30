import type { ReactNode } from 'react';
import { CheckCircle2, CircleDashed, GitBranch, GitMerge, MinusCircle, XCircle, type LucideIcon } from 'lucide-react';
import type { Task } from '#shared';
import { FAMILY_LABEL } from '../BrandIcons.tsx';
import { cn } from '../ui/index.ts';

export type CheckState = 'pass' | 'fail' | 'skip' | 'pending';

export const CHECK_STATE: Record<CheckState, { Icon: LucideIcon; color: string; label: string }> = {
  pass: { Icon: CheckCircle2, color: 'var(--approved)', label: 'Passed' },
  fail: { Icon: XCircle, color: 'var(--danger)', label: 'Failed' },
  skip: { Icon: MinusCircle, color: 'var(--ink-3)', label: 'Skipped' },
  pending: { Icon: CircleDashed, color: 'var(--draft)', label: 'Pending' },
};

export interface CheckRow {
  state: CheckState;
  title: string;
  detail: string;
}

/** Merge-readiness checklist for a task: each verification, the latest cross-family review, the pinned commit. */
export function taskChecks(task: Task): CheckRow[] {
  const rows: CheckRow[] = task.verifications.map((v) => ({
    state: v.skipped ? 'skip' : v.passed ? 'pass' : 'fail',
    title: v.command,
    detail: v.summary,
  }));
  const review = task.reviews.at(-1);
  if (review) {
    rows.push({
      state: review.verdict === 'approve' ? 'pass' : review.verdict === 'request_changes' ? 'fail' : 'pending',
      title: `${FAMILY_LABEL[review.reviewerFamily]} review`,
      detail: `${review.reviewerModel} ${review.verdict === 'approve' ? 'approved' : review.verdict === 'request_changes' ? 'requested changes' : 'flagged for you'} · Intent ${review.intentScore}/5 · Simplicity ${review.simplicityScore}/5`,
    });
  }
  rows.push({
    state: task.headSha ? 'pass' : 'pending',
    title: 'Reviewed commit',
    detail: task.headSha ? `Merges exactly ${task.headSha.slice(0, 7)}` : 'No reviewed commit recorded yet',
  });
  return rows;
}

export function allChecksGreen(rows: CheckRow[]): boolean {
  return rows.length > 0 && rows.every((c) => c.state === 'pass' || c.state === 'skip');
}

/** GitHub-style merge box: readiness headline, optional checklist, then the merge actions. */
export function MergeBox({
  checks,
  showChecks,
  branch,
  baseBranch,
  consequence,
  footer,
  actions,
}: {
  checks: CheckRow[];
  showChecks: boolean;
  branch: string | null;
  baseBranch: string;
  consequence?: string;
  footer?: ReactNode;
  actions: ReactNode;
}) {
  const green = allChecksGreen(checks);
  const inline = !showChecks && !footer;
  const failing = checks.filter((c) => c.state === 'fail').length;
  const headline = green ? 'Ready to merge' : failing > 0 ? `${failing} check${failing === 1 ? '' : 's'} failing` : 'Some checks are pending';
  const sub = green
    ? `All ${checks.length} checks passed${consequence ? ` · ${consequence}` : ''}`
    : (consequence ?? 'Review the checks before merging.');

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--line-strong)] bg-[var(--surface)]">
      <div className="flex flex-wrap items-start gap-3 px-4 py-3.5">
        <span
          className={cn(
            'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full',
            green
              ? 'bg-[var(--approved-bg)] text-[var(--approved)]'
              : failing > 0
                ? 'bg-[var(--danger-bg)] text-[var(--danger)]'
                : 'bg-[var(--draft-bg)] text-[var(--draft)]',
          )}
        >
          <GitMerge className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[var(--ink)]">{headline}</div>
          <div className="mt-0.5 text-xs leading-snug text-[var(--ink-3)]">{sub}</div>
          {branch && (
            <div className="mt-2 inline-flex max-w-full items-center gap-1 rounded-md bg-[var(--sel-bg)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-2)]">
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate">
                {branch} → {baseBranch}
              </span>
            </div>
          )}
        </div>
        {inline && <div className="flex shrink-0 flex-wrap items-center gap-2 self-center">{actions}</div>}
      </div>

      {showChecks && checks.length > 0 && (
        <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
          {checks.map((c, i) => {
            const meta = CHECK_STATE[c.state];
            return (
              <li key={i} className="flex items-center gap-2.5 px-4 py-2 text-xs">
                <meta.Icon aria-label={meta.label} className="size-3.5 shrink-0" style={{ color: meta.color }} />
                <span className="shrink-0 font-medium text-[var(--ink)]">{c.title}</span>
                <span className="min-w-0 truncate text-[var(--ink-3)]">{c.detail}</span>
              </li>
            );
          })}
        </ul>
      )}

      {!inline && (
        <div className="space-y-3 border-t border-[var(--line)] bg-[var(--canvas)] px-4 py-3">
          {footer}
          <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>
        </div>
      )}
    </div>
  );
}
