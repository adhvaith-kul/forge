import type { MessageAttachment, StudioMessage } from '#shared';
import { attachmentKey, attachmentKeyParts, attachmentSendBlock, composerAttachments, parseTook, type ComposerAttachments, type TookRecord } from './composerAttachments.ts';
import {
  composerDrafts,
  isClientId,
  newClientId,
  readHome,
  readTargets,
  sameTargets,
  type ComposerDraft,
  type ComposerDrafts,
  type ComposerTarget,
  type ThreadHome,
} from './composerDrafts.ts';
import { contentKey } from './contentKey.ts';
import { createEmitter } from './emitter.ts';
import { parseAttachments, sameAttachmentIds, toMessageAttachment } from './messageAttachments.ts';
import type { OutgoingMessage } from './studioRequests.ts';
import { createRecords, type Kept, type RecordStorage } from './unsentRecords.ts';

/** A message this browser is sending, or could not send. It stays here until it is known to be stored. */
export interface OutgoingEntry extends OutgoingMessage {
  /** An initiative or a side chat. */
  readonly threadId: string;
  /** When it was sent (the first time). */
  readonly at: string;
  /** Where its thread belongs. */
  readonly home?: ThreadHome;
  /** Typed in a side chat that was deleted: it is kept in the main thread, and cannot be sent as it is. */
  readonly gone?: true;
  /** The id it had, and may have been sent under, until that turned out to be another message's. */
  readonly was?: string;
  /**
   * The box records it took when it was made (`TookRecord`): what clears the box for it, in any window, clears only
   * those records, and only while they are of that generation. The ids their items were added under find their bytes.
   */
  readonly took?: readonly TookRecord[];
  /** Its attachments the server no longer has: it cannot be sent again as it is (`UNAVAILABLE_NOTICE`). */
  readonly unavailable?: readonly string[];
}

/** Why a message cannot be sent again: an attachment of it is not on the server any more. */
export const UNAVAILABLE_NOTICE = 'An attachment is no longer on the server. Edit the message and remove it.';

/** Each message is kept under this and a name of its own (an earlier build: its id), which never changes. */
export const OUTGOING_PREFIX = 'al.outgoing.v2:';
/** The one entry earlier builds kept every message in. */
export const OLD_OUTGOING_KEY = 'al.outgoing.v1';
const MAX_OUTGOING = 50;
const OLD_VERSION = 1;
/**
 * Attachments an outgoing message is read with. More than a message takes (`ATTACHMENT_LIMITS.maxPerMessage`): what a
 * side chat that is gone kept, after windows attached at once. Such a message is not sent as it is (Edit puts it back
 * into the box, which says how many to remove).
 */
export const MAX_KEPT_ATTACHMENTS = 100;

/**
 * The id of a message of attachments only: the same box sends the same message, from any window. `a-` and a key of its
 * thread, its recipients (sorted) and its attachments (in order).
 */
export function attachmentOnlyId(threadId: string, targets: readonly ComposerTarget[], attachments: readonly { readonly id: string }[]): string {
  return `a-${contentKey(JSON.stringify([threadId, [...targets].sort(), attachments.map((a) => a.id)]))}`;
}

/**
 * The id of what a side chat that is gone kept in its main thread: every window that finds it gone keeps the same
 * message. `rev`: the version of its draft (`SavedDraft.rev`) it is, so different versions are different messages.
 */
export function orphanId(sideChatId: string, rev?: string): string {
  return `orphan-${contentKey(rev === undefined ? sideChatId : JSON.stringify([sideChatId, rev]))}`;
}

