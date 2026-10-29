// D4: exact block-level comparison of two Markdown documents (no DOM, no heuristics).
//
// A document is split at the source positions of its top-level Markdown nodes (mdast children). Each block keeps its
// exact source text plus the whitespace that follows it (and, for the first block, any leading whitespace), so
// joinBlocks(splitBlocks(md)) === md byte for byte. Blocks are compared by exact string equality of that raw text;
// a whitespace-only change between two blocks therefore shows up as a change, never silently ignored.
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { diffArrays } from 'diff';

export interface Block {
  /** Exact source of the node (what is rendered). */
  text: string;
  /** Exact source including leading whitespace (first block only) and the whitespace after the node. */
  raw: string;
}

export type HunkKind = 'added' | 'removed' | 'changed';
export interface Hunk {
  id: string;
  kind: HunkKind;
  /** Blocks from the approved version that this hunk replaced or removed (empty for 'added'). */
  before: Block[];
  /** Blocks in the head version (empty for 'removed'). */
  after: Block[];
  /** [start, end) indexes into the head's blocks. For 'removed' start === end (the position where text was removed). */
  headRange: [number, number];
  /** [start, end) indexes into the approved version's blocks. */
  beforeRange: [number, number];
}

export type Segment = { kind: 'same'; block: Block; index: number } | { kind: 'hunk'; hunk: Hunk };

const parser = unified().use(remarkParse).use(remarkGfm);

export function splitBlocks(md: string): Block[] {
  const tree = parser.parse(md) as { children: { position?: { start: { offset?: number }; end: { offset?: number } } }[] };
  const spans = tree.children
    .map(c => [c.position?.start.offset, c.position?.end.offset] as const)
    .filter((p): p is readonly [number, number] => typeof p[0] === 'number' && typeof p[1] === 'number');
  if (!spans.length) return md ? [{ text: md, raw: md }] : [];
  return spans.map(([start, end], i) => {
    const from = i === 0 ? 0 : start;
    const to = i + 1 < spans.length ? spans[i + 1][0] : md.length;
    return { text: md.slice(start, end), raw: md.slice(from, to) };
  });
}

export function joinBlocks(blocks: Block[]): string {
  return blocks.map(b => b.raw).join('');
}

/** Hunks that turn `approved` into `head`. A removed run immediately followed by an added run is one 'changed' hunk. */
export function diffBlocks(approvedMd: string, headMd: string): { head: Block[]; approved: Block[]; hunks: Hunk[]; segments: Segment[] } {
  const approved = splitBlocks(approvedMd);
  const head = splitBlocks(headMd);
  const parts = diffArrays(approved.map(b => b.raw), head.map(b => b.raw));
  const hunks: Hunk[] = [];
  const segments: Segment[] = [];
  let ai = 0;
  let hi = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const n = part.count ?? part.value.length;
    if (!part.added && !part.removed) {
      for (let k = 0; k < n; k++) segments.push({ kind: 'same', block: head[hi + k], index: hi + k });
      ai += n; hi += n;
      continue;
    }
    let before: Block[] = [];
    let after: Block[] = [];
    const a0 = ai;
    const h0 = hi;
    if (part.removed) {
      before = approved.slice(ai, ai + n); ai += n;
      const next = parts[p + 1];
      if (next?.added) {
        const m = next.count ?? next.value.length;
        after = head.slice(hi, hi + m); hi += m;
        p++;
      }
    } else {
      after = head.slice(hi, hi + n); hi += n;
    }
    const kind: HunkKind = before.length && after.length ? 'changed' : before.length ? 'removed' : 'added';
    const hunk: Hunk = { id: `h${hunks.length}`, kind, before, after, headRange: [h0, hi], beforeRange: [a0, ai] };
    hunks.push(hunk);
    segments.push({ kind: 'hunk', hunk });
  }
  return { head, approved, hunks, segments };
}

/** Head's Markdown with one hunk reverted to the approved text; everything else stays byte-identical. */
export function undoHunk(headMd: string, approvedMd: string, hunkId: string): string {
  const { head, hunks } = diffBlocks(approvedMd, headMd);
  const h = hunks.find(x => x.id === hunkId);
  if (!h) throw new Error(`No change ${hunkId} between these versions`);
  return joinBlocks([...head.slice(0, h.headRange[0]), ...h.before, ...head.slice(h.headRange[1])]);
}

/** First words of a hunk, for a version note (exact text, cut at a word boundary). */
export function hunkLabel(h: Hunk, max = 60): string {
  const src = (h.after[0] ?? h.before[0])?.text ?? '';
  const flat = src.replace(/[#>*_`|-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : max)}…`;
}
