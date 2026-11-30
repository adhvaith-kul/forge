// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/diffs/DiffCommentAnnotation.tsx
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { RotateCw } from 'lucide-react';
import { REVIEW_COMMENT_LIMITS } from '#shared';
import type { TaskDiff } from '../../api.ts';
import { linesLabel } from '../../pr/comments.ts';
import { commentDrafts, reloadDiff, sendDraft } from '../../pr/data.ts';
import { draftKey, type CommentDraft } from '../../shell/commentDrafts.ts';
import { IS_APPLE } from '../../workbench.ts';
import { Button, Notice, Textarea } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';
import { editorFocus } from './editorFocus.ts';
import { focusLineOf } from './lineCells.ts';

/** A comment being written, under its last line. */
export function CommentEditor({
  taskId,
  draft,
  shown,
  reloading,
  commentable,
}: {
  taskId: string;
  draft: CommentDraft;
  shown: TaskDiff;
  reloading: boolean;
  /** Comments can be written now. The text stays while they cannot. */
  commentable: boolean;
}) {
  const key = draftKey(draft);
  const ref = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const line = { line: draft.lineEnd, side: draft.side };
  const empty = draft.body.trim() === '';
  const lines = `line${draft.lineStart === draft.lineEnd ? '' : 's'} ${linesLabel(draft)}${draft.side === 'deletions' ? ' (removed)' : ''}`;

  // Just opened, or put back while it was being written (the viewer mounts only what is near the screen).
  useEffect(() => {
    const turn = editorFocus.wants(taskId, key);
    const el = ref.current;
    if (!turn || !el) return;
    const frame = requestAnimationFrame(() => {
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
      if (turn.opened) el.closest('[data-line-thread]')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [taskId, key]);

  function cancel() {
    if (draft.saving) return;
    focusLineOf(boxRef.current, line);
    editorFocus.clear(taskId, key);
    commentDrafts.drop(taskId, key);
  }

  function send() {
    if (empty || draft.saving || !commentable) return;
    const box = boxRef.current;
    // Saved, the editor is gone; a keyboard still in it goes back to its line.
    void sendDraft(taskId, key, shown, () => focusLineOf(box, line));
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
        readOnly={draft.saving}
        onFocus={() => editorFocus.has(taskId, key)}
        onBlur={() => editorFocus.clear(taskId, key)}
        onChange={(e) => commentDrafts.edit(taskId, key, e.target.value)}
        onKeyDown={onKeyDown}
      />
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
