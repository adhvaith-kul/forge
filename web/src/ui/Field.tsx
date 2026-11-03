// Form controls: Field (label + control + hint/error), Checkbox, Switch, RadioGroup, Stepper, Segmented, RoleIconPicker.
import { cloneElement, isValidElement, useEffect, useId, useState, type InputHTMLAttributes, type ReactElement, type ReactNode } from 'react';
import { cx } from './Button.tsx';
import { Icon } from './Icon.tsx';
import { RoleMark } from './Display.tsx';
import { ROLE_ICONS, ROLE_ICON_LABEL, type RoleIcon } from '../roleIcons.ts';

/** Wraps one input/select/textarea with its label, a hint and an error. */
export function Field({ label, hint, error, children, className, leading }: {
  label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; className?: string;
  /** A control at the input's left edge (the project icon button). The label then names the input by id, so it never
   *  wraps (and so never activates) the leading control. */
  leading?: ReactNode;
}) {
  const id = useId();
  if (leading && isValidElement(children)) {
    const input = children as ReactElement<{ id?: string }>;
    const inputId = input.props.id ?? id;
    return (
      <div className={cx('field', !!error && 'has-error', className)}>
        <label className="field-label" htmlFor={inputId}>{label}</label>
        <div className="field-row">{leading}{cloneElement(input, { id: inputId })}</div>
        {error ? <span className="field-error" role="alert">{error}</span> : hint ? <span className="field-hint">{hint}</span> : null}
      </div>
    );
  }
  return (
    <label className={cx('field', !!error && 'has-error', className)}>
      <span className="field-label">{label}</span>
      {children}
      {error ? <span className="field-error" role="alert">{error}</span> : hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

type BoxProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: ReactNode; description?: ReactNode };

export function Checkbox({ label, description, className, ...rest }: BoxProps) {
  return (
    <label className={cx('checkbox', className)}>
      <input type="checkbox" {...rest} />
      <span className="checkbox-text">
        <span>{label}</span>
        {description && <span className="checkbox-desc">{description}</span>}
      </span>
    </label>
  );
}

export function Switch({ label, description, className, ...rest }: BoxProps) {
  return (
    <label className={cx('switch', className)}>
      <input type="checkbox" role="switch" {...rest} />
      <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
      <span className="checkbox-text">
        <span>{label}</span>
        {description && <span className="checkbox-desc">{description}</span>}
      </span>
    </label>
  );
}

/** Whole-number input with − / + buttons. ↑ ↓ step; the value is clamped to [min, max] when committed. */
export function Stepper({ value, onChange, min, max, label, size = 'md', disabled }: {
  value: number; onChange: (n: number) => void; min: number; max: number; label: string; size?: 'sm' | 'md'; disabled?: boolean;
}) {
  const clampN = (n: number) => Math.max(min, Math.min(max, Math.round(n)));
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (n: number) => { const c = clampN(Number.isFinite(n) ? n : value); setDraft(String(c)); if (c !== value) onChange(c); };
  return (
    <span className={cx('stepper', size === 'sm' && 'is-sm')} role="group" aria-label={label}>
      <button type="button" className="stepper-btn" aria-label={`Decrease ${label.toLowerCase()}`} disabled={disabled || value <= min}
        onClick={() => commit(value - 1)}><Icon name="minus" size={12} /></button>
      <input className="stepper-input" inputMode="numeric" aria-label={label} value={draft} disabled={disabled}
        onChange={e => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
        onBlur={() => commit(parseInt(draft, 10))}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); commit(parseInt(draft, 10)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); commit(value + 1); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); commit(value - 1); }
        }} />
      <button type="button" className="stepper-btn" aria-label={`Increase ${label.toLowerCase()}`} disabled={disabled || value >= max}
        onClick={() => commit(value + 1)}><Icon name="plus" size={12} /></button>
    </span>
  );
}

/** Two or three exclusive options (radio group). ← → move and select. */
export function Segmented<V extends string>({ value, onChange, options, label, disabled }: {
  value: V; onChange: (v: V) => void; options: { value: V; label: ReactNode; disabled?: boolean }[]; label: string; disabled?: boolean;
}) {
  const enabled = options.filter(o => !o.disabled && !disabled);
  const move = (dir: 1 | -1, from: V) => {
    const i = enabled.findIndex(o => o.value === from);
    const next = enabled[(i + dir + enabled.length) % enabled.length];
    if (next) { onChange(next.value); requestAnimationFrame(() => document.getElementById(`seg-${label}-${next.value}`)?.focus()); }
  };
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map(o => (
        <button key={o.value} id={`seg-${label}-${o.value}`} type="button" role="radio" aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1} disabled={disabled || o.disabled}
          onClick={() => onChange(o.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); move(1, o.value); }
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); move(-1, o.value); }
          }}>{o.label}</button>
      ))}
    </div>
  );
}

/** A short vertical choice inside a form (e.g. "Applies to"). Native radios: ↑ ↓ move, the label is clickable. */
export function RadioGroup<V extends string>({ value, onChange, options, label }: {
  value: V; onChange: (v: V) => void; label: string; options: { value: V; label: ReactNode; description?: ReactNode; disabled?: boolean }[];
}) {
  const name = useId();
  return (
    <fieldset className="radio-group">
      <legend className="field-label">{label}</legend>
      {options.map(o => (
        <label key={o.value} className={cx('radio', o.disabled && 'is-disabled')}>
          <input type="radio" name={name} value={o.value} checked={o.value === value} disabled={o.disabled} onChange={() => onChange(o.value)} />
          <span className="checkbox-text">
            <span>{o.label}</span>
            {o.description && <span className="checkbox-desc">{o.description}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * A participant's role icon: the fixed list drawn as the marks themselves, plus "Initials" (no icon), in a small grid.
 * Native radios, so Tab enters the group and the arrow keys move the choice; each mark's name is its label and tooltip.
 */
export function RoleIconPicker({ value, onChange, name, color, label = 'Icon' }: {
  value: RoleIcon | null; onChange: (v: RoleIcon | null) => void; name: string; color?: string; label?: string;
}) {
  const group = useId();
  const options: { value: RoleIcon | null; label: string }[] = [
    ...ROLE_ICONS.map(i => ({ value: i, label: ROLE_ICON_LABEL[i] })), { value: null, label: 'Initials' },
  ];
  return (
    <fieldset className="role-picker">
      <legend className="field-label">{label}</legend>
      <div className="role-picker-grid">
        {options.map(o => (
          <label key={o.value ?? 'initials'} className="role-picker-option" data-tip={o.label}>
            <input type="radio" name={group} checked={o.value === value} onChange={() => onChange(o.value)} aria-label={o.label} />
            <RoleMark p={{ name, color, icon: o.value }} size={24} />
          </label>
        ))}
      </div>
    </fieldset>
  );
}
