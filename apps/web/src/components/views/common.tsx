import { useCallback, useMemo, useState, type ReactNode } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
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
import { Badge, Button, Notice, cn, type Tone } from '../ui/index.ts';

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

export const INBOX_KIND: Record<InboxKind, { label: string; tone: Tone; Icon: LucideIcon; color: string }> = {
  decision: { label: 'Decision', tone: 'draft', Icon: Scale, color: 'var(--draft)' },
  signoff: { label: 'Sign-off', tone: 'approved', Icon: GitPullRequest, color: 'var(--approved)' },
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

export function Md({
  children,
  className,
  headingIds,
}: {
  children: string;
  className?: string;
  /** Source line → anchor id for `##`/`###` headings (see `headingIdsByLine`); headings not in the map get no id. */
  headingIds?: ReadonlyMap<number, string>;
}) {
  const components = useMemo<Components | undefined>(() => {
    if (!headingIds) return undefined;
    const heading = (Tag: 'h2' | 'h3') =>
      function Heading({ node, children }: ExtraProps & { children?: ReactNode }) {
        const line = node?.position?.start.line;
        return <Tag id={line === undefined ? undefined : headingIds.get(line)}>{children}</Tag>;
      };
    return { h2: heading('h2'), h3: heading('h3') };
  }, [headingIds]);
  return (
    <div className={cn('prose-al', className)}>
      <Markdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </Markdown>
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
