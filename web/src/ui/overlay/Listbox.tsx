// Listbox family (docs/DESIGN.md → Overlays): one row model for every list of choices.
//  - Listbox:       an inline listbox (↑ ↓ Home End, typeahead, Enter/Space); single or multiple selection.
//  - Select:        replaces <select>: a trigger button + a Listbox in a popover.
//  - MultiSelect:   a Listbox with check marks for several values, plus an optional footer (the composer's "To").
//  - ComboboxPopup: the rows only, driven by a text field that keeps focus (the composer's @mentions).
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../Button.tsx';
import { Icon } from '../Icon.tsx';
import { Check, Popover, RowContent } from './Popover.tsx';
import { lastInputWasKeyboard, useAnchoredPosition } from './layers.ts';
import type { Placement } from './position.ts';

export interface ListOption<V extends string = string> {
  value: V;
  label: ReactNode;
  /** Plain text for typeahead and the trigger's accessible name (defaults to `label` when it is a string). */
  text?: string;
  /** Same-line muted text (e.g. a model id). */
  secondary?: ReactNode;
  /** Second line. */
  description?: ReactNode;
  leading?: ReactNode;
  disabled?: boolean;
  /** Shown as the description of a disabled option. */
  reason?: string;
  /** Options with the same group are listed under that heading, in order of first appearance. */
  group?: string;
}

export const optionText = (o: ListOption) => o.text ?? (typeof o.label === 'string' ? o.label : String(o.value));

// ---------------------------------------------------------------- rows

export function ListboxView<V extends string>({ id, options, active, isSelected, onHover, onPick, label, mono, checks = true }: {
  id: string; options: ListOption<V>[]; active: number; isSelected: (v: V) => boolean;
  onHover: (i: number) => void; onPick: (i: number) => void; label?: string; mono?: boolean;
  /** Reserve the trailing check-mark slot (off for suggestion lists, which have no selection). */
  checks?: boolean;
}) {
  let lastGroup: string | undefined;
  return (
    <>
      {options.map((o, i) => {
        const head = o.group !== undefined && o.group !== lastGroup ? o.group : null;
        lastGroup = o.group;
        const selected = isSelected(o.value);
        return (
          <div key={o.value} role="presentation">
            {head != null && <div className="lb-group-label" role="presentation">{head}</div>}
            <div id={`${id}-o${i}`} role="option" aria-selected={selected} aria-disabled={o.disabled || undefined}
              className={cx('lb-row', i === active && 'is-active', o.disabled && 'is-disabled', mono && 'mono-secondary')}
              onPointerMove={() => { if (!o.disabled && i !== active) onHover(i); }}
              onMouseDown={e => e.preventDefault()}
              onClick={() => { if (!o.disabled) onPick(i); }}>
              <RowContent leading={o.leading} label={o.label} secondary={o.secondary}
                description={o.disabled && o.reason ? o.reason : o.description}
                trailing={checks ? <Check on={selected} /> : undefined} />
            </div>
          </div>
        );
      })}
      {!options.length && <div className="lb-empty" role="presentation">{label ? `No ${label.toLowerCase()} available` : 'Nothing to choose'}</div>}
    </>
  );
}

function nextEnabled<V extends string>(options: ListOption<V>[], from: number, dir: 1 | -1) {
  for (let k = 1; k <= options.length; k++) {
    const i = (from + dir * k + options.length * 2) % options.length;
    if (!options[i].disabled) return i;
  }
  return from;
}

/** Keyboard model shared by Listbox and ComboboxPopup callers. Returns true when the key was handled. */
export function listKey<V extends string>(e: KeyboardEvent, options: ListOption<V>[], active: number, setActive: (i: number) => void, pick: (i: number) => void) {
  if (!options.length) return false;
  const first = nextEnabled(options, -1, 1), last = nextEnabled(options, options.length, -1);
  switch (e.key) {
    case 'ArrowDown': setActive(active < 0 ? first : nextEnabled(options, active, 1)); break;
    case 'ArrowUp': setActive(active < 0 ? last : nextEnabled(options, active, -1)); break;
    case 'Home': setActive(first); break;
    case 'End': setActive(last); break;
    case 'Enter': case ' ': if (active >= 0 && !options[active]?.disabled) pick(active); else return false; break;
    default: return false;
  }
  e.preventDefault();
  return true;
}

// ---------------------------------------------------------------- Listbox

export interface ListboxProps<V extends string> {
  options: ListOption<V>[];
  label: string;
  /** Single selection. */
  value?: V | null;
  onChange?: (v: V) => void;
  /** Multiple selection. */
  values?: V[];
  onToggle?: (v: V) => void;
  /** When opened from the keyboard, start with the selected row active. */
  activeSelected?: boolean;
  autoFocus?: boolean;
  className?: string;
  mono?: boolean;
}

