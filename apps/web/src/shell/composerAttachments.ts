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
} from '@namay-foundry/chat/attachments';
import { ATTACHMENT_ACCEPT, ATTACHMENT_LIMITS, type AttachmentKind, type MessageAttachment } from '#shared';
import { api } from '../api.ts';
import { leaseStart, SOURCE_LEASE_MS, type AttachmentSources } from './attachmentSources.ts';
import { composerDrafts, EMPTY_COMPOSER, readHome, type ComposerTarget, type ThreadHome } from './composerDrafts.ts';
import { createEmitter } from './emitter.ts';
import { parseAttachment, toMessageAttachment } from './messageAttachments.ts';
import type { RecordStorage } from './unsentRecords.ts';

/**
 * Each attachment of a thread's box is kept under this, the thread's id and its own id: `<prefix><thread>:<id>`. An
 * uploaded one by the id the server gave it; one that is not uploaded (yet) by the id it was added under.
 */
export const ATTACHMENTS_PREFIX = 'al.attachments.v2:';
/** Earlier builds kept a thread's uploaded attachments as one list under this and the thread's id. */
export const OLD_ATTACHMENTS_PREFIX = 'al.attachments.v1:';
/** What an attachment that is not uploaded, and not uploading in this window, says (after a reload, or from another window). */
export const UPLOAD_STOPPED = 'Upload stopped. Retry it.';
/** What a file says whose bytes are nowhere any more. */
export const SOURCE_GONE = 'This file is no longer here. Remove it and attach it again.';
/** What an uploaded attachment says that the server no longer has (`POST /api/attachments/keep` did not keep it). */
export const ATTACHMENT_GONE = 'This attachment is no longer on the server. Remove it and attach it again.';
/** Refusals a notice names; the rest are counted. */
const NOTICE_LIMIT = 2;
const NONE: readonly ComposerAttachment[] = [];
const KINDS: ReadonlySet<unknown> = new Set<AttachmentKind>(['image', 'file', 'pasted-text']);
/** The id an attachment is added under (`createAttachmentId`: a UUID, or its fallback). */
const ITEM_ID_RE = /^[A-Za-z0-9-]{1,128}$/;

/** What the store needs from the outside: the server, and the browser's object URLs. */
export interface AttachmentDeps {
  /** Uploads an item (its `file`, or its `text`); resolves with the attachment as the server keeps it. */
  readonly upload: (item: ComposerAttachment, signal: AbortSignal, onProgress: (progress: number) => void) => Promise<MessageAttachment>;
  /**
   * A paste that cannot be attached goes into the thread's message box, after its text (`composerDrafts.ts`); `targets`:
   * who the box is for.
   */
  readonly keepPaste: (threadId: string, text: string, targets: readonly ComposerTarget[], home: ThreadHome | undefined) => void;
  /** Local previews of images until the server's url replaces them. Absent: images have none. */
  readonly urls?: { readonly create: (file: File) => string; readonly revoke: (url: string) => void } | undefined;
  /** A thread's attachments changed (one was added, removed or moved there): the draft is another message now. */
  readonly edited?: ((threadId: string) => void) | undefined;
  /** The clock (ms). */
  readonly now?: (() => number) | undefined;
}

/** One uploaded attachment of a thread's box, as it is stored. */
export interface StoredAttachment {
  readonly attachment: MessageAttachment;
  /**
   * When it was added (ms), in the window that added it: a thread's attachments are in this order, then by the id they
   * were added under (`from`, or their own).
   */
  readonly at: number;
  /** Where its thread belongs. */
  readonly home?: ThreadHome;
  /** The id it was added under, while it was uploading: of two windows that upload it, the first to finish wins. */
  readonly from?: string;
  /** Its generation (`Generation`); absent in records of earlier builds. */
  readonly gen?: string;
}

/**
 * A record's generation: a fresh random id each time an item's record is written by an add, a restore (Edit) or a
 * move. What a send moved out of the box is cleared only where the record is still of the generation it moved, so a
 * box put back meanwhile (in any window) is never cleared by a send that is older than it.
 */
export type Generation = string | undefined;

/** What a send or a kept message took out of a box: each record's key and generation, and the id its item was added under. */
export interface TookRecord {
  readonly key: string;
  readonly gen?: string;
  /** Where the item's bytes are kept (`attachmentSources.ts`), so a later Retry finds them. */
  readonly from?: string;
}

/**
 * One attachment of a thread's box that is not uploaded (yet), as it is stored: what it is, and what it is uploaded
 * from. A pasted text has its text here; a file's bytes are in the sources store (`attachmentSources.ts`), under its id.
 */
export interface WaitingAttachment {
  /** `pending`: it was uploading; `error`: its upload failed. */
  readonly status: 'pending' | 'error';
  readonly kind: AttachmentKind;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** A pasted text's text and lines (only those, always both). */
  readonly text?: string;
  readonly lineCount?: number;
  /** When it was added (ms): with its id, its place in the thread (see `StoredAttachment.at`). */
  readonly at: number;
  readonly home?: ThreadHome;
  /** Why its upload failed. */
  readonly error?: string;
  /** Its generation (`Generation`); absent in records of earlier builds. */
  readonly gen?: string;
}

const RECORD_FIELDS: ReadonlySet<string> = new Set(['attachment', 'at', 'home', 'from', 'gen']);
const WAITING_FIELDS: ReadonlySet<string> = new Set(['status', 'kind', 'name', 'mimeType', 'sizeBytes', 'text', 'lineCount', 'at', 'home', 'error', 'gen']);
const isGen = (v: unknown): v is string | undefined => v === undefined || (typeof v === 'string' && ITEM_ID_RE.test(v));
/** A fresh generation. */
const newGen = (): string => createAttachmentId();
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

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

function readObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
}

/** A stored uploaded attachment; null when it is not exactly that shape, or not the attachment `id` (its key's). */
export function parseStoredAttachment(raw: string | null, id: string): StoredAttachment | null {
  const value = readObject(raw);
  if (value === null || Object.keys(value).some((key) => !RECORD_FIELDS.has(key))) return null;
  const attachment = parseAttachment(value.attachment);
  const home = readHome(value.home);
  const { at, from, gen } = value;
  if (attachment === null || attachment.id !== id || home === null || typeof at !== 'number' || !Number.isFinite(at)) return null;
  if ((from !== undefined && (typeof from !== 'string' || !ITEM_ID_RE.test(from))) || !isGen(gen)) return null;
  return { attachment, at, ...(home ? { home } : {}), ...(from !== undefined ? { from } : {}), ...(gen !== undefined ? { gen } : {}) };
}

