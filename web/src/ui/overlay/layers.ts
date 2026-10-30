// Shared overlay plumbing: the layer stack (only the topmost layer handles Escape / focus trapping), how the last
// interaction happened (keyboard vs pointer, to decide what gets focus when something opens), and ownership of nested
// layers (a Select opened inside a popover is portalled elsewhere but still counts as "inside" its parent).
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { computePosition, rectOf, type Placement, type Position } from './position.ts';

// ---------------------------------------------------------------- layer stack

let stack: symbol[] = [];
export function pushLayer(id: symbol): () => void {
  stack.push(id);
  return () => { stack = stack.filter(x => x !== id); };
}
export const isTopLayer = (id: symbol) => stack[stack.length - 1] === id;
/** Whether any overlay (dialog, menu, popover, listbox) is open; full-page views leave Escape to it. */
export const hasOpenLayer = () => stack.length > 0;

// ---------------------------------------------------------------- input modality

let lastInputKeyboard = false;
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', e => { if (!e.metaKey && !e.ctrlKey) lastInputKeyboard = true; }, true);
  document.addEventListener('pointerdown', () => { lastInputKeyboard = false; }, true);
}
/** True when the most recent user input was a key press (not a pointer). */
export const lastInputWasKeyboard = () => lastInputKeyboard;

// ---------------------------------------------------------------- nested ownership

export interface LayerOwner { register(el: HTMLElement): () => void }
export const LayerContext = createContext<LayerOwner | null>(null);

/**
 * Elements that count as "inside" this layer: its own panel plus any child layers' panels (registered through context).
 * Child panels also register with every ancestor, so an outside click closes exactly the layers it is outside of.
 */
export function useLayerOwnership(panelRef: RefObject<HTMLElement | null>, active: boolean) {
  const parent = useContext(LayerContext);
  const owned = useRef(new Set<HTMLElement>());
  const owner = useRef<LayerOwner>({
    register(el) {
      owned.current.add(el);
      const up = parent?.register(el);
      return () => { owned.current.delete(el); up?.(); };
    },
  }).current;
  useEffect(() => {
    if (!active || !panelRef.current || !parent) return;
    return parent.register(panelRef.current);
  }, [active, parent, panelRef]);
  const contains = (node: Node | null) => !!node && (!!panelRef.current?.contains(node) || [...owned.current].some(el => el.contains(node)));
  return { owner, contains };
}

// ---------------------------------------------------------------- anchored position

/**
 * Positions a `position: fixed` panel next to its anchor (docs/DESIGN.md → Overlays): flips, shifts to stay 8px inside
 * the viewport, follows scrolling and resizing, and caps the height at the room available.
 */
export function useAnchoredPosition(open: boolean, anchor: () => HTMLElement | null, panelRef: RefObject<HTMLElement | null>,
  placement: Placement, opts: { gap?: number; matchWidth?: boolean } = {}) {
  const [pos, setPos] = useState<(Position & { minWidth?: number }) | null>(null);
  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    const update = () => {
      const a = anchor();
      const p = panelRef.current;
      if (!a || !p) return;
      const prevMax = p.style.maxHeight;
      p.style.maxHeight = 'none';
      const ar = a.getBoundingClientRect();
      const minWidth = opts.matchWidth ? ar.width : undefined;
      const width = Math.max(p.offsetWidth, minWidth ?? 0);
      const size = { width, height: p.offsetHeight };
      p.style.maxHeight = prevMax;
      const next = { ...computePosition(rectOf(ar), size, { width: window.innerWidth, height: window.innerHeight }, placement, opts.gap ?? 6), minWidth };
      setPos(cur => (cur && cur.top === next.top && cur.left === next.left && cur.maxHeight === next.maxHeight
        && cur.placement === next.placement && cur.minWidth === next.minWidth ? cur : next));
    };
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    const ro = new ResizeObserver(update);
    if (panelRef.current) ro.observe(panelRef.current);
    const a = anchor();
    if (a) ro.observe(a);
    return () => { window.removeEventListener('scroll', update, true); window.removeEventListener('resize', update); ro.disconnect(); };
    // anchor() is a stable getter; placement / matchWidth are the only inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, placement, opts.matchWidth, opts.gap]);
  const style: CSSProperties = pos
    ? { position: 'fixed', top: pos.top, left: pos.left, maxHeight: pos.maxHeight, minWidth: pos.minWidth }
    : { position: 'fixed', top: 0, left: 0, opacity: 0, pointerEvents: 'none' };
  return { style, placement: pos?.placement ?? placement, ready: !!pos };
}

export const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
