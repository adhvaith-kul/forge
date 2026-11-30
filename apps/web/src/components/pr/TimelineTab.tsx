// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/pullRequest/PullRequestTimelineTab.tsx
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { ChevronRight, CirclePlay, CircleX, FolderGit2, GitCommitHorizontal, GitMerge, GitPullRequest, ListChecks, type LucideIcon, MessageSquare, OctagonAlert, Reply, Scale, ScanSearch, Workflow } from 'lucide-react';
import type { InboxItem, ProjectSettings, ReviewComment, Task } from '#shared';
import { commentPlace, linesLabel, type ShownPair } from '../../pr/comments.ts';
import { inboxHistory, taskLogs, taskPages, useFold, useLoad } from '../../pr/data.ts';
import { timelineOrder, usePref } from '../../pr/prefs.ts';
import { buildTimeline, type Outcome, type TimelineBody, type TimelineKind, type TimelineRow } from '../../pr/timeline.ts';
import { formatMessageTime } from '../../shell/duration.ts';
import type { TaskLog } from '../../shell/taskEvents.ts';
import type { PrTarget } from '../../shell/taskPages.ts';
import { ActorLabel, familyOfProvider } from '../BrandIcons.tsx';
import { cn, focusRing } from '../ui/index.ts';
import { relativeTime } from '../views/common.tsx';
import { CHECK_STATE } from './checkIcons.tsx';
import { Excerpt } from './CommentCard.tsx';
import { FindingRow } from './FindingRow.tsx';
import { LoadFailed } from './LoadFailed.tsx';
import { useKeptScroll } from './useKeptScroll.ts';

const ICON: Record<TimelineKind, LucideIcon> = {
  run: CirclePlay,
  commit: GitCommitHorizontal,
  checks: ListChecks,
  diffmap: Workflow,
  review: ScanSearch,
  pr: GitPullRequest,
  signoff: Scale,
  blocker: OctagonAlert,
  changes: Reply,
  comment: MessageSquare,
  failed: CircleX,
  worktree: FolderGit2,
  merged: GitMerge,
};

const TONE: Record<TimelineRow['tone'], string> = {
  neutral: 'text-[var(--ink-3)]',
  good: 'text-[var(--approved)]',
  warn: 'text-[var(--draft)]',
  bad: 'text-[var(--danger)]',
};

export function TimelineTab({
  task,
  pageKey,
  active,
  log,
  comments,
  inbox,
  shown,
  roles,
  onGoTo,
}: {
  task: Task;
  pageKey: string;
  active: boolean;
  log: TaskLog;
  comments: readonly ReviewComment[] | null;
  /** Open Inbox items: a change signal for the resolved ones. */
  inbox: InboxItem[];
  shown: ShownPair | null;
  roles: ProjectSettings['roles'];
  onGoTo: (to: PrTarget) => void;
}) {
  const order = usePref(timelineOrder);
  const history = useLoad(inboxHistory, task.projectId, inbox);
  const scrollRef = useRef<HTMLDivElement>(null);
  useKeptScroll(
    scrollRef,
    active,
    () => taskPages.scrollOf(pageKey, 'timeline'),
    (top) => taskPages.keepScroll(pageKey, 'timeline', top),
  );

  // The whole history, however long: its milestones are spread over the log. Every newer event is already merged.
  useEffect(() => {
    if (log.loaded && !log.complete && log.error === null) void taskLogs.loadAll(task.id);
  }, [task.id, log.loaded, log.complete, log.error]);

  const rows = useMemo(
    () => (log.complete ? buildTimeline(log.events, comments ?? [], history.value ?? [], task) : []),
    [log, comments, history.value, task],
  );
  const ordered = order === 'newest' ? rows.toReversed() : rows;

  return (
    <div ref={scrollRef} className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[920px] px-6 py-5">
        {log.error !== null && <LoadFailed className="mb-4" message={log.error} onRetry={() => void taskLogs.retry(task.id)} />}
        {!log.complete && log.error === null && <p className="text-xs text-[var(--ink-3)]">Loading the timeline…</p>}
        <ol aria-label="Timeline">
          {ordered.map((row, i) => (
            <Row key={row.key} row={row} pageKey={pageKey} last={i === ordered.length - 1} roles={roles} shown={shown} hasCode={task.branch !== null} onGoTo={onGoTo} />
          ))}
        </ol>
      </div>
    </div>
  );
}

