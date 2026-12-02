import type { MessageAttachment, StudioMessage } from '#shared';
import { attachmentSendBlock, composerAttachments, type ComposerAttachments } from './composerAttachments.ts';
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
import { createEmitter } from './emitter.ts';
import { parseAttachments, sameAttachmentIds, toMessageAttachment } from './messageAttachments.ts';
import type { OutgoingMessage } from './studioRequests.ts';
import { createRecords, type RecordStorage } from './unsentRecords.ts';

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
}

/** Each message is kept under this and a name of its own (an earlier build: its id), which never changes. */
export const OUTGOING_PREFIX = 'al.outgoing.v2:';
/** The one entry earlier builds kept every message in. */
export const OLD_OUTGOING_KEY = 'al.outgoing.v1';
const MAX_OUTGOING = 50;
const OLD_VERSION = 1;

/** A stored message; null when it is not exactly that shape. It has text, attachments, or both. */
export function parseEntry(value: unknown): OutgoingEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const { threadId, clientId, text, targets, at, home, gone, was, attachments } = value as Record<string, unknown>;
  const recipients = readTargets(targets);
  const belongs = readHome(home);
  const sent = attachments === undefined ? [] : parseAttachments(attachments);
  if (typeof threadId !== 'string' || threadId === '' || !isClientId(clientId) || typeof at !== 'string') return null;
  // Present only when there is something.
  if (sent === null || (attachments !== undefined && sent.length === 0)) return null;
  if (typeof text !== 'string' || (text === '' && sent.length === 0) || recipients === null || belongs === null || (gone !== undefined && gone !== true))
    return null;
  if (was !== undefined && !isClientId(was)) return null;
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

  /** Here and in storage, in a record no other send has; where it cannot be stored, it stays in memory. */
  function add(entry: OutgoingEntry): void {
    const key = newClientId();
    keyed.set(key, entry);
    records.put(key, entry);
    changed();
  }

  function drop(key: string): void {
    keyed.delete(key);
    records.remove(key);
  }

  function remove(clientId: string): void {
    const key = keyOf(clientId);
    if (key === undefined) return;
    drop(key);
    changed();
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
   * later one gets an id of its own. One that has its own by now still counts by the id it was begun under.
   */
  function settleIds(): void {
    const byId = new Map<string, Array<[string, OutgoingEntry]>>();
    for (const [key, e] of keyed) {
      const begun = e.was ?? e.clientId;
      byId.set(begun, [...(byId.get(begun) ?? []), [key, e]]);
    }
    for (const sharing of byId.values()) {
      const kept: OutgoingEntry[] = [];
      for (const [key, e] of sharing.sort(([k, a], [l, b]) => compare(a.at, b.at) || compare(k, l))) {
        if (kept.some((o) => o.threadId === e.threadId && sameMessage(o, e))) drop(key);
        else {
          if (kept.some((o) => o.clientId === e.clientId)) rename(key, e);
          kept.push(e);
        }
      }
    }
  }

  /**
   * A message with this id is on its way or stored. A box that is that message (its id, its text, its uploaded
   * attachments) is emptied of it; any other draft under its id is another message (see `drafts.sent`).
   */
  function sent(clientId: string, said: Said): void {
    for (const threadId of attachments.threads()) {
      const draft = drafts.get(threadId);
      const box = attachments.get(threadId).filter((i) => i.status === 'ready');
      const isIt = draft.clientId === clientId && draft.text.trim() === said.text && (said.targets === null || sameTargets(draft.targets, said.targets));
      if (isIt && box.length > 0 && sameAttachmentIds(box, said.attachments)) attachments.take(threadId);
    }
    drafts.sent(clientId, said.text, said.targets);
  }

  /** What is on its way is no draft any more, under whichever id it was begun. */
  function clearDrafts(entry: OutgoingEntry): void {
    for (const id of [entry.clientId, entry.was]) if (id !== undefined) sent(id, entry);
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
      const { home } = drafts.details(threadId);
      const clientId = draft.clientId === undefined || taken ? newClientId() : draft.clientId;
      const entry: OutgoingEntry = { threadId, clientId, text, targets, at, ...(home ? { home } : {}) };
      // Saved here before it is gone there: the entry with the box's attachments is stored, then the box is emptied.
      const sending = box.length > 0 ? { ...entry, attachments: box.map(toMessageAttachment) } : entry;
      add(sending);
      if (box.length > 0) attachments.take(threadId);
      drafts.set(threadId, { text: '', targets });
      // An attachment-only draft put back from a message is still that message's: it is not any more.
      drafts.renewId(threadId);
      return sending;
    },
    /** Drops a message the user discarded, and deletes its attachments on the server (one a stored message holds is kept there). */
    discard(clientId: string): void {
      const entry = entries.find((e) => e.clientId === clientId);
      remove(clientId);
      if (entry) attachments.discardSent(entry.attachments);
    },
    /** Moves a message back into the message box, its text and its attachments; false when the box has either. */
    edit(clientId: string): boolean {
      const entry = entries.find((e) => e.clientId === clientId);
      if (!entry || attachments.get(entry.threadId).length > 0 || !drafts.restore(entry.threadId, entry)) return false;
      attachments.restore(entry.threadId, entry.attachments ?? [], entry.home);
      remove(clientId);
      return true;
    },
    /**
     * Keeps what was written in a side chat that is gone (`threadId`) in its main thread, as a message of its own: its
     * text and its uploaded attachments. False when there is no room.
     */
    keepOrphan(threadId: string, home: ThreadHome, { text, targets }: ComposerDraft, at: string): boolean {
      if (full()) return false;
      const moved = attachments
        .get(threadId)
        .filter((i) => i.status === 'ready')
        .map(toMessageAttachment);
      const entry: OutgoingEntry = { threadId: home.initiativeId, clientId: newClientId(), text: text.trim(), targets, at, home, gone: true };
      // Saved here before it is gone there.
      add(moved.length > 0 ? { ...entry, attachments: moved } : entry);
      if (moved.length > 0) attachments.take(threadId);
      return true;
    },
    /** Drops every message of a thread that is gone. `discard`: the user deleted it here, and their attachments go too. */
    dropThread(threadId: string, { discard = false }: { discard?: boolean } = {}): void {
      const gone = [...keyed].filter(([, e]) => e.threadId === threadId);
      for (const [key, e] of gone) {
        drop(key);
        if (discard) attachments.discardSent(e.attachments);
      }
      if (gone.length > 0) changed();
    },
    /** A stored message, however it was learned: it is not outgoing any more. Another one under its id needs its own. */
    noteStored(message: StudioMessage): void {
      const { clientId } = message.meta;
      if (message.authorKind !== 'human' || !isClientId(clientId)) return;
      const targets = readTargets(message.meta.targets);
      const said: Said = { text: message.text, targets, attachments: message.attachments };
      const concerned = [...keyed].filter(([, e]) => e.clientId === clientId || e.was === clientId);
      for (const [key, e] of concerned) {
        if (sameMessage(e, said)) drop(key);
        else if (e.clientId === clientId) rename(key, e);
      }
      if (concerned.length > 0) changed();
      sent(clientId, said);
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
      if (entry !== null) clearDrafts(entry);
    },
  };
}

export type Outgoing = ReturnType<typeof createOutgoing>;

/** The app's outgoing messages. */
export const outgoing = createOutgoing(composerDrafts, composerAttachments);
