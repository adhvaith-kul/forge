import { createEmitter } from './emitter.ts';

export type ComposerTarget = 'pm' | 'architect' | 'designer';

/** An unsent message and who it is for. */
export interface ComposerDraft {
  readonly text: string;
  readonly targets: readonly ComposerTarget[];
  /** Set on a message that may already have reached the server; any edit makes it a new message. Not saved. */
  readonly clientId?: string;
}

/** Identifies one message across retries (works on plain-HTTP LAN addresses too, unlike `randomUUID`). */
export function newClientId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const EMPTY_COMPOSER: ComposerDraft = { text: '', targets: ['pm', 'architect'] };
export const COMPOSER_STORAGE_KEY = 'al.composer.v1';
const MAX_DRAFTS = 50;
const VERSION = 1;
const TARGETS: ReadonlySet<unknown> = new Set<ComposerTarget>(['pm', 'architect', 'designer']);

// Unsent messages by thread id (an initiative or a side chat), oldest edit first. Pure (no React/DOM).
const drafts = new Map<string, ComposerDraft>();
const { subscribe, emit } = createEmitter();
let storage: DraftStorage | null = null;

export const subscribeComposerDrafts = subscribe;

/** The unsent message of a thread (an initiative or a side chat); `empty` while nothing was written there. */
export function getComposerDraft(threadId: string, empty: ComposerDraft = EMPTY_COMPOSER): ComposerDraft {
  return drafts.get(threadId) ?? empty;
}

/** Forgets a thread's unsent message (its side chat was deleted). */
export function dropComposerDraft(threadId: string): void {
  if (!drafts.delete(threadId)) return;
  store((saved) => saved.delete(threadId));
  emit();
}

export function setComposerDraft(threadId: string, draft: ComposerDraft): void {
  put(drafts, threadId, draft);
  // Into the saved ones, so drafts another window saved stay.
  store((saved) => put(saved, threadId, { text: draft.text, targets: draft.targets }));
  emit();
}

function put(map: Map<string, ComposerDraft>, threadId: string, draft: ComposerDraft): void {
  map.delete(threadId);
  map.set(threadId, draft);
  if (map.size > MAX_DRAFTS) map.delete(map.keys().next().value!);
}

// ---- Saved drafts -----------------------------------------------------------

/** The part of `localStorage` drafts are kept in. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem'>;

function parseDraft(value: unknown): ComposerDraft | null {
  if (typeof value !== 'object' || value === null) return null;
  const { text, targets } = value as Record<string, unknown>;
  if (typeof text !== 'string' || !Array.isArray(targets)) return null;
  if (targets.length === 0 || new Set(targets).size !== targets.length || !targets.every((t) => TARGETS.has(t))) return null;
  return { text, targets };
}

/** Saved drafts; anything that is not exactly this version and shape is dropped. */
export function parseComposerDrafts(raw: string | null): Map<string, ComposerDraft> {
  const out = new Map<string, ComposerDraft>();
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
    if (draft) put(out, entry[0], draft);
  }
  return out;
}

export function serializeComposerDrafts(map: ReadonlyMap<string, ComposerDraft>): string {
  return JSON.stringify({ version: VERSION, drafts: [...map] });
}

/** Loads saved drafts and saves every later change. Called once, before the first render. */
export function persistComposerDrafts(to: DraftStorage): void {
  storage = to;
  try {
    for (const [id, draft] of parseComposerDrafts(to.getItem(COMPOSER_STORAGE_KEY))) put(drafts, id, draft);
  } catch {
    // storage unavailable: drafts simply aren't remembered
  }
  emit();
}

/** Applies one change to the saved drafts. */
function store(change: (saved: Map<string, ComposerDraft>) => void): void {
  if (storage === null) return;
  try {
    const saved = parseComposerDrafts(storage.getItem(COMPOSER_STORAGE_KEY));
    change(saved);
    storage.setItem(COMPOSER_STORAGE_KEY, serializeComposerDrafts(saved));
  } catch {
    // storage unavailable or full: the draft stays in memory
  }
}
