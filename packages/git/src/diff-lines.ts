import type { ReviewCommentSide } from '#shared';

/** Line number → exact text, for each side of one file's patch (changed and context lines alike). */
export interface PatchLines {
  additions: Map<number, string>;
  deletions: Map<number, string>;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Every line shown by a file's unified patch, by side. Hunk headers say exactly how many lines follow, so
 * nothing after a hunk (and no header line) can be taken for content.
 */
export function patchLines(patch: string): PatchLines {
  const out: PatchLines = { additions: new Map(), deletions: new Map() };
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split('\n')) {
    if (oldLeft === 0 && newLeft === 0) {
      const hunk = HUNK_HEADER.exec(line);
      if (!hunk) continue;
      oldNo = Number(hunk[1]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newNo = Number(hunk[3]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      continue;
    }
    const mark = line[0];
    if (mark === '\\') continue; // "\ No newline at end of file"
    const text = line.slice(1);
    if (mark !== '-') {
      out.additions.set(newNo, text);
      newNo += 1;
      newLeft -= 1;
    }
    if (mark !== '+') {
      out.deletions.set(oldNo, text);
      oldNo += 1;
      oldLeft -= 1;
    }
  }
  return out;
}

/** The exact text of `lineStart..lineEnd` on one side of a patch, or null unless every one of them is in it. */
export function excerptOf(patch: string, side: ReviewCommentSide, lineStart: number, lineEnd: number): string | null {
  const lines = patchLines(patch)[side];
  const out: string[] = [];
  for (let n = lineStart; n <= lineEnd; n++) {
    const text = lines.get(n);
    if (text === undefined) return null;
    out.push(text);
  }
  return out.length > 0 ? out.join('\n') : null;
}
