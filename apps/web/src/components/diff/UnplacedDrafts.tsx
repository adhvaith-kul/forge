import { linesLabel } from '../../pr/comments.ts';
import { commentDrafts } from '../../pr/data.ts';
import { draftKey, type CommentDraft } from '../../shell/commentDrafts.ts';
import { CopyButton } from '../CopyButton.tsx';
import { Excerpt } from '../pr/CommentCard.tsx';
import { Button, Textarea } from '../ui/index.ts';
import { plural } from '../views/common.tsx';

/** Text written on lines this diff does not have (any more). It is kept until it is discarded, and never moved. */
export function UnplacedDrafts({ taskId, drafts }: { taskId: string; drafts: readonly CommentDraft[] }) {
  return (
    <section aria-label="Unsaved comments" className="max-h-72 shrink-0 space-y-3 overflow-y-auto border-b border-[var(--line)] bg-[var(--draft-bg)] px-4 py-3 text-xs">
      <p className="text-[var(--draft)]">{plural(drafts.length, 'unsaved comment')} on lines that are not in this diff</p>
      {drafts.map((d) => {
        const key = draftKey(d);
        return (
          <div key={key} className="space-y-2 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2.5">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--ink-2)]">
                {d.file}:{linesLabel(d)}
              </span>
              <CopyButton text={d.body} label="Copy comment" />
              <Button variant="ghost" size="sm" disabled={d.saving} onClick={() => commentDrafts.drop(taskId, key)}>
                Discard
              </Button>
            </div>
            <Excerpt text={d.excerpt} />
            <Textarea
              rows={2}
              aria-label={`Unsaved comment on ${d.file}:${linesLabel(d)}`}
              value={d.body}
              readOnly={d.saving}
              onChange={(e) => commentDrafts.edit(taskId, key, e.target.value)}
            />
          </div>
        );
      })}
    </section>
  );
}
