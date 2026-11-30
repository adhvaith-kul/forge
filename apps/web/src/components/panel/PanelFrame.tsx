// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/preview/RightPanelResizeHandle.tsx
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_PANEL_WIDTH,
  MIN_PANEL_WIDTH,
  PANEL_WIDTH_KEY,
  clampPanelWidth,
  maxPanelWidth,
  panelWidthForKey,
  parsePanelWidth,
} from '../../panel/panelWidth.ts';
import { cn } from '../ui/index.ts';

function savedWidth(): number {
  try {
    return parsePanelWidth(localStorage.getItem(PANEL_WIDTH_KEY));
  } catch {
    return DEFAULT_PANEL_WIDTH;
  }
}

/** The docked panel: resizable from its left edge, or (maximized) over the whole main column. */
export function PanelFrame({ maximized, children }: { maximized: boolean; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  /** The width chosen here; what fits now may be less. */
  const [chosen, setChosen] = useState(savedWidth);
  const [available, setAvailable] = useState(() => window.innerWidth);
  /** While the edge is dragged: where the pointer and the width started, and the width now. */
  const [drag, setDrag] = useState<{ pointerId: number; x: number; from: number; width: number } | null>(null);
  const max = maxPanelWidth(available);
  const width = clampPanelWidth(drag?.width ?? chosen, max);

  // The layout around it spans the window less the sidebar.
  useLayoutEffect(() => {
    const layout = ref.current?.parentElement;
    if (!layout) return;
    const measure = () => setAvailable(layout.clientWidth);
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(layout);
    return () => sizes.disconnect();
  }, []);

  function commit(next: number) {
    setChosen(next);
    try {
      localStorage.setItem(PANEL_WIDTH_KEY, String(next));
    } catch {
      // storage unavailable: the width simply isn't remembered
    }
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || drag) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ pointerId: e.pointerId, x: e.clientX, from: width, width });
  }

  function onPointerMove(e: PointerEvent) {
    setDrag((d) => (d?.pointerId === e.pointerId ? { ...d, width: clampPanelWidth(d.from + d.x - e.clientX, max) } : d));
  }

  function onPointerUp(e: PointerEvent) {
    if (drag?.pointerId !== e.pointerId) return;
    if (drag.width !== drag.from) commit(drag.width);
    setDrag(null);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const next = panelWidthForKey(e.key, width, max);
    if (next === null) return;
    e.preventDefault();
    commit(next);
  }

  return (
    <>
      {/* Keeps the covered main column at its width, so nothing in it reflows or scrolls. */}
      {maximized && <div aria-hidden className="shrink-0" style={{ width }} />}
      <aside
        ref={ref}
        data-side-panel
        aria-label="Side panel"
        className={cn(
          'flex min-h-0 flex-col border-l border-[var(--line)] bg-[var(--sidebar)]',
          maximized ? 'absolute inset-0 z-10 border-l-0' : 'relative shrink-0',
        )}
        style={maximized ? undefined : { width }}
      >
        {!maximized && (
          <div
            role="separator"
            aria-label="Resize panel"
            aria-orientation="vertical"
            aria-valuenow={width}
            aria-valuemin={MIN_PANEL_WIDTH}
            aria-valuemax={max}
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => setDrag(null)}
            onLostPointerCapture={() => setDrag(null)}
            onDoubleClick={() => commit(DEFAULT_PANEL_WIDTH)}
            onKeyDown={onKeyDown}
            className="group absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize touch-none select-none outline-none any-pointer-coarse:w-3"
          >
            <span
              aria-hidden
              className={cn(
                'absolute inset-y-0 -left-px w-0.5 transition-colors group-hover:bg-[var(--line-strong)] group-focus-visible:bg-[var(--ink)]',
                drag && '!bg-[var(--ink)]',
              )}
            />
            {/* Over an iframe its page would get the moves, captured or not: nothing but this is under the pointer now.
                What reaches it goes on to the handle it belongs to. */}
            {drag && createPortal(<div data-resize-shield aria-hidden className="fixed inset-0 z-50 cursor-col-resize touch-none select-none" />, document.body)}
          </div>
        )}
        {children}
      </aside>
    </>
  );
}
