import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert, WORKTREE_LIST_LIMITS, type WorktreeContents } from '#shared';
import { execBin, type ExecResult } from './exec.ts';
import { identityToken, worktreeIdentity, type TaskWorktree, type WorktreeIdentity } from './worktree-identity.ts';

// Taking a task's worktree away. Only git removes it. Unforced, it goes only when nothing in it would be lost: what is
// checked here is stricter than git's own check, which settings of the user can weaken.

const STATUS_MAX_BUFFER = 64 * 1024 * 1024;
const SHA = /^[0-9a-f]{40,64}$/;

export type WorktreeRemoval = { removed: true } | { removed: false; files: number; commits: number; why: string };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function git(args: string[], cwd: string, env?: Record<string, string>): Promise<ExecResult> {
  return execBin('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { cwd, env, maxBuffer: STATUS_MAX_BUFFER });
}

/** The first line of what git said. */
function said(res: ExecResult): string {
  return (res.stderr.trim() || res.stdout.trim() || 'git could not be run, or not to its end').split('\n')[0]!.replace(/^fatal: /, '');
}

class Unchecked extends Error {}

async function run(args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
  const res = await git(args, cwd, env);
  if (res.code !== 0) throw new Unchecked(said(res));
  return res.stdout;
}

/** Files git was told not to look at (assume-unchanged, skip-worktree) that are on disk. */
async function unwatchedFiles(dir: string): Promise<string[]> {
  const entries = (await run(['ls-files', '-v', '-z'], dir)).split('\0');
  const flagged = entries.filter((e) => /^[a-zS] /.test(e)).map((e) => e.slice(2));
  return flagged.filter((f) => fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false }) !== undefined);
}

/** `git status`, of every file, whatever the user's settings or the index say about which ones to look at. */
async function fullStatus(dir: string): Promise<string> {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--no-renames'];
  const unwatched = await unwatchedFiles(dir);
  if (unwatched.length === 0) return run(args, dir);
  // On a copy of the index: the flags are the user's.
  const index = path.resolve(dir, (await run(['rev-parse', '--git-path', 'index'], dir)).replace(/\n$/, ''));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'al-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
    fs.copyFileSync(index, env.GIT_INDEX_FILE);
    for (const flag of ['--no-assume-unchanged', '--no-skip-worktree']) {
      for (let i = 0; i < unwatched.length; i += 200) await run(['update-index', flag, '--', ...unwatched.slice(i, i + 200)], dir, env);
    }
    return await run(args, dir, env);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

interface Inspection {
  contents: WorktreeContents;
  identity: WorktreeIdentity;
}

const fingerprintOf = (parts: readonly string[]) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function inspect(worktree: TaskWorktree, mergedHead: string | null): Promise<Inspection> {
  const nothing = { files: [], fileCount: 0, commits: [], commitCount: 0, missing: false, problem: null, fingerprint: '' };
  const identity = await worktreeIdentity(worktree);
  const problem = (why: string): Inspection => ({ identity, contents: { ...nothing, problem: why } });
  if (identity.state === 'other') return problem(identity.why);
  if (identity.state === 'missing') {
    const fingerprint = fingerprintOf(['missing', identity.dir, worktree.branch ?? '', String(identity.registered)]);
    return { identity, contents: { ...nothing, missing: true, fingerprint } };
  }
  if (mergedHead === null || !SHA.test(mergedHead)) return problem('no merged commit to compare it with');
  const { dir, token } = identity;
  try {
    const head = (await run(['rev-parse', '--verify', 'HEAD^{commit}'], dir)).trim();
    const status = await fullStatus(dir);
    const commitCount = Number((await run(['rev-list', '--count', 'HEAD', '--not', mergedHead], dir)).trim());
    const log = await run(['log', `--max-count=${WORKTREE_LIST_LIMITS.maxCommits}`, '--format=%H %s', 'HEAD', '--not', mergedHead], dir);
    const entries = status.split('\0').filter((e) => e.length > 3);
    const contents: WorktreeContents = {
      ...nothing,
      files: entries
        .map((e) => ({ path: e.slice(3), state: e.startsWith('??') ? ('untracked' as const) : ('changed' as const) }))
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .slice(0, WORKTREE_LIST_LIMITS.maxFiles),
      fileCount: entries.length,
      commits: log.split('\n').filter(Boolean).map((l) => ({ sha: l.slice(0, l.indexOf(' ')), subject: l.slice(l.indexOf(' ') + 1) })),
      commitCount,
      fingerprint: fingerprintOf([token, head, mergedHead, status]),
    };
    return { identity, contents };
  } catch (err) {
    if (err instanceof Unchecked) return problem(`it could not be checked: ${err.message}`);
    throw err;
  }
}

/** What is in a task's worktree that merging `mergedHead` did not keep. The lists are bounded, the counts are not. */
export async function describeTaskWorktree(worktree: TaskWorktree, mergedHead: string | null): Promise<WorktreeContents> {
  return (await inspect(worktree, mergedHead)).contents;
}

/** Why a worktree with these contents stays; null when nothing in it would be lost. */
function reasonToKeep({ fileCount, commitCount, problem }: WorktreeContents): string | null {
  if (problem !== null) return problem;
  const parts = [
    ...(fileCount > 0 ? [plural(fileCount, 'uncommitted file')] : []),
    ...(commitCount > 0 ? [`${plural(commitCount, 'commit')} that ${commitCount === 1 ? 'is' : 'are'} not merged`] : []),
  ];
  return parts.length > 0 ? parts.join(', ') : null;
}

/** Has git remove exactly what was inspected, if that is still what is there. Null when it is gone, or why it is not. */
async function take(worktree: TaskWorktree, { identity, contents }: Inspection, args: readonly string[]): Promise<string | null> {
  assert(contents.problem === null && identity.state !== 'other', 'WORKTREE_NOT_VERIFIED', contents.problem ?? '');
  const { repo, dir } = identity;
  if (identity.state === 'missing') {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) return 'something is in its place now';
    if (!identity.registered) return null;
  } else if (worktree.branch === null || identityToken(repo, dir, worktree.branch) !== identity.token) {
    return 'this folder is not this task’s worktree any more';
  }
  // Only this one's registration: another worktree may just not be there right now.
  const res = await git(['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', ...(identity.state === 'missing' ? [] : args), dir], repo);
  if (res.code !== 0) return said(res);
  return fs.existsSync(dir) ? 'git left files in it' : null;
}

