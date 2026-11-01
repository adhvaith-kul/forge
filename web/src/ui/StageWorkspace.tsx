// StageWorkspace: a stage body's two panes (docs/DESIGN.md → How to build a stage body): the stage's output (`main`:
// the spec, the screens, the roadmap, the tickets) and its conversation or details (`column`). One pane is the centre
// (wide), the other the side pane on the right (resizable, can be hidden).
//
//   ┌ centre ─────────────────────────────────────┐┃┌ side ───────────────────┐
//   │ [pane bar]                                   │┃│ [pane bar]  [⇄] [hide] │
//   │                                              │┃│                         │
//   └──────────────────────────────────────────────┘┃└─────────────────────────┘
//                                           drag handle (separator)
//
// Swapping (`swappable`): the owner chooses which pane is the centre — chat while talking to the agents, the output
// while reviewing it. Explicit only: the Swap button, ⌘\ (app.swap), or a deliberate action that calls setCentre
// (e.g. "Review changes"). Nothing swaps because an agent replied.
// Both panes keep their place in the React tree and CSS grid areas decide which is the centre, so swapping never
// remounts them (scroll positions and a half-written message survive).
//
// Explicit rules, no measuring or guessing:
// - Window ≥ 1180px: the side pane is docked beside the centre. Width 360–720px, resizable by dragging the handle or
//   with the keyboard on it (← → 16px, ⇧ 64px, Home/End = min/max, Enter = hide); double-click resets it. CSS keeps the
//   centre at least 480px wide.
// - Window < 1180px: the side pane opens over the page from the right (closed by default; Esc closes it).
// - Which pane is the centre, the side pane's width and whether it is shown are remembered per workspace id (this
//   browser), so each stage keeps its own. A stage that has never been set starts with `defaultCentre`.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { IconButton, cx } from './Button.tsx';
import { useSidePane } from './useSidePane.ts';
import { is, keysOf } from '../shortcuts.ts';

export const COLUMN = { min: 360, max: 720, default: 440, dockAt: 1180 } as const;

/** Which pane is the centre: the stage's output ('main') or its conversation / details ('column'). */
export type Centre = 'main' | 'column';
interface ColumnPref { width: number; open: boolean; centre: Centre }
const KEY = (id: string) => `al.workspace.${id}`;
const clamp = (w: number) => Math.round(Math.min(COLUMN.max, Math.max(COLUMN.min, w)));

// ---------------------------------------------------------------- per-id state shared by the workspace and its toggles

const prefs = new Map<string, ColumnPref>();
/** The overlay (narrow windows) is open: per id, not remembered (it starts closed). */
const overlayOpen = new Map<string, boolean>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };

function readPref(id: string, defaults: ColumnPref): ColumnPref {
  const have = prefs.get(id);
  if (have) return have;
  let p = defaults;
  try {
    const v = JSON.parse(localStorage.getItem(KEY(id)) ?? 'null') as Partial<ColumnPref> | null;
    if (v) p = {
      width: clamp(Number(v.width) || defaults.width),
      open: typeof v.open === 'boolean' ? v.open : defaults.open,
      centre: v.centre === 'main' || v.centre === 'column' ? v.centre : defaults.centre,
    };
  } catch { /* storage unavailable: defaults */ }
  prefs.set(id, p);
  return p;
}
function writePref(id: string, p: ColumnPref) {
  prefs.set(id, p);
  try { localStorage.setItem(KEY(id), JSON.stringify(p)); } catch { /* ignore */ }
  emit();
}

const windowWidth = () => (typeof window === 'undefined' ? 1440 : window.innerWidth);
function useDocked() {
  return useSyncExternalStore(cb => { window.addEventListener('resize', cb); return () => window.removeEventListener('resize', cb); },
    () => windowWidth() >= COLUMN.dockAt);
}

/**
 * A workspace's state by id: which pane is the centre, whether the side pane is shown (docked: the remembered state;
 * narrow: the overlay), its width, and the actions. Header controls bound to the same id share it.
 */
