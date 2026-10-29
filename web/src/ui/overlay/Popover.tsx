// Popover: a trigger plus an anchored, portalled panel (docs/DESIGN.md → Overlays). Three kinds:
//  - menu:    a list of actions (MenuItem*); ↑ ↓ Home End move, Tab closes.
//  - dialog:  a small form; Tab cycles inside.
//  - listbox: hosts a <Listbox> (Select, MultiSelect); the listbox takes focus.
// Escape (topmost layer only) and outside clicks close it; Escape and choosing an item return focus to the trigger.
// Opening with the keyboard focuses the first / selected item; opening with the pointer focuses the panel itself.
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../Button.tsx';
import { Icon } from '../Icon.tsx';
import { FOCUSABLE, LayerContext, isTopLayer, lastInputWasKeyboard, pushLayer, useAnchoredPosition, useLayerOwnership } from './layers.ts';
import type { Placement } from './position.ts';

const ITEM = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';

export type PopoverKind = 'menu' | 'dialog' | 'listbox';

export interface TriggerProps {
  ref: (el: HTMLElement | null) => void;
  onClick: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  'aria-haspopup': 'menu' | 'dialog' | 'listbox';
  'aria-expanded': boolean;
  'aria-controls'?: string;
}

export interface PopoverProps {
  trigger: (p: { open: boolean; triggerProps: TriggerProps }) => ReactNode;
  children: (close: () => void) => ReactNode;
  kind?: PopoverKind;
  /** Accessible name of the panel. */
  label?: string;
  placement?: Placement;
  /** Fixed panel width in px (dialog popovers). */
  width?: number;
  /** Panel at least as wide as the trigger (selects). */
  matchWidth?: boolean;
  panelClassName?: string;
  /** Controlled open state (submenus). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Set on submenus: ← closes the panel. */
  submenu?: boolean;
}

interface MenuCtx { closeAll: () => void; openSub: string | null; setOpenSub: (id: string | null) => void }
const MenuContext = createContext<MenuCtx | null>(null);