/** A stored attachment that is not uploaded; null when it is not exactly that shape, or its key's id is not an item id. */
export function parseWaitingAttachment(raw: string | null, id: string): WaitingAttachment | null {
  const value = readObject(raw);
  if (value === null || !ITEM_ID_RE.test(id) || Object.keys(value).some((key) => !WAITING_FIELDS.has(key))) return null;
  const { status, kind, name, mimeType, sizeBytes, text, lineCount, at, error, gen } = value;
  const home = readHome(value.home);
  if ((status !== 'pending' && status !== 'error') || !KINDS.has(kind) || home === null || !isGen(gen)) return null;
  if (typeof name !== 'string' || name === '' || typeof mimeType !== 'string' || mimeType === '' || !isCount(sizeBytes)) return null;
  if (typeof at !== 'number' || !Number.isFinite(at) || (error !== undefined && typeof error !== 'string')) return null;
  // A pasted text is uploaded from its record: it has its text; a file is not, and has none.
  const pasted = kind === 'pasted-text';
  if (pasted ? typeof text !== 'string' || text === '' || !isCount(lineCount) : text !== undefined || lineCount !== undefined) return null;
  return {
    status,
    kind: kind as AttachmentKind,
    name,
    mimeType,
    sizeBytes,
    ...(pasted ? { text: text as string, lineCount: lineCount as number } : {}),
    at,
    ...(home ? { home } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(gen !== undefined ? { gen } : {}),
  };
}

/** What a stored message says it took out of a box; null when it is not exactly that (at most `max`, each key once). */
export function parseTook(value: unknown, max: number): TookRecord[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const out: TookRecord[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const { key, gen, from, ...rest } = raw as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || typeof key !== 'string' || attachmentKeyParts(key) === null || !isGen(gen)) return null;
    if (from !== undefined && (typeof from !== 'string' || !ITEM_ID_RE.test(from))) return null;
    if (out.some((t) => t.key === key)) return null;
    out.push({ key, ...(gen !== undefined ? { gen } : {}), ...(from !== undefined ? { from } : {}) });
  }
  return out;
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

/** Of an uploaded attachment in this window: when it was added, and where it is in storage. */
interface Ready {
  at: number;
  /** Its own record is in storage. */
  stored: boolean;
  /** Not stored yet, but still in an earlier build's list (see `persist`), so a reload has it. */
  legacy: boolean;
  /** The id it was added under, when it was uploaded in this build. */
  from?: string | undefined;
  /** Its record from before it was uploaded, of this generation, is still to go (once its own record is stored). */
  leftover?: { readonly gen: Generation } | undefined;
  /** A record it replaces (where it was moved from): removed once its own is stored, or when it is removed. */
  replaces?: Replaced | undefined;
  /** The generation of its record (`Generation`). */
  gen: Generation;
  /** A file whose bytes this window could not keep in the sources store: after a reload it cannot be uploaded again. */
  uncopied?: boolean;
}

/** A record an item replaces: its key, and the generation it was when the item replaced it (only that one goes). */
interface Replaced {
  readonly key: string;
  readonly gen: Generation;
}

/** Of an attachment that is not uploaded, in this window: when it was added, and where it is kept. */
interface Waiting {
  at: number;
  /** Its own record is in storage. */
  stored: boolean;
  /**
   * What it is uploaded from, outside this window: stored (a pasted text's is its record; a file's is in the sources
   * store, as far as this window knows), being stored, or nowhere.
   */
  source: 'stored' | 'saving' | 'none';
  /** See `Ready.replaces`. */
  replaces?: Replaced | undefined;
  /** See `Ready.gen`. */
  gen: Generation;
}

interface Thread {
  readonly items: readonly ComposerAttachment[];
  readonly notice: string | null;
  /** Where the thread belongs, as its box or a stored attachment of it said. */
  readonly home: ThreadHome | undefined;
  /** Its ready items by id; shared by every state of the thread. */
  readonly ready: Map<string, Ready>;
  /** Its other items by id; shared by every state of the thread. */
  readonly waiting: Map<string, Waiting>;
}

/** An upload in flight, in the thread its item is in now. */
interface Running {
  threadId: string;
  readonly controller: AbortController;
}

/** What `holding` saw of an uploaded item, to change it only while it is still that record. */
interface HeldMark {
  readonly threadId: string;
  readonly gen: Generation;
}

/** An attachment as the server has it, as a ready item of the box. */
const readyItem = (a: MessageAttachment): ComposerAttachment => ({ ...a, status: 'ready', progress: 1 });
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isReady = (i: ComposerAttachment) => i.status === 'ready';

/**
 * The message box's attachments by thread id (an initiative or a side chat), like its text (`composerDrafts.ts`).
 * Uploads belong to the store, not to a view: they go on while the user is in another thread. Every attachment is
 * saved, one record per attachment, and shared by all windows of the browser: a window writes or removes only the
 * records it adds, uploads, removes, moves or sends, so windows that change one box at once keep each other's changes.
 * One that is not uploaded keeps what it is uploaded from (a pasted text in its record, a file in `sources`), so a
 * reload or another window shows it, stopped, to be retried; the window that uploads it keeps uploading. Where that
 * cannot be stored, it is in its window only, which says so. A file's bytes stay in `sources` after it is uploaded,
 * so it can be uploaded again if the server lets the upload expire. When the user removes it, or the message holding
 * it is stored or discarded, they are only released (`release`): a collection deletes them once nothing references
 * them and their lease is over (`collect`). Each removal of a record removes it only while it is of the generation
 * the removal expects (`unstore`).
 *
 * The browser never deletes an upload on the server, not even one the user removed: another window may hold it in a
 * message that is in its memory only (its storage refused the write), which no window here can see. An upload nothing
 * holds is not kept any more (`POST /api/attachments/keep` no longer names it) and the server deletes it some time
 * later. Pure (no React/DOM): the server, object URLs and the clock come in `deps`.
 */
export function createComposerAttachments(deps: AttachmentDeps) {
  const threads = new Map<string, Thread>();
  const running = new Map<string, Running>();
  /**
   * Removals storage refused, by key, with the generations they expect: each is tried again as soon as storage lets
   * it, and removes the record only while it is still of that generation.
   */
  const unremoved = new Map<string, Set<Generation>>();
  /** Per thread, its earlier build's list, still in storage, as this window last wrote or read it. */
  const legacy = new Map<string, string>();
  /** What else holds the bytes of items (outgoing messages), by the id each item was added under. */
  const sourceHolders: Array<(from: string) => boolean> = [];
  let storage: RecordStorage | null = null;
  let sources: AttachmentSources | null = null;
  const now = deps.now ?? Date.now;
  let last = 0;
  const { subscribe, emit } = createEmitter();

  const fresh = (): Thread => ({ items: NONE, notice: null, home: undefined, ready: new Map(), waiting: new Map() });
  const thread = (threadId: string): Thread => threads.get(threadId) ?? fresh();
  const find = (threadId: string, id: string) => thread(threadId).items.find((i) => i.id === id);
  /** The thread an item is in, in this window. */
  const threadOf = (id: string) => [...threads].find(([, t]) => t.items.some((i) => i.id === id))?.[0];

  /** The thread, kept even while it has nothing (until `set` finds it empty). */
  function ensure(threadId: string): Thread {
    const t = thread(threadId);
    threads.set(threadId, t);
    return t;
  }

  /** `count` times, each later than everything stamped here before; the first of them. */
  function stamp(count = 1): number {
    const first = Math.max(now(), last + 1);
    last = first + count - 1;
    return first;
  }

  /**
   * A thread's order, fixed when each item was added: by when it was added, then by the id it was added under (an
   * uploaded one keeps both); what has no time keeps its place after the rest. Uploads that finish in another order, or
   * with server ids that sort another way, do not reorder the box.
   */
  function ordered(items: readonly ComposerAttachment[], t: Pick<Thread, 'ready' | 'waiting'>): ComposerAttachment[] {
    const added = (i: ComposerAttachment) => (isReady(i) ? t.ready.get(i.id)?.at : t.waiting.get(i.id)?.at) ?? Number.POSITIVE_INFINITY;
    const under = (i: ComposerAttachment) => (isReady(i) ? (t.ready.get(i.id)?.from ?? i.id) : i.id);
    return [...items].sort((a, b) => added(a) - added(b) || (Number.isFinite(added(a)) ? compare(under(a), under(b)) : 0));
  }

  function revoke(item: ComposerAttachment): void {
    if (item.revokeOnCleanup && item.url?.startsWith('blob:')) deps.urls?.revoke(item.url);
  }

  /** Calls the sources store; a call that fails changes nothing (what it was for stays as it was). */
  function toSources(call: (store: AttachmentSources) => Promise<unknown>): void {
    if (sources === null) return;
    try {
      call(sources).catch(() => undefined);
    } catch {
      // IndexedDB unavailable: nothing changes
    }
  }

  /** Something this browser keeps still has the item added under `from`: a box (here or in storage), or an outgoing message. */
  function sourceHeld(from: string): boolean {
    for (const t of threads.values()) {
      if (t.waiting.has(from) || [...t.ready.values()].some((r) => r.from === from)) return true;
    }
    if (sourceHolders.some((holds) => holds(from))) return true;
    if (storage === null) return false;
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        const parts = key === null ? null : attachmentKeyParts(key);
        if (parts === null) continue;
        if (parts.id === from) return true;
        if (parseStoredAttachment(storage.getItem(key!), parts.id)?.from === from) return true;
      }
    } catch {
      // storage blocked: what it holds is not known, so it may hold it
      return true;
    }
    return false;
  }

  /**
   * The bytes of the items added under these ids are released: the user removed them, or the message holding them was
   * stored or discarded. Nothing is deleted here (another window may hold them in its memory only): they are marked
   * released, and a collection deletes them once nothing references them and their lease is over (`collect`). Bytes
   * something this browser still keeps (another box, another message) are not marked.
   */
  function release(froms: Iterable<string | undefined>): void {
    for (const from of froms) {
      if (from === undefined || sourceHeld(from)) continue;
      toSources((store) => store.release(from, now()));
    }
  }

  /**
   * Deletes the sources whose lease is over (released, or never released and stored, more than `SOURCE_LEASE_MS`
   * ago) that nothing references: no record in storage, and nothing in this window's memory. A delete that fails is
   * tried again by the next collection.
   */
  async function collect(): Promise<void> {
    const store = sources;
    if (store === null) return;
    const at = now();
    let list: Awaited<ReturnType<AttachmentSources['list']>>;
    try {
      list = await store.list(at);
    } catch {
      return;
    }
    const before = at - SOURCE_LEASE_MS;
    for (const info of list) {
      if (leaseStart(info) >= before || sourceHeld(info.id)) continue;
      try {
        await store.collect(info.id, before);
      } catch {
        // tried again by the next collection
      }
    }
  }

  function set(threadId: string, t: Thread): void {
    if (t.items.length === 0 && t.notice === null) threads.delete(threadId);
    else threads.set(threadId, t);
  }

  // ---- Storage ------------------------------------------------------------------

  function setItem(key: string, value: string): boolean {
    if (storage === null) return false;
    try {
      storage.setItem(key, value);
    } catch {
      return false;
    }
    // What was under it is replaced: no removal of it is due any more.
    unremoved.delete(key);
    return true;
  }

  /** The generation of the record stored under `key` (`raw`); null when it is not a record of this store. */
  function genOf(key: string, raw: string): { gen: Generation } | null {
    const parts = attachmentKeyParts(key);
    if (parts === null) return null;
    const record = parseStoredAttachment(raw, parts.id) ?? parseWaitingAttachment(raw, parts.id);
    return record === null ? null : { gen: record.gen };
  }

  /**
   * Removes the record under `key` only while it is of generation `gen`, as storage has it right before the removal:
   * a record put back meanwhile (in any window: an Edit, a move) stays. True when that record is not there any more
   * (removed now, or before, or replaced); false when storage refused, and then the removal, with its generation, is
   * tried again (`storeKept`).
   */
  function unstore(key: string, gen: Generation): boolean {
    try {
      if (storage === null) throw new Error('no storage');
      const raw = storage.getItem(key);
      if (raw !== null && genOf(key, raw)?.gen === gen) storage.removeItem(key);
      dequeue(key, gen);
      return true;
    } catch {
      unremoved.set(key, (unremoved.get(key) ?? new Set()).add(gen));
      return false;
    }
  }

  function dequeue(key: string, gen: Generation): void {
    const gens = unremoved.get(key);
    gens?.delete(gen);
    if (gens?.size === 0) unremoved.delete(key);
  }

  /** Writes one ready item's record; false when storage cannot take it. Then what it was uploaded from goes. */
  function put(threadId: string, id: string): boolean {
    const t = thread(threadId);
    const item = t.items.find((i) => i.id === id);
    const ready = t.ready.get(id);
    if (!item || !ready) return false;
    const record: StoredAttachment = {
      attachment: toMessageAttachment(item),
      at: ready.at,
      ...(t.home ? { home: t.home } : {}),
      ...(ready.from !== undefined ? { from: ready.from } : {}),
      ...(ready.gen !== undefined ? { gen: ready.gen } : {}),
    };
    if (!setItem(attachmentKey(threadId, id), JSON.stringify(record))) return false;
    ready.stored = true;
    ready.legacy = false;
    // The record from before it was uploaded goes; its bytes stay (see `release`).
    if (ready.leftover !== undefined && ready.from !== undefined) {
      const { gen } = ready.leftover;
      ready.leftover = undefined;
      unstore(attachmentKey(threadId, ready.from), gen);
    }
    unreplace(ready, attachmentKey(threadId, id));
    return true;
  }

  /** The record an item replaces goes, while it is still the one it replaced (its own is stored, or it was removed). */
  function unreplace(entry: { replaces?: Replaced | undefined }, own?: string): void {
    const replaced = entry.replaces;
    entry.replaces = undefined;
    if (replaced !== undefined && replaced.key !== own) unstore(replaced.key, replaced.gen);
  }

  /** Writes one item's record that is not uploaded; false when storage cannot take it, or its source is not stored. */
  function putWaiting(threadId: string, id: string): boolean {
    const t = thread(threadId);
    const item = t.items.find((i) => i.id === id);
    const waiting = t.waiting.get(id);
    if (!item || isReady(item) || !waiting || waiting.source !== 'stored') return false;
    const pasted = item.kind === 'pasted-text';
    if (pasted && (item.text === undefined || item.text === '')) return false;
    const record: WaitingAttachment = {
      status: item.status === 'error' ? 'error' : 'pending',
      kind: item.kind,
      name: item.name,
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes,
      ...(pasted ? { text: item.text!, lineCount: item.lineCount ?? 0 } : {}),
      at: waiting.at,
      ...(t.home ? { home: t.home } : {}),
      ...(item.status === 'error' && item.error !== undefined ? { error: item.error } : {}),
      ...(waiting.gen !== undefined ? { gen: waiting.gen } : {}),
    };
    if (!setItem(attachmentKey(threadId, id), JSON.stringify(record))) return false;
    waiting.stored = true;
    unreplace(waiting, attachmentKey(threadId, id));
    return true;
  }

  /** An earlier build's list keeps exactly what is not stored in this build's way yet; with nothing left it goes. */
  function syncLegacy(threadId: string): void {
    const before = legacy.get(threadId);
    if (before === undefined || storage === null) return;
    const t = thread(threadId);
    const rest = t.items.filter((i) => isReady(i) && t.ready.get(i.id)?.legacy === true).map(toMessageAttachment);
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
    for (const [key, gens] of [...unremoved]) for (const gen of [...gens]) if (!unstore(key, gen)) return;
    for (const [threadId, t] of threads) {
      for (const [id, ready] of t.ready) if (!ready.stored && !put(threadId, id)) return;
      for (const [id, waiting] of t.waiting) if (!waiting.stored && waiting.source === 'stored' && !putWaiting(threadId, id)) return;
      syncLegacy(threadId);
    }
  }

  /** Stores an item of the thread; what storage refuses stays in this window (`keptHere`). */
  function write(threadId: string, id: string): void {
    const item = find(threadId, id);
    if (item !== undefined && (isReady(item) ? put(threadId, id) : putWaiting(threadId, id))) storeKept();
  }

  /**
   * Forgets a ready item of the thread, here and in storage (and the record it replaces). `ready`: what this window
   * had of it (taken before the thread may have gone with its last item).
   */
  function forget(threadId: string, id: string, ready: Ready | undefined): void {
    thread(threadId).ready.delete(id);
    if (ready) unreplace(ready);
    if (ready && storage !== null && unstore(attachmentKey(threadId, id), ready.gen)) storeKept();
    syncLegacy(threadId);
  }

  /** Forgets an item of the thread that is not uploaded, here and in storage (and the record it replaces). See `forget`. */
  function forgetWaiting(threadId: string, id: string, waiting: Waiting | undefined): void {
    thread(threadId).waiting.delete(id);
    if (waiting) unreplace(waiting);
    // Whether or not this window stored it (another one may have), while it is the record this window has.
    if (waiting && storage !== null && unstore(attachmentKey(threadId, id), waiting.gen)) storeKept();
  }

  /** The generation of the uploaded item's record in storage; null when there is none, or it cannot be read. */
  function storedGen(threadId: string, id: string): { gen: Generation } | null {
    if (storage === null) return null;
    try {
      const stored = parseStoredAttachment(storage.getItem(attachmentKey(threadId, id)), id);
      return stored === null ? null : { gen: stored.gen };
    } catch {
      return null;
    }
  }

  /**
   * A file's bytes go to the sources store; once they are there, its record is written. Where they cannot be kept
   * there, the item says so (`keptHere`), also once it is uploaded. (Removed, or sent and stored, meanwhile: nothing
   * references them, and a collection deletes them once their lease is over.)
   */
  function saveSource(id: string, file: File): void {
    const store = sources;
    if (store === null) return;
    const settled = (ok: boolean) => {
      const where = threadOf(id);
      const waiting = where === undefined ? undefined : thread(where).waiting.get(id);
      // Uploaded meanwhile: its bytes stay, for as long as what holds it does; where they could not be kept, it says so.
      if (where === undefined || waiting === undefined || isReady(find(where, id)!)) {
        if (!ok) uncopied(id);
        return;
      }
      waiting.source = ok ? 'stored' : 'none';
      if (ok) write(where, id);
      emit();
    };
    let saving: Promise<void>;
    try {
      saving = store.put(id, file, now());
    } catch {
      saving = Promise.reject(new Error('IndexedDB unavailable'));
    }
    saving.then(
      () => settled(true),
      () => settled(false),
    );
  }

  /** The uploaded items added under `from` have no copy of their bytes in the sources store: they say so. */
  function uncopied(from: string): void {
    let changed = false;
    for (const t of threads.values()) {
      for (const ready of t.ready.values()) {
        if (ready.from === from && ready.uncopied !== true) {
          ready.uncopied = true;
          changed = true;
        }
      }
    }
    if (changed) emit();
  }

  // ---- Changes ------------------------------------------------------------------

  /**
   * `at`: when items that are ready by now were added (by default: now); `from`: the ids they were added under (just
   * uploaded: their records from before, of the generations in `was`, go, unless `restored`); `replaces`: the records
   * they replace; `uncopied`: the ones whose bytes are not in the sources store.
   */
  function apply(
    threadId: string,
    action: AttachmentAction,
    opts: {
      at?: ReadonlyMap<string, number>;
      from?: ReadonlyMap<string, string>;
      was?: ReadonlyMap<string, Generation>;
      replaces?: ReadonlyMap<string, Replaced>;
      restored?: boolean;
      uncopied?: ReadonlySet<string>;
    } = {},
  ): void {
    const t = thread(threadId);
    const before = new Set(t.items.filter(isReady).map((i) => i.id));
    const items = reduceAttachments(t.items, action);
    // Ready here just now: stored as of now.
    const added = items.filter((i) => isReady(i) && !before.has(i.id));
    for (const item of added) {
      const from = opts.from?.get(item.id);
      const replaces = opts.replaces?.get(item.id);
      const leftover = from !== undefined && opts.restored !== true ? { gen: opts.was?.get(item.id) } : undefined;
      const uncopied = opts.uncopied?.has(item.id) === true;
      t.ready.set(item.id, { at: opts.at?.get(item.id) ?? stamp(), stored: false, legacy: false, from, leftover, replaces, gen: newGen(), ...(uncopied ? { uncopied } : {}) });
    }
    set(threadId, { ...t, items: ordered(items, t) });
    for (const item of added) write(threadId, item.id);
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
    deps.edited?.(threadId);
  }

  /** Takes an item out of its thread here (not in storage); its upload goes on (or not) as its caller decides. */
  function unlist(threadId: string, id: string): ComposerAttachment | undefined {
    const t = threads.get(threadId);
    const item = t?.items.find((i) => i.id === id);
    if (!t || !item) return undefined;
    t.waiting.delete(id);
    set(threadId, { ...t, items: t.items.filter((i) => i !== item) });
    return item;
  }

  /** What an item is uploaded from: here, or from the sources store. Rejects with `SOURCE_GONE` when it is nowhere. */
  async function sourceOf(id: string, item: ComposerAttachment): Promise<Pick<ComposerAttachment, 'file'>> {
    const blob = sources === null ? undefined : await sources.get(id).catch(() => undefined);
    if (blob === undefined) throw new Error(SOURCE_GONE);
    return { file: blob instanceof File ? blob : new File([blob], item.name, { type: item.mimeType }) };
  }

  /** `gone`: the server no longer had it (`ATTACHMENT_GONE`); without a source it still says so. */
  async function upload(threadId: string, id: string, gone = false): Promise<void> {
    const item = find(threadId, id);
    if (!item) return;
    const run: Running = { threadId, controller: new AbortController() };
    running.set(id, run);
    apply(threadId, { type: 'upload_start', id });
    const live = () => running.get(id) === run && !run.controller.signal.aborted;
    try {
      // A file this window does not have (a reload, another window) comes from the sources store.
      const needs = item.kind !== 'pasted-text' && item.file === undefined;
      const source = needs ? await sourceOf(id, item) : {};
      if (!live()) return;
      const result = await deps.upload({ ...item, ...source, status: 'uploading', progress: 0 }, run.controller.signal, (progress) => {
        if (live()) apply(run.threadId, { type: 'upload_progress', id, progress });
      });
      // Removed while its answer was on the way, or another window's upload finished first: nothing holds what the
      // server has now, so it expires there.
      if (!live()) return;
      // Its record moved to another thread meanwhile (a side chat that is gone, in a window not heard of yet): it follows.
      const moved = recordGone(run.threadId, id) ? waitingRecordOf(id) : null;
      if (moved !== null) learnWaiting(moved.threadId, id, moved.record);
      running.delete(id);
      finished(run.threadId, id, item, result);
    } catch (e) {
      if (!live()) return;
      running.delete(id);
      const error = e instanceof Error && e.message ? e.message : 'Upload failed';
      apply(run.threadId, { type: 'upload_error', id, error: gone && error === SOURCE_GONE ? ATTACHMENT_GONE : error });
      write(run.threadId, id);
      emit();
    }
  }

  /** A stored uploaded attachment that was added under `from`: this window's copy of it, if any, gives way to it. */
  function supersede(from: string): void {
    const where = threadOf(from);
    if (where === undefined || isReady(find(where, from)!)) return;
    // It goes on; what it uploads is not held, and expires on the server.
    running.delete(from);
    const item = unlist(where, from);
    if (item) revoke(item);
  }

  /**
   * This window's upload of an item finished. The first finished upload of an item wins: when another window's is
   * stored already, that one is the item, and this one is not held (it expires on the server). When the item's own
   * record was stored and is gone now, though this window did not remove it, another window sent or removed the item:
   * this one is not wanted either. Otherwise this one replaces the item's record. Its bytes stay either way: the window
   * that removed it released them, and the one that won holds them.
   */
  function finished(threadId: string, id: string, item: ComposerAttachment, result: MessageAttachment): void {
    const winner = storedFrom(id);
    const lost = winner !== null && winner.stored.attachment.id !== result.id;
    if (lost || recordGone(threadId, id)) {
      const gen = thread(threadId).waiting.get(id)?.gen;
      const gone = unlist(threadId, id);
      if (gone) revoke(gone);
      if (lost) learn(winner.threadId, winner.stored);
      unstore(attachmentKey(threadId, id), gen);
      emit();
      return;
    }
    // The server's url replaces the local preview.
    if (result.url !== item.url) revoke(item);
    const t = thread(threadId);
    // It keeps its place: an item is ordered by when it was added, not by when its upload finished.
    const waiting = t.waiting.get(id);
    t.waiting.delete(id);
    apply(
      threadId,
      { type: 'upload_done', id, result },
      {
        from: new Map([[result.id, id]]),
        was: new Map([[result.id, waiting?.gen]]),
        ...(waiting !== undefined ? { at: new Map([[result.id, waiting.at]]) } : {}),
        ...(waiting?.replaces !== undefined ? { replaces: new Map([[result.id, waiting.replaces]]) } : {}),
        // A file whose bytes could not be kept (or that this browser has no store for).
        ...(waiting?.source === 'none' && item.kind !== 'pasted-text' ? { uncopied: new Set([result.id]) } : {}),
      },
    );
  }

  /**
   * The item's own record was stored, and is gone now: another window sent, removed or moved it (this window would have
   * unlisted it, or moved it along).
   */
  function recordGone(threadId: string, id: string): boolean {
    if (storage === null || thread(threadId).waiting.get(id)?.stored !== true) return false;
    try {
      return storage.getItem(attachmentKey(threadId, id)) === null;
    } catch {
      // storage blocked: nothing is known
      return false;
    }
  }

  /** The stored record of an item that is not uploaded, in whichever thread it is; null when there is none. */
  function waitingRecordOf(id: string): { threadId: string; record: WaitingAttachment } | null {
    if (storage === null) return null;
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        const parts = key === null ? null : attachmentKeyParts(key);
        const record = parts?.id === id ? parseWaitingAttachment(storage.getItem(key!), id) : null;
        if (record !== null) return { threadId: parts!.threadId, record };
      }
    } catch {
      // storage blocked: nothing is known
    }
    return null;
  }

  /** The stored uploaded attachment that was added under `from`, and its thread; null when there is none. */
  function storedFrom(from: string): { threadId: string; stored: StoredAttachment } | null {
    if (storage === null) return null;
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        const parts = key === null ? null : attachmentKeyParts(key);
        const stored = parts === null ? null : parseStoredAttachment(storage.getItem(key!), parts.id);
        if (stored?.from === from) return { threadId: parts!.threadId, stored };
      }
    } catch {
      // storage blocked: nothing is known
    }
    return null;
  }

  /** Stops an upload. */
  function stop(id: string): void {
    const run = running.get(id);
    if (!run) return;
    running.delete(id);
    run.controller.abort();
  }

  function intake(threadId: string, added: ComposerAttachment[]): void {
    if (added.length === 0) {
      emit();
      return;
    }
    const t = ensure(threadId);
    const first = stamp(added.length);
    added.forEach((item, i) => {
      const source = item.kind === 'pasted-text' ? 'stored' : sources !== null && item.file !== undefined ? 'saving' : 'none';
      t.waiting.set(item.id, { at: first + i, stored: false, source, gen: newGen() });
    });
    apply(threadId, { type: 'add', items: added });
    edited(threadId);
    for (const item of added) if (item.kind === 'pasted-text') write(threadId, item.id);
    // The uploads start first: keeping a file's bytes never holds its upload up.
    for (const item of added) void upload(threadId, item.id);
    for (const item of added) if (item.kind !== 'pasted-text' && item.file !== undefined) saveSource(item.id, item.file);
  }

  /** A stored attachment, as this window learns of it: it is one of the thread's uploaded ones. */
  function learn(threadId: string, stored: StoredAttachment, legacyOnly = false): void {
    const { attachment, at, home, from, gen } = stored;
    if (from !== undefined) supersede(from);
    const t = thread(threadId);
    const known = t.ready.get(attachment.id);
    if (known) Object.assign(known, { at, stored: !legacyOnly, legacy: legacyOnly, from: from ?? known.from, leftover: undefined, gen });
    else t.ready.set(attachment.id, { at, stored: !legacyOnly, legacy: legacyOnly, from, gen });
    const items = t.items.some((i) => i.id === attachment.id)
      ? t.items.map((i) => (i.id === attachment.id && isReady(i) ? { ...i, ...attachment } : i))
      : [...t.items, readyItem(attachment)];
    set(threadId, { ...t, items: ordered(items, t), home: t.home ?? home });
  }

  /**
   * A stored attachment that is not uploaded, as this window learns of it. Uploading here, it goes on (in the thread the
   * record names); otherwise it is stopped, to be retried. One that is uploaded already (here) is not learned again.
   */
  function learnWaiting(threadId: string, id: string, record: WaitingAttachment): void {
    if ([...threads.values()].some((t) => [...t.ready.values()].some((r) => r.from === id))) return;
    const where = threadOf(id);
    const own = where === undefined ? undefined : find(where, id);
    if (own !== undefined && isReady(own)) return;
    const run = running.get(id);
    const t = ensure(threadId);
    const waiting: Waiting = { at: record.at, stored: true, source: 'stored', gen: record.gen };
    if (run) {
      if (own !== undefined && where !== threadId) {
        unlist(where!, id);
        run.threadId = threadId;
        t.waiting.set(id, waiting);
        set(threadId, { ...thread(threadId), items: ordered([...thread(threadId).items, own], t), home: t.home ?? record.home });
      }
      return;
    }
    if (where !== undefined && where !== threadId) unlist(where, id);
    const { status: _status, at: _at, home, error, gen: _gen, ...what } = record;
    const chip: ComposerAttachment = {
      ...(own ?? {}),
      id,
      ...what,
      status: 'error',
      error: record.status === 'error' && error !== undefined ? error : UPLOAD_STOPPED,
    };
    t.waiting.set(id, waiting);
    const items = thread(threadId).items.some((i) => i.id === id) ? thread(threadId).items.map((i) => (i.id === id ? chip : i)) : [...thread(threadId).items, chip];
    set(threadId, { ...thread(threadId), items: ordered(items, t), home: t.home ?? home });
  }

  /**
   * Uploads the server no longer has (`POST /api/attachments/keep` did not keep them), as `holding` saw them (`marks`).
   * Each one in a box that is still that record becomes a failed item that says so (`ATTACHMENT_GONE`), under the id
   * it was added under where it has one, so Retry uploads it again from what it was uploaded from (a pasted text's
   * text, or a file's bytes).
   */
  function markGone(ids: ReadonlySet<string>, marks: ReadonlyMap<string, readonly HeldMark[]>): void {
    let changed = false;
    for (const gone of ids) {
      for (const mark of marks.get(gone) ?? []) {
        const { threadId } = mark;
        const t = threads.get(threadId);
        const item = t?.items.find((i) => i.id === gone && isReady(i));
        const ready = t?.ready.get(gone);
        if (!t || !item || !ready || ready.gen !== mark.gen) continue;
        // Its record is in storage: it is changed only while it is still that one there (another window may have removed it).
        if (ready.stored) {
          const there = storedGen(threadId, gone);
          if (there === null || there.gen !== mark.gen) continue;
        }
        const from = ready.from;
        const id = from !== undefined && !t.items.some((i) => i.id === from) ? from : item.id;
        revoke(item);
        const { url: _url, progress: _progress, revokeOnCleanup: _revoke, ...what } = item;
        const chip: ComposerAttachment = { ...what, id, status: 'error', error: ATTACHMENT_GONE };
        t.ready.delete(item.id);
        // Its record is replaced by the failed one's (where that cannot be written, it stays until it is removed).
        const replaces = ready.stored ? { key: attachmentKey(threadId, item.id), gen: ready.gen } : undefined;
        t.waiting.set(id, { at: ready.at, stored: false, source: 'stored', replaces, gen: newGen() });
        set(threadId, { ...thread(threadId), items: ordered(thread(threadId).items.map((i) => (i === item ? chip : i)), t) });
        putWaiting(threadId, id);
        syncLegacy(threadId);
        changed = true;
      }
    }
    if (changed) emit();
  }

  function tookOf(threadId: string): TookRecord[] {
    const t = threads.get(threadId);
    if (!t) return [];
    return t.items.filter(isReady).map((item) => {
      const ready = t.ready.get(item.id);
      return {
        key: attachmentKey(threadId, item.id),
        ...(ready?.gen !== undefined ? { gen: ready.gen } : {}),
        ...(ready?.from !== undefined ? { from: ready.from } : {}),
      };
    });
  }

  /** Stores an earlier build's lists in this build's way; a list goes once every item of it is stored. */
  function migrate(to: RecordStorage, keys: readonly string[]): void {
    for (const key of keys) {
      const threadId = key.slice(OLD_ATTACHMENTS_PREFIX.length);
      const raw = to.getItem(key);
      const list = parseStoredAttachments(raw).filter((a) => !thread(threadId).ready.has(a.id));
      const first = stamp(list.length);
      list.forEach((attachment, i) => learn(threadId, { attachment, at: first + i, gen: newGen() }, true));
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
    /**
     * Why something of the thread's attachments is in this window only; null when it is all stored (or there is
     * none). `unavailable`: an attachment's record cannot be stored; `copy`: a file's bytes could not be kept in the
     * sources store (so after a reload it cannot be uploaded again, should the server let its upload expire).
     */
    keptHere: (threadId: string): 'unavailable' | 'copy' | null => {
      const t = threads.get(threadId);
      if (t === undefined) return null;
      const ready = [...t.ready.values()].some((r) => !r.stored && !r.legacy);
      const waiting = [...t.waiting.values()].some((w) => !w.stored && w.source !== 'saving');
      if (ready || waiting) return 'unavailable';
      return [...t.ready.values()].some((r) => r.uncopied === true) ? 'copy' : null;
    },
    /** Threads with attachments. */
    threads: (): string[] => [...threads].filter(([, t]) => t.items.length > 0).map(([id]) => id),
    /** Something else that holds the bytes of items, by the id each was added under (outgoing messages): they stay. */
    holdSourcesBy(holds: (from: string) => boolean): void {
      sourceHolders.push(holds);
    },
    /** The bytes of the items added under these ids are released, unless something still holds them (see `release`). */
    release(froms: Iterable<string | undefined>): void {
      release(froms);
    },
    /** Deletes the bytes whose lease is over and that nothing references (see `collect`). Each keeper run calls it. */
    collect,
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
    /**
     * Attaches a large paste as a "Pasted text", and uploads it. `home`: where the thread belongs. A paste that cannot be
     * attached (too large, or the box is full) goes into the message box instead, for `targets`, and the notice says so.
     */
    addPastedText(threadId: string, text: string, home?: ThreadHome, targets: readonly ComposerTarget[] = EMPTY_COMPOSER.targets): void {
      if (text === '') return;
      settle(threadId, home);
      const size = new TextEncoder().encode(text).length;
      const max = ATTACHMENT_LIMITS.maxPastedTextBytes;
      const most = ATTACHMENT_LIMITS.maxPerMessage;
      const refused =
        size > max
          ? `The pasted text is too large to attach (${formatBytes(size)}; the limit is ${formatBytes(max)}), so it was put in the message box.`
          : thread(threadId).items.length >= most
            ? `At most ${most} attachments per message, so the pasted text was put in the message box.`
            : null;
      if (refused !== null) {
        deps.keepPaste(threadId, text, targets, home ?? thread(threadId).home);
        notify(threadId, refused);
        emit();
      } else {
        notify(threadId, null);
        intake(threadId, [createPastedTextAttachment(text)]);
      }
    },
    /**
     * Takes it out of the box and out of storage (its record, while it is of the generation this window has): stops
     * its upload, releases its preview and its bytes (see `release`). Nothing is deleted on the server (see
     * `createComposerAttachments`).
     */
    remove(threadId: string, id: string): void {
      const item = find(threadId, id);
      if (!item) return;
      stop(id);
      revoke(item);
      const ready = thread(threadId).ready.get(id);
      const waiting = thread(threadId).waiting.get(id);
      const from = isReady(item) ? ready?.from : id;
      apply(threadId, { type: 'remove', id });
      if (isReady(item)) forget(threadId, id, ready);
      else forgetWaiting(threadId, id, waiting);
      edited(threadId);
      release([from]);
    },
    /** Uploads a failed one again: from this window's copy, or from what was stored of it. */
    retry(threadId: string, id: string): void {
      const item = find(threadId, id);
      if (item?.status !== 'error') return;
      apply(threadId, { type: 'retry', id });
      write(threadId, id);
      void upload(threadId, id, item.error === ATTACHMENT_GONE);
    },
    /** What a send of the box takes: each uploaded item's record key and generation, and the id it was added under. */
    took: tookOf,
    /**
     * Takes uploaded items out of the box, as a message carries them away: sending owns them now, so nothing is
     * deleted. (A message is sent only when nothing else is in the box.) `took`: the records it moved (`took`; by
     * default what this window has); an item goes only while its record is of the generation it moved, and its record
     * goes from storage only while that is so there, so a box put back meanwhile stays. `durable`: where they went is
     * stored, so their records go; otherwise the records stay where they are, and a reload shows them in the box again.
     * What it took, as a message carries it.
     */
    take(threadId: string, { durable = true, took }: { durable?: boolean; took?: readonly TookRecord[] | undefined } = {}): MessageAttachment[] {
      const t = threads.get(threadId);
      if (!t) return [];
      const moved = new Map((took ?? tookOf(threadId)).map((r) => [r.key, r.gen]));
      const taken = t.items.filter((i) => {
        const key = attachmentKey(threadId, i.id);
        return isReady(i) && moved.has(key) && t.ready.get(i.id)?.gen === moved.get(key);
      });
      if (taken.length === 0) return [];
      set(threadId, { ...t, items: t.items.filter((i) => !taken.includes(i)), notice: null });
      for (const item of taken) {
        const ready = t.ready.get(item.id)!;
        t.ready.delete(item.id);
        if (!durable) continue;
        unreplace(ready);
        if (storage !== null && unstore(attachmentKey(threadId, item.id), ready.gen)) storeKept();
      }
      // Not durable: an earlier build's list stays as it is.
      if (durable) syncLegacy(threadId);
      else legacy.delete(threadId);
      emit();
      return taken.map(toMessageAttachment);
    },
    /**
     * Puts a message's attachments back into the box, in their order (a message that was not sent, to be edited), each
     * under a new generation. `from`: the ids they were added under (where their bytes are kept); `gone`: the ones the
     * server no longer has, which come back as failed items that say so (`ATTACHMENT_GONE`), under the id they were
     * added under where it is known, so Retry uploads them again from their bytes. True when every one of them is stored.
     */
    restore(
      threadId: string,
      attachments: readonly MessageAttachment[],
      home?: ThreadHome,
      { from = new Map(), gone = new Set() }: { from?: ReadonlyMap<string, string>; gone?: ReadonlySet<string> } = {},
    ): boolean {
      const items = thread(threadId).items;
      const added = attachments.filter((a, i) => {
        const id = gone.has(a.id) ? (from.get(a.id) ?? a.id) : a.id;
        return !items.some((o) => o.id === id) && attachments.findIndex((o) => o.id === a.id) === i;
      });
      if (added.length === 0) return true;
      settle(threadId, home);
      // Their bytes are referenced again: not released any more (another window may have released them meanwhile).
      for (const a of added) {
        const id = from.get(a.id);
        if (id !== undefined) toSources((store) => store.hold(id, now()));
      }
      const t = ensure(threadId);
      const first = stamp(added.length);
      const ready = added.filter((a) => !gone.has(a.id));
      const failed = added.filter((a) => gone.has(a.id));
      const at = new Map(added.map((a, i) => [a.id, first + i]));
      for (const a of failed) {
        const id = from.get(a.id) ?? a.id;
        t.waiting.set(id, { at: at.get(a.id)!, stored: false, source: 'stored', gen: newGen() });
        const { url: _url, ...what } = a;
        const chip: ComposerAttachment = { ...what, id, status: 'error', error: ATTACHMENT_GONE };
        set(threadId, { ...thread(threadId), items: ordered([...thread(threadId).items, chip], t) });
        putWaiting(threadId, id);
      }
      const froms = new Map(ready.flatMap((a) => (from.has(a.id) ? [[a.id, from.get(a.id)!] as const] : [])));
      apply(threadId, { type: 'add', items: ready.map(readyItem) }, { at, from: froms, restored: true });
      return (
        ready.every((a) => t.ready.get(a.id)?.stored === true) && failed.every((a) => t.waiting.get(from.get(a.id) ?? a.id)?.stored === true)
      );
    },
    /**
     * Moves a thread's items (a side chat that is gone) into another thread's box (its main thread): what is not
     * uploaded, and (`ready`) what is. Each keeps its place by when it was added, and uploads in flight go on there.
     * Each record is written there first; the one it was moved from goes only once that is stored (or the item is
     * removed), so a record that cannot be written there stays where it was. A box may hold more than a message takes
     * this way: sending says how many to remove.
     */
    move(fromThread: string, toThread: string, home: ThreadHome, { ready: andReady = false }: { ready?: boolean } = {}): void {
      const source = thread(fromThread);
      const moving = source.items.filter((i) => andReady || !isReady(i));
      if (moving.length === 0) return;
      settle(toThread, home);
      const to = ensure(toThread);
      for (const item of moving) {
        const replaces = attachmentKey(fromThread, item.id);
        if (isReady(item)) {
          const before = source.ready.get(item.id);
          source.ready.delete(item.id);
          set(fromThread, { ...thread(fromThread), items: thread(fromThread).items.filter((i) => i !== item) });
          to.ready.set(item.id, {
            at: before?.at ?? stamp(),
            stored: false,
            legacy: false,
            from: before?.from,
            ...(before?.stored ? { replaces: { key: replaces, gen: before.gen } } : {}),
            gen: newGen(),
            ...(before?.uncopied === true ? { uncopied: true } : {}),
          });
          set(toThread, { ...thread(toThread), items: ordered([...thread(toThread).items, item], to) });
          put(toThread, item.id);
        } else {
          const before = source.waiting.get(item.id);
          unlist(fromThread, item.id);
          to.waiting.set(item.id, {
            at: before?.at ?? stamp(),
            stored: false,
            source: before?.source ?? 'none',
            ...(before?.stored ? { replaces: { key: replaces, gen: before.gen } } : {}),
            gen: newGen(),
          });
          set(toThread, { ...thread(toThread), items: ordered([...thread(toThread).items, item], to) });
          const run = running.get(item.id);
          if (run) run.threadId = toThread;
          putWaiting(toThread, item.id);
        }
      }
      syncLegacy(fromThread);
      deps.edited?.(toThread);
      emit();
    },
    /**
     * Forgets a thread's attachments, and their bytes (its thread is gone). Nothing is deleted on the server: an upload
     * no message took expires there.
     */
    drop(threadId: string): void {
      const t = threads.get(threadId);
      if (!t) return;
      threads.delete(threadId);
      for (const item of t.items) {
        stop(item.id);
        revoke(item);
      }
      const froms: Array<string | undefined> = [];
      for (const [id, ready] of [...t.ready]) {
        t.ready.delete(id);
        unreplace(ready);
        froms.push(ready.from);
        if (storage !== null) unstore(attachmentKey(threadId, id), ready.gen);
      }
      for (const [id, waiting] of [...t.waiting]) {
        t.waiting.delete(id);
        unreplace(waiting);
        froms.push(id);
        if (waiting.stored) unstore(attachmentKey(threadId, id), waiting.gen);
      }
      syncLegacy(threadId);
      storeKept();
      release(froms);
      emit();
    },
    /**
     * The uploads the boxes of this browser hold (here, and in storage) to keep on the server, and what to do with those
     * the server no longer has (`gone`). `gone` changes only an item that is still the record it was when `holding` was
     * called: in this window with the same generation, and (when it is stored) in storage with the same generation. It
     * never creates or brings back a record: what was removed or put back meanwhile stays as it is.
     */
    holding(): { ids: string[]; gone: (ids: ReadonlySet<string>) => void } {
      const ids = new Set<string>();
      const marks = new Map<string, HeldMark[]>();
      for (const [threadId, t] of threads) {
        for (const item of t.items) {
          if (!isReady(item)) continue;
          ids.add(item.id);
          marks.set(item.id, [...(marks.get(item.id) ?? []), { threadId, gen: t.ready.get(item.id)?.gen }]);
        }
      }
      try {
        for (let i = 0; storage !== null && i < storage.length; i++) {
          const key = storage.key(i);
          const parts = key === null ? null : attachmentKeyParts(key);
          if (parts !== null && parseStoredAttachment(storage.getItem(key!), parts.id) !== null) ids.add(parts.id);
          if (key?.startsWith(OLD_ATTACHMENTS_PREFIX)) for (const a of parseStoredAttachments(storage.getItem(key))) ids.add(a.id);
        }
      } catch {
        // storage blocked: what is here is all there is
      }
      return { ids: [...ids], gone: (gone) => markGone(gone, marks) };
    },
    /**
     * Loads the stored attachments and stores every later change. Called once, before the first render. An earlier
     * build's lists are stored in this build's way. `from`: where files that are not uploaded keep their bytes (none:
     * such a file is in its window only).
     */
    persist(to: RecordStorage, from?: AttachmentSources): void {
      storage = to;
      sources = from ?? null;
      try {
        const keys: string[] = [];
        for (let i = 0; i < to.length; i++) {
          const key = to.key(i);
          if (key !== null) keys.push(key);
        }
        // Uploaded ones first: a record from before one was uploaded is left over (its window closed between the writes).
        const uploaded = new Set<string>();
        for (const key of keys) {
          const parts = attachmentKeyParts(key);
          const stored = parts === null ? null : parseStoredAttachment(to.getItem(key), parts.id);
          if (parts === null || stored === null) continue;
          learn(parts.threadId, stored);
          if (stored.from !== undefined) uploaded.add(stored.from);
        }
        for (const key of keys) {
          const parts = attachmentKeyParts(key);
          const waiting = parts === null ? null : parseWaitingAttachment(to.getItem(key), parts.id);
          if (parts === null || waiting === null) continue;
          // Left over: it goes, and its bytes stay with the uploaded one.
          if (uploaded.has(parts.id)) unstore(key, waiting.gen);
          else learnWaiting(parts.threadId, parts.id, waiting);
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
     * one of the thread's; one removed there is gone here too (its upload here stops). What this window is uploading
     * goes on, and moves with its record. An event whose value is no longer what is stored under its key is passed
     * over: its key changed again since, and that change is this window's own (known here) or another window's (whose
     * event follows).
     */
    follow(key: string, raw: string | null): void {
      const parts = attachmentKeyParts(key);
      if (parts === null) return;
      const { threadId, id } = parts;
      try {
        if (storage !== null && storage.getItem(key) !== raw) return;
      } catch {
        // storage blocked: the event's value is all there is
      }
      if (raw === null) {
        const t = threads.get(threadId);
        const item = t?.items.find((i) => i.id === id);
        if (!t || !item) return;
        if (isReady(item)) {
          const from = t.ready.get(id)?.from;
          t.ready.delete(id);
          set(threadId, { ...t, items: t.items.filter((i) => i !== item) });
          syncLegacy(threadId);
          // The server no longer had it, and there it became the item it was added as again (see `markGone`).
          const again = from === undefined ? null : waitingRecordOf(from);
          if (again !== null) learnWaiting(again.threadId, from!, again.record);
        } else {
          // Removed, uploaded or dropped there: an upload of it here is not wanted.
          stop(id);
          unlist(threadId, id);
        }
        revoke(item);
      } else {
        const stored = parseStoredAttachment(raw, id);
        const waiting = stored === null ? parseWaitingAttachment(raw, id) : null;
        if (stored !== null) {
          learn(threadId, stored);
          syncLegacy(threadId);
        } else if (waiting !== null) {
          // An uploaded one the server no longer had, under its own id (see `markGone`): it is that failed item now.
          const t = threads.get(threadId);
          const uploaded = t?.items.find((i) => i.id === id && isReady(i));
          if (t && uploaded) {
            t.ready.delete(id);
            set(threadId, { ...t, items: t.items.filter((i) => i !== uploaded) });
          }
          learnWaiting(threadId, id, waiting);
        } else return;
      }
      emit();
    },
  };
}

export type ComposerAttachments = ReturnType<typeof createComposerAttachments>;

/** The app's: uploads go to the server, images preview through object URLs, and a change renews the draft's id. */
export const composerAttachments = createComposerAttachments({
  upload: (item, signal, onProgress) => api.uploadAttachment(item, signal, onProgress),
  urls:
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? { create: (file) => URL.createObjectURL(file), revoke: (url) => URL.revokeObjectURL(url) }
      : undefined,
  edited: (threadId) => composerDrafts.renewId(threadId),
  keepPaste: (threadId, text, targets, home) => composerDrafts.set(threadId, { text: composerDrafts.get(threadId).text + text, targets }, home),
});
