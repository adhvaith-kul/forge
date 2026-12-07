import type { Diffmap, DiffmapExcerpt } from '#shared';
import type { TaskDiff } from '../api.ts';
import type { ParsedPatch } from './patch.ts';

/** The walkthrough was written for another commit than the task's head: the task changed after it. */
export function diffmapStale(diffmap: Diffmap, taskHead: string | null): boolean {
  return Boolean(diffmap.headSha && taskHead && diffmap.headSha !== taskHead);
}

/**
 * The loaded diff, when its lines are the ones the walkthrough's excerpts are of; null otherwise. A walkthrough that
 * knows its commit takes only a diff of exactly that commit (one whose head is unknown is not); one that does not
 * (stored before it recorded one) takes the loaded diff.
 */
export function excerptDiff(diffmap: Diffmap, diff: TaskDiff | null): TaskDiff | null {
  if (!diff) return null;
  return !diffmap.headSha || diff.headSha === diffmap.headSha ? diff : null;
}

export type ExcerptRow = { line: number; text: string; change: 'add' | 'del' | 'ctx' };

/** Every line of `start..end` on one side of the patch, with how it changed; null unless the patch shows each one. */
export function excerptRows(patch: ParsedPatch, side: DiffmapExcerpt['side'], start: number, end: number): ExcerptRow[] | null {
  if (start > end) return null;
  const found = new Map<number, ExcerptRow>();
  for (const hunk of patch.hunks) {
    for (const row of hunk.rows) {
      const line = side === 'new' ? row.new : row.old;
      if (line === null || line < start || line > end) continue;
      found.set(line, { line, text: row.text, change: row.old === null ? 'add' : row.new === null ? 'del' : 'ctx' });
    }
  }
  const rows: ExcerptRow[] = [];
  for (let n = start; n <= end; n++) {
    const row = found.get(n);
    if (!row) return null;
    rows.push(row);
  }
  return rows.length > 0 ? rows : null;
}
