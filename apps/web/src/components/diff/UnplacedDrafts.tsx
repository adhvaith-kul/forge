import { linesLabel, type UnplacedDraft } from '../../pr/comments.ts';
import { commentDrafts } from '../../pr/data.ts';
import type { AnchorPair } from '../../shell/commentDrafts.ts';
import { CopyButton } from '../CopyButton.tsx';
import { Excerpt } from '../pr/CommentCard.tsx';
import { openEditor } from '../pr/editorFocus.ts';
import { Button, Textarea } from '../ui/index.ts';
import { plural } from '../views/common.tsx';
import { draftEditorKey } from './CommentEditor.tsx';

/** Comments begun on another version of the diff. They are kept until they are placed or discarded, and never moved. */
export function UnplacedDrafts({ drafts, shown, onPlaced }: { drafts: readonly UnplacedDraft[]; shown: AnchorPair | null; onPlaced: (file: string) => void }) {
  function place(id: string, file: string, pair: AnchorPair) {
    const placed = commentDrafts.place(id, pair);
    if (placed === null) return;
    openEditor(draftEditorKey(placed));
    onPlaced(file);
  }

  return (
    <section aria-label="Unsaved comments" className="max-h-72 shrink-0 space-y-3 overflow-y-auto border-b border-[var(--line)] bg-[var(--draft-bg)] px-4 py-3 text-xs">
      <p className="text-[var(--draft)]">{plural(drafts.length, 'unsaved comment')} on another version of this diff</p>
      {drafts.map(({ draft: d, placeable }) => (
        <div key={d.id} className="space-y-2 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--ink-2)]">
              {d.file}:{linesLabel(d)}
              {d.side === 'deletions' && ' (old)'}
            </span>
            <CopyButton text={d.body} label="Copy comment" />
            <Button variant="ghost" size="sm" disabled={d.saving} onClick={() => commentDrafts.discard(d.id)}>
              Discard
            </Button>
            {placeable && shown && (
              <Button size="sm" onClick={() => place(d.id, d.file, shown)}>
                Place here
              </Button>
            )}
          </div>
          <Excerpt text={d.excerpt} />
          <Textarea
            rows={2}
            aria-label={`Unsaved comment on ${d.file}:${linesLabel(d)}`}
            value={d.body}
            readOnly={d.saving}
            onChange={(e) => commentDrafts.edit(d.id, e.target.value)}
          />
        </div>
      ))}
    </section>
  );
}
