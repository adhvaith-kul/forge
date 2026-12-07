import dns from 'node:dns/promises';
import net from 'node:net';
import type { ContextEngine } from '#context';
import { execBin } from '#git';
import { PREVIEW_PORT_TOKEN, type VerificationResult } from '#shared';

/**
 * Parse a command string into argv without ever invoking a shell. Whitespace separates tokens;
 * '…' and "…" group a literal argument. Shell operators/grouping are rejected outside quotes, and
 * `$`, backticks and backslashes (interpolation/escapes) are rejected everywhere. `allowPortToken` accepts the
 * exact text `{port}` (and no other braces) outside quotes.
 */
export function splitCommandSafe(command: string, opts: { allowPortToken?: boolean } = {}): string[] {
  if (/[$`\\\n\r]/.test(command)) {
    throw new Error(`Command "${command}" contains interpolation, escapes or newlines. Use plain executable + arguments.`);
  }
  const argv: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current) argv.push(current);
      current = '';
      started = false;
    } else if (opts.allowPortToken === true && command.startsWith(PREVIEW_PORT_TOKEN, i)) {
      current += PREVIEW_PORT_TOKEN;
      started = true;
      i += PREVIEW_PORT_TOKEN.length - 1;
    } else if (/[;&|<>(){}]/.test(ch)) {
      throw new Error(`Command "${command}" contains shell metacharacters. Use plain executable + arguments.`);
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote) throw new Error(`Command "${command}" has an unterminated ${quote} quote`);
  if (started || current) argv.push(current);
  if (argv.length === 0) throw new Error('Empty verification command');
  return argv;
}

export async function runVerificationSuite(input: {
  projectId: string;
  sessionId: string | null;
  cwd: string;
  commands: string[];
  context: ContextEngine;
  /** Aborting it kills the command that runs and runs no other; what it returns then is not a verdict. */
  signal?: AbortSignal;
}): Promise<VerificationResult[]> {
  const results: VerificationResult[] = [];
  for (const cmd of input.commands) {
    if (input.signal?.aborted) break;
    let argv: string[];
    try {
      argv = splitCommandSafe(cmd);
    } catch (err) {
      // A command that cannot be run safely fails its check, like one that fails: it is reported, not a crash.
      results.push({
        command: cmd,
        kind: 'shell',
        passed: false,
        exitCode: 1,
        summary: `Not run: ${(err as Error).message}`,
        durationMs: 0,
        ranAt: new Date().toISOString(),
      });
      continue;
    }
    const [bin, ...args] = argv;
    // Project check commands are untrusted: never hand them GH_TOKEN / GITHUB_TOKEN / SSH_AUTH_SOCK.
    const res = await execBin(bin!, args, { cwd: input.cwd, timeoutMs: 180_000, allowGitCredentials: false, signal: input.signal });
    if (input.signal?.aborted) break;
    const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
    const captured = input.context.vault.captureIfLarge({
      projectId: input.projectId,
      sessionId: input.sessionId,
      sourceTool: 'verify_command',
      label: cmd,
      rawContent: combined || '(no output)',
      inlineLimit: 1200,
    });
    results.push({
      command: cmd,
      kind: 'shell',
      passed: res.code === 0,
      exitCode: res.code,
      summary: res.code === 0 ? `Passed (${res.durationMs}ms)` : `Failed (exit ${res.code}): ${captured.inlineText.slice(0, 300)}`,
      vaultHandle: captured.handle ?? undefined,
      durationMs: res.durationMs,
      ranAt: new Date().toISOString(),
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Live-URL verification: bounded, loopback-only, full output vaulted
// ---------------------------------------------------------------------------
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const HTTP_MAX_BODY_BYTES = 64 * 1024;
const HTTP_MAX_ATTEMPTS = 10;
const HTTP_DEFAULT_TIMEOUT_MS = 10_000;
const BROWSER_TIMEOUT_MS = 30_000;

export interface BrowserCheckResult {
  passed: boolean;
  /** Full console/network log; vaulted, never inlined into agent context. */
  output: string;
  /** True when the browser tooling is not installed: recorded as a visible skip, not a failure. */
  skipped?: boolean;
}

/** Optional hook (e.g. {@link playwrightBrowserCheck}) run only after the HTTP check passes. */
export type BrowserCheck = (url: string) => Promise<BrowserCheckResult>;

/** Parse a verify URL and refuse anything that is not plain http(s) to a loopback host. */
export function parseLoopbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`verifyUrl "${raw}" is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`verifyUrl must be http(s), got ${url.protocol}`);
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new Error(`verifyUrl host "${url.hostname}" is not loopback (localhost, 127.0.0.1, ::1)`);
  if (url.username || url.password) throw new Error('verifyUrl must not embed credentials');
  return url;
}

/** True only for 127.0.0.0/8 and ::1 (and IPv4-mapped ::ffff:127.x). */
export function isLoopbackAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const v4 = mapped?.[1] ?? address;
  if (net.isIPv4(v4)) return v4.split('.')[0] === '127';
  return net.isIPv6(address) && (address === '::1' || address === '0:0:0:0:0:0:0:1');
}

