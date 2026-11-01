// StageWorkspace: a stage body's layout (docs/DESIGN.md → How to build a stage body). The stage's output is the main
// surface on the left; a docked column on the right holds the conversation (or details).
//
//   ┌ main (the stage's output) ───────────────────────┐┃┌ column ───────────────┐
//   │                                                   │┃│ header · [collapse]   │
//   │                                                   │┃│ body                  │
//   └───────────────────────────────────────────────────┘┃└───────────────────────┘
//                                                   drag handle (separator)
//
// Explicit rules, no measuring or guessing:
// - Window ≥ 1180px: the column is docked beside the main surface, never a drawer that dims the page. Width 360–720px,
//   resizable by dragging the handle or with the keyboard on it (← → 16px, ⇧ 64px, Home/End = min/max, Enter = collapse);
//   double-click resets it. CSS keeps the main surface at least 480px wide.
// - Window < 1180px: the column opens over the page from the right (closed by default; Esc closes it).
// - Width and open state are remembered per workspace id (this browser), so each stage keeps its own.
// The page's header can show a ColumnToggle bound to the same id; a collapsed column leaves a thin reopen strip.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { IconButton, cx } from './Button.tsx';
import { useSidePane } from './useSidePane.ts';

export const COLUMN = { min: 360, max: 720, default: 440, dockAt: 1180 } as const;

interface ColumnPref { width: number; open: boolean }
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
    if (v) p = { width: clamp(Number(v.width) || defaults.width), open: typeof v.open === 'boolean' ? v.open : defaults.open };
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
 * The column's state for a workspace id: whether it is shown (docked: the remembered open state; narrow: the overlay),
 * its width, and toggle/open/close. Use it for header buttons that open the column (e.g. a message chip).
 */
export function useWorkspaceColumn(id: string, defaults: Partial<ColumnPref> = {}) {
  const d: ColumnPref = { width: defaults.width ?? COLUMN.default, open: defaults.open ?? true };
  const docked = useDocked();
  const pref = useSyncExternalStore(subscribe, () => readPref(id, d));
  const overlay = useSyncExternalStore(subscribe, () => overlayOpen.get(id) ?? false);
  const setOpen = useCallback((open: boolean) => {
    if (windowWidth() >= COLUMN.dockAt) writePref(id, { ...readPref(id, d), open });
    else { overlayOpen.set(id, open); emit(); }
  }, [id]);
  const shown = docked ? pref.open : overlay;
  return {
    docked, shown, width: pref.width,
    setOpen, toggle: () => setOpen(!shown),
    /** A width, or an update from the current remembered width (keyboard steps). */
    setWidth: (w: number | ((current: number) => number)) => {
      const cur = readPref(id, d);
      writePref(id, { ...cur, width: clamp(typeof w === 'function' ? w(cur.width) : w) });
    },
  };
}

/** Header button that shows or hides a workspace's column (pressed while shown). */
export function ColumnToggle({ id, label, defaultOpen }: { id: string; label: string; defaultOpen?: boolean }) {
  const col = useWorkspaceColumn(id, { open: defaultOpen });
  return <IconButton icon="column" pressed={col.shown} onClick={col.toggle}
    label={`${col.shown ? 'Hide' : 'Show'} the ${label.toLowerCase()}`} />;
}

export interface StageWorkspaceProps {
  /** Remembers this workspace's column width and open state (one per stage view, e.g. "define"). */
  id: string;
  /** The stage's output (left, fills the rest). */
  main: ReactNode;
  /** The right column's content (e.g. <RoomConversation variant="column" />). */
  column: ReactNode;
  /** Accessible name of the column, e.g. "Conversation"; also names its toggle. */
  columnLabel: string;
  /** The column's header row (a title and controls); a hide button is added at its end. Omit for none. */
  columnHeader?: ReactNode;
  /** Defaults before the owner changes them: width (360–720, default 440) and whether the column starts open. */
  defaultWidth?: number;
  defaultOpen?: boolean;
  /** Accessible name of the main surface, e.g. "Spec". */
  mainLabel?: string;
  className?: string;
}

export function StageWorkspace({ id, main, column, columnLabel, columnHeader, defaultWidth, defaultOpen, mainLabel, className }: StageWorkspaceProps) {
  const col = useWorkspaceColumn(id, { width: defaultWidth, open: defaultOpen });
  const ref = useRef<HTMLElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const width = drag ?? col.width;
  const close = useCallback(() => col.setOpen(false), [col]);
  // As an overlay (narrow windows) the column behaves like every side pane: Esc closes it.
  useSidePane({ open: !col.docked && col.shown, pane: ref, onClose: close, onReturnFocus: close, full: false, onToggleFull: () => {} });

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
    // The column is on the right: dragging left widens it.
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

  const mode = col.docked ? 'docked' : 'overlay';
  return (
    // ui-allow: the column's width is the owner's dragged value (dynamic geometry)
    <div className={cx('ws', `ws-${mode}`, col.shown ? 'is-open' : 'is-collapsed', drag !== null && 'is-dragging', className)}
      style={{ '--ws-col-w': `${width}px` } as CSSProperties}>
      <section className="ws-main" aria-label={mainLabel}>{main}</section>
      {col.shown && col.docked && (
        <div className="ws-handle" role="separator" aria-orientation="vertical" aria-label={`Resize the ${columnLabel.toLowerCase()}`}
          aria-valuemin={COLUMN.min} aria-valuemax={COLUMN.max} aria-valuenow={width} tabIndex={0}
          data-tip="Drag to resize · ← → with the keyboard · double-click to reset"
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onDoubleClick={() => col.setWidth(defaultWidth ?? COLUMN.default)} onKeyDown={onKeyDown} />
      )}
      {col.shown && !col.docked && <div className="ws-scrim" onClick={close} aria-hidden="true" />}
      {col.shown && (
        <aside className="ws-column" aria-label={columnLabel} ref={ref}>
          {columnHeader !== undefined && (
            <header className="ws-column-head">
              <div className="ws-column-title">{columnHeader}</div>
              <IconButton icon={col.docked ? 'column' : 'close'} size="sm" label={`Hide the ${columnLabel.toLowerCase()}`} onClick={close} />
            </header>
          )}
          <div className="ws-column-body">{column}</div>
        </aside>
      )}
      {!col.shown && col.docked && (
        <div className="ws-rail">
          <IconButton icon="column" size="sm" label={`Show the ${columnLabel.toLowerCase()}`} onClick={() => col.setOpen(true)} />
        </div>
      )}
    </div>
  );
}
