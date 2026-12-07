import {
  AuthFlowError,
  aborted,
  cliEnv,
  httpsTokens,
  killOnAbort,
  runCommand,
  spawnInteractive,
  stripAnsi,
  vendorSignInUrl,
  type AuthFlowContext,
  type CommandRunner,
  type InteractiveProcess,
  type InteractiveSpawner,
  type ProviderAuthDriver,
} from './flow.ts';
import type { CliAuth } from './claude.ts';

/**
 * Reads `codex login status` (stdout and stderr together). Exactly two line shapes count: `Logged in using …` with
 * exit 0 is signed in (labelled `ChatGPT` or `API key`, never the key text the CLI may print after it), and
 * `Not logged in` is signed out. Anything else is `unknown`.
 */
export function parseCodexLoginStatus(output: string, exitCode: number | null): CliAuth {
  const lines = stripAnsi(output)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.some((l) => /^Not logged in\b/i.test(l))) return { status: 'unauthenticated', label: null };
  const signedIn = lines.find((l) => /^Logged in using\b/i.test(l));
  if (!signedIn || exitCode !== 0) return { status: 'unknown', label: null };
  const label = /\bChatGPT\b/i.test(signedIn) ? 'ChatGPT' : /\bAPI key\b/i.test(signedIn) ? 'API key' : null;
  return { status: 'authenticated', label };
}

export async function codexLoginStatus(bin: string, run: CommandRunner = runCommand, timeoutMs = 8_000): Promise<CliAuth> {
  const result = await run(bin, ['login', 'status'], { timeoutMs, env: cliEnv() });
  if (result.spawnError || result.timedOut) return { status: 'unknown', label: null };
  return parseCodexLoginStatus(`${result.stdout}\n${result.stderr}`, result.code);
}

/** The one-time code `codex login --device-auth` prints (e.g. `ABCD-12EF`). */
const DEVICE_CODE = /^([A-Z0-9]{4,8}-[A-Z0-9]{4,8})$/;
const DEVICE_AUTH_DISABLED = /device code login is not enabled|device code request failed with status 40[34]/i;

/**
 * Sign-in through the unmodified `codex login`. `browser` (default) runs `codex login`: its link goes to the CLI's
 * localhost callback, so it finishes when the browser is on this machine. `deviceCode` runs `codex login
 * --device-auth`: the user enters the printed code at the printed OpenAI page, from any device. Codex keeps its own
 * credentials; success is the CLI's exit code plus `codex login status`.
 */
export class CodexAuthDriver implements ProviderAuthDriver {
  readonly provider = 'codex-acp' as const;
  private readonly resolveBin: () => Promise<string | null>;
  private readonly spawnCli: InteractiveSpawner;
  private readonly run: CommandRunner;

  constructor(opts: { resolveBin: () => Promise<string | null>; spawn?: InteractiveSpawner; run?: CommandRunner }) {
    this.resolveBin = opts.resolveBin;
    this.spawnCli = opts.spawn ?? spawnInteractive;
    this.run = opts.run ?? runCommand;
  }

  async signIn(ctx: AuthFlowContext, opts: { method?: string }): Promise<string> {
    const bin = await this.resolveBin();
    if (!bin) throw new AuthFlowError('Codex is not installed. Install it, then sign in.');
    // A cancel that came while the CLI was looked up never starts it.
    if (ctx.signal.aborted) throw ctx.signal.reason;
    const device = opts.method === 'deviceCode';
    const proc = this.spawnCli(bin, device ? ['login', '--device-auth'] : ['login'], { env: cliEnv() });
    try {
      killOnAbort(proc, ctx.signal);
      return await this.drive(ctx, bin, proc, device);
    } finally {
      proc.kill(); // a no-op once it has exited
    }
  }

  private async drive(ctx: AuthFlowContext, bin: string, proc: InteractiveProcess, device: boolean): Promise<string> {

    let url: string | null = null;
    let userCode: string | null = null;
    let shown = false;
    let deviceRefused = false;
    proc.onLine((line) => {
      if (DEVICE_AUTH_DISABLED.test(line)) deviceRefused = true;
      if (shown) return;
      if (!url) for (const token of httpsTokens(line)) url ??= vendorSignInUrl('codex-acp', token);
      const trimmed = stripAnsi(line).trim();
      if (device && !userCode && DEVICE_CODE.test(trimmed)) userCode = trimmed;
      if (!url || (device && !userCode)) return;
      shown = true;
      if (device && userCode) ctx.waiting({ kind: 'deviceCode', url, userCode }, undefined, 'Open the OpenAI page and enter this code.');
      else ctx.waiting({ kind: 'browser', url, acceptsCode: false }, undefined, 'Open the link and sign in with your ChatGPT account on this computer.');
    });

    const code = await Promise.race([proc.exited, aborted(ctx.signal)]);
    if (deviceRefused) {
      throw new AuthFlowError('ChatGPT refused device code sign-in. Turn it on in ChatGPT security settings, or use the browser sign-in.');
    }
    if (!shown && code !== 0) throw new AuthFlowError('Codex stopped before it showed a sign-in link.');
    if (code !== 0) throw new AuthFlowError('Codex could not finish ChatGPT sign-in. Start sign-in again.');
    ctx.verifying();
    const status = await codexLoginStatus(bin, this.run);
    if (status.status !== 'authenticated') throw new AuthFlowError('Codex did not report a signed-in account. Start sign-in again.');
    return status.label ? `Signed in to Codex with ${status.label}.` : 'Signed in to Codex.';
  }

  async logout(): Promise<string> {
    const bin = await this.resolveBin();
    if (!bin) throw new AuthFlowError('Codex is not installed.');
    const result = await this.run(bin, ['logout'], { timeoutMs: 30_000, env: cliEnv() });
    if (result.code !== 0) throw new AuthFlowError('Could not sign out of Codex.');
    return 'Signed out of Codex.';
  }
}
