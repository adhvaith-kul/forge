import { putBounded } from './bounded.ts';
import { createEmitter } from './emitter.ts';

export type ComposerTarget = 'pm' | 'architect' | 'designer';

/** An unsent message and who it is for. */
export interface ComposerDraft {
  readonly text: string;
  readonly targets: readonly ComposerTarget[];
  /** Identifies the message this will be, from its first character until it is sent or emptied. */
  readonly clientId?: string;
}

/** Identifies one message across retries and windows (works on plain-HTTP LAN addresses too, unlike `randomUUID`). */
export function newClientId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const EMPTY_COMPOSER: ComposerDraft = { text: '', targets: ['pm', 'architect'] };
export const COMPOSER_STORAGE_KEY = 'al.composer.v1';
const MAX_DRAFTS = 50;
const VERSION = 1;
const TARGETS: ReadonlySet<unknown> = new Set<ComposerTarget>(['pm', 'architect', 'designer']);
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/** The part of `localStorage` unsent messages are kept in. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function isClientId(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_ID_RE.test(value);
}

/** Recipients as saved or stored: at least one, each once. */
export function readTargets(value: unknown): readonly ComposerTarget[] | null {
  if (!Array.isArray(value) || value.length === 0 || new Set(value).size !== value.length) return null;
  return value.every((t) => TARGETS.has(t)) ? (value as ComposerTarget[]) : null;
}

/** The same people, in any order. */
export function sameTargets(a: readonly ComposerTarget[], b: readonly ComposerTarget[]): boolean {
  return a.length === b.length && a.every((t) => b.includes(t));
}

/** Where a thread belongs: its project, and the initiative whose main thread it is or stands beside. */
export interface ThreadHome {
  readonly projectId: string;
  readonly initiativeId: string;
}

/** A saved home; null when it is not one, undefined when there is none. */
export function readHome(value: unknown): ThreadHome | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return null;
  const { projectId, initiativeId } = value as Record<string, unknown>;
  if (typeof projectId !== 'string' || projectId === '' || typeof initiativeId !== 'string' || initiativeId === '') return null;
  return { projectId, initiativeId };
}

// ---- What is saved ------------------------------------------------------------

export interface SavedDraft extends ComposerDraft {
  /** This exact content, and the content it was edited from: tells an edit of this copy from an edit of another one. */
  readonly rev?: string;
  readonly base?: string;
  /** Its id is that of a message which may have reached the server. */
  readonly tried?: true;
  /** Absent on drafts of earlier builds, until a project load has their thread. */
  readonly home?: ThreadHome;
}

const isOptionalId = (value: unknown) => value === undefined || isClientId(value);

function parseDraft(value: unknown): SavedDraft | null {
  if (typeof value !== 'object' || value === null) return null;
  const { text, targets, clientId, rev, base, tried, home } = value as Record<string, unknown>;
  const recipients = readTargets(targets);
  const belongs = readHome(home);
  if (typeof text !== 'string' || recipients === null || belongs === null) return null;
  if (!isOptionalId(clientId) || !isOptionalId(rev) || !isOptionalId(base) || (tried !== undefined && tried !== true)) return null;
  return {
    text,
    targets: recipients,
    ...(isClientId(clientId) ? { clientId } : {}),
    ...(isClientId(rev) ? { rev } : {}),
    ...(isClientId(base) ? { base } : {}),
    ...(tried === true ? { tried } : {}),
    ...(belongs ? { home: belongs } : {}),
  };
}

/** An emptied draft only keeps its recipients, so it goes before one with text. */
function putSaved(saved: Map<string, SavedDraft>, threadId: string, draft: SavedDraft): void {
  putBounded(saved, threadId, draft, MAX_DRAFTS, (d) => d.text === '');
}

