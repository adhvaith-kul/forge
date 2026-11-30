import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { cn, focusRing } from './cn.ts';

/**
 * The 44px bar on top of every pane, separated from the content by one hairline.
 * Left: title or breadcrumb. Right: compact actions.
 */
export function TopBar({
  children,
  actions,
  className,
}: {
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--line)] px-4',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 text-[13px]">{children}</div>
      {actions !== undefined && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}

/** `Project / Space / Item` trail used in top bars. The last segment is the current page. */
export function Breadcrumb({ items }: { items: ReactNode[] }) {
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5">
      {items.map((item, i) => {
        const last = i === items.length - 1;
        return (
          <span key={i} className={cn('min-w-0 items-center gap-1.5', last ? 'flex' : 'hidden shrink-0 sm:flex')}>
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

export interface TabItem<V extends string> {
  value: V;
  label: ReactNode;
  count?: number;
  icon?: ReactNode;
}

/** GitHub-style underline tabs on a hairline. */
export function Tabs<V extends string>({
  items,
  value,
  onChange,
  className,
  dense = false,
  'aria-label': ariaLabel,
}: {
  items: Array<TabItem<V>>;
  value: V;
  onChange: (value: V) => void;
  className?: string;
  /** Tighter padding and plain-text counts, for narrow side bars. */
  dense?: boolean;
  'aria-label': string;
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className={cn('flex items-stretch overflow-x-auto', dense ? 'gap-0.5' : 'gap-1', className)}>
      {items.map((t) => {
        const active = t.value === value;
        return (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(t.value)}
            className={cn(
              'relative -mb-px inline-flex shrink-0 items-center border-b-2 text-[13px] transition-colors duration-150 [&_svg]:size-3.5',
              dense ? 'gap-1 px-1.5' : 'gap-1.5 px-2',
              focusRing,
              active
                ? 'border-[var(--ink)] font-medium text-[var(--ink)]'
                : 'border-transparent text-[var(--ink-3)] hover:text-[var(--ink)]',
            )}
          >
            {t.icon}
            {t.label}
            {t.count !== undefined && dense && (
              <span className={cn('font-mono text-[11px] tabular-nums', active ? 'text-[var(--ink-2)]' : 'text-[var(--ink-3)]')}>{t.count}</span>
            )}
            {t.count !== undefined && !dense && (
              <span
                className={cn(
                  'min-w-[18px] rounded-full px-1.5 text-center font-mono text-[10.5px] leading-[17px]',
                  active ? 'bg-[var(--sel-bg)] text-[var(--ink)]' : 'bg-[var(--surface-hover)] text-[var(--ink-3)]',
                )}
              >
                {t.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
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

/** "Back" link shown above a detail pane when the master list is hidden on narrow screens. */
export function BackButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--ink-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] lg:hidden [&_svg]:size-3.5',
        focusRing,
      )}
    >
      <ArrowLeft />
      {label}
    </button>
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
