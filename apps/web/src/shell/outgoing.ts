import type { StudioMessage } from '#shared';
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

/** A stored message; null when it is not exactly that shape. */
export function parseEntry(value: unknown): OutgoingEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const { threadId, clientId, text, targets, at, home, gone, was } = value as Record<string, unknown>;
  const recipients = readTargets(targets);
  const belongs = readHome(home);
  if (typeof threadId !== 'string' || threadId === '' || !isClientId(clientId) || typeof at !== 'string') return null;
  if (typeof text !== 'string' || text === '' || recipients === null || belongs === null || (gone !== undefined && gone !== true)) return null;
  if (was !== undefined && !isClientId(was)) return null;
  return { threadId, clientId, text, targets: recipients, at, ...(belongs ? { home: belongs } : {}), ...(gone ? { gone } : {}), ...(was ? { was } : {}) };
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

function sameMessage(entry: OutgoingMessage, text: string, targets: readonly ComposerTarget[] | null): boolean {
  return entry.text === text && (targets === null || sameTargets(entry.targets, targets));
}

/** Whether `message`, as it was sent, is this entry (which may have another id by now). */
export function isEntry(entry: OutgoingEntry, message: OutgoingMessage): boolean {
  return (entry.clientId === message.clientId || entry.was === message.clientId) && sameMessage(entry, message.text, message.targets);
}

/**
 * Outgoing messages of every thread, oldest first, shared by all windows of a browser. Nothing here is ever sent
 * by itself: a message leaves by being stored, or by what the user does with it. Pure (no React/DOM).
 */
export function createOutgoing(drafts: ComposerDrafts) {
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
        if (kept.some((o) => o.threadId === e.threadId && sameMessage(o, e.text, e.targets))) drop(key);
        else {
          if (kept.some((o) => o.clientId === e.clientId)) rename(key, e);
          kept.push(e);
        }
      }
    }
  }

  /** What is on its way is no draft any more, under whichever id it was begun. */
  function clearDrafts(entry: OutgoingEntry): void {
    for (const id of [entry.clientId, entry.was]) if (id !== undefined) drafts.sent(id, entry.text, entry.targets);
  }

  return {
    subscribe,
    /** Stable until it changes. */
    get: () => entries,
    /** No more fit: nothing is sent until one of them is stored or dealt with. */
    full: () => entries.length >= MAX_OUTGOING,
    /** Moves the thread's draft here, for `targets`, and empties its box. Null when there is nothing to send, or no room. */
    send(threadId: string, at: string, targets: readonly ComposerTarget[] = drafts.get(threadId).targets): OutgoingEntry | null {
      const text = drafts.get(threadId).text.trim();
      if (text === '' || full()) return null;
      drafts.set(threadId, { text: drafts.get(threadId).text, targets });
      const draft = drafts.get(threadId);
      // Another window may be sending something else it made from the same draft.
      const taken = [...entries, ...records.all().values()].some((e) => e.clientId === draft.clientId && !sameMessage(e, text, targets));
      const { home } = drafts.details(threadId);
      const clientId = draft.clientId === undefined || taken ? newClientId() : draft.clientId;
      const entry: OutgoingEntry = { threadId, clientId, text, targets, at, ...(home ? { home } : {}) };
      // Saved here before it is gone there.
      add(entry);
      drafts.set(threadId, { text: '', targets });
      return entry;
    },
    discard: remove,
    /** Moves a message back into the message box; false when that has text. */
    edit(clientId: string): boolean {
      const entry = entries.find((e) => e.clientId === clientId);
      if (!entry || !drafts.restore(entry.threadId, entry)) return false;
      remove(clientId);
      return true;
    },
    /** Keeps the text of a side chat that is gone in its main thread, as a message of its own; false when there is no room. */
    keepOrphan(home: ThreadHome, { text, targets }: ComposerDraft, at: string): boolean {
      if (full()) return false;
      add({ threadId: home.initiativeId, clientId: newClientId(), text: text.trim(), targets, at, home, gone: true });
      return true;
    },
    /** Drops every message of a thread that is gone. */
    dropThread(threadId: string): void {
      const gone = [...keyed].filter(([, e]) => e.threadId === threadId);
      for (const [key] of gone) drop(key);
      if (gone.length > 0) changed();
    },
    /** A stored message, however it was learned: it is not outgoing any more. Another one under its id needs its own. */
    noteStored(message: StudioMessage): void {
      const { clientId } = message.meta;
      if (message.authorKind !== 'human' || !isClientId(clientId)) return;
      const targets = readTargets(message.meta.targets);
      const concerned = [...keyed].filter(([, e]) => e.clientId === clientId || e.was === clientId);
      for (const [key, e] of concerned) {
        if (sameMessage(e, message.text, targets)) drop(key);
        else if (e.clientId === clientId) rename(key, e);
      }
      if (concerned.length > 0) changed();
      drafts.sent(clientId, message.text, targets);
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
export const outgoing = createOutgoing(composerDrafts);