/** Saved drafts; anything that is not exactly this version and shape is dropped. */
export function parseComposerDrafts(raw: string | null): Map<string, SavedDraft> {
  const out = new Map<string, SavedDraft>();
  if (raw === null) return out;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return out;
  }
  if (typeof data !== 'object' || data === null) return out;
  const { version, drafts: saved } = data as Record<string, unknown>;
  if (version !== VERSION || !Array.isArray(saved)) return out;
  for (const entry of saved) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') continue;
    const draft = parseDraft(entry[1]);
    if (draft) putSaved(out, entry[0], draft);
  }
  return out;
}

export function serializeComposerDrafts(map: ReadonlyMap<string, SavedDraft>): string {
  return JSON.stringify({ version: VERSION, drafts: [...map] });
}

// ---- The store ----------------------------------------------------------------

/** This window's copy of a draft. */
interface Copy {
  readonly draft: ComposerDraft;
  readonly rev: string | undefined;
  readonly base: string | undefined;
  readonly tried: boolean;
  readonly home: ThreadHome | undefined;
  /** Edited here since this window last took over what another one saved. */
  readonly edited: boolean;
}

const contentOf = ({ text, targets, clientId }: ComposerDraft): ComposerDraft => ({ text, targets, ...(clientId === undefined ? {} : { clientId }) });

function savedOf({ draft, rev, base, tried, home }: Copy): SavedDraft {
  return { ...draft, rev, base, ...(tried ? { tried } : {}), ...(home ? { home } : {}) };
}

/**
 * Unsent messages by thread id (an initiative or a side chat), oldest edit first, saved as they are written and shared
 * by all windows of a browser: a window takes over what another one saves, unless both were edited at once. Pure (no React/DOM).
 */