function Row({
  row,
  pageKey,
  last,
  roles,
  shown,
  hasCode,
  onGoTo,
}: {
  row: TimelineRow;
  pageKey: string;
  last: boolean;
  roles: ProjectSettings['roles'];
  shown: ShownPair | null;
  hasCode: boolean;
  onGoTo: (to: PrTarget) => void;
}) {
  // What a comment, a request or a sign-off says is its point; the other bodies are details.
  const [open, setOpen] = useFold(pageKey, `timeline:${row.key}`, row.body !== null && (row.body.type === 'comment' || row.body.type === 'changes' || row.body.type === 'outcome'));
  const Icon = ICON[row.kind];
  const at = new Date(row.at);
  const line = (
    <>
      <ActorLabel raw={row.actor} roles={roles} family={familyOfProvider(row.provider)} className="shrink-0 font-medium text-[var(--ink)]" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{row.sentence}</span>
      {row.detail && <span className="min-w-0 truncate font-mono text-[11px] text-[var(--ink-3)]">{row.detail}</span>}
      {row.body !== null && (
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-[var(--ink-3)] transition-transform duration-150', open && 'rotate-90')} />
      )}
    </>
  );
  return (
    <li className="relative grid grid-cols-[24px_minmax(0,1fr)_auto] gap-x-3 pb-5">
      {!last && <span aria-hidden className="absolute bottom-0 left-[11.5px] top-6 w-px bg-[var(--line)]" />}
      <span className={cn('flex size-6 items-center justify-center rounded-full bg-[var(--surface-elevated)] ring-1 ring-[var(--line)]', TONE[row.tone])}>
        <Icon aria-hidden className="size-3.5" />
      </span>
      <div className="min-w-0 pt-[3px] text-[13px] leading-[18px] text-[var(--ink-2)]">
        {row.body !== null ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn('flex max-w-full flex-wrap items-center gap-x-1.5 rounded text-left', focusRing)}>
            {line}
          </button>
        ) : (
          <div className="flex flex-wrap items-center gap-x-1.5">{line}</div>
        )}
        {row.body !== null && open && (
          <div className="mt-2 text-xs">
            <Body body={row.body} shown={shown} hasCode={hasCode} onGoTo={onGoTo} />
          </div>
        )}
      </div>
      <time dateTime={row.at} title={at.toLocaleString()} className="shrink-0 pt-1 text-[11px] tabular-nums text-[var(--ink-3)]">
        {formatMessageTime(row.at, new Date())}
      </time>
    </li>
  );
}

function Body({ body, shown, hasCode, onGoTo }: { body: TimelineBody; shown: ShownPair | null; hasCode: boolean; onGoTo: (to: PrTarget) => void }) {
  switch (body.type) {
    case 'text':
      return <p className="whitespace-pre-wrap leading-relaxed text-[var(--ink-2)] [overflow-wrap:anywhere]">{body.text}</p>;
    case 'checks':
      return (
        <ul className="space-y-1">
          {body.checks.map((c, i) => {
            const meta = CHECK_STATE[c.state];
            return (
              <li key={i} className="flex items-baseline gap-2">
                <meta.Icon aria-label={meta.label} className="size-3.5 shrink-0 self-center" style={{ color: meta.color }} />
                <code className="shrink-0 font-mono text-[11.5px] text-[var(--ink)]">{c.command}</code>
                <span className="min-w-0 text-[var(--ink-3)] [overflow-wrap:anywhere]">{c.summary}</span>
              </li>
            );
          })}
        </ul>
      );
    case 'review':
      return (
        <div className="space-y-2">
          <p className="leading-relaxed">{body.review.summary}</p>
          {body.review.findings.length > 0 && (
            <ul className="space-y-1.5">
              {body.review.findings.map((f, i) => (
                <FindingRow key={i} finding={f} onOpenLine={hasCode ? (file, line) => onGoTo({ tab: 'code', file, side: 'additions', line }) : null} />
              ))}
            </ul>
          )}
        </div>
      );
    case 'changes':
      return (
        <Quote>
          {body.note !== null && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{body.note}</p>}
          {body.undelivered && <p className="text-[var(--draft)]">Not delivered: the worker did not start</p>}
          {body.comments.map((c) => (
            <CommentLine key={c.id} comment={c} shown={shown} onGoTo={onGoTo} />
          ))}
        </Quote>
      );
    case 'comment':
      return (
        <div className="space-y-2">
          <Excerpt text={body.comment.excerpt} />
          <p className="whitespace-pre-wrap text-[13px] leading-5 text-[var(--ink)] [overflow-wrap:anywhere]">{body.comment.body}</p>
        </div>
      );
    case 'outcome':
      return (
        <div className="space-y-1">
          <p className="[overflow-wrap:anywhere]">{body.title}</p>
          {body.outcome && <OutcomeLine outcome={body.outcome} />}
        </div>
      );
  }
}

function Quote({ children }: { children: ReactNode }) {
  return <div className="space-y-2 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2.5 text-[13px] leading-5 text-[var(--ink)]">{children}</div>;
}

function CommentLine({ comment: c, shown, onGoTo }: { comment: ReviewComment; shown: ShownPair | null; onGoTo: (to: PrTarget) => void }) {
  const where = `${c.file}:${linesLabel(c)}`;
  return (
    <div className="space-y-0.5">
      {commentPlace(c, shown) === 'current' ? (
        <button
          type="button"
          onClick={() => onGoTo({ tab: 'code', file: c.file, side: c.side, line: c.lineEnd })}
          className={cn('max-w-full truncate rounded font-mono text-[11px] text-[var(--info)] hover:underline', focusRing)}
        >
          {where}
        </button>
      ) : (
        <span className="block truncate font-mono text-[11px] text-[var(--ink-3)]">{where}</span>
      )}
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{c.body}</p>
    </div>
  );
}

const OUTCOME_LABEL: Record<Outcome['status'], string> = { open: 'Waiting for you', resolved: 'Resolved', dismissed: 'Dismissed' };

function OutcomeLine({ outcome: o }: { outcome: Outcome }) {
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-[var(--ink-3)]">
      <span className={o.status === 'open' ? 'text-[var(--draft)]' : 'text-[var(--ink-2)]'}>
        {OUTCOME_LABEL[o.status]}
        {o.choice !== null && `: ${o.choice}`}
      </span>
      {o.by !== null && o.at !== null && (
        <>
          <span aria-hidden>·</span>
          <ActorLabel raw={o.by} />
          <span aria-hidden>·</span>
          <time dateTime={o.at}>{relativeTime(o.at)}</time>
        </>
      )}
      {o.note !== null && <span className="basis-full whitespace-pre-wrap text-[var(--ink-2)] [overflow-wrap:anywhere]">{o.note}</span>}
    </p>
  );
}
