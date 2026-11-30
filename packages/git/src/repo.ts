import fs from 'node:fs';
import path from 'node:path';
import { assert, assertNonEmpty } from '#shared';
import { execBin } from './exec.ts';
import { assertRealPathInside, isWithin } from './paths.ts';
import { readDiffGitPath, readDiffPath } from './quoted-path.ts';

/** Trusted git invocations (worktree, commit, push) keep git credentials; untrusted commands never do. */
function git(args: string[], opts: { cwd: string; timeoutMs?: number }) {
  return execBin('git', args, { ...opts, allowGitCredentials: true });
}

export const WORKTREES_DIRNAME = '.assembly-line-worktrees';

/**
 * Real, symlink-free location of `<repo>/.assembly-line-worktrees`, proven strictly inside
 * `fs.realpathSync(repoPath)`. Optionally creates it.
 */
function resolveWorktreesRoot(repoPath: string, opts: { create: boolean }): { realRepo: string; root: string } {
  const realRepo = fs.realpathSync(repoPath);
  const candidate = path.join(realRepo, WORKTREES_DIRNAME);
  if (fs.existsSync(candidate)) {
    assert(!fs.lstatSync(candidate).isSymbolicLink(), 'WORKTREE_SAFETY', `${candidate} must be a real directory, not a symlink`);
  } else if (opts.create) {
    fs.mkdirSync(candidate);
  }
  const root = assertRealPathInside(realRepo, candidate, 'WORKTREE_SAFETY');
  return { realRepo, root };
}

/**
 * Resolve a stored task worktree path to its real location and prove it lies strictly inside
 * `<realRepo>/.assembly-line-worktrees`. Throws `WORKTREE_SAFETY` otherwise.
 */
export function resolveTaskWorktreePath(repoPath: string, worktreePath: string): string {
  const { root } = resolveWorktreesRoot(repoPath, { create: false });
  const resolved = assertRealPathInside(root, worktreePath, 'WORKTREE_SAFETY');
  assert(isWithin(root, resolved), 'WORKTREE_SAFETY', `Refusing worktree outside ${root}: ${worktreePath}`);
  return resolved;
}

/**
 * The task's worktree when it is on disk, proved like {@link resolveTaskWorktreePath}; null when the task has
 * none or it is gone. A path that fails the proof throws.
 */
export function existingTaskWorktree(repoPath: string, worktreePath: string | null): string | null {
  if (worktreePath === null || !fs.existsSync(repoPath)) return null;
  const resolved = resolveTaskWorktreePath(repoPath, worktreePath);
  return fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory() ? resolved : null;
}

/** Keep task worktrees out of the founder's `git status` (they live inside the primary checkout). */
async function excludeWorktreesDir(realRepo: string): Promise<void> {
  const res = await git(['rev-parse', '--git-path', 'info/exclude'], { cwd: realRepo });
  if (res.code !== 0) return;
  const excludePath = path.resolve(realRepo, res.stdout.trim());
  const line = `/${WORKTREES_DIRNAME}/`;
  const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  if (current.split('\n').includes(line)) return;
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  fs.appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
}

export interface RepoInspection {
  exists: boolean;
  isGitRepo: boolean;
  currentBranch: string | null;
  defaultBranch: string;
  remoteUrl: string | null;
  githubRepo: string | null;
  dirty: boolean;
}

export function parseGitHubSlug(remoteUrl: string | null): string | null {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  const ssh = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (ssh?.[1]) return ssh[1];
  const https = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (https?.[1]) return https[1];
  return null;
}