export function createComposerDrafts() {
  const copies = new Map<string, Copy>();
  const { subscribe, emit } = createEmitter();
  let storage: DraftStorage | null = null;

  function put(threadId: string, copy: Copy): void {
    putBounded(copies, threadId, copy, MAX_DRAFTS, (c) => c.draft.text === '');
  }

  /** Applies one change to the saved drafts, so drafts another window saved stay. */
  function store(apply: (saved: Map<string, SavedDraft>) => void): void {
    if (storage === null) return;
    try {
      const saved = parseComposerDrafts(storage.getItem(COMPOSER_STORAGE_KEY));
      apply(saved);
      storage.setItem(COMPOSER_STORAGE_KEY, serializeComposerDrafts(saved));
    } catch {
      // storage unavailable or full: the draft stays in memory
    }
  }

  /** The next content of a draft, made from this window's copy. */
  function change(threadId: string, draft: ComposerDraft, over: { edited: boolean; tried: boolean; home?: ThreadHome }): void {
    const before = copies.get(threadId);
    const copy: Copy = { draft, rev: newClientId(), base: before?.rev, ...over, home: over.home ?? before?.home };
    put(threadId, copy);
    store((saved) => putSaved(saved, threadId, savedOf(copy)));
    emit();
  }

  /** Takes over a saved draft as it is. */
  function adopt(threadId: string, saved: SavedDraft): void {
    const home = saved.home ?? copies.get(threadId)?.home;
    put(threadId, { draft: contentOf(saved), rev: saved.rev, base: saved.base, tried: saved.tried === true, home, edited: false });
  }

  /** The thread's unsent message; `empty` while nothing was written there. */
  const get = (threadId: string, empty: ComposerDraft = EMPTY_COMPOSER): ComposerDraft => copies.get(threadId)?.draft ?? empty;

  return {
    subscribe,
    get,
    /** Threads with a draft (an emptied one too). */
    threads: (): string[] => [...copies.keys()],
    /** A draft, where its thread belongs, and whether this window's user edited it since it took over another window's. */
    details(threadId: string): { draft: ComposerDraft; home: ThreadHome | undefined; edited: boolean } {
      const copy = copies.get(threadId);
      return { draft: copy?.draft ?? EMPTY_COMPOSER, home: copy?.home, edited: copy?.edited === true };
    },
    /** Where threads belong, for drafts that do not say. The same draft otherwise, so other windows leave theirs alone. */
    learnHomes(homes: ReadonlyMap<string, ThreadHome>): void {
      for (const [threadId, copy] of [...copies]) {
        const home = homes.get(threadId);
        if (home === undefined || copy.home !== undefined) continue;
        const known: Copy = { ...copy, home };
        copies.set(threadId, known);
        store((saved) => {
          if (saved.get(threadId)?.rev === copy.rev) saved.set(threadId, savedOf(known));
        });
      }
    },
    /** What the user wrote. The id follows from it (see `ComposerDraft`). */
    set(threadId: string, { text, targets }: Pick<ComposerDraft, 'text' | 'targets'>, home?: ThreadHome): void {
      const before = get(threadId);
      if (text === before.text && targets.length === before.targets.length && targets.every((t, i) => t === before.targets[i])) return;
      // A message that may have reached the server is never changed: what it becomes is another message.
      const keep = before.text !== '' && before.clientId !== undefined && copies.get(threadId)?.tried !== true;
      const clientId = text === '' ? undefined : keep ? before.clientId : newClientId();
      change(threadId, contentOf({ text, targets, clientId }), { edited: true, tried: false, home });
    },
    /** Puts a message that was not sent back into an empty box; as it is, it is still that message. */
    restore(threadId: string, { text, targets, clientId, home }: Required<ComposerDraft> & { home?: ThreadHome }): boolean {
      if (get(threadId).text !== '') return false;
      change(threadId, { text, targets, clientId }, { edited: true, tried: true, home });
      return true;
    },
    /** Forgets a thread's unsent message (its side chat was deleted). */
    drop(threadId: string): void {
      if (!copies.delete(threadId)) return;
      store((saved) => void saved.delete(threadId));
      emit();
    },
    /** A message with this id is on its way or stored: a draft that is that message is gone, any other is another message. */
    sent(clientId: string, text: string, targets: readonly ComposerTarget[] | null): void {
      for (const [threadId, { draft }] of [...copies]) {
        if (draft.clientId !== clientId) continue;
        const same = draft.text.trim() === text && (targets === null || sameTargets(draft.targets, targets));
        if (same) change(threadId, { text: '', targets: draft.targets }, { edited: false, tried: false });
        else change(threadId, { ...draft, clientId: newClientId() }, { edited: true, tried: false });
      }
    },
    /** Loads saved drafts and saves every later change. Called once, before the first render. */
    persist(to: DraftStorage): void {
      storage = to;
      try {
        for (const [id, saved] of parseComposerDrafts(to.getItem(COMPOSER_STORAGE_KEY))) adopt(id, saved);
      } catch {
        // storage unavailable: drafts simply aren't remembered
      }
      // A draft an earlier build saved has no id yet.
      for (const [id, { draft }] of [...copies]) {
        if (draft.text !== '' && draft.clientId === undefined) change(id, { ...draft, clientId: newClientId() }, { edited: false, tried: false });
      }
      emit();
    },
    /** Another window saved drafts (`raw`, in the order they were saved). */
    follow(raw: string): void {
      const now = parseComposerDrafts(raw);
      // Forgotten there (or one too many); an edit made here stays, as it does when a draft changes elsewhere.
      for (const [id, copy] of [...copies]) if (!now.has(id) && !copy.edited) copies.delete(id);
      for (const [id, saved] of now) {
        const copy = copies.get(id);
        if (copy && copy.rev === saved.rev) continue;
        // Made from this window's copy, or this window's copy came from there too. Otherwise both were edited.
        if (copy && copy.edited && (copy.rev === undefined || saved.base !== copy.rev)) continue;
        adopt(id, saved);
      }
      emit();
    },
  };
}

export type ComposerDrafts = ReturnType<typeof createComposerDrafts>;

/** The app's drafts. */
export const composerDrafts = createComposerDrafts();
export const subscribeComposerDrafts = composerDrafts.subscribe;
export const getComposerDraft = composerDrafts.get;
export const setComposerDraft = composerDrafts.set;
export const persistComposerDrafts = composerDrafts.persist;