export function Listbox<V extends string>({ options, label, value, onChange, values, onToggle, activeSelected, autoFocus, className, mono }: ListboxProps<V>) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const multiple = !!values;
  // The row keyboard users start on: the selected value, or the first chosen one in a multi-select.
  const selIndex = multiple ? options.findIndex(o => values!.includes(o.value)) : options.findIndex(o => o.value === value);
  // Keyboard users land on the selected row; after a pointer open nothing is highlighted (the check mark shows the value).
  const [active, setActive] = useState(() => (activeSelected && lastInputWasKeyboard()
    ? (selIndex >= 0 ? selIndex : nextEnabled(options, -1, 1)) : -1));
  const typed = useRef({ text: '', at: 0 });
  useEffect(() => { if (autoFocus) ref.current?.focus({ preventScroll: true }); }, [autoFocus]);
  useEffect(() => { ref.current?.querySelector(`#${CSS.escape(`${id}-o${active}`)}`)?.scrollIntoView({ block: 'nearest' }); }, [active, id]);
  const isSelected = (v: V) => (multiple ? values!.includes(v) : v === value);
  const pick = (i: number) => {
    const o = options[i];
    if (!o || o.disabled) return;
    setActive(i);
    if (multiple) onToggle?.(o.value); else onChange?.(o.value);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (active < 0 && selIndex >= 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setActive(selIndex); return; }
    if (listKey(e, options, active, setActive, pick)) return;
    // Typeahead: exact prefix match on the option text (case-insensitive), next match after the active row.
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      typed.current = { text: (now - typed.current.at > 600 ? '' : typed.current.text) + e.key.toLowerCase(), at: now };
      const q = typed.current.text;
      const order = options.map((_, k) => (active + 1 + k) % options.length);
      const hit = order.find(k => !options[k].disabled && optionText(options[k]).toLowerCase().startsWith(q))
        ?? order.find(k => !options[k].disabled && optionText(options[k]).toLowerCase().startsWith(q[0]));
      if (hit !== undefined) { e.preventDefault(); setActive(hit); }
    }
  };
  return (
    <div ref={ref} role="listbox" tabIndex={0} aria-label={label} aria-multiselectable={multiple || undefined}
      aria-activedescendant={active >= 0 ? `${id}-o${active}` : undefined} className={cx('listbox', className)} onKeyDown={onKey}>
      <ListboxView id={id} options={options} active={active} isSelected={isSelected} onHover={setActive} onPick={pick} label={label} mono={mono} />
    </div>
  );
}

// ---------------------------------------------------------------- Select

export interface SelectProps<V extends string> {
  value: V | '' | null;
  onChange: (v: V) => void;
  options: ListOption<V>[];
  /** Accessible name (the visible label lives in the surrounding Field). */
  label: string;
  placeholder?: string;
  size?: 'sm' | 'md';
  disabled?: boolean;
  className?: string;
  placement?: Placement;
  /** Show the selected option's secondary text in the trigger. */
  showSecondary?: boolean;
  /** Secondary text in a monospace face (ids). */
  mono?: boolean;
}

export function Select<V extends string>({ value, onChange, options, label, placeholder = 'Choose…', size = 'md', disabled, className,
  placement = 'bottom-start', showSecondary, mono }: SelectProps<V>) {
  const sel = options.find(o => o.value === value);
  return (
    <Popover kind="listbox" label={label} placement={placement} matchWidth
      trigger={({ open, triggerProps }) => (
        <button type="button" {...triggerProps} disabled={disabled}
          onKeyDown={e => { if (!open && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); triggerProps.onClick(); } else triggerProps.onKeyDown(e); }}
          aria-label={`${label}: ${sel ? optionText(sel) : placeholder}`}
          className={cx('select-trigger', size === 'sm' && 'is-sm', !sel && 'is-placeholder', mono && 'mono-secondary', className)}>
          {sel?.leading != null && <span className="select-lead">{sel.leading}</span>}
          <span className="select-value">{sel ? sel.label : placeholder}</span>
          {showSecondary && sel?.secondary != null && <span className="select-secondary">{sel.secondary}</span>}
          <span className="select-chevron" aria-hidden="true"><Icon name="chevronDown" size={14} /></span>
        </button>
      )}>
      {close => <Listbox options={options} label={label} value={sel?.value ?? null} activeSelected autoFocus mono={mono}
        onChange={v => { close(); if (v !== value) onChange(v); }} />}
    </Popover>
  );
}

// ---------------------------------------------------------------- MultiSelect

export function MultiSelect<V extends string>({ trigger, options, values, onToggle, label, footer, placement = 'top-start' }: {
  trigger: Parameters<typeof Popover>[0]['trigger'];
  options: ListOption<V>[]; values: V[]; onToggle: (v: V) => void; label: string;
  footer?: (close: () => void) => ReactNode; placement?: Placement;
}) {
  return (
    <Popover kind="listbox" label={label} placement={placement} trigger={trigger} panelClassName="multiselect-panel">
      {close => (
        <>
          <Listbox options={options} label={label} values={values} onToggle={onToggle} activeSelected autoFocus />
          {footer && <div className="lb-foot">{footer(close)}</div>}
        </>
      )}
    </Popover>
  );
}

// ---------------------------------------------------------------- ComboboxPopup

/**
 * The suggestion list of a combobox whose text field keeps focus. The field owns the keyboard (use `listKey`) and sets
 * aria-controls / aria-activedescendant to `${id}` / `${id}-o${active}`.
 */
export function ComboboxPopup<V extends string>({ id, anchor, open, options, active, onHover, onPick, label, placement = 'top-start' }: {
  id: string; anchor: () => HTMLElement | null; open: boolean; options: ListOption<V>[]; active: number;
  onHover: (i: number) => void; onPick: (i: number) => void; label: string; placement?: Placement;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const visible = open && options.length > 0;
  const { style } = useAnchoredPosition(visible, anchor, panel, placement);
  const opts = useMemo(() => options, [options]);
  if (!visible) return null;
  return createPortal(
    <div ref={panel} id={id} role="listbox" aria-label={label} className="overlay-panel listbox-panel combobox-panel" style={style}>
      <ListboxView id={id} options={opts} active={active} isSelected={() => false} onHover={onHover} onPick={onPick} checks={false} />
    </div>,
    document.body,
  );
}
