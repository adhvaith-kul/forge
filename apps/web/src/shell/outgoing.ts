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
}

/** Each message is kept under this and its id. */
export const OUTGOING_PREFIX = 'al.outgoing.v2:';
/** The one entry earlier builds kept every message in. */
export const OLD_OUTGOING_KEY = 'al.outgoing.v1';
const MAX_OUTGOING = 50;
const OLD_VERSION = 1;

/** A stored message; null when it is not exactly that shape. */
export function parseEntry(value: unknown): OutgoingEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const { threadId, clientId, text, targets, at, home, gone } = value as Record<string, unknown>;
  const recipients = readTargets(targets);
  const belongs = readHome(home);
  if (typeof threadId !== 'string' || threadId === '' || !isClientId(clientId) || typeof at !== 'string') return null;
  if (typeof text !== 'string' || text === '' || recipients === null || belongs === null || (gone !== undefined && gone !== true)) return null;
  return { threadId, clientId, text, targets: recipients, at, ...(belongs ? { home: belongs } : {}), ...(gone ? { gone } : {}) };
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

const without = (entries: readonly OutgoingEntry[], clientId: string) => entries.filter((e) => e.clientId !== clientId);
const byTime = (a: OutgoingEntry, b: OutgoingEntry) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);

function sameMessage(entry: OutgoingMessage, text: string, targets: readonly ComposerTarget[] | null): boolean {
  return entry.text === text && (targets === null || sameTargets(entry.targets, targets));
}

/**
 * Outgoing messages of every thread, oldest first, shared by all windows of a browser. Nothing here is ever sent
 * by itself: a message leaves by being stored, or by what the user does with it. Pure (no React/DOM).
 */
export function createOutgoing(drafts: ComposerDrafts) {
  let entries: readonly OutgoingEntry[] = [];
  const records = createRecords(OUTGOING_PREFIX, parseEntry, { max: MAX_OUTGOING, counts: () => true });
  const { subscribe, emit } = createEmitter();

  const find = (clientId: string) => entries.find((e) => e.clientId === clientId);
  const full = () => Math.max(entries.length, records.all().size) >= MAX_OUTGOING;

  /** Here and in storage; where it cannot be stored, it stays in memory. */
  function add(entry: OutgoingEntry): void {
    entries = [...without(entries, entry.clientId), entry];
    records.put(entry.clientId, entry);
    emit();
  }

  function remove(clientId: string): void {
    if (!find(clientId)) return;
    entries = without(entries, clientId);
    records.remove(clientId);
    emit();
  }

  /** Its id is another message's (two windows sent two texts of one draft): it needs its own to be sent. */
  function rename(entry: OutgoingEntry): void {
    const renamed = { ...entry, clientId: newClientId() };
    entries = [...without(entries, entry.clientId), renamed];
    records.put(renamed.clientId, renamed, [entry.clientId]);
    emit();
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
      const entry = find(clientId);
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
      for (const e of entries) if (e.threadId === threadId) remove(e.clientId);
    },
    /** A stored message, however it was learned: it is not outgoing any more. */
    noteStored(message: StudioMessage): void {
      const { clientId } = message.meta;
      if (message.authorKind !== 'human' || !isClientId(clientId)) return;
      const targets = readTargets(message.meta.targets);
      const entry = find(clientId);
      if (entry) {
        if (sameMessage(entry, message.text, targets)) remove(clientId);
        else rename(entry);
      }
      drafts.sent(clientId, message.text, targets);
    },
    /** Loads saved messages and saves every later change. Called once, after the drafts, before the first render. */
    persist(to: RecordStorage): void {
      records.attach(to);
      try {
        const old = parseOldOutgoing(to.getItem(OLD_OUTGOING_KEY));
        const unplaced = old.filter((e) => !records.has(e.clientId) && records.put(e.clientId, e) !== 'stored');
        // Tried again at the next load.
        if (unplaced.length > 0) to.setItem(OLD_OUTGOING_KEY, JSON.stringify({ version: OLD_VERSION, messages: unplaced }));
        else if (old.length > 0) to.removeItem(OLD_OUTGOING_KEY);
        const stored = [...records.all().values()];
        entries = [...stored, ...unplaced, ...entries.filter((e) => !stored.some((s) => s.clientId === e.clientId))].sort(byTime);
      } catch {
        // storage unavailable: they stay in memory
      }
      for (const e of entries) drafts.sent(e.clientId, e.text, e.targets);
      emit();
    },
    /** Another window changed what is stored under `key`: `raw` is there now, or nothing. */
    follow(key: string, raw: string | null): void {
      const clientId = records.idOf(key);
      if (clientId === null) return;
      const here = find(clientId);
      const entry = records.read(raw);
      if (raw === null) {
        // Dealt with there.
        entries = without(entries, clientId);
      } else if (entry !== null && entry.clientId === clientId) {
        if (here && sameMessage(here, entry.text, entry.targets)) return;
        entries = [...without(entries, clientId), entry].sort(byTime);
        // Both windows sent a text of one draft at once: this window's is another message.
        if (here) add({ ...here, clientId: newClientId() });
        drafts.sent(clientId, entry.text, entry.targets);
      }
      emit();
    },
  };
}

export type Outgoing = ReturnType<typeof createOutgoing>;

/** The app's outgoing messages. */
export const outgoing = createOutgoing(composerDrafts);