/**
 * `localhost` is a name, not an address: prove EVERY address it resolves to is loopback before any
 * request is made (a poisoned /etc/hosts or resolver must not point the verifier off-box).
 */
export async function assertResolvesToLoopback(
  hostname: string,
  lookup: (host: string) => Promise<Array<{ address: string }>> = (host) => dns.lookup(host, { all: true, verbatim: true }),
): Promise<void> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(bare)) {
    if (!isLoopbackAddress(bare)) throw new Error(`verifyUrl address ${bare} is not loopback`);
    return;
  }
  const addrs = await lookup(bare);
  if (addrs.length === 0) throw new Error(`verifyUrl host "${bare}" did not resolve`);
  const offBox = addrs.filter((a) => !isLoopbackAddress(a.address));
  if (offBox.length > 0) {
    throw new Error(`verifyUrl host "${bare}" resolves to non-loopback address(es): ${offBox.map((a) => a.address).join(', ')}`);
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}

async function probeOnce(url: URL, timeoutMs: number, abort?: AbortSignal): Promise<{ status: number; log: string }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  // redirect: 'manual' so a loopback server can never bounce us to an external host.
  const res = await fetch(url, { redirect: 'manual', signal: abort ? AbortSignal.any([timeout, abort]) : timeout });
  const headers = [...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
  const body = await readCapped(res, HTTP_MAX_BODY_BYTES);
  return { status: res.status, log: `HTTP ${res.status} ${res.statusText}\n${headers}\n\n${body}` };
}

/** Waits `ms`, or less when `signal` aborts. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export interface VerifyHttpInput {
  projectId: string;
  sessionId: string | null;
  url: string;
  context: ContextEngine;
  browserCheck?: BrowserCheck;
  /** Injectable resolver for tests; defaults to the OS resolver. */
  lookup?: (host: string) => Promise<Array<{ address: string }>>;
  attempts?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  /** Aborting it ends the probe and its retries, and skips the browser check; what it returns then is not a verdict. */
  signal?: AbortSignal;
}

/**
 * Probe a live loopback URL (bounded retries, body cap, no redirects), then optionally run a
 * browser check. Raw responses and logs go into the ContextVault; only a short summary is returned.
 */