export async function inspectRepo(repoPath: string): Promise<RepoInspection> {
  if (!fs.existsSync(repoPath)) {
    return { exists: false, isGitRepo: false, currentBranch: null, defaultBranch: 'main', remoteUrl: null, githubRepo: null, dirty: false };
  }
  const top = await execBin('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repoPath });
  if (top.code !== 0 || top.stdout.trim() !== 'true') {
    return { exists: true, isGitRepo: false, currentBranch: null, defaultBranch: 'main', remoteUrl: null, githubRepo: null, dirty: false };
  }
  const [branchRes, remoteRes, statusRes, symRes] = await Promise.all([
    execBin('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath }),
    execBin('git', ['remote', 'get-url', 'origin'], { cwd: repoPath }),
    execBin('git', ['status', '--porcelain'], { cwd: repoPath }),
    execBin('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', '--short'], { cwd: repoPath }),
  ]);
  const currentBranch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
  const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() : null;
  const originDefault = symRes.code === 0 ? symRes.stdout.trim().replace(/^origin\//, '') : null;
  const defaultBranch = originDefault || currentBranch || 'main';
  return {
    exists: true,
    isGitRepo: true,
    currentBranch,
    defaultBranch,
    remoteUrl,
    githubRepo: parseGitHubSlug(remoteUrl),
    dirty: statusRes.stdout.trim().length > 0,
  };
}

export async function initRepo(repoPath: string, defaultBranch = 'main'): Promise<void> {
  fs.mkdirSync(repoPath, { recursive: true });
  const init = await execBin('git', ['init', '-b', defaultBranch], { cwd: repoPath });
  assert(init.code === 0, 'GIT_INIT_FAILED', `git init failed: ${init.stderr}`);
}

export interface WorktreeInfo {
  branch: string;
  worktreePath: string;
  baseSha: string;
}

export async function createTaskWorktree(
  repoPath: string,
  taskId: string,
  baseBranch = 'main',
): Promise<WorktreeInfo> {
  assertNonEmpty(taskId, 'WORKTREE_TASK_ID', 'taskId');
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '-');
  const branch = `al/${safeId}`;
  const { realRepo, root: worktreesRoot } = resolveWorktreesRoot(repoPath, { create: true });
  await excludeWorktreesDir(realRepo);
  const worktreePath = path.join(worktreesRoot, safeId);
  assert(isWithin(worktreesRoot, worktreePath), 'WORKTREE_SAFETY', `Worktree path escapes ${worktreesRoot}: ${worktreePath}`);

  const shaRes = await git(['rev-parse', '--verify', `${baseBranch}^{commit}`], { cwd: realRepo });
  const baseRef = shaRes.code === 0 ? baseBranch : 'HEAD';
  const headShaRes = await git(['rev-parse', baseRef], { cwd: realRepo });
  assert(headShaRes.code === 0, 'GIT_NO_BASE', `Cannot resolve base ref "${baseRef}": ${headShaRes.stderr}`);

  if (fs.lstatSync(worktreePath, { throwIfNoEntry: false })) {
    await removeTaskWorktree(realRepo, worktreePath);
  }
  // Delete stale branch if reusing task id
  await git(['branch', '-D', branch], { cwd: realRepo });

  // From exactly the commit that is returned as the base, wherever the base branch has moved meanwhile.
  const baseSha = headShaRes.stdout.trim();
  const add = await git(['worktree', 'add', '-b', branch, worktreePath, baseSha], { cwd: realRepo });
  assert(add.code === 0, 'GIT_WORKTREE_ADD', `git worktree add failed: ${add.stderr}`);
  return { branch, worktreePath, baseSha };
}

export async function removeTaskWorktree(repoPath: string, worktreePath: string): Promise<void> {
  const { realRepo, root } = resolveWorktreesRoot(repoPath, { create: false });
  const lexical = path.resolve(worktreePath);
  // A symlink planted at the worktree path is removed as a link, never followed.
  const stat = fs.lstatSync(lexical, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    assertRealPathInside(root, path.dirname(lexical), 'WORKTREE_SAFETY', { allowEqual: true });
    fs.unlinkSync(lexical);
    return;
  }
  const resolved = resolveTaskWorktreePath(realRepo, worktreePath);
  await git(['worktree', 'remove', '--force', resolved], { cwd: realRepo });
  if (fs.existsSync(resolved)) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
  await git(['worktree', 'prune'], { cwd: realRepo });
}

/** `git merge-base <ref> <head>` (the base a task's diff is measured against); null when there is none. */
export async function getMergeBase(cwd: string, ref: string, head = 'HEAD'): Promise<string | null> {
  assert(!ref.startsWith('-') && !head.startsWith('-'), 'GIT_DIFF_REF', 'Refs may not start with "-"');
  const res = await git(['merge-base', ref, head], { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}

export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const res = await git(['rev-parse', '--verify', `${ref}^{commit}`], { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}

/**
 * Merge a reviewed task branch into the default branch of a local (non-GitHub) primary checkout.
 * Explicit preconditions: the checkout is on `baseBranch`, has no tracked modifications, and the
 * branch head is exactly `expectedHead` (the reviewed commit). Aborts cleanly on conflict.
 */
export async function mergeBranchLocally(input: {
  repoPath: string;
  baseBranch: string;
  branch: string;
  expectedHead: string;
  message: string;
}): Promise<{ ok: boolean; sha?: string; error?: string }> {
  const realRepo = fs.realpathSync(input.repoPath);
  const current = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: realRepo });
  if (current.code !== 0 || current.stdout.trim() !== input.baseBranch) {
    return { ok: false, error: `Primary checkout must be on "${input.baseBranch}" to merge (currently "${current.stdout.trim()}").` };
  }
  const dirty = await git(['status', '--porcelain', '--untracked-files=no'], { cwd: realRepo });
  if (dirty.code !== 0 || dirty.stdout.trim()) {
    return { ok: false, error: 'Primary checkout has uncommitted changes to tracked files; commit or stash them first.' };
  }
  const head = await revParse(realRepo, input.branch);
  if (head !== input.expectedHead) {
    return { ok: false, error: `Branch ${input.branch} is at ${head ?? 'nothing'}, not the reviewed commit ${input.expectedHead}.` };
  }
  const merge = await git(['merge', '--no-ff', '-m', input.message, input.expectedHead], { cwd: realRepo, timeoutMs: 120_000 });
  if (merge.code !== 0) {
    await git(['merge', '--abort'], { cwd: realRepo });
    return { ok: false, error: merge.stderr.trim() || merge.stdout.trim() || 'git merge failed' };
  }
  return { ok: true, sha: (await revParse(realRepo, 'HEAD')) ?? undefined };
}

/** Names exactly as the diff shows them (`parseUnifiedDiff`): never quoted, a renamed file by its new name. */
export async function getChangedFiles(worktreePath: string, baseRef = 'HEAD~1'): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    git(['diff', '--name-only', '-z', ...DIFF_SCOPE_ARGS, baseRef, '--'], { cwd: worktreePath }),
    git(['ls-files', '-z', '--others', '--exclude-standard'], { cwd: worktreePath }),
  ]);
  return [...new Set(`${tracked.stdout}\0${untracked.stdout}`.split('\0').filter(Boolean))].sort();
}

