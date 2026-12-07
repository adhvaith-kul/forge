import type { InboxItem, ReviewComment, ReviewVerdict, Task, TaskEvent, VerificationResult } from '#shared';
import { verificationState, type CheckState } from './checks.ts';
import { linesLabel } from './comments.ts';

export type TimelineKind = 'run' | 'commit' | 'checks' | 'diffmap' | 'review' | 'pr' | 'signoff' | 'blocker' | 'changes' | 'comment' | 'failed' | 'worktree' | 'merged';

/** How a sign-off or blocker was resolved. */
export interface Outcome {
  readonly status: InboxItem['status'];
  /** The chosen option's label. */
  readonly choice: string | null;
  readonly note: string | null;
  readonly by: string | null;
  readonly at: string | null;
}

export type TimelineBody =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'checks'; readonly checks: ReadonlyArray<{ command: string; state: CheckState; summary: string }> }
  | { readonly type: 'review'; readonly review: ReviewVerdict }
  | {
      readonly type: 'changes';
      readonly note: string | null;
      readonly comments: readonly ReviewComment[];
      /** Every time it was sent, the worker did not get it. */
      readonly undelivered: boolean;
    }
  | { readonly type: 'comment'; readonly comment: ReviewComment }
  | { readonly type: 'outcome'; readonly title: string; readonly outcome: Outcome | null };

export interface TimelineRow {
  readonly key: string;
  readonly kind: TimelineKind;
  readonly at: string;
  /** An actor id (see `formatActor`), and the provider it ran on when the record says so. */
  readonly actor: string;
  readonly provider: string | null;
  readonly sentence: string;
  /** Shown after the sentence in mono (a model, a commit). */
  readonly detail: string | null;
  readonly tone: 'neutral' | 'good' | 'warn' | 'bad';
  readonly body: TimelineBody | null;
}

const VERDICT: Record<ReviewVerdict['verdict'], { sentence: string; tone: TimelineRow['tone'] }> = {
  approve: { sentence: 'approved the change', tone: 'good' },
  request_changes: { sentence: 'requested changes', tone: 'bad' },
  flag_human: { sentence: 'flagged the change for you', tone: 'warn' },
};

const RUN_REASON = { run: '', retry: ' with the failed checks', changes: ' to make the requested changes' } as const;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

type Draft = Omit<TimelineRow, 'provider' | 'detail' | 'tone' | 'body'> & Partial<TimelineRow>;
const row = (r: Draft): TimelineRow => ({ provider: null, detail: null, tone: 'neutral', body: null, ...r });

function checksRow(key: string, at: string, checks: Array<{ command: string; state: CheckState; summary: string }>): TimelineRow {
  const failed = checks.filter((c) => c.state === 'fail').length;
  const skipped = checks.filter((c) => c.state === 'skip').length;
  const result = failed > 0 ? `${failed} failed` : skipped > 0 ? `${skipped} skipped` : checks.length === 1 ? 'passed' : 'all passed';
  return row({
    key,
    kind: 'checks',
    at,
    actor: 'system',
    sentence: `ran ${plural(checks.length, 'check')}: ${result}`,
    tone: failed > 0 ? 'bad' : skipped > 0 ? 'warn' : 'good',
    body: { type: 'checks', checks },
  });
}

function reviewRow(key: string, at: string, review: ReviewVerdict): TimelineRow {
  const verdict = VERDICT[review.verdict];
  return row({
    key,
    kind: 'review',
    at,
    actor: `agent:reviewer:${review.reviewerFamily}`,
    provider: review.reviewerProvider,
    sentence: `${verdict.sentence}${review.findings.length > 0 ? ` · ${plural(review.findings.length, 'finding')}` : ''}`,
    detail: review.reviewerModel,
    tone: verdict.tone,
    body: { type: 'review', review },
  });
}

function outcomeOf(item: InboxItem): Outcome {
  return {
    status: item.status,
    choice: item.options.find((o) => o.id === item.chosenOption)?.label ?? item.chosenOption,
    note: item.resolutionNote?.trim() || null,
    by: item.resolvedBy,
    at: item.resolvedAt,
  };
}

