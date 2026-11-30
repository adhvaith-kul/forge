import { useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { Check, LoaderCircle, Pencil, RotateCcw, Trash2 } from 'lucide-react';
import { REVIEW_COMMENT_LIMITS, type ReviewComment } from '#shared';
import { commentRules, linesLabel, type CommentPlace } from '../../pr/comments.ts';
import { commentKey, commentMutations, requests, textDrafts, useRequest, useTextDraft } from '../../pr/data.ts';
import { ActorLabel } from '../BrandIcons.tsx';
import { Badge, Button, Textarea, Tooltip, cn, focusRing, type Tone } from '../ui/index.ts';
import { ErrorNotice, relativeTime } from '../views/common.tsx';
import { openEditor, useEditorFocus } from './editorFocus.ts';

const STATUS: Record<ReviewComment['status'], { label: string; tone: Tone }> = {
  open: { label: 'Open', tone: 'info' },
  sent: { label: 'Sent', tone: 'draft' },
  resolved: { label: 'Resolved', tone: 'neutral' },
};

/** The lines a comment was written on, as they were. */
export function Excerpt({ text }: { text: string }) {
  return (
    <pre className="max-h-40 overflow-auto rounded-md border border-[var(--line)] bg-[var(--canvas)] px-2.5 py-1.5 font-mono text-[11.5px] leading-[18px] text-[var(--ink-2)]">
      {text}
    </pre>
  );
}

/** A saved review comment. `location` shows which lines it is on; `onGoTo` goes there (a comment on the shown diff). */
export function CommentCard({
  comment,
  place,
  location = false,
  onGoTo,
  className,
}: {
  comment: ReviewComment;
  place: CommentPlace;
  location?: boolean;
  onGoTo?: () => void;
  className?: string;
}) {
  const key = commentKey(comment.id);
  const { pending, error } = useRequest(key);
  const draft = useTextDraft(key);
  const rules = commentRules(comment);
  const status = STATUS[comment.status];
  const where = `${comment.file}:${linesLabel(comment)}${comment.side === 'deletions' ? ' (old)' : ''}`;

  function startEdit() {
    openEditor(key);
    textDrafts.set(key, comment.body);
  }

  function onCardClick(e: MouseEvent) {
    if (!onGoTo || (e.target as Element).closest('button, a, textarea') || window.getSelection()?.isCollapsed === false) return;
    onGoTo();
  }

  return (
    <article
      data-comment-id={comment.id}
      aria-label={`Comment on ${where}`}
      aria-busy={pending}
      onClick={onGoTo ? onCardClick : undefined}
      className={cn('space-y-2 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2.5 text-xs', onGoTo && 'cursor-pointer hover:border-[var(--line-strong)]', className)}
    >
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={status.tone}>{status.label}</Badge>
        {place === 'outdated' && <Badge tone="draft">Outdated</Badge>}
        {location &&
          (onGoTo ? (
            <button type="button" onClick={onGoTo} className={cn('min-w-0 truncate rounded font-mono text-[11.5px] text-[var(--ink)] hover:underline', focusRing)}>
              {where}
            </button>
          ) : (
            <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--ink-2)]">{where}</span>
          ))}
        <span className="flex items-center gap-1.5 text-[var(--ink-3)]">
          <ActorLabel raw={comment.authorId} />
          <span aria-hidden>·</span>
          <time dateTime={comment.createdAt} title={new Date(comment.createdAt).toLocaleString()}>
            {relativeTime(comment.createdAt)}
          </time>
          {comment.sentRun !== null && <span>· run {comment.sentRun}</span>}
        </span>
        {pending && <LoaderCircle aria-label="Saving" className="size-3.5 animate-spin text-[var(--ink-3)] motion-reduce:animate-none" />}
        <span className="ml-auto flex items-center">
          {rules.canEdit && draft === undefined && (
            <Tooltip label="Edit">
              <Button variant="ghost" size="icon-sm" aria-label="Edit comment" disabled={pending} onClick={startEdit}>
                <Pencil />
              </Button>
            </Tooltip>
          )}
          {rules.canDelete && (
            <Tooltip label="Delete">
              <Button variant="ghost" size="icon-sm" aria-label="Delete comment" disabled={pending} onClick={() => void commentMutations.remove(comment)}>
                <Trash2 />
              </Button>
            </Tooltip>
          )}
          {rules.canResolve && (
            <Tooltip label="Resolve">
              <Button variant="ghost" size="icon-sm" aria-label="Resolve comment" disabled={pending} onClick={() => void commentMutations.setStatus(comment, 'resolved')}>
                <Check />
              </Button>
            </Tooltip>
          )}
          {rules.canReopen && (
            <Tooltip label="Reopen">
              <Button variant="ghost" size="icon-sm" aria-label="Reopen comment" disabled={pending} onClick={() => void commentMutations.setStatus(comment, 'open')}>
                <RotateCcw />
              </Button>
            </Tooltip>
          )}
        </span>
      </div>
      {place === 'outdated' && <Excerpt text={comment.excerpt} />}
      {draft === undefined ? (
        <p className="whitespace-pre-wrap text-[13px] leading-5 text-[var(--ink)] [overflow-wrap:anywhere]">{comment.body}</p>
      ) : (
        <CommentEdit comment={comment} draft={draft} pending={pending} />
      )}
      <ErrorNotice message={error} onDismiss={() => requests.dismiss(key)} />
    </article>
  );
}

function CommentEdit({ comment, draft, pending }: { comment: ReviewComment; draft: string; pending: boolean }) {
  const key = commentKey(comment.id);
  const ref = useRef<HTMLTextAreaElement>(null);
  const focus = useEditorFocus(key, ref, (el) => el.scrollIntoView({ block: 'nearest' }));
  const unchanged = draft.trim() === '' || draft.trim() === comment.body;

  function cancel() {
    textDrafts.drop(key);
    requests.dismiss(key);
  }

  function onKeyDown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (!unchanged && !pending) void commentMutations.saveEdit(comment);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      // Changed text is only dropped by the button that says so.
      if (!pending && draft === comment.body) cancel();
    }
  }

  return (
    <div className="space-y-2">
      <Textarea
        ref={ref}
        {...focus}
        rows={3}
        maxLength={REVIEW_COMMENT_LIMITS.maxBody}
        aria-label="Edit comment text"
        value={draft}
        readOnly={pending}
        onChange={(e) => textDrafts.set(key, e.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={pending} onClick={cancel}>
          Cancel
        </Button>
        <Button size="sm" disabled={pending || unchanged} onClick={() => void commentMutations.saveEdit(comment)}>
          {pending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  );
}
