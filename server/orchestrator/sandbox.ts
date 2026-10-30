// The OS sandbox for commands the app runs on a worker's behalf (the project's check commands). Workers can edit the
// files those commands execute, so the commands are treated as untrusted code:
//   - writes only inside the attempt's worktree and a private temp dir; never the worktree's .git file
//   - no network (localhost included); Unix sockets only inside the worktree and temp dir
//   - no reading file contents in the owner's home directory, except the worktree, the temp dir and the owner's list
//     of readable toolchain paths (file metadata stays visible so paths resolve); credential stores and the app's own
//     data are never readable, even inside an allowed path. System paths outside home stay readable.
// macOS: sandbox-exec (Seatbelt), the mechanism Claude Code's own sandbox uses there. Anything else: unavailable,
// and the orchestrator refuses to run checks or start workers that would need them (fail closed).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, toolEnv, type ExecResult } from '../repos/git.ts';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Paths no sandboxed command (check command or Claude worker Bash) may read. `~` is the owner's home. */
export const SECRET_PATHS = [
  '~/.ssh', '~/.aws', '~/.gnupg', '~/.config/gh', '~/.config/gcloud', '~/.netrc', '~/.docker', '~/.kube', '~/.npmrc', '~/.pypirc',
  '~/.git-credentials', '~/.codex', '~/.claude', '~/.claude.json', '~/Library/Keychains', '~/Library/Cookies',
];

/**
 * Default readable paths inside the owner's home for toolchains (package caches, version managers). The owner edits
 * this list per project (orchestrator settings → readablePaths); nothing else in home is readable by sandboxed commands.
 */
export const DEFAULT_READABLE_PATHS = [
  '~/.nvm', '~/.npm', '~/.cache', '~/.cargo', '~/.rustup', '~/go', '~/.pyenv', '~/.local', '~/.bun', '~/.deno', '~/.gradle', '~/.m2', '~/Library/Caches',
];

/** True when `inner` is `outer` or inside it (both absolute, already expanded). */
export const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer.endsWith('/') ? outer : `${outer}/`);

/**
 * A readable path the owner may add: absolute or `~/…`, no `..`, not home or `/` itself, and not containing a
 * credential store or the app's data dir (which would re-open them). Returns a reason when refused.
 */
export function readablePathProblem(p: string, dataDir?: string): string | undefined {
  if (!(p.startsWith('/') || p.startsWith('~/'))) return 'must be absolute or start with ~/';
  if (p.split('/').includes('..')) return 'may not contain ..';
  const abs = path.resolve(expandHome(p));
  if (abs === '/' || abs === home() || within(home(), abs)) return 'may not be your home directory or one of its parents';
  for (const s of SECRET_PATHS) if (within(path.resolve(expandHome(s)), abs)) return `would expose ${s}`;
  if (dataDir && within(path.resolve(dataDir), abs)) return 'would expose Assembly Line\'s data';
  return undefined;
}

export function sandboxAvailable(): { ok: true } | { ok: false; reason: string } {
  if (process.platform !== 'darwin') return { ok: false, reason: `No supported OS sandbox on ${process.platform}; Assembly Line runs workers' commands only under macOS sandbox-exec.` };
  if (!fs.existsSync(SANDBOX_EXEC)) return { ok: false, reason: `${SANDBOX_EXEC} is missing.` };
  return { ok: true };
}

const home = () => os.homedir();
export const expandHome = (p: string) => (p === '~' ? home() : p.startsWith('~/') ? path.join(home(), p.slice(2)) : p);
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const q = (p: string) => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The Seatbelt profile. Later rules win: home's file contents are denied, the owner's readable paths re-allowed, then
 * credential stores and the app's data denied again, and finally the worktree and temp dir re-allowed.
 */
export function seatbeltProfile(o: { worktree: string; tmpDir: string; denyRead: string[]; readable?: string[]; /** Tests only. */ homeDir?: string }): string {
  const wt = real(o.worktree);
  const tmp = real(o.tmpDir);
  const deny = o.denyRead.map(p => real(expandHome(p)));
  const readable = (o.readable ?? []).filter(p => !readablePathProblem(p)).map(p => real(expandHome(p)));
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    // Unix sockets only inside the worktree and temp dir: a socket elsewhere (Docker, OrbStack, agents) would be a way out.
    `(allow network* (local unix-socket (subpath ${q(wt)}) (subpath ${q(tmp)})) (remote unix-socket (subpath ${q(wt)}) (subpath ${q(tmp)})))`,
    '(deny file-write*)',
    `(allow file-write* (subpath ${q(wt)}) (subpath ${q(tmp)}) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/"))`,
    `(deny file-write* (literal ${q(path.join(wt, '.git'))}) (subpath ${q(path.join(wt, '.git'))}))`,
    `(deny file-read-data (subpath ${q(real(o.homeDir ?? home()))}))`,
    ...readable.map(p => `(allow file-read-data (subpath ${q(p)}))`),
    // Contents and directory listings only (file-read-data): path lookups through these must keep working, since
    // worktrees live inside the app's data dir and tools resolve real paths through every parent.
    ...deny.map(p => `(deny file-read-data (subpath ${q(p)}))`),
    // Seatbelt: an allow only overrides a deny of the same operation, so re-allow file-read-data explicitly too
    // (home is denied with file-read-data; worktrees normally live inside home, under the app's data dir).
    `(allow file-read* (subpath ${q(wt)}) (subpath ${q(tmp)}))`,
    `(allow file-read-data (subpath ${q(wt)}) (subpath ${q(tmp)}))`,
  ].join('\n');
}

/**
 * The same read policy for Claude Code's own sandbox (a Claude worker's Bash): deny the home directory, the credential
 * stores and the app's data; re-allow the worktree and the owner's readable paths. Claude Code re-allows `allowRead`
 * paths inside denied regions, so home is denied wholesale and re-opened selectively. Secrets and the app's data are
 * never inside an allowed path (readablePathProblem refuses such entries), so they stay denied.
 */
export function workerReadRules(o: { worktree: string; dataDir: string; readable: string[] }): { denyRead: string[]; allowRead: string[] } {
  const ok = o.readable.filter(p => !readablePathProblem(p, o.dataDir)).map(p => path.resolve(expandHome(p)));
  return { denyRead: [home(), ...SECRET_PATHS.map(p => path.resolve(expandHome(p))), o.dataDir], allowRead: [o.worktree, ...ok] };
}

export interface CheckRun { command: string; exitCode: number | null; timedOut: boolean; tail: string }

/** Runs one owner-configured command (via /bin/sh) inside the sandbox in `worktree`. */
export async function runSandboxed(command: string, o: { worktree: string; dataDir: string; readable?: string[]; timeoutMs?: number }): Promise<CheckRun> {
  const avail = sandboxAvailable();
  if (!avail.ok) return { command, exitCode: null, timedOut: false, tail: `Not run: ${avail.reason}` };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-check-'));
  try {
    const profile = seatbeltProfile({ worktree: o.worktree, tmpDir, denyRead: [...SECRET_PATHS, o.dataDir], readable: o.readable ?? DEFAULT_READABLE_PATHS });
    const env = { ...toolEnv({ TMPDIR: tmpDir, HOME: tmpDir, CI: '1' }) };
    const r: ExecResult = await exec(SANDBOX_EXEC, ['-p', profile, '/bin/sh', '-c', command], { cwd: o.worktree, timeoutMs: o.timeoutMs ?? 15 * 60_000, maxStdout: 2 * 1024 * 1024, env });
    const tail = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim().slice(-4000);
    return { command, exitCode: r.code, timedOut: r.timedOut, tail };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
