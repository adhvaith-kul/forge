import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from './cn.ts';

/**
 * `surface` is a top-level panel on the canvas; `inset` is a block nested inside a surface.
 * Padding is fixed per variant so every card on a screen lines up.
 */
export function Card({
  variant = 'surface',
  padded = true,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { variant?: 'surface' | 'inset'; padded?: boolean }) {
  return (
    <div
      className={cn(
        'border border-[var(--line)]',
        variant === 'surface' ? 'rounded-xl bg-[var(--surface)]' : 'rounded-lg bg-[var(--canvas)]',
        padded && (variant === 'surface' ? 'p-4' : 'p-3'),
        className,
      )}
      {...props}
    />
  );
}

/** Title row for a Card: heading + optional description on the left, actions on the right. */
export function CardHeader({
  title,
  description,
  icon,
  actions,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-x-3 gap-y-2', className)}>
      <div className="min-w-0 space-y-0.5">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)] [&_svg]:size-4 [&_svg]:shrink-0">
          {icon}
          {title}
        </h2>
        {description !== undefined && <div className="text-xs leading-snug text-[var(--ink-2)]">{description}</div>}
      </div>
      {actions !== undefined && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Page title block used at the top of every space. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div className="min-w-0 space-y-1">
        <h1 className="text-lg font-semibold tracking-tight text-[var(--ink)]">{title}</h1>
        {description !== undefined && <p className="text-xs leading-relaxed text-[var(--ink-2)]">{description}</p>}
      </div>
      {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Small uppercase section label used above lists. */
export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('px-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-3)]', className)}>{children}</div>
  );
}
