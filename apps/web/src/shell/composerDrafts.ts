import { createEmitter } from './emitter.ts';
import { createRecords, type Kept, type RecordStorage } from './unsentRecords.ts';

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
/** Each draft is kept under this and its thread, its window and its count there. */
export const DRAFT_PREFIX = 'al.draft.v2:';
/** The one entry earlier builds kept every draft in. */
export const OLD_DRAFTS_KEY = 'al.composer.v1';
/** Drafts with text that are stored, and (apart from them) emptied ones, which only keep their recipients. */
export const MAX_DRAFTS = 50;
const OLD_VERSION = 1;
const TARGETS: ReadonlySet<unknown> = new Set<ComposerTarget>(['pm', 'architect', 'designer']);
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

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

/** One window's copy of a thread's draft, as it is stored. A stored copy never changes: an edit is another one. */
export interface SavedDraft extends ComposerDraft {
  readonly threadId: string;
  /** This exact content: the window that wrote it, and its count there. */
  readonly rev: string;
  /** The contents this one was made from; they are no drafts of their own any more. */
  readonly over: readonly string[];
  /** When it was written: of two copies the later one is the newer one. */
  readonly at: number;
  /** Its id is that of a message which may have reached the server. */
  readonly tried?: true;
  /** Absent on drafts of earlier builds, until a project load has their thread. */
  readonly home?: ThreadHome;
}

const MAX_OVER = 2;
const isOptionalId = (value: unknown) => value === undefined || isClientId(value);

/** What a draft says, in either format. */
function readContent(value: Record<string, unknown>): Pick<SavedDraft, 'text' | 'targets' | 'clientId' | 'tried' | 'home'> | null {
  const { text, targets, clientId, tried, home } = value;
  const recipients = readTargets(targets);
  const belongs = readHome(home);
  if (typeof text !== 'string' || recipients === null || belongs === null) return null;
  if (!isOptionalId(clientId) || (tried !== undefined && tried !== true)) return null;
  return {
    text,
    targets: recipients,
    ...(isClientId(clientId) ? { clientId } : {}),
    ...(tried === true ? { tried } : {}),
    ...(belongs ? { home: belongs } : {}),
  };
}

/** A stored draft; null when it is not exactly that shape. */
export function parseDraft(value: unknown): SavedDraft | null {
  if (typeof value !== 'object' || value === null) return null;
  const { threadId, rev, over, at } = value as Record<string, unknown>;
  const content = readContent(value as Record<string, unknown>);
  if (content === null || typeof threadId !== 'string' || threadId === '' || !isClientId(rev)) return null;
  if (!Array.isArray(over) || over.length > MAX_OVER || !over.every(isClientId) || typeof at !== 'number' || !Number.isFinite(at)) return null;
  return { ...content, threadId, rev, over, at };
}

/** The drafts of an earlier build, oldest edit first; anything that is not exactly its version and shape is dropped. */
export function parseOldDrafts(raw: string | null): Array<Pick<SavedDraft, 'threadId' | 'text' | 'targets' | 'clientId' | 'tried' | 'home'>> {
  if (raw === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof data !== 'object' || data === null) return [];
  const { version, drafts: saved } = data as Record<string, unknown>;
  if (version !== OLD_VERSION || !Array.isArray(saved)) return [];
  const out = new Map<string, Pick<SavedDraft, 'threadId' | 'text' | 'targets' | 'clientId' | 'tried' | 'home'>>();
  for (const entry of saved) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'object' || entry[1] === null) continue;
    const content = readContent(entry[1] as Record<string, unknown>);
    if (content) out.set(entry[0], { ...content, threadId: entry[0] });
  }
  return [...out.values()];
}

// ---- The store ----------------------------------------------------------------

/** One version of a thread's draft: this window's copy, or a copy another window stored. */
export interface DraftVersion extends Pick<ComposerDraft, 'text' | 'targets'> {
  /** Which version it is (its `rev`; of the same text in several, the oldest one's). */
  readonly rev: string;
  /** Every stored record it stands for. */
  readonly revs: readonly string[];
  readonly at: number;
}

