// The OS sandbox for commands the app runs on a worker's behalf (the project's check commands). Workers can edit the
// files those commands execute, so the commands are treated as untrusted code:
//   - writes only inside the attempt's worktree and a private temp dir; never the worktree's .git file
//   - no network (localhost included); Unix sockets only inside the worktree and temp dir
//   - no reading of credential stores or the app's own data, except the worktree itself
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

export function sandboxAvailable(): { ok: true } | { ok: false; reason: string } {
  if (process.platform !== 'darwin') return { ok: false, reason: `No supported OS sandbox on ${process.platform}; Assembly Line runs workers' commands only under macOS sandbox-exec.` };
  if (!fs.existsSync(SANDBOX_EXEC)) return { ok: false, reason: `${SANDBOX_EXEC} is missing.` };
  return { ok: true };
}

const home = () => os.homedir();
export const expandHome = (p: string) => (p === '~' ? home() : p.startsWith('~/') ? path.join(home(), p.slice(2)) : p);
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const q = (p: string) => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** The Seatbelt profile. Later rules win, so the worktree is re-allowed after the data directory is denied. */
export function seatbeltProfile(o: { worktree: string; tmpDir: string; denyRead: string[] }): string {
  const wt = real(o.worktree);
  const tmp = real(o.tmpDir);
  const deny = o.denyRead.map(p => real(expandHome(p)));
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    // Unix sockets only inside the worktree and temp dir: a socket elsewhere (Docker, OrbStack, agents) would be a way out.
    `(allow network* (local unix-socket (subpath ${q(wt)}) (subpath ${q(tmp)})) (remote unix-socket (subpath ${q(wt)}) (subpath ${q(tmp)})))`,
    '(deny file-write*)',
    `(allow file-write* (subpath ${q(wt)}) (subpath ${q(tmp)}) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/"))`,
    `(deny file-write* (literal ${q(path.join(wt, '.git'))}) (subpath ${q(path.join(wt, '.git'))}))`,
    ...deny.map(p => `(deny file-read* (subpath ${q(p)}))`),
    `(allow file-read* (subpath ${q(wt)}) (subpath ${q(tmp)}))`,
  ].join('\n');
}

export interface CheckRun { command: string; exitCode: number | null; timedOut: boolean; tail: string }

/** Runs one owner-configured command (via /bin/sh) inside the sandbox in `worktree`. */
export async function runSandboxed(command: string, o: { worktree: string; dataDir: string; timeoutMs?: number }): Promise<CheckRun> {
  const avail = sandboxAvailable();
  if (!avail.ok) return { command, exitCode: null, timedOut: false, tail: `Not run: ${avail.reason}` };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-check-'));
  try {
    const profile = seatbeltProfile({ worktree: o.worktree, tmpDir, denyRead: [...SECRET_PATHS, o.dataDir] });
    const env = { ...toolEnv({ TMPDIR: tmpDir, HOME: tmpDir, CI: '1' }) };
    const r: ExecResult = await exec(SANDBOX_EXEC, ['-p', profile, '/bin/sh', '-c', command], { cwd: o.worktree, timeoutMs: o.timeoutMs ?? 15 * 60_000, maxStdout: 2 * 1024 * 1024, env });
    const tail = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim().slice(-4000);
    return { command, exitCode: r.code, timedOut: r.timedOut, tail };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
