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
  /** Of its value. */
  bytes: number;
  readonly order: LoadOrder;
  /** The newest load started; only its failure is shown. */
  newest: number;
  inFlight: number;
}

interface Bounds<T> {
  /** At most this many records. */
  readonly max: number;
  /** And this many bytes of them, counted by `bytesOf`. */
  readonly maxBytes?: number;
  readonly bytesOf?: (value: T) => number;
  /** A record that is needed is never forgotten. */
  readonly isNeeded?: (key: string) => boolean;
}

/**
 * Records loaded by key, kept outside the views: an answer always lands on the key it was asked for, and one that is
 * older than what is already there is dropped. Over a bound, the least recently loaded ones are forgotten, but none
 * that is being loaded, or needed. Pure (no React/DOM).
 */
export function createKeyedLoads<T>(fetch: (key: string) => Promise<T>, { max, maxBytes = Infinity, bytesOf = () => 0, isNeeded = () => false }: Bounds<T>) {
  const entries = new Map<string, Entry<T>>();
  const { subscribe, emit } = createEmitter();
  const EMPTY: Loaded<T> = { value: null, loading: false, error: null };

  function touch(key: string): Entry<T> {
    const entry = entries.get(key) ?? { state: EMPTY, bytes: 0, order: new LoadOrder(), newest: 0, inFlight: 0 };
    entries.delete(key);
    entries.set(key, entry);
    forgetOldest(key);
    return entry;
  }

  function forgetOldest(except: string): void {
    let bytes = 0;
    for (const e of entries.values()) bytes += e.bytes;
    for (const [key, e] of [...entries]) {
      if (entries.size <= max && bytes <= maxBytes) return;
      if (key === except || e.inFlight > 0 || isNeeded(key)) continue;
      entries.delete(key);
      bytes -= e.bytes;
    }
  }

  function setValue(entry: Entry<T>, value: T): void {
    entry.state = { ...entry.state, value };
    entry.bytes = bytesOf(value);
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
          setValue(entry, value);
          if (seq === entry.newest) entry.state = { ...entry.state, error: null };
          applied = true;
        }
      } catch (e) {
        if (seq === entry.newest) entry.state = { ...entry.state, error: (e as Error).message };
      }
      entry.inFlight -= 1;
      entry.state = { ...entry.state, loading: entry.inFlight > 0 };
      forgetOldest(key);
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
      setValue(entry, next);
      entry.state = { ...entry.state, error: null };
      forgetOldest(key);
      emit();
    },
  };
}

export type KeyedLoads<T> = ReturnType<typeof createKeyedLoads<T>>;
