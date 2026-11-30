import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Circle,
  CircleDashed,
  CircleAlert,
  CircleDot,
  GitMerge,
  GitPullRequest,
  OctagonAlert,
  Scale,
  type LucideIcon,
} from 'lucide-react';
import type { InboxKind, TaskStatus } from '#shared';
import { Badge, Button, Notice, cn, focusRing, type Tone } from '../ui/index.ts';

// ---------------------------------------------------------------------------
// Explicit presentation maps (no inference)
// ---------------------------------------------------------------------------

export const TASK_STATUS: Record<TaskStatus, { label: string; tone: Tone; Icon: LucideIcon; color: string }> = {
  backlog: { label: 'Backlog', tone: 'neutral', Icon: CircleDashed, color: 'var(--ink-3)' },
  ready: { label: 'Ready', tone: 'info', Icon: Circle, color: 'var(--info)' },
  building: { label: 'Building', tone: 'draft', Icon: CircleDot, color: 'var(--draft)' },
  verifying: { label: 'Verifying', tone: 'draft', Icon: CircleDot, color: 'var(--draft)' },
  reviewing: { label: 'Reviewing', tone: 'draft', Icon: CircleDot, color: 'var(--draft)' },
  pr_open: { label: 'Awaiting merge', tone: 'approved', Icon: GitPullRequest, color: 'var(--approved)' },
  merged: { label: 'Merged', tone: 'merged', Icon: GitMerge, color: 'var(--merged)' },
  blocked: { label: 'Blocked', tone: 'danger', Icon: OctagonAlert, color: 'var(--danger)' },
};

/** Build rail groups, in display order. */
export const TASK_GROUPS: Array<{ label: string; statuses: TaskStatus[] }> = [
  { label: 'Awaiting Merge', statuses: ['pr_open'] },
  { label: 'In Progress', statuses: ['building', 'verifying', 'reviewing'] },
  { label: 'Ready', statuses: ['ready'] },
  { label: 'Blocked', statuses: ['blocked'] },
  { label: 'Backlog', statuses: ['backlog'] },
  { label: 'Merged', statuses: ['merged'] },
];

export const INBOX_KIND: Record<InboxKind, { label: string; tone: Tone; Icon: LucideIcon; color: string }> = {
  signoff: { label: 'Sign-off', tone: 'approved', Icon: GitPullRequest, color: 'var(--approved)' },
  decision: { label: 'Decision', tone: 'draft', Icon: Scale, color: 'var(--draft)' },
  blocker: { label: 'Blocker', tone: 'danger', Icon: OctagonAlert, color: 'var(--danger)' },
};

export function TaskStatusBadge({ status }: { status: TaskStatus }) {
  const meta = TASK_STATUS[status];
  return (
    <Badge tone={meta.tone}>
      <meta.Icon />
      {meta.label}
    </Badge>
  );
}

export function TaskStatusIcon({ status, className }: { status: TaskStatus; className?: string }) {
  const meta = TASK_STATUS[status];
  return <meta.Icon aria-label={meta.label} className={cn('size-3.5 shrink-0', className)} style={{ color: meta.color }} />;
}

// ---------------------------------------------------------------------------
// Flat list row: full-bleed, hairline-free, highlighted by background only
// ---------------------------------------------------------------------------

export function ListRow({
  active,
  onClick,
  children,
  className,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      className={cn(
        'w-full rounded-md px-2.5 py-2 text-left text-xs transition-colors duration-100',
        focusRing,
        active ? 'bg-[var(--sel-bg)] text-[var(--ink)]' : 'text-[var(--ink-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Small uppercase group heading for rails. */
export function RailLabel({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex h-7 items-center justify-between px-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">
      <span>{children}</span>
      {aside}
    </div>
  );
}

export function Md({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn('prose-al', className)}>
      <Markdown remarkPlugins={[remarkGfm]}>{children}</Markdown>
    </div>
  );
}

export function ErrorNotice({ message, onDismiss, className }: { message: string | null; onDismiss?: () => void; className?: string }) {
  if (!message) return null;
  return (
    <Notice
      tone="danger"
      role="alert"
      className={className}
      action={
        onDismiss && (
          <Button variant="ghost" size="sm" className="-my-1 h-6" onClick={onDismiss}>
            Dismiss
          </Button>
        )
      }
    >
      <CircleAlert className="mt-px" />
      <span>{message}</span>
    </Notice>
  );
}

/** Runs an async action with a busy flag and a captured error message. */
export function useGuarded() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

/**
 * Master–detail layout state.
 * Below `lg` the list shows until an item is opened, then the detail with a Back link.
 * At `lg`+ both show side by side, unless the shell collapsed the list (`listOpen` false, ⌘B).
 */
export function useNarrowDetail(listOpen = true) {
  const [showDetail, setShowDetail] = useState(false);
  return {
    showDetail,
    open: () => setShowDetail(true),
    back: () => setShowDetail(false),
    /** Classes for the master pane. */
    masterClass: listOpen ? (showDetail ? 'hidden lg:flex' : 'flex') : showDetail ? 'hidden' : 'flex lg:hidden',
    /** Classes for the detail pane. */
    detailClass: showDetail ? 'flex' : 'hidden lg:flex',
  };
}

/** A request from the shell (Command Palette) to select one item in a view. `seq` makes repeats distinct. */
export interface Reveal {
  id: string;
  seq: number;
}

/** Calls `select(id)` when the view mounts with, or later receives, a new reveal request. */
export function useReveal(reveal: Reveal | null | undefined, select: (id: string) => void) {
  const selectRef = useRef(select);
  selectRef.current = select;
  useEffect(() => {
    if (reveal) selectRef.current(reveal.id);
  }, [reveal?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.round(hr / 24);
  return `${d}d ago`;
}
