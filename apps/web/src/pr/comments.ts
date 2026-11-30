import type { ReviewComment } from '#shared';
import { hasText, isOn, type CommentDraft } from '../shell/commentDrafts.ts';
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

/** A draft that is not on the shown diff. */
export interface UnplacedDraft {
  readonly draft: CommentDraft;
  /** The same text is on the same lines of the shown diff, and nothing is being written there. */
  readonly placeable: boolean;
}

/**
 * The drafts on the shown diff, and those written on another one. A draft never moves by itself; untouched editors on
 * another diff are nothing to keep.
 */
export function placeDrafts(
  drafts: readonly CommentDraft[],
  shown: ShownPair & { readonly commentable: boolean },
  patchOf: (file: string) => ParsedPatch | null,
): { placed: CommentDraft[]; unplaced: UnplacedDraft[] } {
  const placed = shown.commentable ? drafts.filter((d) => isOn(d, shown)) : [];
  const others = drafts.filter((d) => !placed.includes(d) && (d.saving || hasText(d)));
  const taken = (d: CommentDraft) =>
    placed.some((p) => hasText(p) && p.file === d.file && p.side === d.side && p.lineStart === d.lineStart && p.lineEnd === d.lineEnd);
  const isThere = (d: CommentDraft) => {
    const patch = patchOf(d.file);
    return patch !== null && excerptOf(patch, d.side, d.lineStart, d.lineEnd) === d.excerpt;
  };
  return { placed, unplaced: others.map((draft) => ({ draft, placeable: shown.commentable && !draft.saving && !taken(draft) && isThere(draft) })) };
}