function itemRow(key: string, at: string, kind: 'signoff' | 'blocker', title: string, item: InboxItem | undefined): TimelineRow {
  return row({
    key,
    kind,
    at,
    actor: item?.requestedBy ?? 'system',
    sentence: kind === 'signoff' ? 'asked for sign-off' : 'raised a blocker',
    tone: kind === 'signoff' ? 'neutral' : 'warn',
    body: { type: 'outcome', title, outcome: item ? outcomeOf(item) : null },
  });
}

/** One event as a row; null for kinds that belong to the run log or to another event's row. */
function eventRow(
  event: TaskEvent,
  task: Task,
  items: ReadonlyMap<string, InboxItem>,
  requested: (run: number) => { comments: ReviewComment[]; undelivered: boolean },
): TimelineRow | null {
  const base = { key: event.id, at: event.at };
  switch (event.kind) {
    case 'run_started':
      return row({
        ...base,
        kind: 'run',
        actor: 'agent:worker',
        provider: event.data.provider,
        sentence: `started run ${event.run}${RUN_REASON[event.data.reason]}`,
        detail: event.data.model,
      });
    case 'commit':
      return row({
        ...base,
        kind: 'commit',
        actor: 'agent:worker',
        sentence: event.data.committed ? `committed ${plural(event.data.files, 'file')}` : 'made no new commit',
        detail: event.data.committed ? (event.data.sha?.slice(0, 7) ?? null) : null,
      });
    case 'diffmap':
      return row({
        ...base,
        kind: 'diffmap',
        actor: 'agent:orchestrator',
        sentence: `drew the Diffmap · ${plural(event.data.nodes, 'stop')}`,
        body: event.text ? { type: 'text', text: event.text } : null,
      });
    case 'review': {
      const review = task.reviews.find((r) => r.id === event.data.reviewId);
      if (review) return reviewRow(event.id, event.at, review);
      const verdict = VERDICT[event.data.verdict];
      return row({
        ...base,
        kind: 'review',
        actor: `agent:reviewer:${event.data.family}`,
        provider: event.data.provider,
        sentence: verdict.sentence,
        detail: event.data.model,
        tone: verdict.tone,
        body: event.text ? { type: 'text', text: event.text } : null,
      });
    }
    case 'pr':
      return row({ ...base, kind: 'pr', actor: 'system', sentence: `${event.data.action === 'opened' ? 'opened' : 'pushed to'} PR #${event.data.number}` });
    case 'signoff':
      return itemRow(event.id, event.at, event.data.itemKind, event.text, items.get(event.data.inboxId));
    case 'changes_requested': {
      const item = event.data.inboxId === null ? undefined : items.get(event.data.inboxId);
      const { comments, undelivered } = requested(event.run);
      return row({
        ...base,
        kind: 'changes',
        actor: item?.resolvedBy ?? 'human:local',
        sentence: `requested changes${comments.length > 0 ? ` · ${plural(comments.length, 'comment')}` : ''}`,
        tone: 'warn',
        body: event.data.note !== null || comments.length > 0 || undelivered ? { type: 'changes', note: event.data.note, comments, undelivered } : null,
      });
    }
    case 'merge_dropped':
      return row({
        ...base,
        kind: 'failed',
        actor: 'system',
        sentence: 'did not merge the change',
        detail: event.data.headSha.slice(0, 7),
        tone: event.level === 'error' ? 'bad' : 'warn',
        body: event.text ? { type: 'text', text: event.text } : null,
      });
    case 'worktree_kept':
      return row({ ...base, kind: 'worktree', actor: 'system', sentence: 'kept the worktree', tone: 'warn', body: { type: 'text', text: event.text } });
    case 'worktree_removed': {
      const { files, commits } = event.data;
      const lost = [...(files > 0 ? [plural(files, 'uncommitted file')] : []), ...(commits > 0 ? [plural(commits, 'commit')] : [])];
      return row({ ...base, kind: 'worktree', actor: 'human:local', sentence: `removed the worktree${lost.length > 0 ? ` with ${lost.join(' and ')}` : ''}` });
    }
    case 'failed':
      return row({
        ...base,
        kind: 'failed',
        actor: 'system',
        sentence: event.run === 0 ? `the run failed during ${event.data.phase}` : `run ${event.run} failed during ${event.data.phase}`,
        tone: 'bad',
        body: event.text ? { type: 'text', text: event.text } : null,
      });
    case 'merged':
      return row({
        ...base,
        kind: 'merged',
        actor: 'system',
        sentence: `${task.prNumber === null ? 'merged the change' : `merged PR #${task.prNumber}`}${event.data.override ? ' over its review' : ''}`,
        detail: event.data.headSha?.slice(0, 7) ?? null,
        tone: 'good',
      });
    case 'verification': // grouped by run below
    case 'log':
    case 'tool':
    case 'agent_text':
    case 'agent_thought':
    case 'feedback_sent': // part of the request it belongs to
    case 'feedback_returned':
      return null;
  }
}