export async function getUnifiedDiff(worktreePath: string, baseRef = 'main'): Promise<string> {
  const res = await git(['diff', `${baseRef}...HEAD`], { cwd: worktreePath });
  if (res.code === 0 && res.stdout.trim()) return res.stdout;
  const working = await git(['diff', 'HEAD'], { cwd: worktreePath });
  return working.stdout;
}

export interface DiffFileEntry {
  path: string;
  additions: number;
  deletions: number;
  patch: string;
}

/** Total patch text returned across all files (TigerStyle bound: a diff endpoint never streams unbounded output). */
const MAX_DIFF_FILES_BYTES = 500 * 1024;

/** The file one `diff --git` chunk is about, by its real name: the new one, or the old one of a deleted file. */
function diffFilePath(lines: readonly string[]): string {
  const hunkAt = lines.findIndex((l) => l.startsWith('@@'));
  const header = hunkAt < 0 ? lines : lines.slice(0, hunkAt);
  const after = (prefix: string): string | null => {
    const line = header.find((l) => l.startsWith(prefix));
    return line === undefined ? null : readDiffPath(line.slice(prefix.length));
  };
  for (const [marker, side] of [['+++ ', 'b/'], ['--- ', 'a/']] as const) {
    const path = after(marker);
    if (path?.startsWith(side)) return path.slice(side.length); // else /dev/null
  }
  return after('rename to ') ?? after('copy to ') ?? readDiffGitPath(lines[0]!);
}

/** Pure parser: split `git diff` output into one entry per file with +/- counts and the file's own patch. */
export function parseUnifiedDiff(diff: string, maxBytes = MAX_DIFF_FILES_BYTES): DiffFileEntry[] {
  const entries: DiffFileEntry[] = [];
  let used = 0;
  // Lines end with "\n" only: content may hold any other line break.
  const chunks = diff.split(/(?<=^|\n)(?=diff --git )/).filter((c) => c.startsWith('diff --git '));
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const filePath = diffFilePath(lines);
    let additions = 0;
    let deletions = 0;
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith('@@')) inHunk = true;
      else if (!inHunk) continue;
      else if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
    const patch = chunk.endsWith('\n') ? chunk : `${chunk}\n`;
    const size = Buffer.byteLength(patch);
    if (used + size > maxBytes) break;
    used += size;
    entries.push({ path: filePath, additions, deletions, patch });
  }
  return entries;
}

/** What counts as one changed file, whatever the user's git config says. */
const DIFF_SCOPE_ARGS = ['--find-renames', '--no-relative'] as const;

