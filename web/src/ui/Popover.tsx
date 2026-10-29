// Popover and Menu: a trigger plus a floating panel. Closes on outside click, Escape (focus returns to the trigger)
// or when content calls `close`. Menus get arrow-key / Home / End navigation between their items.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './Button.tsx';

const ITEM = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';
const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export interface PopoverProps {
  trigger: (p: { open: boolean; toggle: () => void }) => ReactNode;
  children: (close: () => void) => ReactNode;
  /** Which edge of the trigger the panel aligns to. */
  align?: 'left' | 'right';
  /** Open upwards (e.g. from the composer). */
  up?: boolean;
  className?: string;
  panelClassName?: string;
  /** 'menu' = list of actions (arrow-key navigation); 'dialog' = a small form. */
  kind?: 'menu' | 'dialog';
  label?: string;
}

export function Popover({ trigger, children, align = 'right', up, className, panelClassName, kind = 'menu', label }: PopoverProps) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const triggerEl = () => wrap.current?.firstElementChild as HTMLElement | null;

  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerEl()?.focus());
  }, []);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      const p = panel.current;
      if (!p) return;
      const first = kind === 'menu'
        ? (p.querySelector<HTMLElement>('[aria-checked="true"]') ?? p.querySelector<HTMLElement>(ITEM))
        : p.querySelector<HTMLElement>(FOCUSABLE);
      first?.focus();
    });
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) close(false); };
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(raf); document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, kind, close]);

  const onPanelKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab' && kind === 'menu') { close(false); return; }
    if (kind !== 'menu' || !(e.target as HTMLElement).matches(ITEM)) return;
    const items = [...(panel.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];
    const i = items.indexOf(e.target as HTMLElement);
    const go = (n: number) => { e.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
  };

  return (
    <div className={cx('popover-wrap', className)} ref={wrap}>
      {trigger({ open, toggle: () => setOpen(v => !v) })}
      {open && (
        <div ref={panel} className={cx('popover', kind === 'menu' && 'menu', align === 'left' && 'align-left', up && 'up', panelClassName)}
          role={kind === 'menu' ? 'menu' : 'dialog'} aria-label={label} onKeyDown={onPanelKey}>
          {children(() => close())}
        </div>
      )}
    </div>
  );
}

/** A menu is a Popover of kind 'menu'. Items are `<MenuItem>` (or buttons with role="menuitem…"). */
export function Menu(props: Omit<PopoverProps, 'kind'>) {
  return <Popover {...props} kind="menu" />;
}

export function MenuItem({ children, onClick, danger, checked, radio, description, disabled }: {
  children: ReactNode; onClick: () => void; danger?: boolean; checked?: boolean; radio?: boolean; description?: ReactNode; disabled?: boolean;
}) {
  return (
    <button type="button" role={radio ? 'menuitemradio' : checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
      aria-checked={radio || checked !== undefined ? !!checked : undefined} disabled={disabled}
      className={cx('menu-item', danger && 'is-danger', description != null && 'has-desc')} onClick={onClick}>
      {radio && <span className="menu-radio" aria-hidden="true" />}
      <span className="menu-item-text">
        <span className="menu-item-label">{children}</span>
        {description != null && <span className="menu-item-desc">{description}</span>}
      </span>
    </button>
  );
}

export function MenuSeparator() { return <div className="menu-sep" role="separator" />; }

/** Non-interactive heading inside a menu. */
export function MenuSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return <div className="menu-section" role="group"><div className="menu-section-title">{title}</div>{children}</div>;
}