export function useWorkspaceColumn(id: string, defaults: Partial<ColumnPref> = {}) {
  const d: ColumnPref = { width: defaults.width ?? COLUMN.default, open: defaults.open ?? true, centre: defaults.centre ?? 'main' };
  const docked = useDocked();
  const pref = useSyncExternalStore(subscribe, () => readPref(id, d));
  const overlay = useSyncExternalStore(subscribe, () => overlayOpen.get(id) ?? false);
  const setOpen = useCallback((open: boolean) => {
    if (windowWidth() >= COLUMN.dockAt) writePref(id, { ...readPref(id, d), open });
    else { overlayOpen.set(id, open); emit(); }
  }, [id]);
  const shown = docked ? pref.open : overlay;
  /** Makes a pane the centre (the other one is then the side pane, shown when docked). */
  const setCentre = useCallback((centre: Centre) => {
    writePref(id, { ...readPref(id, d), centre, open: true });
    if (windowWidth() < COLUMN.dockAt) { overlayOpen.set(id, false); emit(); }
  }, [id]);
  return {
    docked, shown, width: pref.width, centre: pref.centre,
    setOpen, toggle: () => setOpen(!shown), setCentre,
    swap: () => setCentre(pref.centre === 'main' ? 'column' : 'main'),
    /** A width, or an update from the current remembered width (keyboard steps). */
    setWidth: (w: number | ((current: number) => number)) => {
      const cur = readPref(id, d);
      writePref(id, { ...cur, width: clamp(typeof w === 'function' ? w(cur.width) : w) });
    },
  };
}

/**
 * Make sure a pane is on screen without swapping (a document chip, the Inbox, a link): when it is the hidden side pane,
 * show the side pane. `defaults` are the workspace's own (for a workspace not yet seen in this browser).
 */
export function revealPane(id: string, pane: Centre, defaults: Partial<ColumnPref> = {}) {
  const p = readPref(id, { width: defaults.width ?? COLUMN.default, open: defaults.open ?? true, centre: defaults.centre ?? 'main' });
  if (p.centre === pane) return;
  if (windowWidth() >= COLUMN.dockAt) { if (!p.open) writePref(id, { ...p, open: true }); }
  else { overlayOpen.set(id, true); emit(); }
}
/** Make a pane the centre (a deliberate action such as "Review changes"). */
export function centrePane(id: string, pane: Centre, defaults: Partial<ColumnPref> = {}) {
  const p = readPref(id, { width: defaults.width ?? COLUMN.default, open: defaults.open ?? true, centre: defaults.centre ?? 'main' });
  writePref(id, { ...p, centre: pane, open: true });
}

/** Header button that shows or hides a workspace's side pane (pressed while shown). */
export function ColumnToggle({ id, label, defaultOpen }: { id: string; label: string; defaultOpen?: boolean }) {
  const col = useWorkspaceColumn(id, { open: defaultOpen });
  return <IconButton icon="column" pressed={col.shown} onClick={col.toggle}
    label={`${col.shown ? 'Hide' : 'Show'} the ${label.toLowerCase()}`} />;
}

export interface StageWorkspaceProps {
  /** Remembers this workspace's layout (one per stage view, e.g. "define"). */
  id: string;
  /** The stage's output. */
  main: ReactNode;
  /** The conversation (e.g. <RoomConversation variant="column" />) or details. */
  column: ReactNode;
  /** Accessible names of the two panes, e.g. "Spec" and "Conversation"; they also name the controls. */
  mainLabel?: string;
  columnLabel: string;
  /** What a pane's bar says while it is the side pane (its name, e.g. "Chat · Chapter 4"); the bar also holds swap and hide. */
  mainHeader?: ReactNode;
  columnHeader?: ReactNode;
  /** The owner can swap which pane is the centre (Swap button, ⌘\). */
  swappable?: boolean;
  /** The centre before the owner first chooses (default: the output). */
  defaultCentre?: Centre;
  /** Defaults before the owner changes them: the side pane's width (360–720, default 440) and whether it starts shown. */
  defaultWidth?: number;
  defaultOpen?: boolean;
  className?: string;
}

