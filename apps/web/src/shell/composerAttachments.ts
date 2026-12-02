import {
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
import { composerDrafts } from './composerDrafts.ts';
import { createEmitter } from './emitter.ts';
import { parseAttachment, toMessageAttachment } from './messageAttachments.ts';
import type { RecordStorage } from './unsentRecords.ts';

/** Each thread's attachments that are uploaded are kept under this and the thread's id. */
export const ATTACHMENTS_PREFIX = 'al.attachments.v1:';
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
}

interface Thread {
  readonly items: readonly ComposerAttachment[];
  readonly notice: string | null;
  /** Whether the uploaded ones are in storage; 'unavailable' when storage could not take them. */
  readonly kept: 'stored' | 'unavailable';
  /** The user added or removed one in this window. */
  readonly editedHere: boolean;
}

/** An upload in flight. `unwanted`: the user removed it, so what it uploads anyway is deleted again. */
interface Running {
  readonly threadId: string;
  readonly controller: AbortController;
  unwanted: boolean;
}

/** An attachment as the server has it, as a ready item of the box. */
const readyItem = (a: MessageAttachment): ComposerAttachment => ({ ...a, status: 'ready', progress: 1 });

/** The uploaded ones of a list, as they are stored. */
const storedForm = (items: readonly ComposerAttachment[]): MessageAttachment[] => items.filter((i) => i.status === 'ready').map(toMessageAttachment);

/** A thread's stored list; what is not exactly an attachment is dropped, and so is an id seen before. */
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
 * The message box's attachments by thread id (an initiative or a side chat), like its text (`composerDrafts.ts`).
 * Uploads belong to the store, not to a view: they go on while the user is in another thread. What is uploaded is
 * saved and shared by all windows of the browser; what is still uploading, or failed, lives in this window only (a
 * reload stops it; the server deletes an upload no message took after `ATTACHMENT_LIMITS.unclaimedTtlMs`). Nothing
 * here deletes an upload on the server unless the user removed it. Pure (no React/DOM): the server and object URLs
 * come in `deps`.
 */
export function createComposerAttachments(deps: AttachmentDeps) {
  const threads = new Map<string, Thread>();
  const running = new Map<string, Running>();
  /** Per thread, what this window last wrote or read in storage, so equal content is not written again. */
  const written = new Map<string, string | null>();
  let storage: RecordStorage | null = null;
  const { subscribe, emit } = createEmitter();

  const thread = (threadId: string): Thread => threads.get(threadId) ?? { items: NONE, notice: null, kept: 'stored', editedHere: false };
  const find = (threadId: string, id: string) => thread(threadId).items.find((i) => i.id === id);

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

  /** Writes the thread's uploaded ones (none: removes them); kept in memory where storage cannot take them. */
  function save(threadId: string): void {
    const t = threads.get(threadId);
    const list = storedForm(t?.items ?? NONE);
    const raw = list.length === 0 ? null : JSON.stringify(list);
    let kept: Thread['kept'] = 'stored';
    if (written.has(threadId) ? written.get(threadId) !== raw : raw !== null) {
      try {
        if (storage === null) throw new Error('no storage');
        if (raw === null) storage.removeItem(ATTACHMENTS_PREFIX + threadId);
        else storage.setItem(ATTACHMENTS_PREFIX + threadId, raw);
        written.set(threadId, raw);
      } catch {
        kept = raw === null ? 'stored' : 'unavailable';
      }
    }
    if (t && t.kept !== kept) set(threadId, { ...t, kept });
    // There may be room again for what could not be stored.
    if (kept === 'stored' && raw !== null) for (const [other, o] of threads) if (other !== threadId && o.kept === 'unavailable') saveAgain(other);
  }

  function saveAgain(threadId: string): void {
    const t = threads.get(threadId)!;
    const raw = JSON.stringify(storedForm(t.items));
    try {
      storage!.setItem(ATTACHMENTS_PREFIX + threadId, raw);
      written.set(threadId, raw);
      set(threadId, { ...t, kept: 'stored' });
    } catch {
      // still no room
    }
  }

  function set(threadId: string, t: Thread): void {
    if (t.items.length === 0 && t.notice === null) threads.delete(threadId);
    else threads.set(threadId, t);
  }

  function apply(threadId: string, action: AttachmentAction): void {
    const t = thread(threadId);
    set(threadId, { ...t, items: reduceAttachments(t.items, action) });
    save(threadId);
    emit();
  }

  function notify(threadId: string, notice: string | null): void {
    const t = thread(threadId);
    if (t.notice !== notice) set(threadId, { ...t, notice });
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

  return {
    subscribe,
    /** The thread's attachments, in order. Stable until they change. */
    get: (threadId: string): readonly ComposerAttachment[] => threads.get(threadId)?.items ?? NONE,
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
      return t?.kept === 'unavailable' && t.items.some((i) => i.status === 'ready') ? 'unavailable' : null;
    },
    /** Threads with attachments. */
    threads: (): string[] => [...threads].filter(([, t]) => t.items.length > 0).map(([id]) => id),
    /** The user added or removed one of the thread's attachments in this window. */
    editedHere: (threadId: string): boolean => threads.get(threadId)?.editedHere === true,
    /** Validates and attaches files (images with a local preview), and uploads them. */
    addFiles(threadId: string, files: readonly File[]): void {
      if (files.length === 0) return;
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
    /** Attaches a large paste as a "Pasted text", and uploads it. */
    addPastedText(threadId: string, text: string): void {
      if (text === '') return;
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
      const taken = storedForm(t.items);
      set(threadId, { ...t, items: t.items.filter((i) => i.status !== 'ready'), notice: null, editedHere: false });
      save(threadId);
      emit();
      return taken;
    },
    /** Puts a message's attachments back into the box (a message that was not sent, to be edited). */
    restore(threadId: string, attachments: readonly MessageAttachment[]): void {
      if (attachments.length === 0) return;
      apply(threadId, { type: 'add', items: attachments.map(readyItem) });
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
      save(threadId);
      emit();
    },
    /** Loads the stored attachments and stores every later change. Called once, before the first render. */
    persist(to: RecordStorage): void {
      storage = to;
      try {
        for (let i = 0; i < to.length; i++) {
          const key = to.key(i);
          if (key === null || !key.startsWith(ATTACHMENTS_PREFIX)) continue;
          const threadId = key.slice(ATTACHMENTS_PREFIX.length);
          const raw = to.getItem(key);
          const list = parseStoredAttachments(raw);
          written.set(threadId, raw);
          if (list.length > 0) set(threadId, { ...thread(threadId), items: [...list.map(readyItem), ...thread(threadId).items] });
        }
      } catch {
        // storage blocked: attachments simply aren't remembered
      }
      emit();
    },
    /**
     * Another window changed what is stored under `key`: `raw` is there now, or nothing. Its uploaded attachments are
     * the thread's; what this window is still uploading stays.
     */
    follow(key: string, raw: string | null): void {
      if (!key.startsWith(ATTACHMENTS_PREFIX)) return;
      const threadId = key.slice(ATTACHMENTS_PREFIX.length);
      if (written.get(threadId) === raw) return;
      written.set(threadId, raw);
      const t = thread(threadId);
      const list = parseStoredAttachments(raw);
      const ids = new Set(list.map((a) => a.id));
      for (const item of t.items) if (item.status === 'ready' && !ids.has(item.id)) revoke(item);
      set(threadId, { ...t, items: [...list.map(readyItem), ...t.items.filter((i) => i.status !== 'ready')], kept: 'stored' });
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
