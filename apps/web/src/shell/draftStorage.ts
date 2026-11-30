import { REVIEW_COMMENT_LIMITS, type ReviewCommentSide } from '#shared';

// Unsaved comments as they are kept in `localStorage`, one entry for every window of the app.

export const DRAFTS_KEY = 'al.comments.v1';

export const DRAFT_LIMITS = {
  /** Drafts with text. */
  maxDrafts: 200,
  /** The whole entry, as UTF-8. */
  maxBytes: 1024 * 1024,
  /** Editors nothing was typed into; they are never stored. */
  maxEmpty: 50,
  /** Removed drafts that are remembered, so another window's copy does not bring them back. */
  maxRemoved: 200,
} as const;

/** What a full body can take in the entry: every character escaped. */
export const BODY_RESERVE = REVIEW_COMMENT_LIMITS.maxBody * 6;

/** Which lines of a task's diff a comment is about. */
export interface CommentLines {
  readonly file: string;
  readonly side: ReviewCommentSide;
  readonly lineStart: number;
  readonly lineEnd: number;
}

/** The exact text of exact lines of one diff. */
export interface CommentAnchor extends CommentLines {
  readonly taskId: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly excerpt: string;
}

export interface StoredDraft extends CommentAnchor {
  readonly id: string;
  readonly body: string;
  /** Counts its changes, in every window: the highest is the newest. */
  readonly rev: number;
  readonly begunAt: number;
}

/** A draft that was saved, discarded or emptied, up to `rev`; text typed elsewhere since is newer, and stays. */
export interface RemovedDraft {
  readonly id: string;
  readonly rev: number;
  readonly at: number;
}

export interface StoredDrafts {
  readonly drafts: readonly StoredDraft[];
  readonly removed: readonly RemovedDraft[];
}

const VERSION = 1;
const NOTHING: StoredDrafts = { drafts: [], removed: [] };
const MAX_ID = 100;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown, max: number, min = 0): v is string => typeof v === 'string' && v.length >= min && v.length <= max;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function readDraft(v: unknown): StoredDraft | null {
  if (!isRecord(v)) return null;
  const { id, taskId, baseSha, headSha, file, side, lineStart, lineEnd, excerpt, body, rev, begunAt } = v;
  if (!isText(id, MAX_ID, 1) || !isText(taskId, MAX_ID, 1) || !isText(baseSha, MAX_ID, 1) || !isText(headSha, MAX_ID, 1)) return null;
  if (!isText(file, REVIEW_COMMENT_LIMITS.maxPath, 1) || (side !== 'additions' && side !== 'deletions')) return null;
  if (!isCount(lineStart) || !isCount(lineEnd) || !isCount(rev) || !isCount(begunAt)) return null;
  if (typeof excerpt !== 'string' || !isText(body, REVIEW_COMMENT_LIMITS.maxBody) || body.trim() === '') return null;
  return { id, taskId, baseSha, headSha, file, side, lineStart, lineEnd, excerpt, body, rev, begunAt };
}

function readRemoved(v: unknown): RemovedDraft | null {
  if (!isRecord(v) || !isText(v.id, MAX_ID, 1) || !isCount(v.rev) || !isCount(v.at)) return null;
  return { id: v.id, rev: v.rev, at: v.at };
}

/** What the entry holds; what cannot be read counts as absent. Null: a newer build's, which is left alone. */
export function readStored(raw: string | null): StoredDrafts | null {
  if (raw === null) return NOTHING;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return NOTHING;
  }
  if (!isRecord(value) || !isCount(value.version)) return NOTHING;
  if (value.version > VERSION) return null;
  if (value.version !== VERSION) return NOTHING;
  const list = <T>(v: unknown, read: (item: unknown) => T | null, max: number): T[] =>
    (Array.isArray(v) ? v : []).map(read).filter((item) => item !== null).slice(0, max);
  return { drafts: list(value.drafts, readDraft, DRAFT_LIMITS.maxDrafts), removed: list(value.removed, readRemoved, DRAFT_LIMITS.maxRemoved) };
}

/** The entry's text: equal content is written the same by every window. */
export function writeStored({ drafts, removed }: StoredDrafts): string {
  return JSON.stringify({
    version: VERSION,
    drafts: [...drafts].sort(byBegun).map(toStored),
    removed: newestRemoved(removed),
  });
}

/** The newest of them that are remembered, oldest first. */
export function newestRemoved(removed: Iterable<RemovedDraft>): RemovedDraft[] {
  return [...removed].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).slice(-DRAFT_LIMITS.maxRemoved);
}

export function byBegun(a: StoredDraft, b: StoredDraft): number {
  return a.begunAt - b.begunAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function toStored({ id, taskId, baseSha, headSha, file, side, lineStart, lineEnd, excerpt, body, rev, begunAt }: StoredDraft): StoredDraft {
  return { id, taskId, baseSha, headSha, file, side, lineStart, lineEnd, excerpt, body, rev, begunAt };
}

/** How many bytes a text takes as UTF-8. */
export function utf8Bytes(text: string): number {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    bytes += code < 0x800 ? 1 : 2;
    const next = text.charCodeAt(i + 1);
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      i += 1; // a pair takes four bytes
    }
  }
  return bytes;
}
