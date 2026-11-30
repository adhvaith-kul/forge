/** Bounds of one commit pair's diff. */
export const DIFF_LIMITS = {
  maxFiles: 2_000,
  /** Per file; a longer patch is not kept. */
  maxPatchBytes: 1024 * 1024,
  /** All patches of one diff together. */
  maxTotalBytes: 16 * 1024 * 1024,
} as const;

/** The two commits a task's diff is made of. They never change; a new run records a new pair. */
export interface DiffPair {
  baseSha: string;
  headSha: string;
}

export type DiffFileStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'type_changed';

export interface DiffFile {
  path: string;
  /** Where a renamed or copied file came from. */
  oldPath: string | null;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  /** `patch` is empty: there are no lines to show. */
  binary: boolean;
  /** `patch` is empty: it did not fit. The counts are still those of the whole change. */
  tooLarge: boolean;
  /** The file's own unified diff, with its headers. */
  patch: string;
}

export interface CommitDiff {
  /** In the order git lists them. */
  files: DiffFile[];
  /** More files changed than are listed. */
  truncated: boolean;
}

/** The whole diff as text, for a model to read: what is not stored is named, never left out silently. */
export function commitDiffText(diff: CommitDiff): string {
  const parts = diff.files.map((f) => {
    if (f.binary) return `${f.path} (${f.status}): binary, not shown\n`;
    if (f.tooLarge) return `${f.path} (${f.status}, +${f.additions} -${f.deletions}): too large, not shown\n`;
    return f.patch;
  });
  if (diff.truncated) parts.push(`More than ${diff.files.length} files changed; the rest is not listed.\n`);
  return parts.join('');
}
