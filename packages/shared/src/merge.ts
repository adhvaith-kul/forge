import { z } from 'zod';

/** How many of each are listed; the counts are always whole. */
export const WORKTREE_LIST_LIMITS = { maxFiles: 500, maxCommits: 100 } as const;

/** What is in a task's worktree that merging did not keep. */
export interface WorktreeContents {
  files: Array<{ path: string; state: 'changed' | 'untracked' }>;
  fileCount: number;
  /** Not contained in the merged commit; newest first. */
  commits: Array<{ sha: string; subject: string }>;
  commitCount: number;
  /** There is no such folder any more. */
  missing: boolean;
  /** Why what it holds cannot be told. */
  problem: string | null;
  /** Changes with what would be lost. */
  fingerprint: string;
}

export const MergeModeSchema = z.enum(['github', 'local']);
export type MergeMode = z.infer<typeof MergeModeSchema>;

/** How an Inbox item that asked for the merge is resolved once it happened. */
export const MergeResolutionSchema = z.object({
  inboxId: z.string(),
  chosenOption: z.string().nullable(),
  note: z.string().nullable(),
  resolvedBy: z.string(),
});
export type MergeResolution = z.infer<typeof MergeResolutionSchema>;

/** The process a merge runs in, and when it started: together they name it, whatever else gets its id later. */
export const MergeRunnerSchema = z.object({ pid: z.number().int().positive(), startedAt: z.string().min(1) });
export type MergeRunner = z.infer<typeof MergeRunnerSchema>;

/**
 * A merge that was begun and whose outcome is not recorded yet. Stored before git is asked to merge, and cleared in the
 * transaction that records what came of it.
 */
export const MergeIntentSchema = z.object({
  mode: MergeModeSchema,
  /** Exactly what is merged. */
  headSha: z.string(),
  baseBranch: z.string(),
  /** The base branch's head before (local merges). */
  baseHead: z.string().nullable(),
  override: z.boolean(),
  resolution: MergeResolutionSchema.nullable(),
  startedAt: z.string(),
  /** Stored before it was told to go; null where no command was needed, and in intents of older builds. */
  runner: MergeRunnerSchema.nullable().default(null),
  /** GitHub took the merge on without having made it yet (a merge queue, auto-merge). */
  accepted: z.boolean().default(false),
  /** Why it is not known whether it was merged, when that was asked last. */
  problem: z.string().nullable(),
});
export type MergeIntent = z.infer<typeof MergeIntentSchema>;

/** What follows a merge, in this order: closing Inbox items, the worktree, the remote branch, the codebase map. */
export const MERGE_STEPS = ['inbox', 'worktree', 'branch', 'map'] as const;
export const MergeStepKindSchema = z.enum(MERGE_STEPS);
export type MergeStepKind = z.infer<typeof MergeStepKindSchema>;

/** A step that is still to do. */
export const MergeStepSchema = z.object({
  kind: MergeStepKindSchema,
  attempts: z.number().int().nonnegative(),
  /** Why it failed last. */
  error: z.string().nullable(),
});
export type MergeStep = z.infer<typeof MergeStepSchema>;
