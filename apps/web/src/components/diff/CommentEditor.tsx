// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/diffs/DiffCommentAnnotation.tsx
import { useRef, type KeyboardEvent } from 'react';
import { RotateCw } from 'lucide-react';
import { REVIEW_COMMENT_LIMITS } from '#shared';
import { linesLabel } from '../../pr/comments.ts';
import { commentDrafts, commentMutations, reloadDiff, useDraftRoom } from '../../pr/data.ts';
import { hasText, type CommentDraft } from '../../shell/commentDrafts.ts';
import { IS_APPLE } from '../../workbench.ts';
import { Button, Notice, Textarea } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';
import { closeEditor, useEditorFocus } from '../pr/editorFocus.ts';
import { focusLineOf } from './lineCells.ts';

export const draftEditorKey = (id: string) => `draft:${id}`;

/** A comment being written, under its last line. */
export function CommentEditor({
  draft,
  reloading,
  commentable,
}: {
  draft: CommentDraft;
  reloading: boolean;
  /** Comments can be written now. The text stays while they cannot. */
  commentable: boolean;
}) {
  const { id, taskId } = draft;
  const editorKey = draftEditorKey(id);
  const { hasRoom, isStored } = useDraftRoom(id);
  const ref = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const line = { line: draft.lineEnd, side: draft.side };
  const empty = !hasText(draft);
  const lines = `line${draft.lineStart === draft.lineEnd ? '' : 's'} ${linesLabel(draft)}${draft.side === 'deletions' ? ' (old)' : ''}`;

  const focus = useEditorFocus(editorKey, ref, (el) => el.closest('[data-line-thread]')?.scrollIntoView({ block: 'nearest' }));

  function cancel() {
    if (draft.saving) return;
    focusLineOf(boxRef.current, line);
    closeEditor(editorKey);
    commentDrafts.discard(id);
  }

  function send() {
    if (empty || draft.saving || !commentable) return;
    const box = boxRef.current;
    // Saved, the editor is gone; a keyboard still in it goes back to its line.
    void commentMutations.send(id, () => focusLineOf(box, line));
  }

  function onKeyDown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      // Text is only dropped by the button that says so.
      if (empty) cancel();
      else focusLineOf(boxRef.current, line);
    }
  }

  return (
    <div ref={boxRef} className="space-y-2 rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-3 py-2.5">
      <div className="text-[11px] text-[var(--ink-3)]">Comment on {lines}</div>
      <Textarea
        ref={ref}
        rows={3}
        maxLength={REVIEW_COMMENT_LIMITS.maxBody}
        aria-label={`Comment on ${draft.file} ${lines}`}
        value={draft.body}
        readOnly={draft.saving || !hasRoom}
        {...focus}
        onChange={(e) => commentDrafts.edit(id, e.target.value)}
        onKeyDown={onKeyDown}
      />
      {!hasRoom && (
        <Notice tone="draft" role="alert">
          There are too many unsaved comments. Save or discard some of them first.
        </Notice>
      )}
      {!empty && !isStored && <p className="text-[11px] text-[var(--ink-3)]">Only in this window: not kept when you close it</p>}
      {draft.diffChanged && (
        <Notice
          tone="draft"
          role="alert"
          action={
            <Button size="sm" className="-my-1 h-6" disabled={reloading} onClick={() => void reloadDiff(taskId)}>
              <RotateCw />
              Reload
            </Button>
          }
        >
          This diff changed since you opened it
        </Notice>
      )}
      <ErrorNotice message={draft.error} />
      <div className="flex items-center justify-end gap-2">
        {!commentable && <span className="min-w-0 flex-1 text-[11px] text-[var(--ink-3)]">Comments are closed right now</span>}
        <Button variant="ghost" size="sm" disabled={draft.saving} onClick={cancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          title={`${IS_APPLE ? '⌘' : 'Ctrl+'}Enter`}
          disabled={draft.saving || empty || !commentable}
          onClick={send}
        >
          {draft.saving ? 'Saving…' : 'Comment'}
        </Button>
      </div>
    </div>
  );
}
