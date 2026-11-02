// Interactive primitives every screen reuses (docs/DESIGN.md → Components and roles). Screens never hand-write a
// <button>: an action is Button/IconButton, a navigation is LinkButton, a list or tree row is RowButton, a compact
// trigger is Chip, a choice among cards is OptionCard. Meters and chart swatches have one component each.
import React, { forwardRef, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { cx } from './Button.tsx';

type BtnAttrs = ButtonHTMLAttributes<HTMLButtonElement>;

/**
 * Navigation to another place (a document, message, item or view). `inline` (default) is underlined accent text, for a
 * link inside prose or an explicit link button; `row` is an item's name in a list, table or tree (ink, no underline, a
 * hover background — navigation rows are rows, not underlined text); `title` is a strong title that turns accent on
 * hover; `block` is a whole block (quote, callout, chip) whose look comes from its own class — still a link in role.
 */
export const LinkButton = forwardRef<HTMLButtonElement, BtnAttrs & { look?: 'inline' | 'row' | 'title' | 'block'; size?: 'sm' | 'md'; muted?: boolean; wrap?: boolean }>(function LinkButton(
  { look = 'inline', size = 'md', muted, wrap, className, type = 'button', ...rest }, ref,
) {
  const cls = cx('link-btn', `link-${look}`, size === 'sm' && 'is-sm', muted && 'is-muted', wrap && 'is-wrap', className);
  if (wrap) {
    // A span with button behaviour, so a long link wraps with the sentence it sits in (a <button> box cannot break).
    const { onClick, children, disabled, ...attrs } = rest;
    return (
      <span role="button" tabIndex={disabled ? -1 : 0} aria-disabled={disabled || undefined} className={cls}
        {...(attrs as React.HTMLAttributes<HTMLSpanElement>)}
        onClick={disabled ? undefined : (onClick as unknown as React.MouseEventHandler<HTMLSpanElement>)}
        onKeyDown={e => { if (!disabled && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); (e.currentTarget as HTMLElement).click(); } }}>{children}</span>
    );
  }
  return <button ref={ref} type={type} className={cls} {...rest} />;
});

/**
 * A row in a list or tree: full width, hover tint, the selection colour when `selected` or `current`. Layout comes
 * from the caller's class; role, aria and data attributes pass through unchanged.
 */
export const RowButton = forwardRef<HTMLButtonElement, BtnAttrs & { selected?: boolean; current?: boolean; expanded?: boolean }>(function RowButton(
  { selected, current, expanded, className, type = 'button', ...rest }, ref,
) {
  return (
    <button ref={ref} type={type} aria-current={current ? 'true' : undefined} aria-expanded={expanded}
      className={cx('row-btn', (selected || current) && 'is-selected', className)} {...rest} />
  );
});

/** A compact trigger in a header or toolbar (recipient picker, participant badge, project switcher, usage meter). */
export const Chip = forwardRef<HTMLButtonElement, BtnAttrs & { tone?: 'default' | 'inverse' }>(function Chip(
  { tone = 'default', className, type = 'button', ...rest }, ref,
) {
  return <button ref={ref} type={type} className={cx('chip', tone === 'inverse' && 'chip-inverse', className)} {...rest} />;
});

/** One choice among several shown as cards (or compact rows): role=radio, checked state from the component. */
export function OptionCard({ checked, compact, className, children, ...rest }: BtnAttrs & { checked: boolean; compact?: boolean; children: ReactNode }) {
  return (
    <button type="button" role="radio" aria-checked={checked} className={cx('option-card', compact && 'is-compact', checked && 'on', className)} {...rest}>
      {children}
    </button>
  );
}

export type MeterTone = 'accent' | 'neutral' | 'warn' | 'danger';
/**
 * A gauge drawn as cells (▮▮▮▯). `value` is 0–100; `size="sm"` is the header gauge. The fill width is the only
 * inline style in the app's meters (dynamic geometry).
 */
export function Meter({ value, tone = 'accent', size = 'md', label, className }: {
  value: number; tone?: MeterTone; size?: 'sm' | 'md'; label?: string; className?: string;
}) {
  const v = Math.min(100, Math.max(0, value));
  return (
    <span className={cx('meter', size === 'sm' && 'meter-sm', `meter-${tone}`, className)}
      {...(label ? { role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(v), 'aria-label': label } : { 'aria-hidden': true })}>
      <span className="meter-fill" style={{ width: `${v}%` } as CSSProperties} />
    </span>
  );
}

/** Chart series order: 1 Claude, 2 ChatGPT, 3 OpenRouter, 4 fake (colours from the palette, never the rank). */
export const SERIES = ['claude-cli', 'chatgpt', 'openrouter', 'fake'] as const;
/** The provider's series colour as a small swatch (legends, table rows, chart tooltips). */
export function SeriesSwatch({ provider }: { provider: string }) {
  const i = SERIES.indexOf(provider as typeof SERIES[number]);
  return <i className="series-swatch" data-series={i >= 0 ? i + 1 : undefined} aria-hidden="true" />;
}

/** Cards that share a row: equal heights; `cols` fixes the column count, otherwise columns fit the width. */
export function CardRow({ cols, children, className }: { cols?: 2 | 3; children: ReactNode; className?: string }) {
  return <div className={cx('card-row', cols && `card-row-${cols}`, className)}>{children}</div>;
}

/**
 * A run of short facts on one line (e.g. "attempt 1/2  output 1/3  Merged  1:40 AM"): one shared gap between items, wraps.
 * `tone="meta"` dims the whole line to ink-3: machine facts (hashes, diff stats, times) that support, not lead.
 */
export function MetaLine({ children, className, tone, as: Tag = 'span' }: { children: ReactNode; className?: string; tone?: 'meta'; as?: 'span' | 'p' }) {
  return <Tag className={cx('meta-line', tone && `tone-${tone}`, className)}>{children}</Tag>;
}

/** The chevron of an expandable row: right when closed, down when open (`open` undefined = no chevron, keeps the space). */
export function Twisty({ open, onClick }: { open: boolean | undefined; onClick?: (e: React.MouseEvent) => void }) {
  return <span className={cx('twisty', open && 'is-open', open === undefined && 'is-none')} aria-hidden="true" onClick={onClick} />;
}
