// Find in the page (⌘F, components/FindBar.tsx): VS Code's and Chrome's find bar over the pane the owner is in. Fixed rules:
// a plain, case-insensitive substring of the pane's visible text; matches never overlap and never span two blocks (a
// paragraph, list item, heading, table cell, code block or quote), but do span inline marks (bold, code, links). Pure
// parts here — tested in test/find.test.ts.

/**
 * The panes ⌘F searches, in a fixed order: the pane holding the focus wins; otherwise the first of these that is on screen
 * — an open document (a stage's output beside or instead of the chat), then the chat's transcript, then the page.
 */
export const FIND_PANES = ['.cl-output:not([hidden]) .cl-output-body', '.chat-scroll', '.page-scroll'] as const;

/** Elements whose text is one block: a match never runs from one into the next. */
export const FIND_BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, dt, dd, figcaption, summary, label';

/** Start offsets of every match of `query` in `text`, case-insensitive, left to right, not overlapping. */
export function findOffsets(text: string, query: string): number[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const t = text.toLowerCase();
  const out: number[] = [];
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) out.push(i);
  return out;
}

/** The next current match after a step (Enter / ↓ forward, ⇧Enter / ↑ back), wrapping; -1 when there is none. */
export function stepMatch(current: number, count: number, dir: 1 | -1): number {
  if (!count) return -1;
  if (current < 0) return dir === 1 ? 0 : count - 1;
  return (current + dir + count) % count;
}

/** The bar's count: "3 of 12", or "No results". */
export const countLabel = (current: number, count: number) => (count ? `${current + 1} of ${count}` : 'No results');

/** One run of text: a text node's text and the block it belongs to (null outside any block). */
export interface TextRun<N> { node: N; text: string; block: unknown }

/**
 * Join runs into one searchable string: runs of the same block are joined as they are; a NUL separates different blocks,
 * so no match crosses one. Returns the string and each run's start offset in it.
 */
export function joinRuns<N>(runs: TextRun<N>[]): { text: string; starts: number[] } {
  let text = '';
  const starts: number[] = [];
  runs.forEach((r, i) => {
    if (i > 0 && r.block !== runs[i - 1].block) text += '\u0000';
    starts.push(text.length);
    text += r.text;
  });
  return { text, starts };
}

/** Map a [start, end) span of the joined string back to (run index, offset) at each end. */
export function locate(starts: number[], start: number, end: number) {
  const last = (ok: (s: number) => boolean) => { let i = starts.length - 1; while (i > 0 && !ok(starts[i])) i--; return i; };
  const a = last(s => s <= start);   // the run the match starts in
  const b = last(s => s < end);      // the run its last character is in
  return { from: { run: a, offset: start - starts[a] }, to: { run: b, offset: end - starts[b] } };
}
