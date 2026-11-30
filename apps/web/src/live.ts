import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { ServerEvent } from '#shared';
import { createLiveStore, type LiveState } from './shell/liveTurns.ts';

/** One store for the whole app: `useProjectData` feeds it, views read it. */
export const liveStore = createLiveStore((run) => requestAnimationFrame(run));

/** Part of the live state. `select` must return the same value while its part is unchanged. */
export function useLive<T>(select: (state: LiveState) => T): T {
  return useSyncExternalStore(liveStore.subscribe, () => select(liveStore.get()));
}

/** Server events as they arrive, while the view is mounted. */
export function useServerEvents(onEvent: (event: ServerEvent) => void): void {
  const latest = useRef(onEvent);
  useEffect(() => {
    latest.current = onEvent;
  });
  useEffect(() => liveStore.onEvent((event) => latest.current(event)), []);
}
