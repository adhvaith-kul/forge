// What a file attachment is uploaded from, kept in IndexedDB (not only until it is uploaded: the server lets an upload
// expire), so a reload or another window can upload it again (a pasted text keeps its text in its own record instead;
// see `composerAttachments.ts`). Nothing deletes a source when the user removes its item, or the message holding it is
// stored or discarded: that only marks it released (`releasedAt`). Another window may still hold it in its memory only,
// which no other window can see. A source goes only at a collection (`composerAttachments.collect`), once nothing
// references it and its lease (`SOURCE_LEASE_MS`) is over.

/** How long a source stays after it was released, or (never released) after it was stored, while nothing references it. */
export const SOURCE_LEASE_MS = 30 * 24 * 60 * 60 * 1000;

/** What is kept of a source besides its bytes. */
export interface SourceInfo {
  readonly id: string;
  /** When it was stored, or last referenced again (ms). */
  readonly storedAt: number;
  /** When it was released (ms); absent while it is not. */
  readonly releasedAt?: number;
}

/** The sources of file attachments, by the id each was added under. Every call may fail. */
export interface AttachmentSources {
  /** Stores the bytes, stored `at` and not released. */
  put(id: string, file: Blob, at: number): Promise<void>;
  /** Undefined when there is none. */
  get(id: string): Promise<Blob | undefined>;
  /** Marks it released `at` (a source that is not there stays not there). */
  release(id: string, at: number): Promise<void>;
  /** It is referenced again: not released any more, and its lease counts from `at`. */
  hold(id: string, at: number): Promise<void>;
  /** Every source's times. A source an earlier build stored (its bytes only) is stored `at` from now on. */
  list(at: number): Promise<SourceInfo[]>;
  /**
   * Deletes the source only while its lease ended before `before`: released before then, or (not released) stored
   * before then. Checked in the same transaction as the delete, so a source referenced again meanwhile stays.
   */
  collect(id: string, before: number): Promise<void>;
}

/** When a source's lease started: its release, or (not released) when it was stored. */
export const leaseStart = (info: Pick<SourceInfo, 'storedAt' | 'releasedAt'>): number => info.releasedAt ?? info.storedAt;

export const SOURCES_DB = 'al-attachment-sources';
export const SOURCES_STORE = 'sources';

/** A source as it is stored: its bytes and times. (An earlier build stored the bytes alone.) */
interface SourceRecord {
  readonly file: Blob;
  readonly storedAt: number;
  readonly releasedAt?: number;
}

/** A stored value as a source record; null when it is neither one nor an earlier build's bytes. `bare`: the bytes alone. */
function readRecord(value: unknown): { record: SourceRecord; bare: boolean } | null {
  if (value instanceof Blob) return { record: { file: value, storedAt: Number.NaN }, bare: true };
  if (typeof value !== 'object' || value === null) return null;
  const { file, storedAt, releasedAt } = value as Record<string, unknown>;
  if (!(file instanceof Blob) || typeof storedAt !== 'number' || !Number.isFinite(storedAt)) return null;
  if (releasedAt !== undefined && (typeof releasedAt !== 'number' || !Number.isFinite(releasedAt))) return null;
  return { record: { file, storedAt, ...(releasedAt !== undefined ? { releasedAt } : {}) }, bare: false };
}

/** The browser's: database `al-attachment-sources`, store `sources`, key = the attachment id, value = a `SourceRecord`. */
export function openAttachmentSources(factory: IDBFactory): AttachmentSources {
  let opened: Promise<IDBDatabase> | null = null;

  function db(): Promise<IDBDatabase> {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(SOURCES_DB, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(SOURCES_STORE)) request.result.createObjectStore(SOURCES_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB unavailable'));
      request.onblocked = () => reject(new Error('IndexedDB blocked'));
    });
    // A failed open is tried again by the next call.
    opened.catch(() => {
      opened = null;
    });
    return opened;
  }

  /** One transaction: `act` makes its requests; resolves with what it returns once the transaction is complete. */
  async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => () => T): Promise<T> {
    const database = await db();
    return new Promise<T>((resolve, reject) => {
      const tx = database.transaction(SOURCES_STORE, mode);
      const result = act(tx.objectStore(SOURCES_STORE));
      tx.oncomplete = () => resolve(result());
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB aborted'));
    });
  }

  /** Reads one source and, in the same transaction, writes or deletes what `change` says (undefined: nothing). */
  function change(id: string, next: (found: { record: SourceRecord; bare: boolean } | null) => SourceRecord | 'delete' | undefined): Promise<void> {
    return run('readwrite', (store) => {
      const request = store.get(id);
      request.onsuccess = () => {
        const to = next(readRecord(request.result));
        if (to === 'delete') store.delete(id);
        else if (to !== undefined) store.put(to, id);
      };
      return () => undefined;
    });
  }

  return {
    put: (id, file, at) => run('readwrite', (s) => (s.put({ file, storedAt: at } satisfies SourceRecord, id), () => undefined)),
    get: (id) =>
      run('readonly', (s) => {
        const request = s.get(id);
        return () => readRecord(request.result)?.record.file;
      }),
    release: (id, at) => change(id, (found) => (found === null ? undefined : { ...found.record, storedAt: found.bare ? at : found.record.storedAt, releasedAt: at })),
    hold: (id, at) => change(id, (found) => (found === null ? undefined : { file: found.record.file, storedAt: at })),
    list: (at) =>
      run('readwrite', (store) => {
        const out: SourceInfo[] = [];
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (c === null) return;
          const found = readRecord(c.value);
          if (found !== null && typeof c.key === 'string') {
            const { storedAt, releasedAt } = found.record;
            // An earlier build's bytes: its lease starts now.
            if (found.bare) c.update({ file: found.record.file, storedAt: at } satisfies SourceRecord);
            out.push({ id: c.key, storedAt: found.bare ? at : storedAt, ...(releasedAt !== undefined ? { releasedAt } : {}) });
          }
          c.continue();
        };
        return () => out;
      }),
    collect: (id, before) => change(id, (found) => (found !== null && !found.bare && leaseStart(found.record) < before ? 'delete' : undefined)),
  };
}
