import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuthFlowError,
  aborted,
  captureBrowser,
  cliEnv,
  httpsTokens,
  killOnAbort,
  spawnInteractive,
  vendorSignInUrl,
  type AuthFlowContext,
  type InteractiveProcess,
  type InteractiveSpawner,
  type ProviderAuthDriver,
} from './flow.ts';

const MAX_RESPONSE = 4_096;

/**
 * What `agy acp --login` may read after its link: the code the Antigravity page shows, or that page's full URL (an
 * `https:` Antigravity page carrying a `code`). Anything else, including any whitespace inside, is refused.
 */
export function antigravityLoginResponse(text: string): string {
  const value = text.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length <= MAX_RESPONSE && value.startsWith('https://')) {
    const url = vendorSignInUrl('antigravity-acp', value);
    const params = url ? new URL(url).searchParams : null;
    if (url && params!.getAll('code').length === 1 && params!.get('code')?.trim()) return url;
  }
  throw new AuthFlowError('Paste the code from the Antigravity page, or that page’s full URL.');
}

/**
 * Sign-in through the unmodified `agy acp --login`: it prints (or tries to open) a Google sign-in link, then reads the
 * code the Antigravity page shows from stdin. The link must be `https://accounts.google.com/…` (or antigravity.google);
 * the pasted code goes only to the CLI's stdin. The CLI has no passive status command, so success is its exit code.
 */
export class AntigravityAuthDriver implements ProviderAuthDriver {
  readonly provider = 'antigravity-acp' as const;
  private readonly resolveBin: () => Promise<string | null>;
  private readonly spawnCli: InteractiveSpawner;
  private readonly pollMs: number;

  constructor(opts: { resolveBin: () => Promise<string | null>; spawn?: InteractiveSpawner; pollMs?: number }) {
    this.resolveBin = opts.resolveBin;
    this.spawnCli = opts.spawn ?? spawnInteractive;
    this.pollMs = opts.pollMs ?? 200;
  }

  async signIn(ctx: AuthFlowContext): Promise<string> {
    const bin = await this.resolveBin();
    if (!bin) throw new AuthFlowError('Antigravity (agy) is not installed. Install it, then sign in.');
    // A cancel that came while the CLI was looked up never starts it.
    if (ctx.signal.aborted) throw ctx.signal.reason;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-agy-login-'));
    try {
      const env = cliEnv();
      const browser = captureBrowser('antigravity-acp', dir, env);
      const proc = this.spawnCli(bin, ['acp', '--login'], { env, cwd: dir });
      try {
        killOnAbort(proc, ctx.signal);
        return await this.drive(ctx, proc, browser);
      } finally {
        proc.kill(); // a no-op once it has exited
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async drive(ctx: AuthFlowContext, proc: InteractiveProcess, browser: { read(): string | null }): Promise<string> {
    let url: string | null = null;
    const show = (found: string) => {
      if (url) return;
      url = found;
      ctx.waiting(
        { kind: 'browser', url: found, acceptsCode: true },
        (text) => proc.write(`${antigravityLoginResponse(text)}\n`),
        'Open the Google sign-in link, then paste the code from the Antigravity page here.',
      );
    };
    proc.onLine((line) => {
      for (const token of httpsTokens(line)) {
        const found = vendorSignInUrl('antigravity-acp', token);
        if (found && new URL(found).hostname === 'accounts.google.com') return show(found);
      }
    });
    const poll = setInterval(() => {
      const found = browser.read();
      if (found) show(found);
    }, this.pollMs);
    poll.unref?.();
    let code: number | null;
    try {
      code = await Promise.race([proc.exited, aborted(ctx.signal)]);
    } finally {
      clearInterval(poll);
    }
    if (!url && code !== 0) throw new AuthFlowError('Antigravity stopped before it showed a Google sign-in link.');
    if (code !== 0) throw new AuthFlowError('Antigravity could not finish Google sign-in. Start sign-in again.');
    ctx.verifying();
    return 'Signed in to Antigravity.';
  }
}
