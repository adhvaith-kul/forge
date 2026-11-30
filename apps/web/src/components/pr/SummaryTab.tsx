import { memo, useEffect, useRef, type ReactNode } from 'react';
import { OctagonAlert, TriangleAlert } from 'lucide-react';
import type { ReviewComment, Task } from '#shared';
import { byStatus, commentPlace, type ShownPair } from '../../pr/comments.ts';
import { comments as commentLoads, taskPages } from '../../pr/data.ts';
import type { Overlap } from '../../pr/page.ts';
import type { Loaded } from '../../shell/keyedLoads.ts';
import type { PrTarget, TaskPage } from '../../shell/taskPages.ts';
import { Notice, cn } from '../ui/index.ts';
import { Md } from '../views/common.tsx';
import { ChecksSection, checkFold } from './ChecksSection.tsx';
import { CommentCard } from './CommentCard.tsx';
import { LoadFailed } from './LoadFailed.tsx';
import { MergeStepsFailed } from './MergeNotices.tsx';
import { Section, sectionFold } from './Section.tsx';
import { useKeptScroll } from './useKeptScroll.ts';

export const SummaryTab = memo(function SummaryTab({
  task,
  pageKey,
  active,
  page,
  comments,
  shown,
  overlaps,
  onGoTo,
}: {
  task: Task;
  pageKey: string;
  active: boolean;
  page: TaskPage;
  comments: Loaded<ReviewComment[]>;
  /** The pair of the shown diff; null while none is loaded. */
  shown: ShownPair | null;
  overlaps: Overlap[];
  onGoTo: (to: PrTarget) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useKeptScroll(
    scrollRef,
    active,
    // On its way to a section: that is where it goes.
    () => (page.target?.to.tab === 'summary' ? 0 : taskPages.scrollOf(pageKey, 'summary')),
    (top) => taskPages.keepScroll(pageKey, 'summary', top),
  );
  const commentsRef = useRef<HTMLElement>(null);
  const { target } = page;

  // Sent to a section, or to a review in one: it is opened, then shown.
  useEffect(() => {
    if (!target || target.to.tab !== 'summary') return;
    const { to } = target;
    taskPages.setFold(pageKey, sectionFold(to.section === 'comments' ? 'Comments' : 'Checks'), true);
    if (to.section === 'review') taskPages.setFold(pageKey, checkFold(to.reviewId), true);
    requestAnimationFrame(() => {
      const goal = to.section === 'comments' ? commentsRef.current : scrollRef.current?.querySelector(`[data-check="${CSS.escape(to.reviewId)}"]`);
      goal?.scrollIntoView({ block: 'start' });
    });
    taskPages.arrived(pageKey, target);
  }, [pageKey, target]);

  const openLine = task.branch === null ? null : (file: string, line: number) => onGoTo({ tab: 'code', file, side: 'additions', line });

  return (
    <div ref={scrollRef} className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[920px] px-6 pb-8 pt-2">
        {task.blockedReason && (
          <Notice tone="danger" className="mt-3">
            <OctagonAlert className="mt-px" />
            <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{task.blockedReason}</span>
          </Notice>
        )}
        <MergeStepsFailed task={task} className="mt-3" />
        {overlaps.length > 0 && (
          <Notice tone="draft" className="mt-3">
            <TriangleAlert className="mt-px" />
            <ul className="space-y-1">
              {overlaps.map((o) => (
                <li key={o.taskId}>
                  Changes the same files as <strong className="font-semibold">{o.title}</strong>: <span className="font-mono">{o.files.join(', ')}</span>
                </li>
              ))}
            </ul>
          </Notice>
        )}

        <Section pageKey={pageKey} title="Description">
          <Description task={task} />
        </Section>
        <Section pageKey={pageKey} title="Checks">
          <ChecksSection task={task} pageKey={pageKey} onOpenLine={openLine} />
        </Section>
        <Section pageKey={pageKey} ref={commentsRef} title="Comments">
          <CommentList taskId={task.id} comments={comments} shown={shown} onGoTo={onGoTo} />
        </Section>
      </div>
    </div>
  );
});

function Description({ task }: { task: Task }) {
  const { diffmap } = task;
  const summary = diffmap?.summary ?? task.description;
  const planned = diffmap !== null && diffmap.goals.length + diffmap.nonGoals.length > 0;
  return (
    <div className="space-y-5">
      {summary && <Md className="text-[14px] text-[var(--ink-2)]">{summary}</Md>}
      {planned ? (
        <div className="grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
          <BulletList title="Goals" items={diffmap.goals} dot="var(--approved)" />
          <BulletList title="Non-goals" items={diffmap.nonGoals} dot="var(--ink-3)" muted />
        </div>
      ) : (
        <BulletList title="Acceptance criteria" items={task.acceptanceCriteria} dot="var(--info)" />
      )}
      {task.verificationOracle && (
        <Labelled title="Verification">
          <p className="mt-1.5 font-mono text-xs leading-relaxed text-[var(--ink-2)]">{task.verificationOracle}</p>
        </Labelled>
      )}
    </div>
  );
}

function Labelled({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">{title}</div>
      {children}
    </div>
  );
}

function BulletList({ title, items, dot, muted }: { title: string; items: string[]; dot: string; muted?: boolean }) {
  if (items.length === 0) return null;
  return (
    <Labelled title={title}>
      <ul className="mt-2 space-y-1.5">
        {items.map((g, i) => (
          <li key={i} className={cn('flex gap-2 text-[13px] leading-snug', muted ? 'text-[var(--ink-3)]' : 'text-[var(--ink-2)]')}>
            <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full" style={{ background: dot }} />
            <Md className="min-w-0">{g}</Md>
          </li>
        ))}
      </ul>
    </Labelled>
  );
}

function CommentList({
  taskId,
  comments,
  shown,
  onGoTo,
}: {
  taskId: string;
  comments: Loaded<ReviewComment[]>;
  shown: ShownPair | null;
  onGoTo: (to: PrTarget) => void;
}) {
  if (comments.value === null) {
    return comments.error === null ? (
      <p className="text-xs text-[var(--ink-3)]">Loading comments…</p>
    ) : (
      <LoadFailed message={comments.error} onRetry={() => void commentLoads.load(taskId)} />
    );
  }
  const failed = comments.error !== null && <LoadFailed message={comments.error} onRetry={() => void commentLoads.load(taskId)} />;
  if (comments.value.length === 0) return failed || <p className="text-xs text-[var(--ink-3)]">No comments yet.</p>;
  return (
    <div className="space-y-2">
      {failed}
      {byStatus(comments.value).map((c) => {
        const place = commentPlace(c, shown);
        return (
          <CommentCard
            key={c.id}
            comment={c}
            place={place}
            location
            onGoTo={place === 'current' ? () => onGoTo({ tab: 'code', file: c.file, side: c.side, line: c.lineEnd }) : undefined}
          />
        );
      })}
    </div>
  );
}
