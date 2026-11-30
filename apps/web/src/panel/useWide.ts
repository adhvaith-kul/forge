import { useSyncExternalStore } from 'react';

/** Tailwind's `xl` breakpoint: the side panel docks inline at and above it, and is a sheet below it. */
const WIDE_QUERY = '(min-width: 1280px)';

function subscribe(onChange: () => void): () => void {
  const mq = window.matchMedia(WIDE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

export function isWide(): boolean {
  return window.matchMedia(WIDE_QUERY).matches;
}

/** Whether the window is at least `xl` wide; re-renders when that changes. */
export function useWide(): boolean {
  return useSyncExternalStore(subscribe, isWide);
}
