import { spawn, type ChildProcess } from 'node:child_process';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
] as const;

/** Credentials only git/gh need (push, PR create/merge). Never handed to untrusted project check commands. */
const GIT_CREDENTIAL_ENV_KEYS = ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

export function scrubbedEnv(extra?: Record<string, string>, opts: { allowGitCredentials?: boolean } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const keys: readonly string[] = opts.allowGitCredentials ? [...SAFE_ENV_KEYS, ...GIT_CREDENTIAL_ENV_KEYS] : SAFE_ENV_KEYS;
  for (const key of keys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

/**
 * Run an executable directly with NO shell interpolation (TigerStyle safety). Never rejects: a command that cannot be
 * started, times out, outputs more than `maxBuffer` or is aborted ends with a non-zero `code`.
 */
export function execBin(
  bin: string,
  args: string[],
  opts: {
    cwd?: string;
    /** Default 60s; 0 is none. */
    timeoutMs?: number;
    env?: Record<string, string>;
    maxBuffer?: number;
    /** Pass SSH_AUTH_SOCK / GH_TOKEN / GITHUB_TOKEN through. Default false: only trusted git/gh calls opt in. */
    allowGitCredentials?: boolean;
    /**
     * Aborting it ends the command and what it started (SIGTERM, then SIGKILL): it runs in a process group of its own,
     * so a grandchild (`npm test` → node) does not keep running, nor hold the output open and so its caller.
     */
    signal?: AbortSignal;
  } = {},
): Promise<ExecResult> {
  const start = Date.now();
  const { signal } = opts;
  if (signal?.aborted) return Promise.resolve({ code: 1, stdout: '', stderr: 'Aborted before it started', durationMs: 0 });
  const maxBuffer = opts.maxBuffer ?? 10 * 1024 * 1024;
  // 0: no time limit, as `execFile` has it.
  const timeoutMs = opts.timeoutMs ?? 60_000;
  // Use a dedicated process group on POSIX whenever abort or timeout can stop the command, so grandchildren never outlive it.
  const group = (signal !== undefined || timeoutMs > 0) && process.platform !== 'win32';
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        cwd: opts.cwd,
        env: scrubbedEnv(opts.env, { allowGitCredentials: opts.allowGitCredentials === true }),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: group,
      });
    } catch {
      resolve({ code: 1, stdout: '', stderr: '', durationMs: Date.now() - start });
      return;
    }
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    let size = 0;
    /** Ended by its timeout, its output limit or the signal: never a success, whatever it exits with. */
    let stopped = false;
    let settled = false;
    let closed = false;
    let exitCode: number | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let groupPoll: NodeJS.Timeout | null = null;
    let groupDeadline: NodeJS.Timeout | null = null;
    const pid = child.pid;
    const groupAlive = (): boolean => {
      if (!group || pid === undefined) return false;
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (group && pid !== undefined) process.kill(-pid, sig);
        else child.kill(sig);
      } catch {
        // it has ended already
      }
    };
    const resolveNow = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (groupPoll !== null) clearInterval(groupPoll);
      if (groupDeadline !== null) clearTimeout(groupDeadline);
      signal?.removeEventListener('abort', stop);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(errOut).toString('utf8'),
        durationMs: Date.now() - start,
      });
    };
    const maybeFinishAfterStop = () => {
      if (settled) return;
      if (!groupAlive()) {
        // Group is completely gone: close pipes if still held and resolve.
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolveNow(1);
      }
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      kill('SIGTERM');
      // One that ignores SIGTERM is killed outright: an ended command must not hold its caller or leave descendants alive.
      killTimer = setTimeout(() => {
        kill('SIGKILL');
        // After SIGKILL, poll briefly until the group is reaped, bounded so we never hang.
        if (group && pid !== undefined && groupAlive()) {
          groupPoll ??= setInterval(maybeFinishAfterStop, 25);
          groupPoll.unref();
          groupDeadline ??= setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            resolveNow(1);
          }, 1_000);
          groupDeadline.unref();
        } else {
          maybeFinishAfterStop();
        }
      }, 2_000);
      killTimer.unref();
      if (group && pid !== undefined) {
        groupPoll = setInterval(() => {
          if (closed && !groupAlive()) resolveNow(1);
        }, 25);
        groupPoll.unref();
      }
    };
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      if (stopped) return;
      const kept = chunk.subarray(0, maxBuffer - size);
      into.push(kept);
      size += kept.length;
      if (kept.length < chunk.length) stop();
    };
    child.stdout!.on('data', collect(out));
    child.stderr!.on('data', collect(errOut));
    const timer = timeoutMs > 0 ? setTimeout(stop, timeoutMs) : null;
    signal?.addEventListener('abort', stop, { once: true });
    // Not started (ENOENT, EACCES…): `close` may not follow.
    child.on('error', () => {
      if (child.pid === undefined) resolveNow(1);
    });
    child.on('close', (code) => {
      closed = true;
      exitCode = code;
      // When stopped via abort/timeout, wait for any surviving descendants in the process group to exit (or be SIGKILLed).
      if (stopped && group && pid !== undefined && groupAlive()) return;
      resolveNow(exitCode === null || (stopped && exitCode === 0) ? 1 : exitCode);
    });
  });
}
