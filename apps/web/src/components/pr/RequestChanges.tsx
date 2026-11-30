import { type KeyboardEvent } from 'react';
import { REVIEW_COMMENT_LIMITS, type ReviewComment, type Task } from '#shared';
import { includesOpen } from '../../pr/comments.ts';
import { actionKey, noteKey, requestChanges, requests, textDrafts, useRequest, useTextDraft } from '../../pr/data.ts';
import { Button, Popover, PopoverPopup, PopoverTrigger, Textarea } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';

/** Sends the task back to its worker with a note and its open comments. */
export function RequestChanges({
  task,
  comments,
  disabled,
  open,
  onOpenChange,
  onSent,
}: {
  task: Task;
  comments: readonly ReviewComment[] | null;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSent: () => void;
}) {
  const key = actionKey('changes', task.id);
  const note = useTextDraft(noteKey(task.id)) ?? '';
  const { pending, error } = useRequest(key);
  const included = includesOpen(comments);
  const empty = note.trim() === '' && included === null;

  async function send() {
    if (empty || pending) return;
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
      <PopoverTrigger render={<Button disabled={disabled}>Request Changes</Button>} />
      <PopoverPopup align="end" className="w-[360px]">
        <div className="space-y-3">
          <Textarea
            autoFocus
            rows={4}
            maxLength={REVIEW_COMMENT_LIMITS.maxNote}
            aria-label="Requested changes"
            placeholder="What should change?"
            value={note}
            readOnly={pending}
            onChange={(e) => textDrafts.set(noteKey(task.id), e.target.value)}
            onKeyDown={onKeyDown}
          />
          <ErrorNotice message={error} onDismiss={() => requests.dismiss(key)} />
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-xs text-[var(--ink-3)]">{included}</span>
            <Button variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={empty || disabled || pending} onClick={() => void send()}>
              {pending ? 'Sending…' : 'Send Request'}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