export async function verifyHttpEndpoint(input: VerifyHttpInput): Promise<VerificationResult[]> {
  const started = Date.now();
  const vault = (label: string, tool: string, raw: string) =>
    input.context.vault.captureIfLarge({
      projectId: input.projectId,
      sessionId: input.sessionId,
      sourceTool: tool,
      label,
      rawContent: raw || '(no output)',
      inlineLimit: 1200,
    });
  const failed = (summary: string, kind: VerificationResult['kind'], handle?: string): VerificationResult => ({
    command: `GET ${input.url}`,
    kind,
    passed: false,
    exitCode: 1,
    summary,
    vaultHandle: handle,
    durationMs: Date.now() - started,
    ranAt: new Date().toISOString(),
  });

  let url: URL;
  try {
    url = parseLoopbackUrl(input.url);
    await assertResolvesToLoopback(url.hostname, input.lookup);
  } catch (err) {
    return [failed((err as Error).message, 'http')];
  }

  const attempts = Math.min(Math.max(input.attempts ?? 3, 1), HTTP_MAX_ATTEMPTS);
  let last: { status: number; log: string } | { error: string } = { error: 'no attempt made' };
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await delay(input.retryDelayMs ?? 500, input.signal);
    if (input.signal?.aborted) break;
    try {
      last = await probeOnce(url, input.timeoutMs ?? HTTP_DEFAULT_TIMEOUT_MS, input.signal);
      if (last.status >= 200 && last.status < 300) break;
    } catch (err) {
      last = { error: (err as Error).message };
    }
  }

  const raw = 'error' in last ? `Request failed: ${last.error}` : last.log;
  const captured = vault(`GET ${input.url}`, 'verify_url', raw);
  const httpOk = !('error' in last) && last.status >= 200 && last.status < 300;
  const results: VerificationResult[] = [
    {
      command: `GET ${input.url}`,
      kind: 'http',
      passed: httpOk,
      exitCode: httpOk ? 0 : 1,
      summary: httpOk
        ? `Passed: HTTP ${(last as { status: number }).status} (${Date.now() - started}ms)`
        : `Failed: ${'error' in last ? last.error : `HTTP ${last.status}`}`,
      vaultHandle: captured.handle ?? undefined,
      durationMs: Date.now() - started,
      ranAt: new Date().toISOString(),
    },
  ];
  if (!httpOk || !input.browserCheck || input.signal?.aborted) return results;

  const browserStart = Date.now();
  let browser: BrowserCheckResult;
  try {
    browser = await input.browserCheck(url.href);
  } catch (err) {
    browser = { passed: false, output: `Browser check crashed: ${(err as Error).message}` };
  }
  const browserCaptured = vault(`browser check ${input.url}`, 'verify_browser', browser.output);
  results.push({
    command: `browser ${input.url}`,
    kind: 'playwright',
    passed: browser.passed,
    ...(browser.skipped ? { skipped: true } : {}),
    exitCode: browser.passed ? 0 : 1,
    summary: browser.skipped
      ? `Skipped: ${browserCaptured.inlineText.slice(0, 200)}`
      : browser.passed
        ? `Passed (${Date.now() - browserStart}ms)`
        : `Failed: ${browserCaptured.inlineText.slice(0, 300)}`,
    vaultHandle: browserCaptured.handle ?? undefined,
    durationMs: Date.now() - browserStart,
    ranAt: new Date().toISOString(),
  });
  return results;
}

type PlaywrightRouteHandler = (route: { request(): { url(): string }; abort(): Promise<void>; continue(): Promise<void> }) => Promise<void>;
interface PlaywrightPage {
  on(event: string, cb: (arg: { text?: () => string; type?: () => string; message?: string; url?: () => string }) => void): void;
  goto(url: string, opts: { timeout: number; waitUntil: string }): Promise<{ status(): number } | null>;
}
interface PlaywrightContext {
  /** Context-level routing also covers popups, workers and every page the check opens. */
  route(pattern: string, handler: PlaywrightRouteHandler): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
}
interface PlaywrightModule {
  chromium: {
    launch(opts: { headless: boolean }): Promise<{ newContext(opts?: { serviceWorkers?: 'block' | 'allow' }): Promise<PlaywrightContext>; close(): Promise<void> }>;
  };
}

/**
 * Optional Playwright check: loads the loopback URL headless, blocks every non-loopback request,
 * and fails on a bad status, console errors, or uncaught page errors. Playwright is not a
 * dependency; when it is not installed the check reports a visible skip.
 */
export const playwrightBrowserCheck: BrowserCheck = async (target) => {
  const specifier = 'playwright';
  let pw: PlaywrightModule;
  try {
    pw = (await import(specifier)) as PlaywrightModule;
  } catch {
    return { passed: true, skipped: true, output: 'playwright is not installed (npm i -D playwright && npx playwright install chromium)' };
  }
  const log: string[] = [];
  const browser = await pw.chromium.launch({ headless: true });
  try {
    // Service workers bypass routing, so they are blocked outright.
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', async (route) => {
      let host = '';
      try {
        host = new URL(route.request().url()).hostname;
      } catch {
        // unparsable URL → treated as non-loopback
      }
      if (LOOPBACK_HOSTS.has(host)) await route.continue();
      else {
        log.push(`blocked non-loopback request: ${route.request().url()}`);
        await route.abort();
      }
    });
    const page = await context.newPage();
    page.on('console', (m) => m.type?.() === 'error' && log.push(`console.error: ${m.text?.()}`));
    page.on('pageerror', (e) => log.push(`pageerror: ${e.message}`));
    const res = await page.goto(target, { timeout: BROWSER_TIMEOUT_MS, waitUntil: 'load' });
    const status = res?.status() ?? 0;
    if (status < 200 || status >= 400) log.unshift(`unexpected status ${status}`);
    return { passed: log.length === 0, output: log.length ? log.join('\n') : `OK: status ${status}, no console errors` };
  } finally {
    await browser.close();
  }
};
