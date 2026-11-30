import { createEmitter } from './emitter.ts';

/** One call this client made: whether it is still running, and why the last one failed. */
export interface RequestState {
  readonly pending: boolean;
  readonly error: string | null;
}

const IDLE: RequestState = { pending: false, error: null };
const PENDING: RequestState = { pending: true, error: null };
const MAX_ENTRIES = 200;

/**
 * Calls by what they are for (e.g. `merge:<task id>`), kept outside the views: one at a time per key, and a failure
 * stays with its record until dismissed or tried again. Pure (no React/DOM).
 */
export function createRequests() {
  const entries = new Map<string, RequestState>();
  const { subscribe, emit } = createEmitter();

  function set(key: string, state: RequestState): void {
    entries.delete(key);
    if (state !== IDLE) entries.set(key, state);
    if (entries.size > MAX_ENTRIES) {
      const oldest = [...entries].find(([, s]) => !s.pending)?.[0];
      if (oldest !== undefined) entries.delete(oldest);
    }
    emit();
  }

  return {
    subscribe,
    /** Stable until it changes. */
    get: (key: string): RequestState => entries.get(key) ?? IDLE,
    /** A call whose key starts with `prefix` is running. */
    anyPending: (prefix: string): boolean => [...entries].some(([key, s]) => s.pending && key.startsWith(prefix)),
    /** Runs one call. False when it failed (the reason stays here) or when the same one is still running. */
    async run(key: string, call: () => Promise<unknown>): Promise<boolean> {
      if (entries.get(key)?.pending) return false;
      set(key, PENDING);
      try {
        await call();
        set(key, IDLE);
        return true;
      } catch (e) {
        set(key, { pending: false, error: (e as Error).message });
        return false;
      }
    },
    /** Forgets why a call failed. */
    dismiss(key: string): void {
      if (entries.get(key)?.pending === false) set(key, IDLE);
    },
  };
}
