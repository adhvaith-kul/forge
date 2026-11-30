import type { ReactNode } from 'react';
import { cn } from './cn.ts';

/**
 * Label + control + optional hint, with a fixed 6px rhythm between label and control.
 * Renders a <label> so clicking the text focuses the control it wraps.
 */
export function Field({
  label,
  hint,
  aside,
  children,
  className,
}: {
  label: ReactNode;
  /** Secondary text under the control. */
  hint?: ReactNode;
  /** Right-aligned text on the label row (e.g. a live value). */
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="flex items-baseline justify-between gap-2 text-xs font-medium text-[var(--ink)]">
        <span>{label}</span>
        {aside !== undefined && <span className="font-mono font-normal text-[var(--ink-2)]">{aside}</span>}
      </span>
      {children}
      {hint !== undefined && <span className="text-[11px] leading-snug text-[var(--ink-3)]">{hint}</span>}
    </label>
  );
}
