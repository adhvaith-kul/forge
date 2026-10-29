// D4: a document rendered with every change since the last approved version highlighted in place.
// Blocks are compared by exact text (web/src/docDiff.ts); nothing is matched by similarity.
import { useMemo, useState } from 'react';
import { diffWordsWithSpace } from 'diff';
import { diffBlocks, joinBlocks, type Hunk } from '../docDiff.ts';
import { Markdown } from './Markdown.tsx';
import { Button } from '../ui/index.ts';

const KIND_LABEL: Record<Hunk['kind'], string> = { added: 'Added', removed: 'Removed', changed: 'Changed' };

export function ChangesView({ approved, head, onUndo, busyHunk }: {
  approved: string; head: string;
  /** Present when changes can be undone (the Documents tab). */
  onUndo?: (hunk: Hunk) => void;
  busyHunk?: string | null;
}) {
  const { segments, hunks } = useMemo(() => diffBlocks(approved, head), [approved, head]);
  if (!hunks.length) return <p className="hint">No changes since the approved version.</p>;
  return (
    <div className="changes doc-prose">
      <p className="changes-summary hint">{summary(hunks)} since the approved version</p>
      {segments.map(seg => seg.kind === 'same'
        ? <div key={`s${seg.index}`} className="chg-same"><Markdown text={seg.block.text} /></div>
        : <HunkBlock key={seg.hunk.id} hunk={seg.hunk} onUndo={onUndo} busy={busyHunk === seg.hunk.id} />)}
    </div>
  );
}

function summary(hunks: Hunk[]) {
  const parts: string[] = [];
  for (const [kind, noun] of [['changed', 'change'], ['added', 'addition'], ['removed', 'removal']] as const) {
    const n = hunks.filter(h => h.kind === kind).length;
    if (n) parts.push(`${n} ${noun}${n === 1 ? '' : 's'}`);
  }
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts.join('');
}

function HunkBlock({ hunk, onUndo, busy }: { hunk: Hunk; onUndo?: (h: Hunk) => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const before = joinBlocks(hunk.before);
  const after = joinBlocks(hunk.after);
  // Word-level view only for a one-block-for-one-block change (exact word diff, no matching heuristics).
  const words = hunk.kind === 'changed' && hunk.before.length === 1 && hunk.after.length === 1
    ? diffWordsWithSpace(hunk.before[0].text, hunk.after[0].text) : null;
  return (
    <section className={`chg chg-${hunk.kind}`} aria-label={`${KIND_LABEL[hunk.kind]} text`}>
      <header className="chg-bar">
        <span className="chg-kind">{KIND_LABEL[hunk.kind]}</span>
        {hunk.kind !== 'added' && (
          <Button variant="link" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {hunk.kind === 'removed' ? (open ? 'Hide removed text' : 'Show removed text') : (open ? 'Hide previous' : 'Show previous')}
          </Button>
        )}
        <span className="spacer" />
        {onUndo && (
          <Button variant="link" size="sm" disabled={busy} onClick={() => onUndo(hunk)}
            data-tip={hunk.kind === 'added' ? 'Remove this addition' : hunk.kind === 'removed' ? 'Put the removed text back' : 'Restore the approved text'}>
            {busy ? 'Undoing…' : 'Undo this change'}
          </Button>
        )}
      </header>
      {hunk.kind !== 'removed' && <div className="chg-new"><Markdown text={after} /></div>}
      {hunk.kind === 'removed' && !open && <p className="chg-collapsed hint">{hunk.before.length} passage{hunk.before.length === 1 ? '' : 's'} removed</p>}
      {open && hunk.kind === 'removed' && <div className="chg-old"><Markdown text={before} /></div>}
      {open && hunk.kind === 'changed' && (words
        ? <div className="chg-words" aria-label="Word changes">{words.map((w, i) => (
            w.added ? <ins key={i}>{w.value}</ins> : w.removed ? <del key={i}>{w.value}</del> : <span key={i}>{w.value}</span>
          ))}</div>
        : <div className="chg-old"><Markdown text={before} /></div>)}
    </section>
  );
}