export function Popover({ trigger, children, kind = 'menu', label, placement = 'bottom-end', width, matchWidth, panelClassName,
  open: openProp, onOpenChange, submenu }: PopoverProps) {
  const [inner, setInner] = useState(false);
  const open = openProp ?? inner;
  const setOpen = useCallback((v: boolean) => { if (openProp === undefined) setInner(v); onOpenChange?.(v); }, [openProp, onOpenChange]);
  const triggerEl = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const layer = useRef(Symbol('popover')).current;
  const panelId = useId();
  const parentMenu = useContext(MenuContext);
  const [openSub, setOpenSub] = useState<string | null>(null);
  const { owner, contains } = useLayerOwnership(panel, open);
  const { style, ready, placement: used } = useAnchoredPosition(open, () => triggerEl.current, panel, placement, { matchWidth });

  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    setOpenSub(null);
    if (restoreFocus) triggerEl.current?.focus({ preventScroll: true });
  }, [setOpen]);

  // Layer: Escape closes the topmost layer only; a pointer down outside this layer (and its children) closes it.
  useEffect(() => {
    if (!open) return;
    const pop = pushLayer(layer);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || !isTopLayer(layer)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    };
    const onDown = (e: globalThis.PointerEvent) => {
      const t = e.target as Node;
      if (triggerEl.current?.contains(t) || contains(t)) return;
      close(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => { pop(); document.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onDown); };
    // `contains` reads refs; only `open` matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Initial focus once the panel is positioned.
  useEffect(() => {
    if (!open || !ready) return;
    const p = panel.current;
    if (!p) return;
    let target: HTMLElement | null = null;
    if (kind === 'listbox') target = p.querySelector<HTMLElement>('[role="listbox"]');
    else if (lastInputWasKeyboard()) {
      target = kind === 'menu'
        ? p.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ?? p.querySelector<HTMLElement>(ITEM)
        : p.querySelector<HTMLElement>('[data-autofocus]') ?? p.querySelector<HTMLElement>(FOCUSABLE);
    }
    (target ?? p).focus({ preventScroll: true });
    // Only when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ready]);

  const onPanelKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== panel.current && !panel.current?.contains(e.target as Node)) return; // events bubbling from child portals
    if (e.key === 'Tab') {
      if (kind === 'dialog') {
        const items = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter(el => el.offsetParent !== null);
        if (!items.length) { e.preventDefault(); return; }
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        return;
      }
      e.preventDefault();
      close();
      return;
    }
    if (kind !== 'menu') return;
    if (submenu && e.key === 'ArrowLeft') { e.preventDefault(); close(); return; }
    const items = [...(panel.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => { e.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
    if (e.key === 'ArrowDown') go(i < 0 ? 0 : i + 1);
    else if (e.key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
  };

  const triggerProps: TriggerProps = {
    ref: el => { triggerEl.current = el; },
    onClick: () => (open ? close() : setOpen(true)),
    onKeyDown: e => {
      if (open) return;
      if (e.key === 'ArrowDown' || (kind !== 'dialog' && e.key === 'ArrowUp')) { e.preventDefault(); setOpen(true); }
    },
    'aria-haspopup': kind,
    'aria-expanded': open,
    'aria-controls': open ? panelId : undefined,
  };

  const menuCtx: MenuCtx = {
    closeAll: () => { if (parentMenu) { close(false); parentMenu.closeAll(); } else close(); },
    openSub, setOpenSub,
  };

  return (
    <>
      {trigger({ open, triggerProps })}
      {open && createPortal(
        <LayerContext.Provider value={owner}>
          <MenuContext.Provider value={menuCtx}>
            <div ref={panel} id={panelId} role={kind === 'listbox' ? 'presentation' : kind} aria-label={kind === 'listbox' ? undefined : label}
              tabIndex={-1} data-placement={used}
              className={cx('overlay-panel', kind === 'menu' && 'menu-panel', kind === 'dialog' && 'pop-panel', kind === 'listbox' && 'listbox-panel', panelClassName)}
              style={{ ...style, width }} onKeyDown={onPanelKey}>
              {children(() => close())}
            </div>
          </MenuContext.Provider>
        </LayerContext.Provider>,
        document.body,
      )}
    </>
  );
}

/** A menu is a Popover of kind 'menu'. */
export function Menu(props: Omit<PopoverProps, 'kind'>) {
  return <Popover {...props} kind="menu" />;
}

// ---------------------------------------------------------------- shared row model

/** One row of a menu, select, listbox or picker: [leading] label + secondary / description [trailing]. */
export function RowContent({ leading, label, secondary, description, trailing }: {
  leading?: ReactNode; label: ReactNode; secondary?: ReactNode; description?: ReactNode; trailing?: ReactNode;
}) {
  return (
    <>
      {leading != null && <span className="lb-lead">{leading}</span>}
      <span className="lb-text">
        <span className="lb-line">
          <span className="lb-label">{label}</span>
          {secondary != null && <span className="lb-secondary">{secondary}</span>}
        </span>
        {description != null && <span className="lb-desc">{description}</span>}
      </span>
      {trailing != null && <span className="lb-trail">{trailing}</span>}
    </>
  );
}

/** Trailing check mark: the only "selected" indicator (the slot is kept so rows align). */
export function Check({ on }: { on: boolean }) {
  return <span className={cx('lb-check', on && 'is-on')} aria-hidden="true"><Icon name="check" size={14} /></span>;
}

const focusOnHover = (e: PointerEvent<HTMLElement>) => {
  if (document.activeElement !== e.currentTarget && !(e.currentTarget as HTMLButtonElement).disabled) e.currentTarget.focus({ preventScroll: true });
};

// ---------------------------------------------------------------- menu items

interface ItemProps {
  children: ReactNode;
  onSelect: () => void;
  description?: ReactNode;
  secondary?: ReactNode;
  leading?: ReactNode;
  disabled?: boolean;
  /** Keep the menu open after choosing (e.g. a mode whose settings appear below). */
  keepOpen?: boolean;
}

function useItemSelect(onSelect: () => void, keepOpen?: boolean) {
  const ctx = useContext(MenuContext);
  return () => {
    if (!keepOpen) ctx?.closeAll();
    onSelect();
  };
}

function useLeaveSubmenu() {
  const ctx = useContext(MenuContext);
  return (e: PointerEvent<HTMLElement>) => { focusOnHover(e); ctx?.setOpenSub(null); };
}

export function MenuItem({ children, onSelect, description, secondary, leading, disabled, keepOpen, danger, trailing }: ItemProps & { danger?: boolean; trailing?: ReactNode }) {
  const select = useItemSelect(onSelect, keepOpen);
  const hover = useLeaveSubmenu();
  return (
    <button type="button" role="menuitem" disabled={disabled} className={cx('lb-row', danger && 'is-danger')} onPointerMove={hover} onClick={select}>
      <RowContent leading={leading} label={children} secondary={secondary} description={description} trailing={trailing} />
    </button>
  );
}

export function MenuItemRadio({ children, onSelect, checked, description, secondary, leading, disabled, keepOpen }: ItemProps & { checked: boolean }) {
  const select = useItemSelect(onSelect, keepOpen);
  const hover = useLeaveSubmenu();
  return (
    <button type="button" role="menuitemradio" aria-checked={checked} disabled={disabled} className="lb-row" onPointerMove={hover} onClick={select}>
      <RowContent leading={leading} label={children} secondary={secondary} description={description} trailing={<Check on={checked} />} />
    </button>
  );
}

export function MenuItemCheckbox({ children, onSelect, checked, description, secondary, leading, disabled, keepOpen = true }: ItemProps & { checked: boolean }) {
  const select = useItemSelect(onSelect, keepOpen);
  const hover = useLeaveSubmenu();
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} disabled={disabled} className="lb-row" onPointerMove={hover} onClick={select}>
      <RowContent leading={leading} label={children} secondary={secondary} description={description} trailing={<Check on={checked} />} />
    </button>
  );
}

export function MenuSeparator() { return <div className="lb-sep" role="separator" />; }

/** Labelled group of items. The label is a quiet sentence-case heading, not an item. */
export function MenuGroup({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      {label && <div className="lb-group-label" aria-hidden="true">{label}</div>}
      {children}
    </div>
  );
}

/** An item that opens a nested menu to the side (→ / Enter / click / hover; ← or Escape closes it). */
export function Submenu({ label, value, children, disabled }: { label: ReactNode; value?: ReactNode; children: ReactNode; disabled?: boolean }) {
  const ctx = useContext(MenuContext);
  const id = useId();
  const open = ctx?.openSub === id;
  const setOpen = (v: boolean) => ctx?.setOpenSub(v ? id : null);
  return (
    <Popover kind="menu" submenu placement="right-start" open={open} onOpenChange={setOpen}
      trigger={({ triggerProps }) => (
        <button type="button" role="menuitem" disabled={disabled} className="lb-row has-sub"
          ref={triggerProps.ref} aria-haspopup="menu" aria-expanded={open} aria-controls={triggerProps['aria-controls']}
          onClick={() => setOpen(!open)}
          onPointerMove={e => { focusOnHover(e); if (!open) setOpen(true); }}
          onKeyDown={e => { if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setOpen(true); } }}>
          <RowContent label={label} trailing={<>{value != null && <span className="lb-value">{value}</span>}<Icon name="chevron" size={14} /></>} />
        </button>
      )}>
      {() => children}
    </Popover>
  );
}

/** A group of controls under a list inside a popover (e.g. the mode's turn settings). `label` names it for assistive tech. */
export function PopoverSection({ label, children }: { label: string; children: ReactNode }) {
  return <div className="pop-section" role="group" aria-label={label}>{children}</div>;
}