export function StageWorkspace({ id, main, column, mainLabel, columnLabel, mainHeader, columnHeader, swappable, defaultCentre, defaultWidth, defaultOpen, className }: StageWorkspaceProps) {
  const col = useWorkspaceColumn(id, { width: defaultWidth, open: defaultOpen, centre: defaultCentre });
  const mainIsSide = swappable ? col.centre === 'column' : false;
  const sideLabel = (mainIsSide ? mainLabel ?? 'output' : columnLabel).toLowerCase();
  const centreLabel = (mainIsSide ? columnLabel : mainLabel ?? 'output').toLowerCase();
  const mainRef = useRef<HTMLElement>(null);
  const columnRef = useRef<HTMLElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const width = drag ?? col.width;
  const close = useCallback(() => col.setOpen(false), [col]);
  // As an overlay (narrow windows) the side pane behaves like every side pane: Esc closes it.
  useSidePane({ open: !col.docked && col.shown, pane: mainIsSide ? mainRef : columnRef, onClose: close, onReturnFocus: close, full: false, onToggleFull: () => {} });

  // ⌘\ swaps (only a swappable workspace listens; one stage body is mounted at a time).
  const swap = col.swap;
  useEffect(() => {
    if (!swappable) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!is('app.swap', e) || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      swap();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [swappable, swap]);

  const start = useRef<{ x: number; w: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, w: col.width };
    setDrag(col.width);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    // The side pane is on the right: dragging left widens it.
    setDrag(clamp(start.current.w + (start.current.x - e.clientX)));
  };
  const onPointerUp = () => {
    if (!start.current) return;
    start.current = null;
    if (drag !== null) col.setWidth(drag);
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    const next = e.key === 'ArrowLeft' ? (w: number) => w + step : e.key === 'ArrowRight' ? (w: number) => w - step
      : e.key === 'Home' ? () => COLUMN.min : e.key === 'End' ? () => COLUMN.max : null;
    if (next !== null) { e.preventDefault(); col.setWidth(next); return; }
    if (e.key === 'Enter') { e.preventDefault(); col.setOpen(false); }
  };
  useEffect(() => { if (!col.shown) setDrag(null); }, [col.shown]);

  const swapLabel = `Swap: put the ${sideLabel} in the centre (${keysOf('app.swap')})`;
  // The pane controls sit at the end of the side pane's bar: swap (when allowed) and hide.
  const sideControls = (
    <span className="ws-pane-controls">
      {swappable && <IconButton icon="swap" size="sm" label={swapLabel} onClick={swap} />}
      <IconButton icon={col.docked ? 'column' : 'close'} size="sm" label={`Hide the ${sideLabel}`} onClick={close} />
    </span>
  );
  // Only the side pane has a bar (its name and the controls); the centre sits directly under the page header.
  const bar = (content: ReactNode, side: boolean) => side ? (
    <header className="ws-pane-head">
      <div className="ws-pane-title">{content}</div>
      {side && sideControls}
    </header>
  ) : null;
  const mode = col.docked ? 'docked' : 'overlay';
  return (
    // ui-allow: the side pane's width is the owner's dragged value (dynamic geometry)
    <div className={cx('ws', `ws-${mode}`, col.shown ? 'is-open' : 'is-collapsed', mainIsSide && 'is-swapped', drag !== null && 'is-dragging', className)}
      style={{ '--ws-col-w': `${width}px` } as CSSProperties}>
      <section className={cx('ws-main', mainIsSide ? 'ws-side' : 'ws-centre')} aria-label={mainLabel} ref={mainRef}
        hidden={mainIsSide && !col.shown ? true : undefined}>
        {bar(mainHeader, mainIsSide)}
        <div className="ws-pane-body">{main}</div>
      </section>
      {col.shown && col.docked && (
        <div className="ws-handle" role="separator" aria-orientation="vertical" aria-label={`Resize the ${sideLabel}`}
          aria-valuemin={COLUMN.min} aria-valuemax={COLUMN.max} aria-valuenow={width} tabIndex={0}
          data-tip="Drag to resize · ← → with the keyboard · double-click to reset"
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onDoubleClick={() => col.setWidth(defaultWidth ?? COLUMN.default)} onKeyDown={onKeyDown} />
      )}
      {col.shown && !col.docked && <div className="ws-scrim" onClick={close} aria-hidden="true" />}
      <aside className={cx('ws-column', mainIsSide ? 'ws-centre' : 'ws-side')} aria-label={columnLabel} ref={columnRef}
        hidden={!mainIsSide && !col.shown ? true : undefined}>
        {bar(columnHeader, !mainIsSide)}
        <div className="ws-column-body">{column}</div>
      </aside>
      {!col.shown && (
        <div className="ws-rail">
          <IconButton icon="column" size="sm" label={`Show the ${sideLabel}`} onClick={() => col.setOpen(true)} />
          {swappable && <IconButton icon="swap" size="sm" label={`Swap: put the ${sideLabel} in the centre and the ${centreLabel} beside it`} onClick={swap} />}
        </div>
      )}
    </div>
  );
}
