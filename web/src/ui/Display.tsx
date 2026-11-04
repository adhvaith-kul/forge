// Display components: Tabs, Status, RoleMark, Banner, Toast, EmptyState.
import { forwardRef, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Button, cx } from './Button.tsx';
import { Icon, RoleGlyph } from './Icon.tsx';
import type { RoleIcon } from '../roleIcons.ts';
import { initials, participantFill, participantInk } from '../lib.ts';

/** Tabs with roving tabindex: one tab stop, arrow keys move between tabs. */
export function Tabs<T extends string>({ items, value, onChange, label, className }: {
  /** `count`: something waits for the owner (actionable); `dot`: something unseen (not a count). */
  items: { id: T; label: ReactNode; count?: number; dot?: boolean; dotLabel?: string }[]; value: T; onChange: (id: T) => void; label: string; className?: string;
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
          {t.dot && <span className="tab-dot" role="img" aria-label={t.dotLabel ?? 'unseen changes'} />}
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

/** A participant's name in their colour (the AA text variant); strong. The colour is the only per-participant style. */
export function ParticipantName({ color, children, className, tip }: { color?: string; children: ReactNode; className?: string; tip?: string }) {
  const ink = color ? participantInk(color) : undefined;
  return <span className={cx('pname', className)} style={ink ? ({ '--pc': ink } as CSSProperties) : undefined} data-tip={tip}>{children}</span>;
}

/**
 * A participant's role mark (docs/DESIGN.md → Participants): a small rounded square tinted with the participant's colour,
 * holding the Lucide icon of its role (`icon`, an explicit field) in the participant's name colour; initials when it has
 * no icon. Sizes: 18–24px (never smaller, so initials stay readable). Decorative: the name is always next to it.
 */
export function RoleMark({ p, size = 20 }: { p: { name: string; color?: string; icon?: RoleIcon | null }; size?: 18 | 20 | 24 }) {
  const fill = participantFill(p.color);
  const style = { width: size, height: size, '--pf': fill ?? 'var(--ink-3)', '--pc': participantInk(p.color) ?? 'var(--ink-2)' } as CSSProperties;
  if (p.icon) return <span className="role-mark" aria-hidden="true" style={style}><RoleGlyph icon={p.icon} size={Math.round(size * 0.7)} /></span>;
  return (
    <span className="role-mark role-mark-initials" aria-hidden="true" style={{ ...style, fontSize: Math.max(10, Math.round(size * 0.55)) }}>
      {initials(p.name)}
    </span>
  );
}

/** An 8px dot in the participant's colour, where the name is right beside it (the message box's To: chip). */
export function ParticipantDot({ color }: { color?: string }) {
  return <span className="participant-dot" aria-hidden="true" style={{ background: participantFill(color) }} />;
}

/**
 * The one section heading: "── Title (count)", optional muted meta, actions on the right. `as` sets the heading level.
 * Cards use it for their header too, so a card and a section read the same.
 */
export function SectionHeader({ title, count, meta, actions, as: Tag = 'h3', id, className }: {
  title: ReactNode; count?: number | null; meta?: ReactNode; actions?: ReactNode; as?: 'h2' | 'h3' | 'h4'; id?: string; className?: string;
}) {
  return (
    <div className={cx('section-h', className)}>
      <Tag className="section-h-title" id={id}>{title}{count != null && <span className="section-h-count">{count}</span>}</Tag>
      {meta && <span className="section-h-meta">{meta}</span>}
      {actions && <span className="section-h-actions">{actions}</span>}
    </div>
  );
}

export interface CardProps {
  /** Header title (a SectionHeader); omit for a card that draws its own header row as `header`. */
  title?: ReactNode; count?: number | null; meta?: ReactNode; actions?: ReactNode;
  /** A custom header row instead of the SectionHeader (e.g. an avatar and state, or a back button). */
  header?: ReactNode;
  /** A second header line, the same in every card that has one (e.g. "updated … ago" + refresh). */
  sub?: ReactNode;
  footer?: ReactNode; children?: ReactNode;
  className?: string; label?: string; headingId?: string; headingAs?: 'h2' | 'h3' | 'h4'; as?: 'section' | 'article' | 'aside' | 'div';
}
/**
 * The one card: a framed block with a header (SectionHeader or a custom row), an optional second line, a body and an
 * optional footer pinned to the bottom. Cards in a CardRow stretch to the tallest, so cards that share a row match.
 */
export const Card = forwardRef<HTMLElement, CardProps>(function Card(
  { title, count, meta, actions, header, sub, footer, children, className, label, headingId, headingAs = 'h2', as = 'section' }, ref,
) {
  const Tag = as as 'section';
  return (
    <Tag ref={ref} className={cx('card', className)} aria-label={label}>
      {header ?? (title != null && <SectionHeader as={headingAs} title={title} count={count} meta={meta} actions={actions} id={headingId} className="card-head" />)}
      {sub && <div className="card-sub">{sub}</div>}
      <div className="card-body">{children}</div>
      {footer && <footer className="card-foot">{footer}</footer>}
    </Tag>
  );
});

/** A small kind label ("ticket", "decision", "protected"): a chip, never brackets (brackets mean an action). */
export function Tag({ children, tone, tip }: { children: ReactNode; tone?: 'warn' | 'info' | 'accent'; tip?: string }) {
  return <span className={cx('tag', tone && `tag-${tone}`)} data-tip={tip}>{children}</span>;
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

/** A toast; with `onUndo`, an Undo button at its end (Linear's and Gmail's undo toast). */
export function Toast({ kind, text, onUndo }: { kind: 'error' | 'info'; text: string; onUndo?: () => void }) {
  return (
    <div className={cx('toast', kind === 'error' && 'toast-error', onUndo && 'has-undo')} role={kind === 'error' ? 'alert' : 'status'}>
      <span className="toast-text">{text}</span>
      {onUndo && <Button size="sm" className="toast-undo" onClick={onUndo}>Undo</Button>}
    </div>
  );
}

/**
 * An empty area is an invitation to act: say what goes here and offer the action. `inline` is a list's or card's empty
 * state (Linear's): one ink-2 line (the title, then the text) and its one action, at the start, no centring; `error`
 * colours the text as an error.
 */
export function EmptyState({ icon, title, children, action, className, inline, error }: {
  icon?: string; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string; inline?: boolean; error?: boolean;
}) {
  if (inline) return (
    <div className={cx('empty', 'empty-inline', error && 'empty-error', className)} role={error ? 'status' : undefined}>
      <p className="empty-line">
        {icon && <Icon name={icon} size={16} />}
        {title && <span className="empty-title">{title}{children ? '.' : ''}</span>}{title && children ? ' ' : ''}
        {children && <span className="empty-text">{children}</span>}
      </p>
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
  return (
    <div className={cx('empty', error && 'empty-error', className)} role={error ? 'status' : undefined}>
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

/**
 * A reading region (docs/DESIGN.md → Density): replies, knowledge text, wrap-up summaries. Grid density stays for
 * structure, but here lines get 1.5 rows and blocks one blank row between them, up to the reading measure. `rule` (a
 * participant colour) draws a 1px left rule in that colour's text variant — a reply's frame, instead of a box.
 */
export function Prose({ children, rule, className }: { children: ReactNode; rule?: string; className?: string }) {
  const ink = rule ? participantInk(rule) : undefined;
  return <div className={cx('prose', ink && 'has-rule', className)} style={ink ? ({ '--pc': ink } as CSSProperties) : undefined}>{children}</div>;
}

/**
 * Content cut after a fixed number of lines (measured on the element: its height against its own line height), with
 * "Show N more lines" / "Show less". `expanded` is owned by the caller so it can be remembered (e.g. per message).
 */
export function Collapsible({ rows, expanded, onToggle, children, enabled = true }: {
  rows: number; expanded: boolean; onToggle: (expanded: boolean) => void; children: ReactNode; enabled?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState(0);
  const [limit, setLimit] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !enabled) { setHidden(0); return; }
    const measure = () => {
      const probe = el.querySelector<HTMLElement>('.md') ?? el;
      const lh = parseFloat(getComputedStyle(probe).lineHeight) || 20;
      const max = rows * lh;
      const total = el.scrollHeight;
      // Cut only when more than one line would be hidden (never "Show 1 more line" for a line that would fit).
      if (total <= max + lh) { setHidden(0); return; }
      // Cut at the bottom of the last whole line inside the limit (a rect no taller than one line is a line or a piece of one) (code blocks and block gaps are not multiples of
      // — code blocks and block gaps are not multiples of the prose line, so rows × line height alone can cut a line in half.
      const top = el.getBoundingClientRect().top;
      const range = document.createRange();
      range.selectNodeContents(el);
      let cut = 0;
      for (const rect of range.getClientRects()) {
        const bottom = rect.bottom - top;
        if (rect.height > 0 && rect.height <= lh && bottom <= max && bottom > cut) cut = bottom;
      }
      if (!cut) cut = max;
      setLimit(Math.ceil(cut));
      setHidden(Math.ceil((total - cut) / lh));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rows, enabled, children]);
  const cut = hidden > 0 && !expanded;
  return (
    <>
      <div ref={box} className={cx('collapsible', cut && 'is-cut')} style={cut && limit ? { maxHeight: limit } : undefined}>{children}</div>
      {hidden > 0 && (
        <Button variant="more" size="sm" className="collapsible-toggle" aria-expanded={expanded} onClick={() => onToggle(!expanded)}>
          {expanded ? 'Show less' : `Show ${hidden} more line${hidden === 1 ? '' : 's'}`}
        </Button>
      )}
    </>
  );
}

/**
 * "How to read this": the one way a view explains its glyphs and groupings (legends are never always on). The toggle
 * sits in the view's toolbar or card actions; the panel goes where the view puts it. HelpDisclosure keeps both together.
 */
export function HelpToggle({ open, onToggle, controls, label = 'How to read this' }: { open: boolean; onToggle: (open: boolean) => void; controls?: string; label?: string }) {
  return <Button variant="more" size="sm" aria-expanded={open} aria-controls={controls} onClick={() => onToggle(!open)}>{label}</Button>;
}
export function HelpPanel({ id, children }: { id?: string; children: ReactNode }) {
  return <div id={id} className="help-panel" role="note">{children}</div>;
}
export function HelpDisclosure({ label, children }: { label?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <>{<HelpToggle open={open} onToggle={setOpen} controls={id} label={label} />}{open && <HelpPanel id={id}>{children}</HelpPanel>}</>;
}

/**
 * One setting (ChatGPT's and Claude's settings): the label (and its hint) on the left, the control on the right, in a
 * 48px row; rows are divided by hairlines. Narrow: the control goes under the label.
 */
export function SettingRow({ label, hint, tip, children }: { label: ReactNode; hint?: ReactNode; tip?: string; children: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-label">
        <span className="field-label" data-tip={tip}>{label}</span>
        {hint && <span className="field-hint">{hint}</span>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}
