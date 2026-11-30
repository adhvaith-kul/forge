import type { ReactNode } from 'react';
import { cn } from './cn.ts';

/** `Project / Space / Item` trail used in top bars. The last segment is the current page. */
export function Breadcrumb({ items }: { items: ReactNode[] }) {
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5">
      {items.map((item, i) => {
        const last = i === items.length - 1;
        return (
          <span key={i} className={cn('min-w-0 items-center gap-1.5', last ? 'flex' : 'hidden max-w-[16rem] sm:flex')}>
            {i > 0 && <span className="hidden text-[var(--ink-3)] sm:inline">/</span>}
            <span
              aria-current={last ? 'page' : undefined}
              className={cn('truncate', last ? 'font-medium text-[var(--ink)]' : 'text-[var(--ink-3)]')}
            >
              {item}
            </span>
          </span>
        );
      })}
    </nav>
  );
}

/**
 * Flat section inside a pane: an optional small heading row and content, separated from the
 * next section by a hairline. Never a card.
 */
export function PaneSection({
  title,
  icon,
  aside,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  icon?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn('border-b border-[var(--line)] px-4 py-4 last:border-b-0', className)}>
      {title !== undefined && (
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)] [&_svg]:size-3.5">
            {icon}
            {title}
          </h3>
          {aside}
        </div>
      )}
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

/** Quiet centered placeholder for empty panes. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-16 text-center', className)}>
      {icon && <div className="mb-3 text-[var(--ink-3)] [&_svg]:size-5">{icon}</div>}
      <div className="text-sm font-medium text-[var(--ink)]">{title}</div>
      {children && <div className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--ink-3)]">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** Small colored dot for inline status counts. */
export function Dot({ color, className }: { color: string; className?: string }) {
  return <span aria-hidden className={cn('inline-block size-1.5 shrink-0 rounded-full', className)} style={{ background: color }} />;
}

/** GitHub-settings-style section: heading + description, content below, hairline between sections. */
export function SettingsSection({
  title,
  description,
  aside,
  children,
}: {
  title: string;
  description?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-b border-[var(--line)] py-8 last:border-b-0">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-[var(--ink)]">{title}</h2>
          {description !== undefined && <p className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">{description}</p>}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}
