export { execBin, scrubbedEnv, type ExecResult } from './exec.ts';
export {
  inspectRepo,
  initRepo,
  parseGitHubSlug,
  assertOnBranch,
  attachTaskWorktree,
  createTaskWorktree,
  resolveTaskWorktreePath,
  existingTaskWorktree,
  getMergeBase,
  revParse,
  branchContains,
  deleteRemoteBranch,
  mergedAtHead,
  localMergeProblem,
  localMergeCommands,
  requireBaseBranch,
  type GitCheck,
  type GitCommand,
  type LocalMerge,
  WORKTREES_DIRNAME,
  commitWorktreeChanges,
  pushBranch,
  detectFileOverlaps,
  type RepoInspection,
  type WorktreeInfo,
} from './repo.ts';
export { describeTaskWorktree, forceRemoveTaskWorktree, removeTaskWorktree, type WorktreeRemoval } from './worktree-removal.ts';
export { worktreeIdentity, type TaskWorktree } from './worktree-identity.ts';
export {
  GITHUB_CI_LIMITS,
  GitHubClient,
  githubRefusal,
  type FailingCi,
  type PullRequestResult,
  type PullRequestSnapshot,
  type PullRequestStatus,
  type ReviewThread,
} from './github.ts';
export {
  MAX_MEMORY_MD_BYTES,
  blueprintFilePath,
  resolveBlueprintRoot,
  writeBlueprintToRepo,
  readRepoBlueprintFiles,
  plainText,
  removeStaleBlueprintTemps,
  stageBlueprintFile,
  type StagedBlueprintFile,
} from './blueprint-sync.ts';
export { assertRealPathInside, assertSafeRelativeDir, isWithin, realpathOfPossiblyMissing } from './paths.ts';
export { DiffReader, parseUnifiedDiff, readBranchDiff, renderCommitDiff } from './commit-diff.ts';
export { excerptOf, patchLines, type PatchLines } from './diff-lines.ts';
