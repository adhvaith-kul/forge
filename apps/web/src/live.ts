import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { ServerEvent } from '#shared';
import { createLiveStore, type LiveState } from './shell/liveTurns.ts';
import { sideThreadEvent } from './shell/sideLive.ts';

export type LiveStore = ReturnType<typeof createLiveStore>;

/** One store for the whole app: `useProjectData` feeds it, views read it. */
export const liveStore = createLiveStore((run) => requestAnimationFrame(run));

/** The same for side chats, each one a thread under its own id. Kept apart: an initiative never looks busy because of them. */
export const sideLiveStore = createLiveStore((run) => requestAnimationFrame(run));
liveStore.onEvent((event) => {
  const own = sideThreadEvent(event);
  if (own) sideLiveStore.dispatch({ type: 'event', event: own });
});

/** Part of the live state. `select` must return the same value while its part is unchanged. */
export function useLive<T>(select: (state: LiveState) => T, store: LiveStore = liveStore): T {
  return useSyncExternalStore(store.subscribe, () => select(store.get()));
}

/** Server events as they arrive, while the view is mounted. */
export function useServerEvents(onEvent: (event: ServerEvent) => void): void {
  const latest = useRef(onEvent);
  useEffect(() => {
    latest.current = onEvent;
  });
  useEffect(() => liveStore.onEvent((event) => latest.current(event)), []);
}
