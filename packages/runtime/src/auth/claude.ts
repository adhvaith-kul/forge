import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderAuthStatus } from '#shared';
import {
  AuthFlowError,
  aborted,
  captureBrowser,
  cliEnv,
  httpsTokens,
  killOnAbort,
  oneTimeCode,
  runCommand,
  spawnInteractive,
  vendorSignInUrl,
  type AuthFlowContext,
  type CommandRunner,
  type InteractiveProcess,
  type InteractiveSpawner,
  type ProviderAuthDriver,
} from './flow.ts';

export interface CliAuth {
  status: ProviderAuthStatus;
  label: string | null;
}

/**
 * Reads `claude auth status --json`. Only `loggedIn` decides: `true` (with exit 0) is signed in, `false` is signed
 * out, anything else (not JSON, no boolean, a non-zero exit with `true`) is `unknown`. The label is the account's
 * email or auth method, as the CLI reports it; no other field is read.
 */
export function parseClaudeAuthStatus(stdout: string, exitCode: number | null): CliAuth {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { status: 'unknown', label: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { status: 'unknown', label: null };
  const fields = parsed as Record<string, unknown>;
  if (fields.loggedIn === false) return { status: 'unauthenticated', label: null };
  if (fields.loggedIn !== true || exitCode !== 0) return { status: 'unknown', label: null };
  const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' && v.length <= 200 ? v.trim() : null);
  return { status: 'authenticated', label: text(fields.email) ?? text(fields.authMethod) };
}

/** `claude auth status --json`, bounded. Never reads Claude's credential files. */
export async function claudeAuthStatus(bin: string, run: CommandRunner = runCommand, timeoutMs = 8_000): Promise<CliAuth> {
  const result = await run(bin, ['auth', 'status', '--json'], { timeoutMs, env: cliEnv() });
  if (result.spawnError || result.timedOut) return { status: 'unknown', label: null };
  return parseClaudeAuthStatus(result.stdout, result.code);
}

/**
 * Sign-in through the unmodified `claude auth login --claudeai`. `BROWSER` points at a tiny helper that writes the
 * link the CLI wanted to open into a file, so no browser opens on the server and the link is shown in Settings
 * instead. The CLI's printed link (claude.ai's code page) is shown too, with a box for the code it gives; the code is
 * written to the CLI's stdin and never kept. Success is the CLI's exit code plus `claude auth status --json`.
 */
export class ClaudeAuthDriver implements ProviderAuthDriver {
  readonly provider = 'claude-acp' as const;
  private readonly resolveBin: () => Promise<string | null>;
  private readonly spawnCli: InteractiveSpawner;
  private readonly run: CommandRunner;
  private readonly pollMs: number;

  constructor(opts: { resolveBin: () => Promise<string | null>; spawn?: InteractiveSpawner; run?: CommandRunner; pollMs?: number }) {
    this.resolveBin = opts.resolveBin;
    this.spawnCli = opts.spawn ?? spawnInteractive;
    this.run = opts.run ?? runCommand;
    this.pollMs = opts.pollMs ?? 200;
  }

  async signIn(ctx: AuthFlowContext): Promise<string> {
    const bin = await this.resolveBin();
    if (!bin) throw new AuthFlowError('Claude Code is not installed. Install it, then sign in.');
    // A cancel that came while the CLI was looked up never starts it.
    if (ctx.signal.aborted) throw ctx.signal.reason;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-claude-login-'));
    try {
      const env = cliEnv();
      const browser = captureBrowser('claude-acp', dir, env);
      const proc = this.spawnCli(bin, ['auth', 'login', '--claudeai'], { env, cwd: dir });
      try {
        killOnAbort(proc, ctx.signal);
        return await this.drive(ctx, bin, proc, browser);
      } finally {
        proc.kill(); // a no-op once it has exited
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async drive(ctx: AuthFlowContext, bin: string, proc: InteractiveProcess, browser: { read(): string | null }): Promise<string> {
    let openedUrl: string | null = null;
    let printedUrl: string | null = null;
    let sent = false;
    const show = () => {
      const url = openedUrl ?? printedUrl;
      if (!url || sent) return;
      ctx.waiting(
        { kind: 'browser', url, acceptsCode: printedUrl !== null, codeUrl: openedUrl && printedUrl && printedUrl !== openedUrl ? printedUrl : null },
        printedUrl === null
          ? undefined
          : (text) => {
              const code = oneTimeCode(text);
              sent = true;
              proc.write(`${code}\n`);
            },
        printedUrl === null
          ? 'Open the link to sign in with your Claude account.'
          : 'Open the link to sign in. If the page shows a code, paste it here.',
      );
    };
    proc.onLine((line) => {
      if (printedUrl) return;
      for (const token of httpsTokens(line)) {
        const url = vendorSignInUrl('claude-acp', token);
        if (url) {
          printedUrl = url;
          show();
          return;
        }
      }
    });
    const poll = setInterval(() => {
      if (openedUrl) return;
      const url = browser.read();
      if (url) {
        openedUrl = url;
        show();
      }
    }, this.pollMs);
    poll.unref?.();
    let code: number | null;
    try {
      code = await Promise.race([proc.exited, aborted(ctx.signal)]);
    } finally {
      clearInterval(poll);
    }
    if (!openedUrl && !printedUrl && code !== 0) throw new AuthFlowError('Claude Code stopped before it showed a sign-in link.');
    if (code !== 0) throw new AuthFlowError('Claude Code could not finish sign-in. Start sign-in again.');
    ctx.verifying();
    const status = await claudeAuthStatus(bin, this.run);
    if (status.status !== 'authenticated') throw new AuthFlowError('Claude Code did not report a signed-in account. Start sign-in again.');
    return status.label ? `Signed in to Claude Code as ${status.label}.` : 'Signed in to Claude Code.';
  }

  async logout(): Promise<string> {
    const bin = await this.resolveBin();
    if (!bin) throw new AuthFlowError('Claude Code is not installed.');
    const result = await this.run(bin, ['auth', 'logout'], { timeoutMs: 30_000, env: cliEnv() });
    if (result.code !== 0) throw new AuthFlowError('Could not sign out of Claude Code.');
    return 'Signed out of Claude Code.';
  }
}
