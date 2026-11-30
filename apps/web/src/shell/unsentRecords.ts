/** The part of `localStorage` unsent messages are kept in. */
export type RecordStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

/** Whether a record is in storage, and if not, why: the limit is reached, or storage is blocked or out of space. */
export type Kept = 'stored' | 'full' | 'unavailable';

/**
 * Records in `localStorage`, each its own entry under `prefix`. An id is only ever written by the window that made it
 * (or by others with the same content), so windows that write before hearing of each other both keep theirs. At most `limit.max` of the records
 * that `limit.counts` are stored; none is ever removed for another. Pure (no React/DOM).
 */
export function createRecords<T>(prefix: string, parse: (value: unknown) => T | null, limit: { max: number; counts: (record: T) => boolean }) {
  let storage: RecordStorage | null = null;

  function read(raw: string | null): T | null {
    if (raw === null) return null;
    try {
      return parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  /** Every stored record by id; what cannot be read counts as absent. */
  function all(): Map<string, T> {
    const out = new Map<string, T>();
    if (storage === null) return out;
    try {
      for (let i = 0; i < storage.length; i++) {
        const id = idOf(storage.key(i));
        const record = id === null ? null : read(storage.getItem(prefix + id));
        if (id !== null && record !== null) out.set(id, record);
      }
    } catch {
      // storage blocked: nothing is stored
    }
    return out;
  }

  /** The record id of a storage key; null for anything else. */
  function idOf(key: string | null): string | null {
    return key !== null && key.startsWith(prefix) ? key.slice(prefix.length) : null;
  }

  /** This stored record is one of the limited ones. */
  function counted(id: string): boolean {
    const record = read(storage!.getItem(prefix + id));
    return record !== null && limit.counts(record);
  }

  function remove(id: string): void {
    try {
      storage?.removeItem(prefix + id);
    } catch {
      // storage blocked: there is nothing to remove
    }
  }

  return {
    attach(to: RecordStorage): void {
      storage = to;
    },
    all,
    idOf,
    read,
    remove,
    has(id: string): boolean {
      try {
        return storage !== null && storage.getItem(prefix + id) !== null;
      } catch {
        return false;
      }
    },
    /** Stores a record in place of the ones it replaces, which stay where it cannot be stored. */
    put(id: string, record: T, replaces: readonly string[] = []): Kept {
      if (storage === null) return 'unavailable';
      try {
        if (limit.counts(record) && ![id, ...replaces].some(counted)) {
          if ([...all().values()].filter(limit.counts).length >= limit.max) return 'full';
        }
        storage.setItem(prefix + id, JSON.stringify(record));
      } catch {
        return 'unavailable';
      }
      for (const other of replaces) if (other !== id) remove(other);
      return 'stored';
    },
  };
}