const eventCheck = (e: Extract<TaskEvent, { kind: 'verification' }>) => ({
  command: e.data.command,
  state: verificationState(e.data),
  // The event's text is "<command>: <summary>".
  summary: e.text.startsWith(`${e.data.command}: `) ? e.text.slice(e.data.command.length + 2) : e.text,
});

const recordCheck = (v: VerificationResult) => ({ command: v.command, state: verificationState(v), summary: v.summary });

/**
 * A task's history, oldest first: its milestones, comments and sign-offs. What happened before events were recorded
 * is taken from the task's own records. `events` is the whole log; `inboxItems` are this project's, resolved ones too.
 */
export function buildTimeline(
  events: readonly TaskEvent[],
  comments: readonly ReviewComment[],
  inboxItems: readonly InboxItem[],
  task: Task,
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const items = new Map(
    inboxItems
      .filter((i) => i.entityId === task.id && (i.entityType === 'task' || i.entityType === 'pr') && i.kind !== 'decision')
      .map((i) => [i.id, i]),
  );
  const byId = new Map(comments.map((c) => [c.id, c]));
  const returned = new Set(events.flatMap((e) => (e.kind === 'feedback_returned' ? [e.run] : [])));
  /** The comments the request of `run` sent, also when a later run had to send them again; what it tried to send until one did. */
  const requested = (run: number) => {
    const sends = events.flatMap((e) => (e.kind === 'feedback_sent' && e.data.requestRun === run ? [{ run: e.run, ids: e.data.commentIds }] : []));
    const delivered = sends.filter((s) => !returned.has(s.run));
    const undelivered = sends.length > 0 && delivered.length === 0;
    const ids = new Set((undelivered ? sends : delivered).flatMap((s) => s.ids));
    return { comments: [...ids].map((id) => byId.get(id)).filter((c) => c !== undefined), undelivered };
  };

  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.kind === 'verification') {
      // One row for a run's checks, which are written one after another.
      const group = [event];
      for (let next = events[i + 1]; next?.kind === 'verification' && next.run === event.run; next = events[i + 1]) {
        group.push(next);
        i += 1;
      }
      rows.push(checksRow(event.id, event.at, group.map(eventCheck)));
      continue;
    }
    const added = eventRow(event, task, items, requested);
    if (added) rows.push(added);
  }

  for (const c of comments) {
    rows.push(
      row({
        key: c.id,
        kind: 'comment',
        at: c.createdAt,
        actor: c.authorId,
        sentence: 'commented on',
        detail: `${c.file}:${linesLabel(c)}`,
        body: { type: 'comment', comment: c },
      }),
    );
  }

  // Before events existed.
  if (task.verifications.length > 0 && !events.some((e) => e.kind === 'verification')) {
    const at = task.verifications.map((v) => v.ranAt).sort()[0]!;
    rows.push(checksRow('record-checks', at, task.verifications.map(recordCheck)));
  }
  for (const review of task.reviews) {
    if (!events.some((e) => e.kind === 'review' && e.data.reviewId === review.id)) rows.push(reviewRow(review.id, review.createdAt, review));
  }
  for (const item of items.values()) {
    if (item.kind === 'decision' || events.some((e) => e.kind === 'signoff' && e.data.inboxId === item.id)) continue;
    rows.push(itemRow(item.id, item.createdAt, item.kind, item.title, item));
  }

  // ISO times sort as text; rows of the same moment keep the order they were added in.
  return rows.map((r, i) => ({ r, i })).sort((a, b) => (a.r.at < b.r.at ? -1 : a.r.at > b.r.at ? 1 : a.i - b.i)).map(({ r }) => r);
}
