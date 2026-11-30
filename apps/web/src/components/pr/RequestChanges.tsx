import { type KeyboardEvent } from 'react';
import { REVIEW_COMMENT_LIMITS, type ReviewComment, type Task } from '#shared';
import { includesOpen } from '../../pr/comments.ts';
import { noteKey, requestChanges, taskActions, textDrafts, useTaskAction, useTextDraft } from '../../pr/data.ts';
import { Button, Popover, PopoverPopup, PopoverTrigger, Textarea } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';

/** Sends the task back to its worker with a note and its open comments. */
export function RequestChanges({
  task,
  comments,
  blocked,
  open,
  onOpenChange,
  onSent,
}: {
  task: Task;
  comments: readonly ReviewComment[] | null;
  /** Something else holds the task. */
  blocked: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSent: () => void;
}) {
  const note = useTextDraft(noteKey(task.id)) ?? '';
  const { pending, failed } = useTaskAction(task.id);
  const included = includesOpen(comments);
  const empty = note.trim() === '' && included === null;

  async function send() {
    if (empty || blocked || pending !== null) return;
    if (await requestChanges(task)) {
      onOpenChange(false);
      onSent();
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger render={<Button disabled={blocked || pending !== null}>Request Changes</Button>} />
      <PopoverPopup align="end" className="w-[360px]">
        <div className="space-y-3">
          <Textarea
            autoFocus
            rows={4}
            maxLength={REVIEW_COMMENT_LIMITS.maxNote}
            aria-label="Requested changes"
            placeholder="What should change?"
            value={note}
            readOnly={pending === 'changes'}
            onChange={(e) => textDrafts.set(noteKey(task.id), e.target.value)}
            onKeyDown={onKeyDown}
          />
          <ErrorNotice message={failed?.action === 'changes' ? failed.message : null} onDismiss={() => taskActions.dismiss(task.id)} />
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-xs text-[var(--ink-3)]">{included}</span>
            <Button variant="ghost" size="sm" disabled={pending === 'changes'} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={empty || blocked || pending !== null} onClick={() => void send()}>
              {pending === 'changes' ? 'Sending…' : 'Send Request'}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
