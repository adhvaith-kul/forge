import type { ReviewComment } from '#shared';
import type { CommentDraft } from '../shell/commentDrafts.ts';
import { excerptOf, type ParsedPatch } from './patch.ts';

/** The pair of commits the shown diff is made of. */
export interface ShownPair {
  readonly baseSha: string | null;
  readonly headSha: string | null;
}

/** On the shown diff, on another one, or not known while no diff is loaded. */
export type CommentPlace = 'current' | 'outdated' | 'unknown';

export function commentPlace(comment: ReviewComment, shown: ShownPair | null): CommentPlace {
  if (shown === null) return 'unknown';
  return comment.baseSha !== '' && comment.baseSha === shown.baseSha && comment.headSha === shown.headSha ? 'current' : 'outdated';
}

/** What may be done with a comment (the server's rules). */
export function commentRules(comment: ReviewComment) {
  const changeable = comment.status === 'open' && comment.firstSentRun === null;
  return {
    canEdit: changeable,
    canDelete: changeable,
    canResolve: comment.status !== 'resolved',
    canReopen: comment.status === 'resolved',
  };
}

const STATUS_ORDER: ReadonlyArray<ReviewComment['status']> = ['open', 'sent', 'resolved'];

/** Open first, then sent, then resolved; in the order they were written. */
export function byStatus(comments: readonly ReviewComment[]): ReviewComment[] {
  return STATUS_ORDER.flatMap((status) => comments.filter((c) => c.status === status));
}

const openComments = (comments: readonly ReviewComment[]): number => comments.filter((c) => c.status === 'open').length;

/** "Includes 2 open comments", or null when there are none. */
export function includesOpen(comments: readonly ReviewComment[] | null): string | null {
  const n = comments === null ? 0 : openComments(comments);
  return n === 0 ? null : `Includes ${n} open comment${n === 1 ? '' : 's'}`;
}

export function linesLabel(c: Pick<ReviewComment, 'lineStart' | 'lineEnd'>): string {
  return c.lineStart === c.lineEnd ? `${c.lineStart}` : `${c.lineStart}–${c.lineEnd}`;
}

/** Adds a comment, or replaces the one with its id, keeping the order. */
export function withComment(comments: readonly ReviewComment[], comment: ReviewComment): ReviewComment[] {
  return comments.some((c) => c.id === comment.id) ? comments.map((c) => (c.id === comment.id ? comment : c)) : [...comments, comment];
}

/**
 * Drafts whose lines the shown diff has, with exactly the text they were written on, and the rest. A draft is never
 * shown on (or sent for) other text than its own.
 */
export function placeDrafts(
  drafts: readonly CommentDraft[],
  patches: ReadonlyMap<string, ParsedPatch>,
): { placed: CommentDraft[]; unplaced: CommentDraft[] } {
  const placed: CommentDraft[] = [];
  const unplaced: CommentDraft[] = [];
  for (const draft of drafts) {
    const patch = patches.get(draft.file);
    const text = patch ? excerptOf(patch, draft.side, draft.lineStart, draft.lineEnd) : null;
    (text !== null && text === draft.excerpt ? placed : unplaced).push(draft);
  }
  return { placed, unplaced };
}
