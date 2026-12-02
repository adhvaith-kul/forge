import {
  attachmentBlockReason,
  createAttachmentId,
  createFileAttachment,
  createPastedTextAttachment,
  formatBytes,
  reduceAttachments,
  validateAttachmentFiles,
  type AttachmentAction,
  type ComposerAttachment,
} from '@chassis/chat/attachments';
import { ATTACHMENT_ACCEPT, ATTACHMENT_LIMITS, type MessageAttachment } from '#shared';
import { api } from '../api.ts';
import { composerDrafts, readHome, type ThreadHome } from './composerDrafts.ts';
import { createEmitter } from './emitter.ts';
import { parseAttachment, toMessageAttachment } from './messageAttachments.ts';
import type { RecordStorage } from './unsentRecords.ts';

/** Each uploaded attachment of a thread's box is kept under this, the thread's id and its own id: `<prefix><thread>:<id>`. */
export const ATTACHMENTS_PREFIX = 'al.attachments.v2:';
/** Earlier builds kept a thread's uploaded attachments as one list under this and the thread's id. */
export const OLD_ATTACHMENTS_PREFIX = 'al.attachments.v1:';
/** Refusals a notice names; the rest are counted. */
const NOTICE_LIMIT = 2;
const NONE: readonly ComposerAttachment[] = [];

/** What the store needs from the outside: the server, and the browser's object URLs. */
export interface AttachmentDeps {
  /** Uploads an item (its `file`, or its `text`); resolves with the attachment as the server keeps it. */
  readonly upload: (item: ComposerAttachment, signal: AbortSignal, onProgress: (progress: number) => void) => Promise<MessageAttachment>;
  /** Deletes an upload on the server. The server refuses one a message holds; failures are swallowed. */
  readonly discard: (id: string) => Promise<unknown>;
  /** Local previews of images until the server's url replaces them. Absent: images have none. */
  readonly urls?: { readonly create: (file: File) => string; readonly revoke: (url: string) => void } | undefined;
  /** The user changed a thread's attachments (added or removed one): the draft is another message now. */
  readonly edited?: ((threadId: string) => void) | undefined;
  /** The clock (ms). */
  readonly now?: (() => number) | undefined;
}

/** One uploaded attachment of a thread's box, as it is stored. */
export interface StoredAttachment {
  readonly attachment: MessageAttachment;
  /** When it became ready (ms) in the window that stored it: a thread's attachments are in this order, then by id. */
  readonly at: number;
  /** Where its thread belongs. */
  readonly home?: ThreadHome;
}

const RECORD_FIELDS: ReadonlySet<string> = new Set(['attachment', 'at', 'home']);

/** The storage key of a thread's attachment. */
export const attachmentKey = (threadId: string, id: string) => `${ATTACHMENTS_PREFIX}${threadId}:${id}`;

/** The thread and attachment a key names; null for anything else. (An attachment id has no `:`; a thread id may.) */
export function attachmentKeyParts(key: string): { threadId: string; id: string } | null {
  if (!key.startsWith(ATTACHMENTS_PREFIX)) return null;
  const rest = key.slice(ATTACHMENTS_PREFIX.length);
  const at = rest.lastIndexOf(':');
  if (at <= 0 || at === rest.length - 1) return null;
  return { threadId: rest.slice(0, at), id: rest.slice(at + 1) };
}

