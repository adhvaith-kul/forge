// Button and IconButton — the only clickable controls in the app (besides menu items and links).
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Icon } from './Icon.tsx';

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/**
 * Roles (docs/DESIGN.md → Components and roles):
 *  - primary: the one main action of a view, card or dialog (filled in the accent)
 *  - secondary: every other action (outlined); `pressed` for toggles
 *  - danger: a destructive action (outlined, in the danger colour)
 *  (navigation to another place is LinkButton in ui/Primitives.tsx, never a Button)
 *  - more: shows or hides more of the same place (a chevron that turns, needs aria-expanded or aria-pressed)
 */
type Variant = 'primary' | 'positive' | 'secondary' | 'danger' | 'more';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: 'sm' | 'md';
  loading?: boolean;
  /** Toggle buttons: rendered pressed. */
  pressed?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', loading, pressed, className, type = 'button', disabled, children, ...rest }, ref,
) {
  return (
    <button ref={ref} type={type} disabled={disabled || loading} aria-busy={loading || undefined}
      aria-pressed={pressed === undefined ? undefined : pressed}
      className={cx('btn', `btn-${variant}`, size === 'sm' && 'btn-sm', pressed && 'is-pressed', className)} {...rest}>
      {loading && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
});

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** Accessible name, also shown as the tooltip (see TooltipLayer). */
  label: string;
  icon: string;
  size?: 'sm' | 'md';
  pressed?: boolean;
  /** Small count shown on the button (e.g. items to review). */
  count?: number;
  /** Tooltip text (defaults to `label`). */
  tip?: string;
  children?: ReactNode;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, size = 'md', pressed, count, className, type = 'button', tip, children, ...rest }, ref,
) {
  return (
    <button ref={ref} type={type} aria-label={label} data-tip={tip ?? label}
      aria-pressed={pressed === undefined ? undefined : pressed}
      className={cx('icon-btn', size === 'sm' && 'icon-btn-sm', pressed && 'is-pressed', className)} {...rest}>
      <Icon name={icon} size={size === 'sm' ? 14 : 16} />
      {!!count && <span className="icon-btn-count" aria-hidden="true">{count}</span>}
      {children}
    </button>
  );
});
