// SplitView: a main area with a side panel on the right (Build's Agents: the table and an agent's transcript; the
// CTO: its conversation and the decisions and notes). The room stages use ChatLayout instead.
//
//   ┌ main ────────────────────────────────────────┐┃┌ side panel ─────────────┐
//   │                                               │┃│ [header]        [hide]  │
//   └───────────────────────────────────────────────┘┃└─────────────────────────┘
//                                              drag handle (separator)
//
// Two kinds of panel (docs/DESIGN.md → Grid):
// - 'reading' (a transcript): a share of the layout, default 50%, kept within 360–760px and 25–62%; resizable by dragging
//   the handle or with the keyboard on it (← → 2%, ⇧ 8%, Home/End = min/max, Enter = hide); double-click resets it.
//   Transcripts are reading and need a measure. CSS keeps the main area ≥ 480px wide.
// - 'list' (Decisions · Notes, details): a fixed 320px column (--panel-w, Claude Code's right panel); no handle.
// The panel's header is a 45px bar (hairline included) with 28px controls and an 8px inset on both sides (Claude's).
// Explicit rules, no measuring or guessing:
// - Window ≥ 1180px: the panel is docked beside the main area.
// - Window < 1180px: the panel opens over the page from the right (closed by default; Esc closes it).
// - The share and whether the panel is shown are remembered per layout id (this browser).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { IconButton, cx } from './Button.tsx';
import { useSidePane } from './useSidePane.ts';

export const SPLIT_VIEW = { minShare: 0.25, maxShare: 0.62, defaultShare: 0.5, dockAt: 1180 } as const;
export type PanelKind = 'reading' | 'list';

interface Pref { share: number; open: boolean }
const KEY = (id: string) => `al.split.${id}`;
const clamp = (f: number) => Math.round(Math.min(SPLIT_VIEW.maxShare, Math.max(SPLIT_VIEW.minShare, f)) * 1000) / 1000;

const prefs = new Map<string, Pref>();
/** The overlay (narrow windows) is open: per id, not remembered (it starts closed). */
const overlayOpen = new Map<string, boolean>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };

function readPref(id: string, d: Pref): Pref {
  const have = prefs.get(id);
  if (have) return have;
  let p = d;
  try {
    const v = JSON.parse(localStorage.getItem(KEY(id)) ?? 'null') as Partial<Pref> | null;
    if (v) p = { share: typeof v.share === 'number' ? clamp(v.share) : d.share, open: typeof v.open === 'boolean' ? v.open : d.open };
  } catch { /* storage unavailable: defaults */ }
  prefs.set(id, p);
  return p;
}
function writePref(id: string, p: Pref) {
  prefs.set(id, p);
  try { localStorage.setItem(KEY(id), JSON.stringify(p)); } catch { /* ignore */ }
  emit();
}

const windowWidth = () => (typeof window === 'undefined' ? 1440 : window.innerWidth);
function useDocked() {
  return useSyncExternalStore(cb => { window.addEventListener('resize', cb); return () => window.removeEventListener('resize', cb); },
    () => windowWidth() >= SPLIT_VIEW.dockAt);
}

/** A layout's panel state by id: shown (docked: remembered; narrow: the overlay), its share, and the actions. */
export function useSplitView(id: string, defaults: Partial<Pref> = {}) {
  const d: Pref = { share: defaults.share ?? SPLIT_VIEW.defaultShare, open: defaults.open ?? true };
  const docked = useDocked();
  const pref = useSyncExternalStore(subscribe, () => readPref(id, d));
  const overlay = useSyncExternalStore(subscribe, () => overlayOpen.get(id) ?? false);
  const setOpen = useCallback((open: boolean) => {
    if (windowWidth() >= SPLIT_VIEW.dockAt) writePref(id, { ...readPref(id, d), open });
    else { overlayOpen.set(id, open); emit(); }
  }, [id]);
  const shown = docked ? pref.open : overlay;
  return {
    docked, shown, share: pref.share, setOpen, toggle: () => setOpen(!shown),
    setShare: (f: number) => writePref(id, { ...readPref(id, d), share: clamp(f) }),
  };
}

