// A project's icon (docs/DESIGN.md → Project icons): the owner's chosen Lucide glyph in the chosen colour, wherever the
// project is listed. Like a role mark it is the owner's choice, not interface chrome, so it stays Lucide under every
// product icon theme. ProjectIconPicker is ChatGPT's project icon button: a 28px button showing the current icon that
// opens a popover with a row of colour swatches above a grid of icons.
import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import {
  DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON, PICKER_COLUMNS, PROJECT_COLORS, PROJECT_COLOR_LABEL, PROJECT_GLYPHS, PROJECT_ICONS,
  type ProjectColor, type ProjectIcon,
} from '../projectIcons.ts';
import { cx } from './Button.tsx';
import { Popover } from './overlay/Popover.tsx';

export interface ProjectLook { icon: ProjectIcon; color: ProjectColor }

/** A value outside the lists (never written by the API) draws the defaults rather than nothing. */
const known = (p: ProjectLook): ProjectLook => ({
  icon: PROJECT_GLYPHS[p.icon] ? p.icon : DEFAULT_PROJECT_ICON,
  color: (PROJECT_COLORS as readonly string[]).includes(p.color) ? p.color : DEFAULT_PROJECT_COLOR,
});

export function ProjectMark({ p, size = 16, label, className }: { p: ProjectLook; size?: number; label?: string; className?: string }) {
  const { icon, color } = known(p);
  const Glyph = PROJECT_GLYPHS[icon].glyph;
  const a11y = label ? { role: 'img' as const, 'aria-label': label } : { 'aria-hidden': true as const };
  return <Glyph className={cx('pm', `pm-${color}`, className)} size={size} strokeWidth={1.75} {...a11y} />;
}

/** The icon's and colour's names, e.g. "Rocket, blue" (the trigger's accessible name). */
export const projectLookLabel = (p: ProjectLook) => {
  const { icon, color } = known(p);
  return `${PROJECT_GLYPHS[icon].label}, ${PROJECT_COLOR_LABEL[color].toLowerCase()}`;
};

/**
 * One group of choices in a grid of PICKER_COLUMNS columns: radios with a roving tab stop on the chosen one. ← → move
 * along the row (wrapping), ↑ ↓ move by a row, Home End go to the ends; Enter or Space chooses the focused one.
 */
function ChoiceGrid<V extends string>({ label, items, value, onChoose, itemLabel, render, className, autoFocus }: {
  label: string; items: readonly V[]; value: V; onChoose: (v: V) => void; itemLabel: (v: V) => string;
  render: (v: V) => ReactNode; className?: string; autoFocus?: boolean;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(grid.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const n = buttons.length;
    const to = ({
      ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n,
      ArrowDown: i + PICKER_COLUMNS < n ? i + PICKER_COLUMNS : i, ArrowUp: i - PICKER_COLUMNS >= 0 ? i - PICKER_COLUMNS : i,
      Home: 0, End: n - 1,
    } as Record<string, number>)[e.key];
    if (to === undefined) return;
    e.preventDefault();
    buttons[to].focus();
  };
  return (
    <div ref={grid} role="radiogroup" aria-label={label} className={cx('pip-grid', className)} onKeyDown={onKey}>
      {items.map(v => (
        <button key={v} type="button" role="radio" aria-checked={v === value} aria-label={itemLabel(v)} data-tip={itemLabel(v)}
          tabIndex={v === value ? 0 : -1} data-autofocus={autoFocus && v === value ? true : undefined}
          className="pip-option" onClick={() => onChoose(v)}>
          {render(v)}
        </button>
      ))}
    </div>
  );
}

/**
 * A project's icon picker: a 28px button showing the current icon, opening a popover with the colours (a row of
 * swatches) above the icons (a grid, drawn in the chosen colour). Choosing keeps the popover open, so the colour and the
 * icon can both be set; Esc or a click outside closes it. Tab moves between the two groups.
 */
export function ProjectIconPicker({ value, onChange, label = 'Project icon' }: {
  value: ProjectLook; onChange: (v: ProjectLook) => void; label?: string;
}) {
  const v = known(value);
  const body = useRef<HTMLDivElement>(null);
  // Two groups, one tab stop each: Tab and Shift+Tab move to the other group's chosen item (the panel stays a trap).
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const stops = [...(body.current?.querySelectorAll<HTMLElement>('[role="radio"][tabindex="0"]') ?? [])];
    const at = stops.findIndex(s => s.closest('[role="radiogroup"]')?.contains(document.activeElement));
    if (stops.length < 2 || at < 0) return;
    e.preventDefault();
    e.stopPropagation();
    stops[(at + 1) % stops.length].focus();
  };
  return (
    <Popover kind="dialog" label={label} placement="bottom-start" panelClassName="pip-panel"
      trigger={({ triggerProps }) => (
        <button type="button" className="pip-trigger" {...triggerProps} aria-label={`${label}: ${projectLookLabel(v)}`} data-tip="Choose an icon">
          <ProjectMark p={v} />
        </button>
      )}>
      {() => (
        <div ref={body} className="pip-body" onKeyDown={onKey}>
          <ChoiceGrid label="Colour" className="pip-colors" items={PROJECT_COLORS} value={v.color} itemLabel={c => PROJECT_COLOR_LABEL[c]}
            onChoose={color => onChange({ ...v, color })} render={c => <span className={cx('pip-swatch', `pm-${c}`)} aria-hidden="true" />} />
          <ChoiceGrid label="Icon" items={PROJECT_ICONS} value={v.icon} itemLabel={i => PROJECT_GLYPHS[i].label} autoFocus
            onChoose={icon => onChange({ ...v, icon })} render={i => <ProjectMark p={{ icon: i, color: v.color }} />} />
        </div>
      )}
    </Popover>
  );
}