/** Fixed options, so a user's git config (colours, prefixes, external diff tools) cannot change the output. */
const DIFF_ARGS = [
  '-c',
  'core.quotePath=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--unified=3',
  '--inter-hunk-context=0',
  '--submodule=short',
  ...DIFF_SCOPE_ARGS,
] as const;

/** Per-file diff of exactly the commit pair `base..head`. Never the working tree, and no merge base is looked up. */
export async function getCommitDiffFiles(repoPath: string, base: string, head: string): Promise<DiffFileEntry[]> {
  const found = await Promise.all([revParse(repoPath, base), revParse(repoPath, head)]);
  assert(
    found[0] === base && found[1] === head,
    'COMMITS_MISSING',
    `The commits ${base.slice(0, 7)}..${head.slice(0, 7)} are no longer in ${repoPath}`,
  );
  const res = await execBin('git', [...DIFF_ARGS, `${base}..${head}`, '--'], { cwd: repoPath });
  assert(res.code === 0, 'GIT_DIFF_FAILED', `Cannot read the diff ${base.slice(0, 7)}..${head.slice(0, 7)}: ${res.stderr.trim() || 'it is too large'}`);
  return parseUnifiedDiff(res.stdout);
}

/**
 * Structured per-file diff of `headRef` against `baseBranch` (three-dot: changes on head since the merge base).
 * Falls back to the working tree's uncommitted changes when the committed range is empty.
 */
export async function getBranchDiffFiles(repoPath: string, baseBranch: string, headRef: string): Promise<DiffFileEntry[]> {
  assertNonEmpty(baseBranch, 'GIT_DIFF_REF', 'baseBranch is required');
  assertNonEmpty(headRef, 'GIT_DIFF_REF', 'headRef is required');
  assert(!baseBranch.startsWith('-') && !headRef.startsWith('-'), 'GIT_DIFF_REF', 'Refs may not start with "-"');
  const committed = await execBin('git', [...DIFF_ARGS, `${baseBranch}...${headRef}`, '--'], { cwd: repoPath });
  if (committed.code === 0 && committed.stdout.trim()) return parseUnifiedDiff(committed.stdout);
  const working = await execBin('git', [...DIFF_ARGS, 'HEAD', '--'], { cwd: repoPath });
  return working.code === 0 ? parseUnifiedDiff(working.stdout) : [];
}

export async function commitWorktreeChanges(worktreePath: string, message: string): Promise<{ committed: boolean; sha: string | null }> {
  await git(['add', '-A'], { cwd: worktreePath });
  const status = await git(['status', '--porcelain'], { cwd: worktreePath });
  if (!status.stdout.trim()) {
    const head = await git(['rev-parse', 'HEAD'], { cwd: worktreePath });
    return { committed: false, sha: head.code === 0 ? head.stdout.trim() : null };
  }
  const commit = await git(['commit', '-m', message], { cwd: worktreePath });
  assert(commit.code === 0, 'GIT_COMMIT_FAILED', `git commit failed: ${commit.stderr}`);
  const head = await git(['rev-parse', 'HEAD'], { cwd: worktreePath });
  return { committed: true, sha: head.stdout.trim() };
}

export async function pushBranch(worktreePath: string, branch: string): Promise<{ ok: boolean; error?: string }> {
  const res = await git(['push', '-u', 'origin', branch], { cwd: worktreePath, timeoutMs: 120_000 });
  return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() || res.stdout.trim() };
}

/** Pure overlap detector: gives the Orchestrator exact visibility into colliding files across parallel tasks. */
export function detectFileOverlaps(
  tasks: Array<{ id: string; title: string; changedFiles: string[] }>,
): Array<{ file: string; taskIds: string[]; taskTitles: string[] }> {
  const byFile = new Map<string, Array<{ id: string; title: string }>>();
  for (const t of tasks) {
    for (const file of t.changedFiles) {
      const list = byFile.get(file) ?? [];
      list.push({ id: t.id, title: t.title });
      byFile.set(file, list);
    }
  }
  const overlaps: Array<{ file: string; taskIds: string[]; taskTitles: string[] }> = [];
  for (const [file, list] of byFile.entries()) {
    if (list.length > 1) {
      overlaps.push({
        file,
        taskIds: list.map((x) => x.id),
        taskTitles: list.map((x) => x.title),
      });
    }
  }
  return overlaps.sort((a, b) => a.file.localeCompare(b.file));
}
