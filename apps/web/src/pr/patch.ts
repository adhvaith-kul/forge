import { REVIEW_COMMENT_LIMITS, type ReviewCommentSide } from '#shared';
import type { CommentLines } from '../shell/commentDrafts.ts';

/** One row of a hunk. A changed row has a number on one side only. */
interface PatchRow {
  readonly old: number | null;
  readonly new: number | null;
  readonly text: string;
}

interface PatchHunk {
  readonly newStart: number;
  readonly newCount: number;
  readonly rows: readonly PatchRow[];
  /** The hunk exactly as it is in the patch, header included. */
  readonly source: string;
}

export interface ParsedPatch {
  /** Everything before the first hunk. */
  readonly header: string;
  readonly hunks: readonly PatchHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * One file's unified patch. Hunk headers say exactly how many lines follow, so nothing else is taken for content
 * (the server reads the same patch the same way when it checks a comment's lines).
 */
export function parseFilePatch(patch: string): ParsedPatch {
  const header: string[] = [];
  const hunks: Array<{ newStart: number; newCount: number; rows: PatchRow[]; source: string[] }> = [];
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of lines) {
    const hunk = hunks.at(-1);
    if (oldLeft === 0 && newLeft === 0) {
      const match = HUNK_HEADER.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        oldLeft = match[2] === undefined ? 1 : Number(match[2]);
        newNo = Number(match[3]);
        newLeft = match[4] === undefined ? 1 : Number(match[4]);
        hunks.push({ newStart: newNo, newCount: newLeft, rows: [], source: [line] });
      } else if (!hunk) header.push(line);
      else if (line.startsWith('\\')) hunk.source.push(line);
      continue;
    }
    hunk!.source.push(line);
    const mark = line[0];
    if (mark === '\\') continue; // "\ No newline at end of file"
    const text = line.slice(1);
    if (mark === '+') {
      hunk!.rows.push({ old: null, new: newNo++, text });
      newLeft -= 1;
    } else if (mark === '-') {
      hunk!.rows.push({ old: oldNo++, new: null, text });
      oldLeft -= 1;
    } else {
      hunk!.rows.push({ old: oldNo++, new: newNo++, text });
      oldLeft -= 1;
      newLeft -= 1;
    }
  }
  return {
    header: header.join('\n'),
    hunks: hunks.map((h) => ({ newStart: h.newStart, newCount: h.newCount, rows: h.rows, source: h.source.join('\n') })),
  };
}

const numberOn = (row: PatchRow, side: ReviewCommentSide) => (side === 'additions' ? row.new : row.old);

/** The hunk and row a line is in, or null when the patch does not show it. */
function find(patch: ParsedPatch, side: ReviewCommentSide, line: number): { hunk: PatchHunk; row: number } | null {
  for (const hunk of patch.hunks) {
    const row = hunk.rows.findIndex((r) => numberOn(r, side) === line);
    if (row !== -1) return { hunk, row };
  }
  return null;
}

export function hasLine(patch: ParsedPatch, side: ReviewCommentSide, line: number): boolean {
  return find(patch, side, line) !== null;
}

/** The exact text of `lineStart..lineEnd` on one side, or null unless every one of them is in the patch. */
export function excerptOf(patch: ParsedPatch, side: ReviewCommentSide, lineStart: number, lineEnd: number): string | null {
  const out: string[] = [];
  for (let line = lineStart; line <= lineEnd; line++) {
    const at = find(patch, side, line);
    if (!at) return null;
    out.push(at.hunk.rows[at.row]!.text);
  }
  return out.length > 0 ? out.join('\n') : null;
}

export interface LinePoint {
  readonly line: number;
  readonly side: ReviewCommentSide;
}

/**
 * The lines a selection from `anchor` to `end` comments on: the rows between them that have a number on the anchor's
 * side, within the anchor's hunk, and at most 20 of them from the anchor on. Null when the anchor is not in the patch.
 */
export function commentLines(file: string, patch: ParsedPatch, anchor: LinePoint, end: LinePoint): CommentLines | null {
  const from = find(patch, anchor.side, anchor.line);
  if (!from) return null;
  const { rows } = from.hunk;
  const to = find(patch, end.side, end.line);
  let last: number;
  if (to?.hunk === from.hunk) last = to.row;
  else if (to) last = patch.hunks.indexOf(to.hunk) > patch.hunks.indexOf(from.hunk) ? rows.length - 1 : 0;
  else last = from.row;
  const span = last >= from.row ? rows.slice(from.row, last + 1) : rows.slice(last, from.row + 1).reverse();
  const numbers = span.map((r) => numberOn(r, anchor.side)).filter((n) => n !== null).slice(0, REVIEW_COMMENT_LIMITS.maxLines);
  return { file, side: anchor.side, lineStart: Math.min(...numbers), lineEnd: Math.max(...numbers) };
}

/** The patch reduced to the hunks that show any new line of `start..end`, or null when none does. */
export function hunksIn(patch: ParsedPatch, start: number, end: number): string | null {
  const hunks = patch.hunks.filter((h) => h.newCount > 0 && h.newStart <= end && h.newStart + h.newCount - 1 >= start);
  return hunks.length === 0 ? null : `${[patch.header, ...hunks.map((h) => h.source)].join('\n')}\n`;
}

/** The old path of a renamed file. */
export function renamedFrom(patch: ParsedPatch): string | null {
  const line = patch.header.split('\n').find((l) => l.startsWith('rename from '));
  return line === undefined ? null : line.slice('rename from '.length);
}

type FileChange = 'added' | 'deleted' | 'renamed' | 'modified';

/** What happened to the file, from the patch's own header. */
export function fileChange(patch: ParsedPatch): FileChange {
  const header = patch.header.split('\n');
  if (header.some((l) => l.startsWith('new file mode '))) return 'added';
  if (header.some((l) => l.startsWith('deleted file mode '))) return 'deleted';
  if (header.some((l) => l.startsWith('rename from '))) return 'renamed';
  return 'modified';
}

export function isBinary(patch: ParsedPatch): boolean {
  return patch.header.split('\n').some((l) => l.startsWith('Binary files ') || l === 'GIT binary patch');
}