/** A stored attachment; null when it is not exactly that shape, or not the attachment `id` (its key's). */
export function parseStoredAttachment(raw: string | null, id: string): StoredAttachment | null {
  if (raw === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const value = data as Record<string, unknown>;
  if (Object.keys(value).some((key) => !RECORD_FIELDS.has(key))) return null;
  const attachment = parseAttachment(value.attachment);
  const home = readHome(value.home);
  const at = value.at;
  if (attachment === null || attachment.id !== id || home === null || typeof at !== 'number' || !Number.isFinite(at)) return null;
  return { attachment, at, ...(home ? { home } : {}) };
}

/** An earlier build's list of a thread's attachments; what is not exactly an attachment is dropped, and so is an id seen before. */
export function parseStoredAttachments(raw: string | null): MessageAttachment[] {
  if (raw === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: MessageAttachment[] = [];
  for (const value of data) {
    const a = parseAttachment(value);
    if (a !== null && !out.some((o) => o.id === a.id) && out.length < ATTACHMENT_LIMITS.maxPerMessage) out.push(a);
  }
  return out;
}

/**
 * Why the box's attachments cannot be sent; null when they can. Windows that attach at once can leave more than a
 * message takes (each of them is shown): the user removes the rest.
 */
export function attachmentSendBlock(items: readonly ComposerAttachment[]): string | null {
  const over = items.length - ATTACHMENT_LIMITS.maxPerMessage;
  if (over > 0) return `At most ${ATTACHMENT_LIMITS.maxPerMessage} attachments per message. Remove ${over}.`;
  return attachmentBlockReason(items);
}

/** Of an uploaded attachment in this window: when it became ready, and where it is in storage. */
interface Ready {
  at: number;
  /** Its own record is in storage. */
  stored: boolean;
  /** Not stored yet, but still in an earlier build's list (see `persist`), so a reload has it. */
  legacy: boolean;
}

interface Thread {
  readonly items: readonly ComposerAttachment[];
  readonly notice: string | null;
  /** The user added or removed one in this window. */
  readonly editedHere: boolean;
  /** Where the thread belongs, as its box or a stored attachment of it said. */
  readonly home: ThreadHome | undefined;
  /** Its ready items by id; shared by every state of the thread. */
  readonly ready: Map<string, Ready>;
}

/** An upload in flight. `unwanted`: the user removed it, so what it uploads anyway is deleted again. */
interface Running {
  readonly threadId: string;
  readonly controller: AbortController;
  unwanted: boolean;
}

/** An attachment as the server has it, as a ready item of the box. */
const readyItem = (a: MessageAttachment): ComposerAttachment => ({ ...a, status: 'ready', progress: 1 });
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The message box's attachments by thread id (an initiative or a side chat), like its text (`composerDrafts.ts`).
 * Uploads belong to the store, not to a view: they go on while the user is in another thread. What is uploaded is
 * saved, one record per attachment, and shared by all windows of the browser: a window writes or removes only the
 * records it adds, removes or sends, so windows that change one box at once keep each other's changes. What is still
 * uploading, or failed, lives in this window only (a reload stops it; the server deletes an upload no message took
 * after `ATTACHMENT_LIMITS.unclaimedTtlMs`). Nothing here deletes an upload on the server unless the user removed it.
 * Pure (no React/DOM): the server, object URLs and the clock come in `deps`.
 */
export function createComposerAttachments(deps: AttachmentDeps) {
  const threads = new Map<string, Thread>();
  const running = new Map<string, Running>();
  /** Keys whose removal storage refused: removed as soon as it lets them. */
  const unremoved = new Set<string>();
  /** Per thread, its earlier build's list, still in storage, as this window last wrote or read it. */
  const legacy = new Map<string, string>();
  let storage: RecordStorage | null = null;
  const now = deps.now ?? Date.now;
  let last = 0;
  const { subscribe, emit } = createEmitter();

  const thread = (threadId: string): Thread =>
    threads.get(threadId) ?? { items: NONE, notice: null, editedHere: false, home: undefined, ready: new Map() };
  const find = (threadId: string, id: string) => thread(threadId).items.find((i) => i.id === id);

  /** `count` times, each later than everything stamped here before; the first of them. */
  function stamp(count = 1): number {
    const first = Math.max(now(), last + 1);
    last = first + count - 1;
    return first;
  }

  /** A thread's order: the uploaded ones by when they became ready, then by id; then what is uploading or failed, as added. */
  function ordered(items: readonly ComposerAttachment[], ready: ReadonlyMap<string, Ready>): ComposerAttachment[] {
    const done = items.filter((i) => i.status === 'ready' && ready.has(i.id));
    done.sort((a, b) => ready.get(a.id)!.at - ready.get(b.id)!.at || compare(a.id, b.id));
    return [...done, ...items.filter((i) => !done.includes(i))];
  }

  function revoke(item: ComposerAttachment): void {
    if (item.revokeOnCleanup && item.url?.startsWith('blob:')) deps.urls?.revoke(item.url);
  }

  function discard(id: string): void {
    try {
      deps.discard(id).catch(() => undefined);
    } catch {
      // a failing delete never breaks the box
    }
  }

  function set(threadId: string, t: Thread): void {
    if (t.items.length === 0 && t.notice === null) threads.delete(threadId);
    else threads.set(threadId, t);
  }

  // ---- Storage ------------------------------------------------------------------

  /** Writes one ready item's record; false when storage cannot take it. */
  function put(threadId: string, id: string): boolean {
    const t = thread(threadId);
    const item = t.items.find((i) => i.id === id);
    const ready = t.ready.get(id);
    if (!item || !ready || storage === null) return false;
    const record: StoredAttachment = { attachment: toMessageAttachment(item), at: ready.at, ...(t.home ? { home: t.home } : {}) };
    try {
      storage.setItem(attachmentKey(threadId, id), JSON.stringify(record));
    } catch {
      return false;
    }
    ready.stored = true;
    ready.legacy = false;
    unremoved.delete(attachmentKey(threadId, id));
    return true;
  }

  function unstore(key: string): boolean {
    try {
      if (storage === null) throw new Error('no storage');
      storage.removeItem(key);
      unremoved.delete(key);
      return true;
    } catch {
      unremoved.add(key);
      return false;
    }
  }

  /** An earlier build's list keeps exactly what is not stored in this build's way yet; with nothing left it goes. */
  function syncLegacy(threadId: string): void {
    const before = legacy.get(threadId);
    if (before === undefined || storage === null) return;
    const t = thread(threadId);
    const rest = t.items.filter((i) => i.status === 'ready' && t.ready.get(i.id)?.legacy === true).map(toMessageAttachment);
    const key = OLD_ATTACHMENTS_PREFIX + threadId;
    try {
      if (rest.length === 0) {
        storage.removeItem(key);
        legacy.delete(threadId);
      } else {
        const raw = JSON.stringify(rest);
        if (raw !== before) storage.setItem(key, raw);
        legacy.set(threadId, raw);
      }
    } catch {
      // tried again with the next change
    }
  }

  /** There may be room again: what could not be stored, or removed, is tried again. */
  function storeKept(): void {
    for (const key of [...unremoved]) if (!unstore(key)) return;
    for (const [threadId, t] of threads) {
      for (const [id, ready] of t.ready) if (!ready.stored && !put(threadId, id)) return;
      syncLegacy(threadId);
    }
  }

  /** Stores a ready item of the thread; what storage refuses stays in this window (`keptHere`). */
  function write(threadId: string, id: string): void {
    if (put(threadId, id)) storeKept();
  }

  /** Forgets a ready item of the thread, here and in storage. */
  function forget(threadId: string, id: string): void {
    thread(threadId).ready.delete(id);
    if (storage !== null && unstore(attachmentKey(threadId, id))) storeKept();
    syncLegacy(threadId);
  }

  // ---- Changes ------------------------------------------------------------------

  /** `at`: when items that are ready by now became so (by default: now). */
  function apply(threadId: string, action: AttachmentAction, at?: ReadonlyMap<string, number>): void {
    const t = thread(threadId);
    const before = new Set(t.items.filter((i) => i.status === 'ready').map((i) => i.id));
    const items = reduceAttachments(t.items, action);
    // Ready here just now: stored as of now.
    const fresh = items.filter((i) => i.status === 'ready' && !before.has(i.id));
    for (const item of fresh) t.ready.set(item.id, { at: at?.get(item.id) ?? stamp(), stored: false, legacy: false });
    set(threadId, { ...t, items: ordered(items, t.ready) });
    for (const item of fresh) write(threadId, item.id);
    emit();
  }

  function notify(threadId: string, notice: string | null): void {
    const t = thread(threadId);
    if (t.notice !== notice) set(threadId, { ...t, notice });
  }

  /** The thread belongs here (its box says so). Called right before something is added to it, which keeps it. */
  function settle(threadId: string, home: ThreadHome | undefined): void {
    const t = thread(threadId);
    if (home !== undefined && (t.home?.projectId !== home.projectId || t.home.initiativeId !== home.initiativeId)) threads.set(threadId, { ...t, home });
  }

  function edited(threadId: string): void {
    const t = threads.get(threadId);
    if (t && !t.editedHere) set(threadId, { ...t, editedHere: true });
    deps.edited?.(threadId);
  }

  async function upload(threadId: string, id: string): Promise<void> {
    const item = find(threadId, id);
    if (!item) return;
    const run: Running = { threadId, controller: new AbortController(), unwanted: false };
    running.set(id, run);
    apply(threadId, { type: 'upload_start', id });
    const live = () => running.get(id) === run && !run.controller.signal.aborted;
    try {
      const result = await deps.upload({ ...item, status: 'uploading', progress: 0 }, run.controller.signal, (progress) => {
        if (live()) apply(threadId, { type: 'upload_progress', id, progress });
      });
      if (!live()) {
        // Removed while its answer was on the way: the server has it, and the user does not want it.
        if (run.unwanted) discard(result.id);
        return;
      }
      running.delete(id);
      // The server's url replaces the local preview.
      if (result.url !== item.url) revoke(item);
      apply(threadId, { type: 'upload_done', id, result });
    } catch (e) {
      if (!live()) return;
      running.delete(id);
      apply(threadId, { type: 'upload_error', id, error: e instanceof Error && e.message ? e.message : 'Upload failed' });
    }
  }

  /** Stops an upload; `unwanted` when the user removed it. */
  function stop(id: string, unwanted: boolean): void {
    const run = running.get(id);
    if (!run) return;
    running.delete(id);
    run.unwanted = unwanted;
    run.controller.abort();
  }

  function intake(threadId: string, added: ComposerAttachment[]): void {
    if (added.length === 0) {
      emit();
      return;
    }
    apply(threadId, { type: 'add', items: added });
    edited(threadId);
    for (const item of added) void upload(threadId, item.id);
  }

  /** A stored attachment, as this window learns of it: it is one of the thread's uploaded ones. */
  function learn(threadId: string, stored: StoredAttachment, legacyOnly = false): void {
    const t = thread(threadId);
    const { attachment, at, home } = stored;
    const known = t.ready.get(attachment.id);
    if (known) Object.assign(known, { at, stored: !legacyOnly, legacy: legacyOnly });
    else t.ready.set(attachment.id, { at, stored: !legacyOnly, legacy: legacyOnly });
    const items = t.items.some((i) => i.id === attachment.id)
      ? t.items.map((i) => (i.id === attachment.id && i.status === 'ready' ? { ...i, ...attachment } : i))
      : [...t.items, readyItem(attachment)];
    set(threadId, { ...t, items: ordered(items, t.ready), home: t.home ?? home });
  }

  /** Stores an earlier build's lists in this build's way; a list goes once every item of it is stored. */
  function migrate(to: RecordStorage, keys: readonly string[]): void {
    for (const key of keys) {
      const threadId = key.slice(OLD_ATTACHMENTS_PREFIX.length);
      const raw = to.getItem(key);
      const list = parseStoredAttachments(raw).filter((a) => !thread(threadId).ready.has(a.id));
      const first = stamp(list.length);
      list.forEach((attachment, i) => learn(threadId, { attachment, at: first + i }, true));
      if (raw !== null) legacy.set(threadId, raw);
      const placed = list.map((a) => put(threadId, a.id));
      if (placed.every(Boolean)) {
        try {
          to.removeItem(key);
          legacy.delete(threadId);
        } catch {
          // tried again with the next change
        }
      }
    }
  }

  return {
    subscribe,
    /** The thread's attachments, in order. Stable until they change. */
    get: (threadId: string): readonly ComposerAttachment[] => threads.get(threadId)?.items ?? NONE,
    /** Where the thread belongs, as its attachments say; undefined when they do not. */
    home: (threadId: string): ThreadHome | undefined => threads.get(threadId)?.home,
    /** What the last intake refused, until dismissed or the next intake. */
    notice: (threadId: string): string | null => threads.get(threadId)?.notice ?? null,
    dismissNotice(threadId: string): void {
      if (thread(threadId).notice === null) return;
      notify(threadId, null);
      emit();
    },
    /** Why the thread's uploaded attachments are in this window only; null when they are stored (or there are none). */
    keptHere: (threadId: string): 'unavailable' | null => {
      const t = threads.get(threadId);
      return t !== undefined && [...t.ready.values()].some((r) => !r.stored && !r.legacy) ? 'unavailable' : null;
    },
    /** Threads with attachments. */
    threads: (): string[] => [...threads].filter(([, t]) => t.items.length > 0).map(([id]) => id),
    /** The user added or removed one of the thread's attachments in this window. */
    editedHere: (threadId: string): boolean => threads.get(threadId)?.editedHere === true,
    /** Validates and attaches files (images with a local preview), and uploads them. `home`: where the thread belongs. */
    addFiles(threadId: string, files: readonly File[], home?: ThreadHome): void {
      if (files.length === 0) return;
      settle(threadId, home);
      const { accepted, rejections } = validateAttachmentFiles(thread(threadId).items.length, files, {
        accept: ATTACHMENT_ACCEPT,
        maxFiles: ATTACHMENT_LIMITS.maxPerMessage,
        maxBytes: ATTACHMENT_LIMITS.maxFileBytes,
      });
      const shown = rejections.slice(0, NOTICE_LIMIT).map((r) => r.message);
      const more = rejections.length - shown.length;
      notify(threadId, rejections.length === 0 ? null : more > 0 ? `${shown.join(' ')} (+${more} more not attached.)` : shown.join(' '));
      intake(
        threadId,
        accepted.map((file) => {
          const item = createFileAttachment(file, createAttachmentId());
          return item.kind === 'image' && deps.urls ? { ...item, url: deps.urls.create(file), revokeOnCleanup: true } : item;
        }),
      );
    },
    /** Attaches a large paste as a "Pasted text", and uploads it. `home`: where the thread belongs. */
    addPastedText(threadId: string, text: string, home?: ThreadHome): void {
      if (text === '') return;
      settle(threadId, home);
      const size = new TextEncoder().encode(text).length;
      const max = ATTACHMENT_LIMITS.maxPastedTextBytes;
      const { rejections } = validateAttachmentFiles(thread(threadId).items.length, [{ name: 'Pasted text', type: 'text/plain', size: 0 }], {
        maxFiles: ATTACHMENT_LIMITS.maxPerMessage,
      });
      if (size > max) {
        notify(threadId, `The pasted text is too large (${formatBytes(size)}; the limit is ${formatBytes(max)}).`);
        emit();
      } else if (rejections.length > 0) {
        notify(threadId, rejections[0]!.message);
        emit();
      } else {
        notify(threadId, null);
        intake(threadId, [createPastedTextAttachment(text)]);
      }
    },
    /** Stops its upload, releases its preview, and deletes it on the server once it got there. */
    remove(threadId: string, id: string): void {
      const item = find(threadId, id);
      if (!item) return;
      stop(id, true);
      revoke(item);
      apply(threadId, { type: 'remove', id });
      if (item.status === 'ready') forget(threadId, id);
      edited(threadId);
      if (item.status === 'ready') discard(item.id);
    },
    /** Uploads a failed one again. */
    retry(threadId: string, id: string): void {
      if (find(threadId, id)?.status !== 'error') return;
      apply(threadId, { type: 'retry', id });
      void upload(threadId, id);
    },
    /**
     * The thread's uploaded attachments, as a message carries them, out of the box: sending owns them now, so nothing is
     * deleted. (A message is sent only when nothing else is in the box.)
     */
    take(threadId: string): MessageAttachment[] {
      const t = threads.get(threadId);
      if (!t) return [];
      const ready = t.items.filter((i) => i.status === 'ready');
      set(threadId, { ...t, items: t.items.filter((i) => i.status !== 'ready'), notice: null, editedHere: false });
      for (const item of ready) forget(threadId, item.id);
      emit();
      return ready.map(toMessageAttachment);
    },
    /** Puts a message's attachments back into the box, in their order (a message that was not sent, to be edited). */
    restore(threadId: string, attachments: readonly MessageAttachment[], home?: ThreadHome): void {
      const items = thread(threadId).items;
      const added = attachments.filter((a, i) => !items.some((o) => o.id === a.id) && attachments.findIndex((o) => o.id === a.id) === i);
      if (added.length === 0) return;
      settle(threadId, home);
      const first = stamp(added.length);
      apply(threadId, { type: 'add', items: added.map(readyItem) }, new Map(added.map((a, i) => [a.id, first + i])));
    },
    /** Deletes attachments of a message the user discarded; one a stored message holds is kept by the server. */
    discardSent(attachments: readonly MessageAttachment[] | undefined): void {
      for (const a of attachments ?? []) discard(a.id);
    },
    /**
     * Forgets a thread's attachments (its side chat is gone). `discard`: the user deleted it here, so what was
     * uploaded for it is deleted on the server too.
     */
    drop(threadId: string, { discard: andDelete }: { discard: boolean }): void {
      const t = threads.get(threadId);
      if (!t) return;
      threads.delete(threadId);
      for (const item of t.items) {
        stop(item.id, andDelete);
        revoke(item);
        if (andDelete && item.status === 'ready') discard(item.id);
      }
      for (const id of [...t.ready.keys()]) {
        t.ready.delete(id);
        if (storage !== null) unstore(attachmentKey(threadId, id));
      }
      syncLegacy(threadId);
      storeKept();
      emit();
    },
    /**
     * Loads the stored attachments and stores every later change. Called once, before the first render. An earlier
     * build's lists are stored in this build's way.
     */
    persist(to: RecordStorage): void {
      storage = to;
      try {
        const keys: string[] = [];
        for (let i = 0; i < to.length; i++) {
          const key = to.key(i);
          if (key !== null) keys.push(key);
        }
        for (const key of keys) {
          const parts = attachmentKeyParts(key);
          const stored = parts === null ? null : parseStoredAttachment(to.getItem(key), parts.id);
          if (parts !== null && stored !== null) learn(parts.threadId, stored);
        }
        migrate(
          to,
          keys.filter((key) => key.startsWith(OLD_ATTACHMENTS_PREFIX) && key.length > OLD_ATTACHMENTS_PREFIX.length),
        );
      } catch {
        // storage blocked: attachments simply aren't remembered
      }
      emit();
    },
    /**
     * Another window changed what is stored under `key`: `raw` is there now, or nothing. An attachment stored there is
     * one of the thread's uploaded ones; one removed there is gone here too. What this window is uploading stays.
     */
    follow(key: string, raw: string | null): void {
      const parts = attachmentKeyParts(key);
      if (parts === null) return;
      const { threadId, id } = parts;
      if (raw === null) {
        const t = threads.get(threadId);
        const item = t?.items.find((i) => i.id === id && i.status === 'ready');
        if (!t || !item) return;
        t.ready.delete(id);
        revoke(item);
        set(threadId, { ...t, items: t.items.filter((i) => i !== item) });
        syncLegacy(threadId);
      } else {
        const stored = parseStoredAttachment(raw, id);
        if (stored === null) return;
        learn(threadId, stored);
        syncLegacy(threadId);
      }
      emit();
    },
  };
}

export type ComposerAttachments = ReturnType<typeof createComposerAttachments>;

/** The app's: uploads go to the server, images preview through object URLs, and a change renews the draft's id. */
export const composerAttachments = createComposerAttachments({
  upload: (item, signal, onProgress) => api.uploadAttachment(item, signal, onProgress),
  discard: (id) => api.discardAttachment(id),
  urls:
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? { create: (file) => URL.createObjectURL(file), revoke: (url) => URL.revokeObjectURL(url) }
      : undefined,
  edited: (threadId) => composerDrafts.renewId(threadId),
});
