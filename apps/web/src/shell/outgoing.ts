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
  type DraftStorage,
  type ThreadHome,
} from './composerDrafts.ts';
import { createEmitter } from './emitter.ts';
import type { OutgoingMessage } from './studioRequests.ts';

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

export const OUTGOING_STORAGE_KEY = 'al.outgoing.v1';
const MAX_OUTGOING = 50;
const VERSION = 1;

function parseEntry(value: unknown): OutgoingEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const { threadId, clientId, text, targets, at, home, gone } = value as Record<string, unknown>;
  const recipients = readTargets(targets);
  const belongs = readHome(home);
  if (typeof threadId !== 'string' || threadId === '' || !isClientId(clientId) || typeof at !== 'string') return null;
  if (typeof text !== 'string' || text === '' || recipients === null || belongs === null || (gone !== undefined && gone !== true)) return null;
  return { threadId, clientId, text, targets: recipients, at, ...(belongs ? { home: belongs } : {}), ...(gone ? { gone } : {}) };
}

/** Saved outgoing messages; anything that is not exactly this version and shape is dropped. */
export function parseOutgoing(raw: string | null): OutgoingEntry[] {
  if (raw === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof data !== 'object' || data === null) return [];
  const { version, messages } = data as Record<string, unknown>;
  if (version !== VERSION || !Array.isArray(messages)) return [];
  const byId = new Map<string, OutgoingEntry>();
  for (const raw of messages) {
    const entry = parseEntry(raw);
    if (entry && byId.size < MAX_OUTGOING) byId.set(entry.clientId, entry);
  }
  return [...byId.values()];
}

const without = (entries: readonly OutgoingEntry[], clientId: string) => entries.filter((e) => e.clientId !== clientId);
const withEntry = (entries: readonly OutgoingEntry[], entry: OutgoingEntry) => [...without(entries, entry.clientId), entry];

function sameMessage(entry: OutgoingMessage, text: string, targets: readonly ComposerTarget[] | null): boolean {
  return entry.text === text && (targets === null || sameTargets(entry.targets, targets));
}

/**
 * Outgoing messages of every thread, oldest first, shared by all windows of a browser. Nothing here is ever sent
 * by itself: a message leaves by being stored, or by what the user does with it. Pure (no React/DOM).
 */
export function createOutgoing(drafts: ComposerDrafts) {
  let entries: readonly OutgoingEntry[] = [];
  let storage: DraftStorage | null = null;
  /** Ids known to be saved: one of these that is no longer saved was removed in another window. */
  let saved = new Set<string>();
  const { subscribe, emit } = createEmitter();

  function readSaved(): OutgoingEntry[] {
    if (storage === null) return [];
    try {
      return parseOutgoing(storage.getItem(OUTGOING_STORAGE_KEY));
    } catch {
      return [];
    }
  }

  /** Applies a change here and to what is saved, so messages another window saved stay. */
  function change(apply: (list: readonly OutgoingEntry[]) => readonly OutgoingEntry[]): void {
    entries = apply(entries);
    if (storage !== null) {
      const next = apply(readSaved());
      try {
        storage.setItem(OUTGOING_STORAGE_KEY, JSON.stringify({ version: VERSION, messages: next }));
        saved = new Set(next.map((e) => e.clientId));
      } catch {
        // storage unavailable or full: they stay in memory
      }
    }
    emit();
  }

  const find = (clientId: string) => entries.find((e) => e.clientId === clientId);

  function remove(clientId: string): void {
    if (find(clientId)) change((list) => without(list, clientId));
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
      const elsewhere = readSaved();
      if (text === '' || Math.max(entries.length, elsewhere.length) >= MAX_OUTGOING) return null;
      drafts.set(threadId, { text: drafts.get(threadId).text, targets });
      const draft = drafts.get(threadId);
      // Another window may be sending something else it made from the same draft.
      const taken = [...entries, ...elsewhere].some((e) => e.clientId === draft.clientId && !sameMessage(e, text, targets));
      const { home } = drafts.details(threadId);
      const clientId = draft.clientId === undefined || taken ? newClientId() : draft.clientId;
      const entry: OutgoingEntry = { threadId, clientId, text, targets, at, ...(home ? { home } : {}) };
      // Saved here before it is gone there.
      change((list) => withEntry(list, entry));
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
      if (Math.max(entries.length, readSaved().length) >= MAX_OUTGOING) return false;
      const entry: OutgoingEntry = { threadId: home.initiativeId, clientId: newClientId(), text: text.trim(), targets, at, home, gone: true };
      change((list) => withEntry(list, entry));
      return true;
    },
    /** Drops every message of a thread that is gone. */
    dropThread(threadId: string): void {
      if (entries.some((e) => e.threadId === threadId)) change((list) => list.filter((e) => e.threadId !== threadId));
    },
    /** A stored message, however it was learned: it is not outgoing any more. */
    noteStored(message: StudioMessage): void {
      const { clientId } = message.meta;
      if (message.authorKind !== 'human' || !isClientId(clientId)) return;
      const targets = readTargets(message.meta.targets);
      const entry = find(clientId);
      if (entry) {
        if (sameMessage(entry, message.text, targets)) remove(clientId);
        else {
          // Its id is another message's (two windows sent two texts of one draft): it needs its own to be sent.
          const renamed = { ...entry, clientId: newClientId() };
          change((list) => withEntry(without(list, clientId), renamed));
        }
      }
      drafts.sent(clientId, message.text, targets);
    },
    /** Loads saved messages and saves every later change. Called once, after the drafts, before the first render. */
    persist(to: DraftStorage): void {
      storage = to;
      this.follow();
    },
    /** Another window changed what is saved. */
    follow(): void {
      const now = readSaved();
      const next = new Set(now.map((e) => e.clientId));
      const added = now.filter((e) => !find(e.clientId));
      // Kept: what could not be saved here.
      entries = [...now, ...entries.filter((e) => !saved.has(e.clientId) && !next.has(e.clientId))];
      saved = next;
      for (const e of added) drafts.sent(e.clientId, e.text, e.targets);
      emit();
    },
  };
}

export type Outgoing = ReturnType<typeof createOutgoing>;

/** The app's outgoing messages. */
export const outgoing = createOutgoing(composerDrafts);
