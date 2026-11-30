import {
  BODY_RESERVE,
  DRAFTS_KEY,
  DRAFT_LIMITS,
  byBegun,
  newestRemoved,
  readStored,
  toStored,
  writeStored,
  type CommentAnchor,
  type RemovedDraft,
  type StoredDraft,
  type StoredDrafts,
} from './draftStorage.ts';
import { createEmitter } from './emitter.ts';
import { utf8Bytes } from './utf8.ts';

export type { CommentAnchor, CommentLines } from './draftStorage.ts';

/** The two commits of the diff that is shown. */
export interface AnchorPair {
  readonly baseSha: string;
  readonly headSha: string;
}

/** A comment being written. What it is about never changes. */
export interface CommentDraft extends StoredDraft {
  /** It is on its way to the server; its text cannot change meanwhile. */
  readonly saving: boolean;
  readonly error: string | null;
  /** The server refused it because the diff is no longer the one shown. Cleared by a reload. */
  readonly diffChanged: boolean;
}

interface Deps {
  storage: () => Pick<Storage, 'getItem' | 'setItem'>;
  newId: () => string;
  now: () => number;
}

const NONE: readonly CommentDraft[] = [];
const EMPTY_ENTRY = writeStored({ drafts: [], removed: [] });
const FRESH = { saving: false, error: null, diffChanged: false } as const;

/** Text the user would miss if it were gone. */
export function hasText(draft: Pick<CommentDraft, 'body'>): boolean {
  return draft.body.trim() !== '';
}

export function isOn(draft: AnchorPair, shown: { baseSha: string | null; headSha: string | null } | null): boolean {
  return shown !== null && draft.baseSha === shown.baseSha && draft.headSha === shown.headSha;
}

function sameAnchor(a: CommentAnchor, b: CommentAnchor): boolean {
  return (
    a.taskId === b.taskId && isOn(a, b) && a.file === b.file && a.side === b.side && a.lineStart === b.lineStart && a.lineEnd === b.lineEnd && a.excerpt === b.excerpt
  );
}

/** Of two versions of one draft, the one every window ends with. */
function isNewer(a: StoredDraft, b: StoredDraft): boolean {
  return a.rev > b.rev || (a.rev === b.rev && a.body > b.body);
}

/**
 * Unsaved review comments, kept outside the views and, once they have text, in `localStorage`. Windows of the app
 * follow each other draft by draft: a newer version replaces an older one, and nothing typed is ever dropped to make
 * room. Pure (no React/DOM).
 */
