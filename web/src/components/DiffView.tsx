// Inline line diff with word-level highlights inside changed line pairs. Long unchanged runs collapse.
import { useMemo, useState } from 'react';
import { diffLines, diffWordsWithSpace } from 'diff';
import { RowButton } from '../ui/index.ts';

type Row = { kind: 'same' | 'add' | 'del'; text: string; words?: { text: string; mark: boolean }[] };

function rows(a: string, b: string): Row[] {
  const out: Row[] = [];
  const parts = diffLines(a, b);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const lines = p.value.replace(/\n$/, '').split('\n');
    if (!p.added && !p.removed) { for (const l of lines) out.push({ kind: 'same', text: l }); continue; }
    // Pair a removal with the following addition to show word-level changes.
    const next = parts[i + 1];
    if (p.removed && next?.added) {
      const nextLines = next.value.replace(/\n$/, '').split('\n');
      if (lines.length === nextLines.length && lines.length <= 40) {
        lines.forEach((l, j) => {
          const w = diffWordsWithSpace(l, nextLines[j]);
          out.push({ kind: 'del', text: l, words: w.filter(x => !x.added).map(x => ({ text: x.value, mark: !!x.removed })) });
          out.push({ kind: 'add', text: nextLines[j], words: w.filter(x => !x.removed).map(x => ({ text: x.value, mark: !!x.added })) });
        });
        i++;
        continue;
      }
    }
    for (const l of lines) out.push({ kind: p.added ? 'add' : 'del', text: l });
  }
  return out;
}

export function DiffView({ before, after, context = 3 }: { before: string; after: string; context?: number }) {
  const all = useMemo(() => rows(before, after), [before, after]);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const changed = all.some(r => r.kind !== 'same');
  if (!changed) return <p className="hint">No changes.</p>;

  // Mark rows near changes as visible; group the rest into collapsible gaps.
  const near = new Array(all.length).fill(false);
  all.forEach((r, i) => {
    if (r.kind === 'same') return;
    for (let k = Math.max(0, i - context); k <= Math.min(all.length - 1, i + context); k++) near[k] = true;
  });
  const blocks: ({ type: 'rows'; from: number; to: number } | { type: 'gap'; from: number; to: number })[] = [];
  let i = 0;
  while (i < all.length) {
    const vis = near[i];
    let j = i;
    while (j < all.length && near[j] === vis) j++;
    blocks.push({ type: vis ? 'rows' : 'gap', from: i, to: j });
    i = j;
  }
  const adds = all.filter(r => r.kind === 'add').length;
  const dels = all.filter(r => r.kind === 'del').length;

  return (
    <div className="diff" role="table" aria-label="Changes">
      <div className="diff-stats"><span className="add">+{adds}</span> <span className="del">−{dels}</span> lines</div>
      {blocks.map(b => b.type === 'gap' && !expanded.has(b.from)
        ? <RowButton key={`g${b.from}`} className="diff-gap" onClick={() => setExpanded(s => new Set(s).add(b.from))}>
          ⋯ {b.to - b.from} unchanged line{b.to - b.from === 1 ? '' : 's'}
        </RowButton>
        : all.slice(b.from, b.to).map((r, k) => (
          <div key={b.from + k} className={`diff-row ${r.kind}`} role="row">
            <span className="diff-sign" aria-hidden="true">{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ' '}</span>
            <span className="diff-text">
              {r.words ? r.words.map((w, n) => w.mark ? <mark key={n}>{w.text}</mark> : <span key={n}>{w.text}</span>) : r.text || ' '}
            </span>
          </div>
        )))}
    </div>
  );
}
