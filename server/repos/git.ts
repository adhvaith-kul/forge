// Run git / gh without a shell: execFile-style spawn, sanitized environment, hooks off, timeouts, output caps.
import { spawn } from 'node:child_process';

/** Variables passed through to git/gh. Everything else (incl. *_API_KEY, GIT_DIR, GIT_SSH_COMMAND...) is dropped. */
const PASS_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SSH_AUTH_SOCK',
  'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  'https_proxy', 'http_proxy', 'no_proxy'];

export function toolEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASS_ENV) if (process.env[k] != null) env[k] = process.env[k];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',          // never block on a credential prompt
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
    LC_ALL: 'C',
    ...extra,
  };
}

/** `-c` options on every git call: no hooks, no fsmonitor, no dangerous transports, no pager. */
export const GIT_SAFE_CONFIG = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.pager=cat',
  '-c', 'protocol.ext.allow=never',
  '-c', 'submodule.recurse=false',
  '-c', 'advice.detachedHead=false',
  '-c', 'color.ui=false',
  '-c', 'core.quotePath=false',
];

export interface ExecResult { code: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }

export interface ExecOptions { cwd?: string; timeoutMs?: number; maxStdout?: number; env?: NodeJS.ProcessEnv; stopAfterLines?: number }

/** Spawn without a shell. Stops (SIGKILL) at the timeout, the stdout cap, or after `stopAfterLines` lines. */
export function exec(bin: string, args: string[], o: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: o.cwd ?? '/', env: o.env ?? toolEnv(), stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const max = o.maxStdout ?? 8 * 1024 * 1024;
    let out = '', err = '', truncated = false, timedOut = false, lines = 0, done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err.slice(0, 20_000), truncated, timedOut });
    };
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, o.timeoutMs ?? 30_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (truncated) return;
      if (o.stopAfterLines) {
        for (let i = d.indexOf('\n'); i >= 0; i = d.indexOf('\n', i + 1)) {
          if (++lines >= o.stopAfterLines) { out += d.slice(0, i + 1); truncated = true; child.kill('SIGKILL'); return; }
        }
      }
      if (out.length + d.length > max) { out += d.slice(0, max - out.length); truncated = true; child.kill('SIGKILL'); return; }
      out += d;
    });
    child.stderr.on('data', (d: string) => { if (err.length < 20_000) err += d; });
    child.on('error', (e) => { err += String(e.message); finish(null); });
    child.on('close', (code) => finish(truncated ? 0 : code));
  });
}

export function git(args: string[], o: ExecOptions = {}): Promise<ExecResult> {
  return exec('git', [...GIT_SAFE_CONFIG, ...args], o);
}

/** Like git() but throws a readable error on a non-zero exit. */
export async function gitOk(args: string[], o: ExecOptions = {}): Promise<string> {
  const r = await git(args, o);
  if (r.code !== 0) {
    const why = r.timedOut ? 'timed out' : redact(r.stderr.trim().split('\n').filter(Boolean).slice(-3).join(' ')) || `exit ${r.code}`;
    throw new Error(`git ${args.find(a => !a.startsWith('-')) ?? ''} failed: ${why}`);
  }
  return r.stdout;
}

/** Remove credentials from URLs in messages. */
export const redact = (s: string) => s.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1***@');