export function createCommentDrafts({ storage, newId, now }: Deps) {
  const drafts = new Map<string, CommentDraft>();
  const removed = new Map<string, RemovedDraft>();
  /** Newer versions of drafts that are being saved. */
  const held = new Map<string, StoredDraft>();
  /** What the entry holds, as far as this window wrote or read it: id → rev. */
  let stored: ReadonlyMap<string, number> = new Map();
  const lists = new Map<string, readonly CommentDraft[]>();
  const sizes = new WeakMap<StoredDraft, number>();
  const { subscribe, emit } = createEmitter();

  const all = () => [...drafts.values()];
  const isRemoved = (d: StoredDraft) => (removed.get(d.id)?.rev ?? -1) >= d.rev;

  function put(draft: CommentDraft): void {
    drafts.set(draft.id, draft);
    lists.delete(draft.taskId);
  }

  function take(draft: CommentDraft): void {
    drafts.delete(draft.id);
    lists.delete(draft.taskId);
  }

  /** Remembers that a draft is gone, up to this version of it. */
  function forget({ id, rev }: StoredDraft): void {
    if ((removed.get(id)?.rev ?? -1) < rev) removed.set(id, { id, rev, at: now() });
  }

  function size(draft: StoredDraft): number {
    const known = sizes.get(draft);
    if (known !== undefined) return known;
    const bytes = utf8Bytes(JSON.stringify(toStored(draft))) + 1;
    sizes.set(draft, bytes);
    return bytes;
  }

  /** The newest version of every draft with text. One removed elsewhere while it is being saved is not among them. */
  const written = (): StoredDraft[] => all().map((d) => held.get(d.id) ?? d).filter((d) => hasText(d) && !isRemoved(d));

  const bytesOf = (list: readonly StoredDraft[]): number => utf8Bytes(writeStored({ drafts: [], removed: [...removed.values()] })) + list.reduce((n, d) => n + size(d), 0);

  /** Takes over what another window wrote. */
  function merge(from: StoredDrafts): void {
    for (const r of from.removed) {
      const mine = removed.get(r.id);
      // Removed in two windows at once: both keep the same one.
      if (!mine || r.rev > mine.rev || (r.rev === mine.rev && r.at < mine.at)) removed.set(r.id, r);
    }
    const kept = new Set(newestRemoved(removed.values()));
    for (const r of [...removed.values()]) if (!kept.has(r)) removed.delete(r.id);
    for (const d of all()) {
      const version = held.get(d.id);
      if (version && isRemoved(version)) held.delete(d.id);
      if (hasText(d) && !d.saving && isRemoved(d)) take(d);
    }
    for (const s of from.drafts) {
      if (isRemoved(s)) continue;
      const d = drafts.get(s.id);
      if (!d) put({ ...s, ...FRESH });
      else if (!isNewer(s, d)) continue;
      else if (!d.saving) put({ ...d, ...s, error: null });
      else if (!held.has(s.id) || isNewer(s, held.get(s.id)!)) held.set(s.id, s);
    }
  }

  /**
   * Writes what is newer here over what the entry holds now. What does not fit is not written (and says so); nothing
   * the entry holds is taken out for it.
   */
  function persist(): void {
    try {
      const raw = storage().getItem(DRAFTS_KEY);
      const current = readStored(raw);
      if (current === null) {
        stored = new Map();
        return;
      }
      stored = new Map(current.drafts.map((d) => [d.id, d.rev]));
      merge(current);
      const next = new Map(current.drafts.filter((d) => !isRemoved(d)).map((d) => [d.id, d]));
      let bytes = bytesOf([...next.values()]);
      for (const d of written().sort(byBegun)) {
        const was = next.get(d.id);
        if (was ? !isNewer(d, was) : next.size >= DRAFT_LIMITS.maxDrafts) continue;
        const then = bytes - (was ? size(was) : 0) + size(d);
        if (then > DRAFT_LIMITS.maxBytes) continue;
        next.set(d.id, d);
        bytes = then;
      }
      const text = writeStored({ drafts: [...next.values()], removed: [...removed.values()] });
      if (text !== (raw ?? EMPTY_ENTRY)) storage().setItem(DRAFTS_KEY, text);
      stored = new Map([...next.values()].map((d) => [d.id, d.rev]));
    } catch {
      // storage unavailable or full: what is typed stays here, and says that it is not kept
    }
  }

  function commit(): void {
    persist();
    emit();
  }

  function hasRoom(id: string): boolean {
    const draft = drafts.get(id);
    if (!draft || hasText(draft)) return true;
    const others = written();
    return others.length < DRAFT_LIMITS.maxDrafts && bytesOf(others) + size(draft) + BODY_RESERVE <= DRAFT_LIMITS.maxBytes;
  }

  /** One newer than every version of it there is. */
  const nextRev = (d: StoredDraft) => Math.max(d.rev, held.get(d.id)?.rev ?? 0, removed.get(d.id)?.rev ?? 0) + 1;

  const begunLast = () => Math.max(0, ...all().map((d) => d.begunAt));

  persist();

  return {
    subscribe,
    /** A task's drafts in the order they were begun. Stable until it changes. */
    list(taskId: string): readonly CommentDraft[] {
      const known = lists.get(taskId);
      if (known) return known;
      const list = all().filter((d) => d.taskId === taskId).sort(byBegun);
      if (list.length === 0) return NONE;
      lists.set(taskId, list);
      return list;
    },
    get: (id: string): CommentDraft | undefined => drafts.get(id),
    /** Whether a draft can take text. One that has some always can; a new one not while there are too many. */
    hasRoom,
    /** Whether a draft's text, as it is now, is there when the window opens again. */
    isStored: (id: string): boolean => drafts.get(id) !== undefined && stored.get(id) === drafts.get(id)!.rev,
    /** Opens the draft with exactly this anchor, or begins one. Untouched editors on the same line make way for it. */
    begin(anchor: CommentAnchor): string {
      const { taskId, baseSha, headSha, file, side, lineStart, lineEnd, excerpt } = anchor;
      const same = all().filter((d) => sameAnchor(d, anchor));
      const known = same.find(hasText) ?? same[0];
      if (known) return known.id;
      const empty = all().filter((d) => !hasText(d) && !d.saving);
      for (const d of empty) if (d.taskId === taskId && isOn(d, anchor) && d.file === file && d.side === side && d.lineEnd === lineEnd) take(d);
      const left = empty.filter((d) => drafts.has(d.id)).sort(byBegun);
      for (const d of left.slice(0, Math.max(0, left.length - DRAFT_LIMITS.maxEmpty + 1))) take(d);
      const id = newId();
      put({ taskId, baseSha, headSha, file, side, lineStart, lineEnd, excerpt, id, body: '', rev: 0, begunAt: Math.max(now(), begunLast() + 1), ...FRESH });
      emit();
      return id;
    },
    edit(id: string, body: string): void {
      const d = drafts.get(id);
      if (!d || d.saving || d.body === body) return;
      const next = { ...d, body, rev: nextRev(d), error: null };
      if (!hasText(d) && hasText(next) && !hasRoom(id)) return;
      put(next);
      if (!hasText(d) && !hasText(next)) return emit();
      if (!hasText(next)) forget(next);
      commit();
    },
    /** Marks a draft as being sent; the sent draft, or null when there is nothing to send. */
    send(id: string): CommentDraft | null {
      const d = drafts.get(id);
      if (!d || d.saving || !hasText(d)) return null;
      const sent: CommentDraft = { ...d, saving: true, error: null, diffChanged: false };
      put(sent);
      emit();
      return sent;
    },
    /** What was sent is a comment now. Text another window typed since is a draft still. */
    saved(id: string): void {
      const d = drafts.get(id);
      if (!d?.saving) return;
      const newer = held.get(id);
      held.delete(id);
      forget(d);
      take(d);
      if (newer) put({ ...newer, ...FRESH });
      commit();
    },
    /** A draft could not be saved: it stays, editable, with the reason. */
    failed(id: string, reason: { message: string; diffChanged: boolean }): void {
      const d = drafts.get(id);
      if (!d?.saving) return;
      const newest = held.get(id) ?? d;
      held.delete(id);
      put({
        ...d,
        ...newest,
        // Removed elsewhere while it was being saved: it was not, so it stays.
        rev: isRemoved(newest) ? nextRev(newest) : newest.rev,
        saving: false,
        error: reason.diffChanged ? null : reason.message,
        diffChanged: reason.diffChanged,
      });
      commit();
    },
    /** Drops a draft (and its text), unless it is being saved. */
    discard(id: string): void {
      const d = drafts.get(id);
      if (!d || d.saving) return;
      take(d);
      if (!hasText(d)) return emit();
      forget(d);
      commit();
    },
    /**
     * Writes a draft's text on the same lines of another diff: a new draft, the old one is gone. Null when something
     * is being written exactly there. The caller has seen that the lines' text is the same.
     */
    place(id: string, pair: AnchorPair): string | null {
      const d = drafts.get(id);
      if (!d || d.saving || !hasText(d)) return null;
      const anchor: CommentAnchor = { ...d, baseSha: pair.baseSha, headSha: pair.headSha };
      const there = all().filter((other) => other.id !== id && sameAnchor(other, anchor));
      if (there.some((other) => hasText(other) || other.saving)) return null;
      for (const other of [...there, d]) take(other);
      forget(d);
      const placed = newId();
      put({ ...toStored(d), baseSha: pair.baseSha, headSha: pair.headSha, id: placed, rev: 1, ...FRESH });
      commit();
      return placed;
    },
    /** Another diff of the task is on screen: untouched editors on others go, and what "changed" was about is there. */
    diffReloaded(taskId: string, shown: AnchorPair): void {
      for (const d of all()) {
        if (d.taskId !== taskId) continue;
        if (!hasText(d) && !d.saving && !isOn(d, shown)) take(d);
        else if (d.diffChanged) put({ ...d, diffChanged: false });
      }
      emit();
    },
    /** The entry was written by another window (`storage` event). */
    storageChanged(raw: string | null): void {
      if (raw === null) {
        stored = new Map();
        emit();
        return;
      }
      const from = readStored(raw);
      if (from !== null) merge(from);
      commit();
    },
  };
}
