// Display components: Tabs, Status, Avatar, Banner, Toast, EmptyState.
import { useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './Button.tsx';
import { Icon } from './Icon.tsx';
import { initials, participantFill } from '../lib.ts';

/** Tabs with roving tabindex: one tab stop, arrow keys move between tabs. */
export function Tabs<T extends string>({ items, value, onChange, label, className }: {
  items: { id: T; label: ReactNode; count?: number }[]; value: T; onChange: (id: T) => void; label: string; className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = items.findIndex(t => t.id === value);
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : step ? (i + step + items.length) % items.length : -1;
    if (to < 0) return;
    e.preventDefault();
    onChange(items[to].id);
    requestAnimationFrame(() => ref.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus());
  };
  return (
    <div className={cx('tabs', className)} role="tablist" aria-label={label} ref={ref} onKeyDown={onKey}>
      {items.map(t => (
        <button key={t.id} type="button" role="tab" aria-selected={t.id === value} tabIndex={t.id === value ? 0 : -1}
          className={cx('tab', t.id === value && 'is-selected')} onClick={() => onChange(t.id)}>
          {t.label}
          {!!t.count && <span className="tab-count">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export type StatusKind = 'draft' | 'approved' | 'review' | 'error' | 'neutral' | 'progress';

/** A short status word in its status colour, optionally with a dot. Status colour is used for status only. */
export function Status({ kind, children, dot, tip }: { kind: StatusKind; children: ReactNode; dot?: boolean; tip?: string }) {
  return (
    <span className={cx('status', `status-${kind}`)} data-tip={tip}>
      {kind === 'progress' ? <span className="spinner" aria-hidden="true" /> : dot && <span className="status-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Avatar({ name, color, size = 28, owner }: { name: string; color?: string; size?: number; owner?: boolean }) {
  return (
    <span className={cx('avatar', owner && 'avatar-owner')} aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * (owner ? 0.34 : 0.4)), background: owner ? undefined : participantFill(color) }}>
      {owner ? 'You' : initials(name)}
    </span>
  );
}

/** Full-width message above content: what happened and what to do. */
export function Banner({ tone = 'warn', children, actions }: { tone?: 'warn' | 'danger' | 'info'; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className={cx('banner', `banner-${tone}`)} role={tone === 'info' ? 'status' : 'alert'}>
      <span className="banner-text">{children}</span>
      {actions && <span className="banner-actions">{actions}</span>}
    </div>
  );
}

export function Toast({ kind, text }: { kind: 'error' | 'info'; text: string }) {
  return <div className={cx('toast', kind === 'error' && 'toast-error')} role={kind === 'error' ? 'alert' : 'status'}>{text}</div>;
}

/** An empty area is an invitation to act: say what goes here and offer the action. */
export function EmptyState({ icon, title, children, action, className }: {
  icon?: string; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string;
}) {
  return (
    <div className={cx('empty', className)}>
      {icon && <span className="empty-icon" aria-hidden="true"><Icon name={icon} size={20} /></span>}
      {title && <p className="empty-title">{title}</p>}
      {children && <div className="empty-text">{children}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

/**
 * Claude's working indicator: a text star cycling · ✢ ✳ ✶ ✻ ✽ and back (120 ms a frame), like Claude Code's own.
 * Text glyphs only. Shown only while a Claude participant or a Claude Code agent is working (explicit run/agent state);
 * other providers keep the shared spinner. With reduced motion it is a still ✻.
 */
export function ClaudeStar({ color, label }: { color?: string; label?: string }) {
  return <span className="claude-star" style={color ? ({ '--star': color } as CSSProperties) : undefined}
    role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}
