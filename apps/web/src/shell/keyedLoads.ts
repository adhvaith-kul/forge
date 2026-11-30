import { createEmitter } from './emitter.ts';
import { LoadOrder } from './loadGuard.ts';

/** What is known about one record. `value` stays while it is loaded again or when that fails. */
export interface Loaded<T> {
  readonly value: T | null;
  readonly loading: boolean;
  readonly error: string | null;
}

interface Entry<T> {
  state: Loaded<T>;
  readonly order: LoadOrder;
  /** The newest load started; only its failure is shown. */
  newest: number;
  inFlight: number;
}

/**
 * Records loaded by key, kept outside the views: an answer always lands on the key it was asked for, and one that is
 * older than what is already there is dropped. At most `max` records are kept, least recently loaded first out; one
 * that is being loaded is never forgotten. Pure (no React/DOM).
 */
export function createKeyedLoads<T>(fetch: (key: string) => Promise<T>, max: number) {
  const entries = new Map<string, Entry<T>>();
  const { subscribe, emit } = createEmitter();
  const EMPTY: Loaded<T> = { value: null, loading: false, error: null };

  function touch(key: string): Entry<T> {
    const entry = entries.get(key) ?? { state: EMPTY, order: new LoadOrder(), newest: 0, inFlight: 0 };
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > max) {
      const oldest = [...entries].find(([k, e]) => k !== key && e.inFlight === 0)?.[0];
      if (oldest !== undefined) entries.delete(oldest);
    }
    return entry;
  }

  return {
    subscribe,
    /** Stable until it changes. */
    get: (key: string): Loaded<T> => entries.get(key)?.state ?? EMPTY,
    /**
     * Loads a record. Resolves to whether its answer was applied; never rejects. `wanted` decides, when the answer is
     * there, whether it may replace what is shown.
     */
    async load(key: string, wanted: (value: T, current: T | null) => boolean = () => true): Promise<boolean> {
      const entry = touch(key);
      const seq = entry.order.begin();
      entry.newest = seq;
      entry.inFlight += 1;
      entry.state = { ...entry.state, loading: true };
      emit();
      let applied = false;
      try {
        const value = await fetch(key);
        if (entry.order.accept(seq) && wanted(value, entry.state.value)) {
          entry.state = { ...entry.state, value, error: seq === entry.newest ? null : entry.state.error };
          applied = true;
        }
      } catch (e) {
        if (seq === entry.newest) entry.state = { ...entry.state, error: (e as Error).message };
      }
      entry.inFlight -= 1;
      entry.state = { ...entry.state, loading: entry.inFlight > 0 };
      emit();
      return applied;
    },
    /**
     * Changes a record by something newer than any load in flight (an event, a write's answer); those loads' answers
     * are dropped. `change` returns null to leave it as it is.
     */
    set(key: string, change: (current: T | null) => T | null): void {
      const next = change(entries.get(key)?.state.value ?? null);
      if (next === null) return;
      const entry = touch(key);
      entry.newest = entry.order.begin();
      entry.order.accept(entry.newest);
      entry.state = { ...entry.state, value: next, error: null };
      emit();
    },
  };
}

export type KeyedLoads<T> = ReturnType<typeof createKeyedLoads<T>>;
