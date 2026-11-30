import { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Keeps a scroll container's offset while its tab is hidden and after it is gone: `keep` is told every offset, and each
 * time it is shown (`active`) it goes back to `saved` as soon as its content is tall enough, unless the user has
 * scrolled by then.
 */
export function useKeptScroll(ref: RefObject<HTMLElement | null>, active: boolean, saved: () => number, keep: (top: number) => void): void {
  const latest = useRef({ saved, keep });
  useLayoutEffect(() => {
    latest.current = { saved, keep };
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    const target = latest.current.saved();
    let restoring = true;
    const restore = () => {
      if (!restoring) return;
      el.scrollTop = target;
      if (Math.abs(el.scrollTop - target) < 1) restoring = false;
    };
    const stop = () => {
      restoring = false;
    };
    const onScroll = () => {
      if (!restoring) latest.current.keep(el.scrollTop);
    };
    restore();
    const sizes = new ResizeObserver(restore);
    sizes.observe(el);
    for (const child of el.children) sizes.observe(child);
    el.addEventListener('scroll', onScroll, { passive: true });
    const input = ['wheel', 'pointerdown', 'keydown', 'touchmove'] as const;
    for (const type of input) el.addEventListener(type, stop, { passive: true });
    return () => {
      sizes.disconnect();
      el.removeEventListener('scroll', onScroll);
      for (const type of input) el.removeEventListener(type, stop);
    };
  }, [ref, active]);
}