/** A stored message; null when it is not exactly that shape. It has text, attachments, or both. */
export function parseEntry(value: unknown): OutgoingEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const { threadId, clientId, text, targets, at, home, gone, was, attachments, took, unavailable } = value as Record<string, unknown>;
  const recipients = readTargets(targets);
  const belongs = readHome(home);
  const sent = attachments === undefined ? [] : parseAttachments(attachments, MAX_KEPT_ATTACHMENTS);
  if (typeof threadId !== 'string' || threadId === '' || !isClientId(clientId) || typeof at !== 'string') return null;
  // Present only when there is something.
  if (sent === null || (attachments !== undefined && sent.length === 0)) return null;
  if (typeof text !== 'string' || (text === '' && sent.length === 0) || recipients === null || belongs === null || (gone !== undefined && gone !== true))
    return null;
  if (was !== undefined && !isClientId(was)) return null;
  const moved = took === undefined ? [] : parseTook(took, MAX_KEPT_ATTACHMENTS);
  if (moved === null || (took !== undefined && moved.length === 0)) return null;
  const missing = unavailable === undefined ? [] : unavailable;
  if (!Array.isArray(missing) || (unavailable !== undefined && missing.length === 0)) return null;
  // Each of its attachments, once.
  if (missing.some((id, i) => typeof id !== 'string' || !sent.some((a) => a.id === id) || missing.indexOf(id) !== i)) return null;
  return {
    threadId,
    clientId,
    text,
    targets: recipients,
    ...(sent.length > 0 ? { attachments: sent } : {}),
    at,
    ...(belongs ? { home: belongs } : {}),
    ...(gone ? { gone } : {}),
    ...(was ? { was } : {}),
    ...(moved.length > 0 ? { took: moved } : {}),
    ...(missing.length > 0 ? { unavailable: missing as string[] } : {}),
  };
}

/** The messages of an earlier build; anything that is not exactly its version and shape is dropped. */
export function parseOldOutgoing(raw: string | null): OutgoingEntry[] {
  if (raw === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof data !== 'object' || data === null) return [];
  const { version, messages } = data as Record<string, unknown>;
  if (version !== OLD_VERSION || !Array.isArray(messages)) return [];
  const byId = new Map<string, OutgoingEntry>();
  for (const raw of messages) {
    const entry = parseEntry(raw);
    if (entry) byId.set(entry.clientId, entry);
  }
  return [...byId.values()];
}

const byTime = (a: OutgoingEntry, b: OutgoingEntry) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
/** The id a message was begun under. */
const begun = (e: OutgoingEntry) => e.was ?? e.clientId;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** What a message says: its text, who it is for (null: not known), and what is sent with it. */
interface Said {
  readonly text: string;
  readonly targets: readonly ComposerTarget[] | null;
  readonly attachments?: readonly { readonly id: string }[] | undefined;
}

/** The same text for the same people, with the same attachments in the same order. */
function sameMessage(entry: OutgoingMessage, said: Said): boolean {
  return (
    entry.text === said.text && (said.targets === null || sameTargets(entry.targets, said.targets)) && sameAttachmentIds(entry.attachments, said.attachments)
  );
}

/** Whether `message`, as it was sent, is this entry (which may have another id by now). */
export function isEntry(entry: OutgoingEntry, message: OutgoingMessage): boolean {
  return (entry.clientId === message.clientId || entry.was === message.clientId) && sameMessage(entry, message);
}

/**
 * Outgoing messages of every thread, oldest first, shared by all windows of a browser. Nothing here is ever sent
 * by itself: a message leaves by being stored, or by what the user does with it. Pure (no React/DOM).
 */
