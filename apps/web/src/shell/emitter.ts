/** Change notification for the small in-memory stores that views read with `useSyncExternalStore`. Pure. */
export interface Emitter {
  subscribe: (listener: () => void) => () => void;
  emit: () => void;
}

export function createEmitter(): Emitter {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: () => {
      for (const listener of [...listeners]) listener();
    },
  };
}
