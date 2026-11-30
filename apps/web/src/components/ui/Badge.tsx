import type { ReactNode } from 'react';
import { cn } from './cn.ts';

export type Tone = 'neutral' | 'approved' | 'draft' | 'danger' | 'info' | 'merged' | 'cyan';

const TONES: Record<Tone, string> = {
  neutral: 'bg-[var(--sel-bg)] text-[var(--ink-2)]',
  approved: 'bg-[var(--approved-bg)] text-[var(--approved)]',
  draft: 'bg-[var(--draft-bg)] text-[var(--draft)]',
  danger: 'bg-[var(--danger-bg)] text-[var(--danger)]',
  info: 'bg-[var(--info-bg)] text-[var(--info)]',
  merged: 'bg-[var(--merged-bg)] text-[var(--merged)]',
  cyan: 'bg-[var(--cyan-bg)] text-[var(--cyan)]',
};

/** Small status pill. Color carries state only (approved / draft / danger / info), never decoration. */
export function Badge({
  tone = 'neutral',
  mono = false,
  children,
  className,
  title,
}: {
  tone?: Tone;
  mono?: boolean;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11px] font-medium leading-none [&_svg]:size-3',
        TONES[tone],
        mono && 'font-mono font-normal',
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Inline message strip (errors, notices, warnings) in the same state tones. */
export function Notice({
  tone = 'neutral',
  children,
  className,
  role,
  action,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  role?: 'alert' | 'status';
  action?: ReactNode;
}) {
  return (
    <div
      role={role}
      className={cn(
        'flex items-start justify-between gap-3 rounded-md px-3 py-2 text-xs leading-snug [&_svg]:size-3.5 [&_svg]:shrink-0',
        TONES[tone],
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2 [overflow-wrap:anywhere]">{children}</div>
      {action}
    </div>
  );
}