export function createOutgoing(drafts: ComposerDrafts, attachments: ComposerAttachments) {
  /** By the name of its record, in the order they came. */
  const keyed = new Map<string, OutgoingEntry>();
  let entries: readonly OutgoingEntry[] = [];
  const records = createRecords(OUTGOING_PREFIX, parseEntry, { max: MAX_OUTGOING, counts: () => true });
  const { subscribe, emit } = createEmitter();

  const keyOf = (clientId: string) => [...keyed].find(([, e]) => e.clientId === clientId)?.[0];
  const full = () => Math.max(keyed.size, records.all().size) >= MAX_OUTGOING;

  function changed(): void {
    entries = [...keyed.values()].sort(byTime);
    emit();
  }

  /**
   * Here and in storage, in a record no other send has; where it cannot be stored, it stays in memory. Whether the
   * message is stored, as this one or as the same message kept already (another window's): only then may what it was
   * made from go from storage.
   */
  function add(entry: OutgoingEntry): Kept {
    const key = newClientId();
    keyed.set(key, entry);
    const kept = records.put(key, entry);
    // Another window may have kept the same message already.
    settleIds();
    changed();
    if (keyed.has(key)) return kept;
    const same = [...keyed].find(([, e]) => e.threadId === entry.threadId && begun(e) === begun(entry) && sameMessage(e, entry));
    return same !== undefined && records.has(same[0]) ? 'stored' : kept === 'stored' ? 'unavailable' : kept;
  }

  /** Every outgoing message, here and in storage. */
  const every = () => [...keyed.values(), ...records.all().values()];

  // The bytes of an attachment an outgoing message holds, here or in storage, stay.
  attachments.holdSourcesBy((from) => every().some((e) => e.took?.some((t) => t.from === from) === true));

  /** The id a thread's box is sent under: its draft's, or (attachments only) the one its content gives. */
  function boxId(threadId: string): string | undefined {
    const draft = drafts.get(threadId);
    const box = attachments.get(threadId);
    return draft.text.trim() === '' && box.length > 0 ? attachmentOnlyId(threadId, draft.targets, box) : draft.clientId;
  }

  function drop(key: string): void {
    keyed.delete(key);
    records.remove(key);
  }

  /** The bytes of a message's attachments go (it was stored, discarded, or its thread is gone); see `attachments.release`. */
  function release(entry: OutgoingEntry): void {
    if (entry.took !== undefined) attachments.release(entry.took.map((t) => t.from));
  }

  function remove(clientId: string): void {
    const key = keyOf(clientId);
    if (key === undefined) return;
    const entry = keyed.get(key)!;
    drop(key);
    changed();
    release(entry);
  }

  /** Its id is another message's: it needs its own to be sent. Every window gives it the same one, its record's name. */
  function rename(key: string, entry: OutgoingEntry): void {
    const clientId = key === entry.clientId ? `${key.slice(0, 62)}-2` : key;
    const renamed = { ...entry, clientId, was: entry.clientId };
    keyed.set(key, renamed);
    if (records.has(key)) records.put(key, renamed);
  }

  /**
   * Windows that send one draft at once send under one id: the same message is there once, and of two messages the
   * later one gets an id of its own. One that has its own by now still counts by the id it was begun under. Of the
   * same message twice, the stored one stays and one in this window only goes; when both are stored, or neither is,
   * the later one goes.
   */
  function settleIds(): void {
    const byId = new Map<string, Array<[string, OutgoingEntry]>>();
    for (const [key, e] of keyed) byId.set(begun(e), [...(byId.get(begun(e)) ?? []), [key, e]]);
    for (const sharing of byId.values()) {
      const kept: Array<[string, OutgoingEntry]> = [];
      for (const [key, e] of sharing.sort(([k, a], [l, b]) => compare(a.at, b.at) || compare(k, l))) {
        const at = kept.findIndex(([, o]) => o.threadId === e.threadId && sameMessage(o, e));
        if (at < 0) {
          if (kept.some(([, o]) => o.clientId === e.clientId)) rename(key, e);
          kept.push([key, keyed.get(key)!]);
          continue;
        }
        const [other] = kept[at]!;
        if (records.has(other) || !records.has(key)) {
          drop(key);
          continue;
        }
        // The one kept so far is in this window only: the stored one takes its place.
        drop(other);
        kept.splice(at, 1);
        if (kept.some(([, o]) => o.clientId === e.clientId)) rename(key, e);
        kept.splice(at, 0, [key, keyed.get(key)!]);
      }
    }
  }

  /**
   * A message with this id is on its way or stored. The box records it took (`took`) are each taken out of their box
   * on their own, by key and generation, whatever else the box holds: a send whose removals storage refused in part
   * leaves only some of them, and each of those still goes. (`took` not known, a message of an earlier build: a box
   * that is that message, its id, its text and its uploaded attachments, is emptied of what this window has.) The
   * draft text goes only where the draft is that message (see `drafts.sent`); any other draft under its id is another
   * message. `stored`: the message is stored, so what it was made from is done with (the bytes of its attachments are
   * released). `here`: only this window's box is emptied, and the records stay in storage (the window that sent it
   * removes them).
   */
  function sent(
    clientId: string,
    said: Said,
    { took, stored = false, here = false }: { took?: readonly TookRecord[] | undefined; stored?: boolean; here?: boolean } = {},
  ): void {
    // Each box as it is now: exactly the message's attachments, and nothing that is not uploaded. (An empty box is the
    // box of a message without any.)
    const holds = new Map<string, boolean>();
    for (const threadId of attachments.threads()) {
      const box = attachments.get(threadId);
      holds.set(threadId, box.every((i) => i.status === 'ready') && sameAttachmentIds(box, said.attachments));
    }
    const boxIs = (threadId: string) => holds.get(threadId) ?? sameAttachmentIds([], said.attachments);
    const takeFrom = (threadId: string, records: readonly TookRecord[] | undefined) => {
      const before = attachments.took(threadId);
      const taken = new Set(attachments.take(threadId, { took: records, durable: !here }).map((a) => attachmentKey(threadId, a.id)));
      if (stored) attachments.release(before.filter((t) => taken.has(t.key)).map((t) => t.from));
    };
    if (took !== undefined) {
      const byThread = new Map<string, TookRecord[]>();
      for (const record of took) {
        const threadId = attachmentKeyParts(record.key)?.threadId;
        if (threadId !== undefined) byThread.set(threadId, [...(byThread.get(threadId) ?? []), record]);
      }
      for (const [threadId, records] of byThread) takeFrom(threadId, records);
    } else {
      for (const [threadId, same] of holds) {
        const draft = drafts.get(threadId);
        const isIt = boxId(threadId) === clientId && draft.text.trim() === said.text && (said.targets === null || sameTargets(draft.targets, said.targets));
        if (isIt && same) takeFrom(threadId, undefined);
      }
    }
    drafts.sent(clientId, said.text, said.targets, boxIs);
  }

  /**
   * What is on its way is no draft any more, under whichever id it was begun. `here`: another window just sent it, and
   * removes the box records it took itself; this window's view of storage may be older than that window's, so it
   * removes none (a box that window put back meanwhile stays).
   */
  function clearDrafts(entry: OutgoingEntry, { here = false } = {}): void {
    // Without attachments it took none.
    const took = entry.took ?? (entry.attachments === undefined ? [] : undefined);
    for (const id of [entry.clientId, entry.was]) if (id !== undefined) sent(id, entry, { took, here });
  }

  return {
    subscribe,
    /** Stable until it changes. */
    get: () => entries,
    /** No more fit: nothing is sent until one of them is stored or dealt with. */
    full: () => entries.length >= MAX_OUTGOING,
    /**
     * Moves the thread's draft here, its text and its uploaded attachments, for `targets`, and empties its box. Null
     * when there is nothing to send, an attachment is still uploading or failed, there are more than a message takes, or
     * there is no room.
     */
    send(threadId: string, at: string, targets: readonly ComposerTarget[] = drafts.get(threadId).targets): OutgoingEntry | null {
      const text = drafts.get(threadId).text.trim();
      const box = attachments.get(threadId);
      if ((text === '' && box.length === 0) || attachmentSendBlock(box) !== null || full()) return null;
      drafts.set(threadId, { text: drafts.get(threadId).text, targets });
      const draft = drafts.get(threadId);
      const said = { text, targets, attachments: box };
      // Another window may be sending something else it made from the same draft.
      const taken = [...entries, ...records.all().values()].some((e) => e.clientId === draft.clientId && !sameMessage(e, said));
      const home = drafts.details(threadId).home ?? attachments.home(threadId);
      // Attachments only: what they are says which message it is, in every window.
      const clientId = text === '' ? attachmentOnlyId(threadId, targets, box) : draft.clientId === undefined || taken ? newClientId() : draft.clientId;
      const entry: OutgoingEntry = { threadId, clientId, text, targets, at, ...(home ? { home } : {}) };
      // Saved here before it is gone there: the entry with the box's attachments is stored, then the box is emptied.
      // Where it cannot be stored, the box is emptied here only: a reload shows the draft again, so nothing is lost.
      const took = attachments.took(threadId);
      const sending = box.length > 0 ? { ...entry, attachments: box.map(toMessageAttachment), took } : entry;
      const durable = add(sending) === 'stored';
      if (box.length > 0) attachments.take(threadId, { durable, took });
      drafts.moved(threadId, targets, durable);
      return sending;
    },
    /**
     * Drops a message the user discarded, and the bytes of its attachments. Nothing is deleted on the server: what no
     * message took expires there.
     */
    discard(clientId: string): void {
      remove(clientId);
    },
    /**
     * Moves a message back into the message box, its text and its attachments; false when the box has either. Only
     * when they are stored there does it go from storage; otherwise a reload shows it here again. An attachment the
     * server no longer has comes back as a failed one that says so, which Retry uploads again from its bytes.
     */
    edit(clientId: string): boolean {
      const entry = entries.find((e) => e.clientId === clientId);
      const key = keyOf(clientId);
      if (!entry || key === undefined || attachments.get(entry.threadId).length > 0) return false;
      const kept = drafts.restore(entry.threadId, entry);
      if (kept === false) return false;
      const from = new Map<string, string>();
      for (const t of entry.took ?? []) {
        const id = attachmentKeyParts(t.key)?.id;
        if (id !== undefined && t.from !== undefined) from.set(id, t.from);
      }
      const filed = attachments.restore(entry.threadId, entry.attachments ?? [], entry.home, { from, gone: new Set(entry.unavailable ?? []) });
      if (kept === 'stored' && filed) remove(clientId);
      else {
        keyed.delete(key);
        changed();
      }
      return true;
    },
    /**
     * Keeps what was written in a side chat that is gone (`threadId`) in its main thread, as a message of its own: a
     * version of its draft (`rev`), and (`withAttachments`) the box's uploaded attachments. Every window that finds it
     * gone keeps the same message, under the id the side chat and the version give (`orphanId`): it is there once;
     * different ones are each kept. Whether it is stored: `full` when there is no room, or more attachments than a kept
     * message takes (nothing moved); `unavailable` when it is in memory only (the attachments' records stay where they
     * are).
     */
    keepOrphan(
      threadId: string,
      home: ThreadHome,
      { text, targets, rev }: Pick<ComposerDraft, 'text' | 'targets'> & { readonly rev?: string | undefined },
      at: string,
      { withAttachments = true } = {},
    ): Kept {
      const moved = withAttachments
        ? attachments
            .get(threadId)
            .filter((i) => i.status === 'ready')
            .map(toMessageAttachment)
        : [];
      if (full() || moved.length > MAX_KEPT_ATTACHMENTS) return 'full';
      if (text.trim() === '' && moved.length === 0) return 'stored';
      const entry: OutgoingEntry = { threadId: home.initiativeId, clientId: orphanId(threadId, rev), text: text.trim(), targets, at, home, gone: true };
      const took = moved.length > 0 ? attachments.took(threadId) : [];
      // Saved here before it is gone there.
      const kept = add(moved.length > 0 ? { ...entry, attachments: moved, took } : entry);
      if (moved.length > 0) attachments.take(threadId, { durable: kept === 'stored', took });
      return kept;
    },
    /**
     * A side chat that is gone (`threadId`): its messages are kept in its main thread, as messages that cannot be sent
     * as they are. Each one keeps its record (every window moves it alike); where that cannot be written, the record
     * stays as it was.
     */
    keepGone(threadId: string, home: ThreadHome): void {
      const moving = [...keyed].filter(([, e]) => e.threadId === threadId);
      for (const [key, e] of moving) {
        const moved: OutgoingEntry = { ...e, threadId: home.initiativeId, home, gone: true };
        keyed.set(key, moved);
        records.put(key, moved);
      }
      if (moving.length > 0) {
        settleIds();
        changed();
      }
    },
    /**
     * Drops every message of a thread that is gone, and the bytes of their attachments. Nothing is deleted on the
     * server (they expire there).
     */
    dropThread(threadId: string): void {
      const gone = [...keyed].filter(([, e]) => e.threadId === threadId);
      for (const [key] of gone) drop(key);
      if (gone.length > 0) changed();
      for (const [, e] of gone) release(e);
    },
    /**
     * The uploads an outgoing message holds (here and in storage) to keep on the server, and what to do with those the
     * server no longer has (`gone`): each message that holds one says so, here and, while it is still there, in
     * storage. It never creates or brings back a message. (What the server says is claimed changes nothing here: a
     * message leaves only by being stored, or by what the user does.)
     */
    holding(): { ids: string[]; gone: (ids: ReadonlySet<string>) => void } {
      const ids = [...new Set(every().flatMap((e) => e.attachments?.map((a) => a.id) ?? []))];
      return {
        ids,
        gone(gone: ReadonlySet<string>): void {
          const stored = records.all();
          let any = false;
          for (const [key, here] of [...keyed]) {
            // As it is stored now, where it is.
            const e = stored.get(key) ?? here;
            const missing = (e.attachments ?? []).filter((a) => gone.has(a.id) || e.unavailable?.includes(a.id) === true).map((a) => a.id);
            if (missing.length === (e.unavailable?.length ?? 0)) continue;
            const marked: OutgoingEntry = { ...e, unavailable: missing };
            keyed.set(key, marked);
            if (stored.has(key)) records.put(key, marked);
            any = true;
          }
          if (any) changed();
        },
      };
    },
    /** A stored message, however it was learned: it is not outgoing any more. Another one under its id needs its own. */
    noteStored(message: StudioMessage): void {
      const { clientId } = message.meta;
      if (message.authorKind !== 'human' || !isClientId(clientId)) return;
      const targets = readTargets(message.meta.targets);
      const said: Said = { text: message.text, targets, attachments: message.attachments };
      const concerned = [...keyed].filter(([, e]) => e.clientId === clientId || e.was === clientId);
      const done = concerned.filter(([, e]) => sameMessage(e, said));
      for (const [key, e] of concerned) {
        if (sameMessage(e, said)) drop(key);
        else if (e.clientId === clientId) rename(key, e);
      }
      if (concerned.length > 0) changed();
      // The box records the message took, as far as its entries here say.
      const took = done.some(([, e]) => e.took !== undefined) ? done.flatMap(([, e]) => e.took ?? []) : undefined;
      sent(clientId, said, { took, stored: true });
      for (const [, e] of done) release(e);
    },
    /** Loads saved messages and saves every later change. Called once, after the drafts, before the first render. */
    persist(to: RecordStorage): void {
      records.attach(to);
      try {
        const old = parseOldOutgoing(to.getItem(OLD_OUTGOING_KEY));
        const unplaced = old.filter((e) => records.put(newClientId(), e) !== 'stored');
        // Tried again at the next load.
        if (unplaced.length > 0) to.setItem(OLD_OUTGOING_KEY, JSON.stringify({ version: OLD_VERSION, messages: unplaced }));
        else if (old.length > 0) to.removeItem(OLD_OUTGOING_KEY);
        for (const [key, e] of records.all()) keyed.set(key, e);
        for (const e of unplaced) keyed.set(newClientId(), e);
        settleIds();
      } catch {
        // storage unavailable: they stay in memory
      }
      changed();
      for (const e of entries) clearDrafts(e);
    },
    /** Another window changed what is stored under `key`: `raw` is there now, or nothing. */
    follow(key: string, raw: string | null): void {
      const name = records.idOf(key);
      if (name === null) return;
      const entry = records.read(raw);
      // Nothing there: it was dealt with in that window.
      if (raw === null) keyed.delete(name);
      else if (entry !== null) {
        keyed.set(name, entry);
        settleIds();
      }
      changed();
      if (entry !== null) clearDrafts(entry, { here: true });
    },
  };
}

export type Outgoing = ReturnType<typeof createOutgoing>;

/** The app's outgoing messages. */
export const outgoing = createOutgoing(composerDrafts, composerAttachments);