/** This window's copy of a draft: what its box shows. */
interface Copy {
  readonly draft: ComposerDraft;
  readonly rev: string;
  /** The stored content it is, or was last made from. */
  stored: string | null;
  kept: Kept;
  readonly at: number;
  readonly tried: boolean;
  home: ThreadHome | undefined;
  /** Edited here since this window last took over what another one saved. */
  readonly edited: boolean;
}

const contentOf = ({ text, targets, clientId }: ComposerDraft): ComposerDraft => ({ text, targets, ...(clientId === undefined ? {} : { clientId }) });
const recordId = (threadId: string, rev: string) => `${threadId}:${rev}`;
const byTime = (a: SavedDraft, b: SavedDraft) => a.at - b.at || (a.rev < b.rev ? -1 : 1);

/**
 * Unsent messages by thread id (an initiative or a side chat), saved as they are written and shared by all windows of a
 * browser: a window takes over what another one saves, unless both were edited at once. Then both copies are kept; after
 * a reload the newer one is in the box, and the other one is listed (`left`). Nothing with text is ever dropped for
 * another: past the limit a draft stays in its window (`keptHere`). Pure (no React/DOM).
 */
export function createComposerDrafts(now: () => number = Date.now) {
  /** Bounded by the threads the user writes in: one with text stays, emptied ones go oldest first. */
  const copies = new Map<string, Copy>();
  /** Copies of other windows that this window found when it was opened. */
  let left: readonly SavedDraft[] = [];
  const records = createRecords(DRAFT_PREFIX, parseDraft, { max: MAX_DRAFTS, counts: (d) => d.text !== '' });
  const { subscribe, emit } = createEmitter();
  const windowId = newClientId();
  let count = 0;
  let last = 0;

  /** Later than everything written here before. */
  function time(): number {
    last = Math.max(now(), last + 1);
    return last;
  }

  function put(threadId: string, copy: Copy): void {
    copies.delete(threadId);
    copies.set(threadId, copy);
    const emptied = [...copies].filter(([, c]) => c.draft.text === '');
    if (emptied.length > MAX_DRAFTS) copies.delete(emptied[0]![0]);
  }

  /** Stores this window's copy in place of what it was made from. */
  function store(threadId: string, copy: Copy, over: readonly string[]): void {
    const saved: SavedDraft = {
      ...copy.draft,
      threadId,
      rev: copy.rev,
      over,
      at: copy.at,
      ...(copy.tried ? { tried: true as const } : {}),
      ...(copy.home ? { home: copy.home } : {}),
    };
    copy.kept = records.put(recordId(threadId, copy.rev), saved, over.map((rev) => recordId(threadId, rev)));
    if (copy.kept !== 'stored') return;
    copy.stored = copy.rev;
    if (copy.draft.text === '') dropEmptied(threadId, copy.rev);
  }

  /** Of a thread's emptied drafts only the last one says anything; of all threads', the newest are kept. */
  function dropEmptied(threadId: string, rev: string): void {
    const emptied = [...records.all().values()].filter((d) => d.text === '').sort(byTime);
    const stale = emptied.filter((d) => d.threadId === threadId && d.rev !== rev);
    const others = emptied.filter((d) => !stale.includes(d));
    for (const d of [...stale, ...others.slice(0, Math.max(0, others.length - MAX_DRAFTS))]) records.remove(recordId(d.threadId, d.rev));
  }

  /** There may be room again: what this window kept for itself is stored, oldest first. */
  function storeKept(): void {
    for (const [threadId, copy] of copies) {
      if (copy.kept !== 'full' || copy.draft.text === '') continue;
      store(threadId, copy, copy.stored === null ? [] : [copy.stored]);
      if (copy.kept === 'full') return;
    }
  }

  /** The next content of a draft, made from this window's copy (and from `also`). */
  function change(threadId: string, draft: ComposerDraft, how: { edited: boolean; tried: boolean; home?: ThreadHome }, also: readonly string[] = []): Copy {
    const before = copies.get(threadId);
    count += 1;
    const stored = before?.stored ?? null;
    const copy: Copy = { draft, rev: `${windowId}-${count}`, stored, kept: 'unavailable', at: time(), tried: how.tried, edited: how.edited, home: how.home ?? before?.home };
    put(threadId, copy);
    store(threadId, copy, [...(stored === null ? [] : [stored]), ...also]);
    storeKept();
    emit();
    return copy;
  }

  /** Takes over a saved draft as it is. */
  function adopt(saved: SavedDraft): void {
    const { threadId, rev } = saved;
    const home = saved.home ?? copies.get(threadId)?.home;
    put(threadId, { draft: contentOf(saved), rev, stored: rev, kept: 'stored', at: saved.at, tried: saved.tried === true, home, edited: false });
  }

  function dropLeft(threadId: string, rev: string): void {
    left = left.filter((d) => d.threadId !== threadId || d.rev !== rev);
  }

  /** The thread's unsent message; `empty` while nothing was written there. */
  const get = (threadId: string, empty: ComposerDraft = EMPTY_COMPOSER): ComposerDraft => copies.get(threadId)?.draft ?? empty;

  /** Stores the drafts of an earlier build in this one's way, as older than any of its own. Returns what found no room. */
  function migrate(from: RecordStorage): SavedDraft[] {
    const old = parseOldDrafts(from.getItem(OLD_DRAFTS_KEY));
    const rest = old
      .map((draft, i): SavedDraft => {
        count += 1;
        // One that an even earlier build saved has no id yet.
        const clientId = draft.clientId ?? (draft.text === '' ? undefined : newClientId());
        return { ...draft, ...(clientId === undefined ? {} : { clientId }), rev: `${windowId}-${count}`, over: [], at: i };
      })
      .filter((d) => records.put(recordId(d.threadId, d.rev), d) !== 'stored');
    const unplaced = rest.filter((d) => d.text !== '');
    // Tried again at the next load.
    if (unplaced.length > 0) from.setItem(OLD_DRAFTS_KEY, JSON.stringify({ version: OLD_VERSION, drafts: unplaced.map((d) => [d.threadId, d]) }));
    else if (old.length > 0) from.removeItem(OLD_DRAFTS_KEY);
    return unplaced;
  }

  /** What is stored, as a window that opens now shows it. */
  function load(): void {
    const threads = new Map<string, SavedDraft[]>();
    for (const saved of records.all().values()) threads.set(saved.threadId, [...(threads.get(saved.threadId) ?? []), saved]);
    // Copies come in the order of their last edit, as they are kept.
    const loaded: SavedDraft[] = [];
    for (const [threadId, stored] of threads) {
      // A window closed between storing one and removing what it was made from.
      const made = new Set(stored.flatMap((d) => d.over));
      for (const d of stored) if (made.has(d.rev)) records.remove(recordId(threadId, d.rev));
      const alive = stored.filter((d) => !made.has(d.rev)).sort(byTime);
      const written = alive.filter((d) => d.text !== '');
      const box = written.at(-1) ?? alive.at(-1);
      if (box) loaded.push(box);
      for (const d of written) {
        if (d === box) continue;
        // The same message is there once.
        const again = [box!, ...left].some((o) => o !== d && o.threadId === threadId && o.text === d.text && sameTargets(o.targets, d.targets));
        if (again) records.remove(recordId(threadId, d.rev));
        else left = [...left, d];
      }
    }
    for (const saved of loaded.sort(byTime)) adopt(saved);
  }

  return {
    subscribe,
    get,
    /** Threads with a draft (an emptied one too). */
    threads: (): string[] => [...new Set([...copies.keys(), ...left.map((d) => d.threadId)])],
    /** A draft, where its thread belongs, and whether this window's user edited it since it took over another window's. */
    details(threadId: string): { draft: ComposerDraft; home: ThreadHome | undefined; edited: boolean } {
      const copy = copies.get(threadId);
      const home = copy?.home ?? left.find((d) => d.threadId === threadId)?.home;
      return { draft: copy?.draft ?? EMPTY_COMPOSER, home, edited: copy?.edited === true };
    },
    /** Other windows' copies that were there when this window was opened, oldest first. Stable until it changes. */
    left: (): readonly SavedDraft[] => left,
    /** Moves such a copy into the thread's empty box, as a message of its own; false when the box has text. */
    editLeft(rev: string): boolean {
      const copy = left.find((d) => d.rev === rev);
      if (!copy || get(copy.threadId).text !== '') return false;
      dropLeft(copy.threadId, rev);
      change(copy.threadId, { text: copy.text, targets: copy.targets, clientId: newClientId() }, { edited: true, tried: false, home: copy.home }, [rev]);
      return true;
    },
    discardLeft(rev: string): void {
      const copy = left.find((d) => d.rev === rev);
      if (!copy) return;
      dropLeft(copy.threadId, rev);
      records.remove(recordId(copy.threadId, rev));
      storeKept();
      emit();
    },
    /** Why a thread's draft is in this window only; null when it is stored. */
    keptHere(threadId: string): Exclude<Kept, 'stored'> | null {
      const copy = copies.get(threadId);
      return copy === undefined || copy.draft.text === '' || copy.kept === 'stored' ? null : copy.kept;
    },
    /** Where threads belong, for drafts that do not say. The same draft otherwise, so other windows leave theirs alone. */
    learnHomes(homes: ReadonlyMap<string, ThreadHome>): void {
      for (const [threadId, copy] of copies) {
        const home = homes.get(threadId);
        if (home === undefined || copy.home !== undefined) continue;
        copy.home = home;
        // Each window writes its own copies only; and not one that was replaced meanwhile: that must not come back.
        const own = copy.rev.startsWith(`${windowId}-`);
        if (own && copy.stored === copy.rev && records.has(recordId(threadId, copy.rev))) store(threadId, copy, []);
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
    /**
     * What else the box holds (its attachments) changed: the draft is another message from now on, whether or not it
     * was sent before. (Its id is that of the text with what the box held.)
     */
    renewId(threadId: string): void {
      const copy = copies.get(threadId);
      if (copy === undefined || copy.draft.clientId === undefined) return;
      const { text, targets } = copy.draft;
      change(threadId, contentOf({ text, targets, clientId: text === '' ? undefined : newClientId() }), { edited: true, tried: false });
    },
    /**
     * Puts a message that was not sent back into an empty box; as it is, it is still that message. Whether it is stored
     * (see `Kept`); false when the box has text.
     */
    restore(threadId: string, { text, targets, clientId, home }: Required<ComposerDraft> & { home?: ThreadHome }): Kept | false {
      if (get(threadId).text !== '') return false;
      return change(threadId, { text, targets, clientId }, { edited: true, tried: true, home }).kept;
    },
    /**
     * The draft went elsewhere (it was sent, or kept in its main thread): the box is empty, for `targets`. `durable`:
     * where it went is stored, and so is the emptied box. Otherwise the stored draft stays as it is (a reload shows it
     * in the box again, and a stored message that it is clears it then), and the box is empty in this window only.
     */
    moved(threadId: string, targets: readonly ComposerTarget[], durable: boolean): void {
      if (durable) {
        change(threadId, { text: '', targets }, { edited: true, tried: false });
        return;
      }
      count += 1;
      const home = copies.get(threadId)?.home;
      put(threadId, { draft: { text: '', targets }, rev: `${windowId}-${count}`, stored: null, kept: 'unavailable', at: time(), tried: false, home, edited: true });
      emit();
    },
    /**
     * Every version of a thread's draft with text, oldest first: this window's copy, the copies it lists (`left`), and
     * every other one that is stored, each once. The same text for the same people is one version.
     */
    versions(threadId: string): DraftVersion[] {
      const stored = [...records.all().values()].filter((d) => d.threadId === threadId);
      // Made into another one (a window closed between the two writes): that one is the version.
      const made = new Set(stored.flatMap((d) => d.over));
      const copy = copies.get(threadId);
      const all: DraftVersion[] = [];
      // This window's copy stands for what it was made from too, while that is stored in its place.
      if (copy) all.push({ text: copy.draft.text, targets: copy.draft.targets, rev: copy.rev, revs: [copy.rev, ...(copy.stored !== null && copy.stored !== copy.rev ? [copy.stored] : [])], at: copy.at });
      for (const d of [...left.filter((l) => l.threadId === threadId), ...stored]) {
        if (made.has(d.rev) || all.some((v) => v.revs.includes(d.rev))) continue;
        all.push({ text: d.text, targets: d.targets, rev: d.rev, revs: [d.rev], at: d.at });
      }
      const out: DraftVersion[] = [];
      for (const v of all.filter((a) => a.text.trim() !== '').sort((a, b) => a.at - b.at || (a.rev < b.rev ? -1 : 1))) {
        const at = out.findIndex((o) => o.text.trim() === v.text.trim() && sameTargets(o.targets, v.targets));
        if (at < 0) out.push(v);
        else out[at] = { ...out[at]!, revs: [...out[at]!.revs, ...v.revs] };
      }
      return out;
    },
    /**
     * Forgets a thread's unsent messages (its side chat or initiative is gone). `moved`: only the stored versions of
     * these revs go from storage (where they went is stored), with those without text; the rest stays, so a reload finds
     * it.
     */
    drop(threadId: string, { moved }: { moved?: ReadonlySet<string> } = {}): void {
      const had = copies.delete(threadId) || left.some((d) => d.threadId === threadId);
      const stored = [...records.all()].filter(([, d]) => d.threadId === threadId);
      if (!had && stored.length === 0) return;
      left = left.filter((d) => d.threadId !== threadId);
      for (const [id, d] of stored) if (moved === undefined || moved.has(d.rev) || d.text.trim() === '') records.remove(id);
      storeKept();
      emit();
    },
    /**
     * A message with this id is on its way or stored. A draft that is that message is gone: the same id, text and
     * recipients, and its box (`boxIs`) holds exactly the message's attachments, in order, and nothing that is not
     * uploaded. Any other draft under its id is another message, and gets an id of its own.
     */
    sent(clientId: string, text: string, targets: readonly ComposerTarget[] | null, boxIs: (threadId: string) => boolean): void {
      const said = (d: ComposerDraft) => d.clientId === clientId && d.text.trim() === text && (targets === null || sameTargets(d.targets, targets));
      const isIt = (d: ComposerDraft, threadId: string) => said(d) && boxIs(threadId);
      for (const d of left) {
        if (!isIt(d, d.threadId)) continue;
        dropLeft(d.threadId, d.rev);
        records.remove(recordId(d.threadId, d.rev));
        emit();
      }
      for (const [threadId, { draft }] of [...copies]) {
        if (draft.clientId !== clientId) continue;
        if (isIt(draft, threadId)) change(threadId, { text: '', targets: draft.targets }, { edited: false, tried: false });
        else change(threadId, { ...draft, clientId: newClientId() }, { edited: true, tried: false });
      }
    },
    /** Loads saved drafts and saves every later change. Called once, before the first render. */
    persist(to: RecordStorage): void {
      records.attach(to);
      try {
        const unplaced = migrate(to);
        load();
        for (const d of unplaced) {
          if (get(d.threadId).text !== '') continue;
          adopt(d);
          Object.assign(copies.get(d.threadId)!, { stored: null, kept: 'full' satisfies Kept });
        }
      } catch {
        // storage unavailable: drafts simply aren't remembered
      }
      emit();
    },
    /** Another window changed what is stored under `key`: `raw` is there now, or nothing. */
    follow(key: string, raw: string | null): void {
      const id = records.idOf(key);
      if (id === null) return;
      const at = id.lastIndexOf(':');
      const [threadId, rev] = [id.slice(0, at), id.slice(at + 1)];
      const copy = copies.get(threadId);
      const saved = records.read(raw);
      if (raw === null) {
        dropLeft(threadId, rev);
        // Forgotten there; an edit made here stays, as it does when a draft changes elsewhere.
        if (copy?.rev === rev && !copy.edited) copies.delete(threadId);
        else if (copy?.stored === rev) copy.stored = null;
      } else if (saved !== null && saved.threadId === threadId) {
        const listed = left.find((d) => d.threadId === threadId && (d.rev === saved.rev || saved.over.includes(d.rev)));
        if (listed) dropLeft(threadId, listed.rev);
        if (copy !== undefined && saved.over.includes(copy.rev)) {
          adopt(saved);
        } else if (listed) {
          // Goes on in the window that has it.
          if (saved.text !== '') left = [...left, saved].sort(byTime);
        } else if (copy === undefined || (copy.rev !== saved.rev && !copy.edited)) {
          // This window's copy came from elsewhere too. Otherwise both were edited.
          adopt(saved);
        }
      }
      storeKept();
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
