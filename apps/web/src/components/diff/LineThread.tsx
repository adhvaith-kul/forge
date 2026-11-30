import type { ReviewComment } from '#shared';
import type { CommentDraft } from '../../shell/commentDrafts.ts';
import { CommentCard } from '../pr/CommentCard.tsx';
import { CommentEditor } from './CommentEditor.tsx';

/** What is under one line of the diff: its saved comments, and the one being written. */
export function LineThread({
  comments,
  drafts,
  reloading,
  commentable,
}: {
  comments: readonly ReviewComment[];
  drafts: readonly CommentDraft[];
  reloading: boolean;
  commentable: boolean;
}) {
  return (
    <div
      data-line-thread
      className="max-w-[720px] space-y-2 whitespace-normal px-3 py-2 text-left text-xs leading-normal text-[var(--ink)]"
      style={{ fontFamily: "'Geist Variable', sans-serif" }}
      // The viewer selects lines by pointer; what is written here is not part of a line.
      onPointerDown={(e) => e.stopPropagation()}
    >
      {comments.map((c) => (
        <CommentCard key={c.id} comment={c} place="current" />
      ))}
      {drafts.map((d) => (
        <CommentEditor key={d.id} draft={d} reloading={reloading} commentable={commentable} />
      ))}
    </div>
  );
}
