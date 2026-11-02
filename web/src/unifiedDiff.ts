// git's unified diff for one file (GET /tickets/:id/diff/file), parsed into hunks and numbered lines. git's patch format
// is a fixed grammar (header lines, "@@ -a,b +c,d @@" hunk heads, then " ", "+", "-" and "\" lines) — never model text.

export type DiffLineKind = 'ctx' | 'add' | 'del' | 'note';
export interface DiffLine { kind: DiffLineKind; text: string; oldNo: number | null; newNo: number | null }
export interface DiffHunk { head: string; oldStart: number; newStart: number; lines: DiffLine[] }
export interface ParsedPatch { hunks: DiffHunk[]; binary: boolean }

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/**
 * Parses one file's patch. `truncated` (the server cut it at its byte limit) drops the last, possibly partial line so a
 * cut line never shows as if it were whole; the caller says explicitly that the rest is missing.
 */
export function parsePatch(patch: string, truncated = false): ParsedPatch {
  const raw = patch.split('\n');
  if (raw.at(-1) === '') raw.pop();
  else if (truncated) raw.pop();
  const hunks: DiffHunk[] = [];
  let binary = false;
  let cur: DiffHunk | null = null;
  let oldNo = 0, newNo = 0;
  for (const line of raw) {
    const h = HUNK.exec(line);
    if (h) {
      oldNo = Number(h[1]); newNo = Number(h[2]);
      cur = { head: line, oldStart: oldNo, newStart: newNo, lines: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur) { if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') binary = true; continue; }
    const c = line[0];
    if (c === '+') cur.lines.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ });
    else if (c === '-') cur.lines.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null });
    else if (c === ' ' || line === '') cur.lines.push({ kind: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    else if (c === '\\') cur.lines.push({ kind: 'note', text: line.slice(2), oldNo: null, newNo: null });
  }
  return { hunks, binary };
}

/** The new-file line numbers a parsed patch shows (where a reviewer's finding at file:line can be placed). */
export function shownNewLines(p: ParsedPatch): Set<number> {
  const s = new Set<number>();
  for (const h of p.hunks) for (const l of h.lines) if (l.newNo !== null) s.add(l.newNo);
  return s;
}
