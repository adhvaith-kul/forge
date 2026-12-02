// What a file attachment is uploaded from, kept in IndexedDB until the user removes it or the message holding it is
// stored or discarded (not only until it is uploaded: the server lets an upload expire), so a reload or another window
// can upload it again (a pasted text keeps its text in its own record instead; see `composerAttachments.ts`).

/** The sources of file attachments, by the id each was added under. Every call may fail. */
export interface AttachmentSources {
  put(id: string, file: Blob): Promise<void>;
  /** Undefined when there is none. */
  get(id: string): Promise<Blob | undefined>;
  delete(id: string): Promise<void>;
}

export const SOURCES_DB = 'al-attachment-sources';
export const SOURCES_STORE = 'sources';

/** The browser's: database `al-attachment-sources`, store `sources`, key = the attachment id, value = the File. */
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

  async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await db();
    return new Promise<T>((resolve, reject) => {
      const tx = database.transaction(SOURCES_STORE, mode);
      const request = act(tx.objectStore(SOURCES_STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB aborted'));
    });
  }

  return {
    put: async (id, file) => void (await run('readwrite', (s) => s.put(file, id))),
    get: async (id) => {
      const value: unknown = await run('readonly', (s) => s.get(id));
      return value instanceof Blob ? value : undefined;
    },
    delete: async (id) => void (await run('readwrite', (s) => s.delete(id))),
  };
}
