import { execFile } from 'node:child_process';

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

/** Run an executable directly with NO shell interpolation (TigerStyle safety). */
export function execBin(
  bin: string,
  args: string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    env?: Record<string, string>;
    maxBuffer?: number;
    /** Pass SSH_AUTH_SOCK / GH_TOKEN / GITHUB_TOKEN through. Default false: only trusted git/gh calls opt in. */
    allowGitCredentials?: boolean;
  } = {},
): Promise<ExecResult> {
  const start = Date.now();
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
        env: scrubbedEnv(opts.env, { allowGitCredentials: opts.allowGitCredentials === true }),
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : err
            ? 1
            : 0;
        resolve({
          code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          durationMs: Date.now() - start,
        });
      },
    );
  });
}