/**
 * Removes a merged task's worktree, unless something would be lost with it: a change, an untracked file, or a commit
 * that `mergedHead` does not contain. Files the repo ignores go with it. What git refuses to remove stays too.
 */
export async function removeTaskWorktree(worktree: TaskWorktree, mergedHead: string | null): Promise<WorktreeRemoval> {
  const { contents } = await inspect(worktree, mergedHead);
  const why = reasonToKeep(contents);
  if (why !== null) return { removed: false, files: contents.fileCount, commits: contents.commitCount, why };
  // Once more, right before git is called.
  const now = await inspect(worktree, mergedHead);
  const kept = now.contents.fingerprint === contents.fingerprint ? await take(worktree, now, []) : 'it changed while it was looked at';
  return kept === null ? { removed: true } : { removed: false, files: 0, commits: 0, why: kept };
}

/**
 * Removes a worktree with everything in it, for a person who was shown what that is (`fingerprint`, of
 * {@link describeTaskWorktree}). What cannot be proved to be the task's own, or could not be inspected, stays.
 */
export async function forceRemoveTaskWorktree(worktree: TaskWorktree, mergedHead: string | null, fingerprint: string): Promise<WorktreeContents> {
  const found = await inspect(worktree, mergedHead);
  const { contents } = found;
  assert(contents.problem === null, 'WORKTREE_NOT_VERIFIED', `The worktree is not removed: ${contents.problem}`);
  assert(
    fingerprint !== '' && contents.fingerprint === fingerprint,
    'WORKTREE_CHANGED',
    'The worktree changed since it was listed. Look at what would be lost again.',
  );
  const kept = await take(worktree, found, ['--force']);
  assert(kept === null, 'WORKTREE_NOT_VERIFIED', `The worktree is not removed: ${kept}`);
  return contents;
}
