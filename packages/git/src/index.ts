export { execBin, scrubbedEnv, type ExecResult } from './exec.ts';
export {
  inspectRepo,
  initRepo,
  parseGitHubSlug,
  createTaskWorktree,
  removeTaskWorktree,
  resolveTaskWorktreePath,
  existingTaskWorktree,
  getMergeBase,
  revParse,
  mergeBranchLocally,
  WORKTREES_DIRNAME,
  getChangedFiles,
  getUnifiedDiff,
  getBranchDiffFiles,
  getCommitDiffFiles,
  parseUnifiedDiff,
  type DiffFileEntry,
  commitWorktreeChanges,
  pushBranch,
  detectFileOverlaps,
  type RepoInspection,
  type WorktreeInfo,
} from './repo.ts';
export { GitHubClient, type PullRequestResult, type PullRequestStatus } from './github.ts';
export {
  MAX_MEMORY_MD_BYTES,
  blueprintFilePath,
  resolveBlueprintRoot,
  writeBlueprintToRepo,
  readRepoBlueprintFiles,
  removeStaleBlueprintTemps,
  stageBlueprintFile,
  type StagedBlueprintFile,
} from './blueprint-sync.ts';
export { assertRealPathInside, assertSafeRelativeDir, isWithin, realpathOfPossiblyMissing } from './paths.ts';
export { excerptOf, patchLines, type PatchLines } from './diff-lines.ts';