export interface SplitViewProps {
  /** Remembers the panel's share and open state (e.g. "build-cto"). */
  id: string;
  main: ReactNode;
  panel: ReactNode;
  mainLabel?: string;
  /** The panel's accessible name ("Transcript"); also names its hide button. */
  panelLabel: string;
  /** The panel's header (a title or a switch); a hide button is added at its end. */
  panelHeader?: ReactNode;
  /** 'reading' (default): a resizable share; 'list': a fixed 320px column. */
  kind?: PanelKind;
  defaultShare?: number;
  defaultOpen?: boolean;
  className?: string;
}

export function SplitView({ id, main, panel, mainLabel, panelLabel, panelHeader, kind = 'reading', defaultShare, defaultOpen, className }: SplitViewProps) {
  const p = useSplitView(id, { share: defaultShare, open: defaultOpen });
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const share = drag ?? p.share;
  const close = useCallback(() => p.setOpen(false), [p]);
  const label = panelLabel.toLowerCase();
  useSidePane({ open: !p.docked && p.shown, pane: panelRef, onClose: close, onReturnFocus: close, full: false, onToggleFull: () => {} });

  const start = useRef<{ x: number; f: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, f: p.share };
    setDrag(p.share);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    // The panel is on the right: dragging left widens it.
    setDrag(clamp(start.current.f + (start.current.x - e.clientX) / (rootRef.current?.clientWidth || 1)));
  };
  const onPointerUp = () => {
    if (!start.current) return;
    start.current = null;
    if (drag !== null) p.setShare(drag);
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.08 : 0.02;
    const next = e.key === 'ArrowLeft' ? p.share + step : e.key === 'ArrowRight' ? p.share - step
      : e.key === 'Home' ? SPLIT_VIEW.minShare : e.key === 'End' ? SPLIT_VIEW.maxShare : null;
    if (next !== null) { e.preventDefault(); p.setShare(next); return; }
    if (e.key === 'Enter') { e.preventDefault(); close(); }
  };
  useEffect(() => { if (!p.shown) setDrag(null); }, [p.shown]);

  return (
    // ui-allow: the panel's share is the owner's dragged value (dynamic geometry)
    <div ref={rootRef} className={cx('sv', `sv-${kind}`, p.docked ? 'sv-docked' : 'sv-overlay', p.shown ? 'is-open' : 'is-collapsed', drag !== null && 'is-dragging', className)}
      style={{ '--sv-share': String(share) } as CSSProperties}>
      <section className="sv-main" aria-label={mainLabel}>{main}</section>
      {p.shown && p.docked && kind === 'reading' && (
        <div className="sv-handle" role="separator" aria-orientation="vertical" aria-label={`Resize the ${label}`}
          aria-valuemin={SPLIT_VIEW.minShare * 100} aria-valuemax={SPLIT_VIEW.maxShare * 100} aria-valuenow={Math.round(share * 100)}
          aria-valuetext={`${Math.round(share * 100)}% of the width`} tabIndex={0}
          data-tip="Drag to resize · ← → with the keyboard · double-click to reset"
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onDoubleClick={() => p.setShare(defaultShare ?? SPLIT_VIEW.defaultShare)} onKeyDown={onKeyDown} />
      )}
      {p.shown && !p.docked && <div className="sv-scrim" onClick={close} aria-hidden="true" />}
      {p.shown && (
        <aside className="sv-panel" aria-label={panelLabel} ref={panelRef}>
          <header className="sv-panel-head">
            <div className="sv-panel-title">{panelHeader}</div>
            <IconButton icon={p.docked ? 'column' : 'close'} size="sm" label={`Hide the ${label}`} onClick={close} />
          </header>
          <div className="sv-panel-body">{panel}</div>
        </aside>
      )}
      {!p.shown && p.docked && (
        <div className="sv-rail"><IconButton icon="column" size="sm" label={`Show the ${label}`} onClick={() => p.setOpen(true)} /></div>
      )}
    </div>
  );
}
