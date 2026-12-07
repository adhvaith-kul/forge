import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { InvariantError, type ProviderAuthInteraction, type ProviderAuthPhase, type ProviderAuthState, type ProviderKind } from '#shared';

// ---------------------------------------------------------------------------
// Vendor sign-in hosts (ToS rule: only the vendor's own https pages are ever shown)
// ---------------------------------------------------------------------------

/** The hosts each vendor's CLI may send a user to for sign-in. A link anywhere else is never shown. */
export const VENDOR_SIGN_IN_HOSTS: Readonly<Partial<Record<ProviderKind, readonly string[]>>> = {
  'claude-acp': ['claude.ai', 'claude.com', 'anthropic.com'],
  'codex-acp': ['auth.openai.com', 'chatgpt.com'],
  'antigravity-acp': ['accounts.google.com', 'antigravity.google'],
};

const MAX_URL_LENGTH = 16_384;

/** `text` when it is an `https:` link on one of `provider`'s sign-in hosts (or a subdomain), with no user info; else null. */
export function vendorSignInUrl(provider: ProviderKind, text: string): string | null {
  const hosts = VENDOR_SIGN_IN_HOSTS[provider];
  const value = text.trim();
  if (!hosts || value.length === 0 || value.length > MAX_URL_LENGTH || /\s/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  return hosts.some((h) => host === h || host.endsWith(`.${h}`)) ? value : null;
}

/** Every `https://…` token in `text` (ANSI removed), in order. Callers validate each with {@link vendorSignInUrl}. */
export function httpsTokens(text: string): string[] {
  return stripAnsi(text).match(/https:\/\/[^\s"'<>`]+/g) ?? [];
}

// ---------------------------------------------------------------------------
// Terminal output
// ---------------------------------------------------------------------------

/** Removes CSI / OSC escape sequences and other C0 controls except newline and tab. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/\r(?!\n)/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

/**
 * Provider API keys never passed to vendor CLIs, the same list the ACP runtime scrubs (`SCRUBBED_API_KEY_ENV`; a test
 * keeps the two equal). Kept here so this module does not import the runtime, which imports the drivers.
 */
export const CLI_SCRUBBED_ENV = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY'] as const;

/** The environment vendor CLIs run with: this process's, without provider API keys (subscription CLIs never bill them). */
export function cliEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of CLI_SCRUBBED_ENV) delete env[key];
  return env;
}

// ---------------------------------------------------------------------------
// Bounded commands
// ---------------------------------------------------------------------------

export interface CommandResult {
  /** Exit code; null when the command could not start, timed out, or was killed by a signal. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The command could not be started (e.g. not found). */
  spawnError: boolean;
}

/** Runs a short command to the end. Output is capped; the command's process group is killed at the timeout. */
export type CommandRunner = (bin: string, args: readonly string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string }) => Promise<CommandResult>;

const MAX_CAPTURE = 64 * 1024;

export const runCommand: CommandRunner = (bin, args, opts = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result: Omit<CommandResult, 'stdout' | 'stderr' | 'timedOut'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout, stderr, timedOut });
    };
    let child: ChildProcess;
    try {
      child = spawn(bin, [...args], {
        env: opts.env ?? cliEnv(),
        cwd: opts.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: true });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      finish({ code: null, spawnError: false });
    }, opts.timeoutMs ?? 8_000);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE) stderr += String(chunk);
    });
    child.once('error', () => finish({ code: null, spawnError: true }));
    child.once('close', (code) => finish({ code, spawnError: false }));
  });

/** Ends a child and everything it started: SIGTERM to its process group, SIGKILL after `graceMs` if it is still there. */
export function killTree(child: ChildProcess, graceMs = 3_000): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const pid = child.pid;
  const signal = (sig: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32') process.kill(-pid, sig);
      else child.kill(sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // already gone
      }
    }
  };
  signal('SIGTERM');
  const hard = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signal('SIGKILL');
  }, graceMs);
  hard.unref?.();
}

// ---------------------------------------------------------------------------
// Long-running interactive CLI (sign-in)
// ---------------------------------------------------------------------------

/** A started vendor CLI the flow talks to. Output arrives line by line with control sequences removed. */
export interface InteractiveProcess {
  onLine(listener: (line: string) => void): void;
  /** Resolves with the exit code (null when killed by a signal or it never started). */
  readonly exited: Promise<number | null>;
  write(text: string): void;
  kill(): void;
}

export type InteractiveSpawner = (bin: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv; cwd?: string }) => InteractiveProcess;

export const spawnInteractive: InteractiveSpawner = (bin, args, opts) => {
  const listeners: Array<(line: string) => void> = [];
  const child = spawn(bin, [...args], {
    env: opts.env,
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', (code) => resolve(code));
  });
  const splitter = () => {
    let pending = '';
    return (chunk: Buffer | string) => {
      const lines = stripAnsi(pending + String(chunk)).split('\n');
      pending = lines.pop() ?? '';
      if (pending.length > MAX_URL_LENGTH) pending = '';
      for (const line of lines) for (const l of listeners) l(line);
    };
  };
  child.stdout?.on('data', splitter());
  child.stderr?.on('data', splitter());
  child.stdin?.on('error', () => {}); // the CLI may exit before it reads
  return {
    onLine: (listener) => listeners.push(listener),
    exited,
    write: (text) => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.write(text);
    },
    kill: () => killTree(child),
  };
};

// ---------------------------------------------------------------------------
// Sign-in flow state machine
// ---------------------------------------------------------------------------

/** A sign-in step that failed; its message is shown to the user as is (it must hold no code or credential). */
export class AuthFlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthFlowError';
  }
}

/** What a sign-in driver uses to report progress. */
export interface AuthFlowContext {
  /** Aborted when the user cancels, the flow times out, or the server stops. */
  readonly signal: AbortSignal;
  /** Shows the user what to do next; `onRespond` receives what they paste back (a one-time code: never log it). */
  waiting(interaction: ProviderAuthInteraction, onRespond?: (text: string) => void, message?: string): void;
  /** The CLI is finishing; the flow confirms the sign-in next. */
  verifying(message?: string): void;
}

/** A vendor CLI's sign-in and sign-out. Implementations drive the unmodified CLI and never touch its credentials. */
export interface ProviderAuthDriver {
  readonly provider: ProviderKind;
  /** Runs the CLI's sign-in to the end; resolves with a success line, rejects with {@link AuthFlowError}. */
  signIn(ctx: AuthFlowContext, opts: { method?: string }): Promise<string>;
  /** The CLI's own sign-out; absent when it has none. */
  logout?(): Promise<string>;
}

/** How long a sign-in may wait for the user before it is stopped. */
export const AUTH_FLOW_TIMEOUT_MS = 10 * 60_000;

const ACTIVE: ReadonlySet<ProviderAuthPhase> = new Set(['starting', 'waiting', 'verifying']);

interface Flow {
  id: string;
  abort: AbortController;
  onRespond: ((text: string) => void) | undefined;
  responded: boolean;
}

function idle(provider: ProviderKind): ProviderAuthState {
  return { provider, flowId: null, phase: 'idle', interaction: null, message: null, updatedAt: new Date().toISOString() };
}

/**
 * One sign-in flow at a time per provider: `start` → `waiting` (a vendor link, a device code) → `verifying` →
 * `succeeded` | `failed` | `cancelled`. Each change is reported through `onState`; a flow that may have changed the
 * CLI's sign-in reports `onChanged` so the provider's status is checked again.
 */
export class ProviderAuthFlows {
  private readonly drivers: ReadonlyMap<ProviderKind, ProviderAuthDriver>;
  private readonly states = new Map<ProviderKind, ProviderAuthState>();
  private readonly flows = new Map<ProviderKind, Flow>();
  private readonly onState: (state: ProviderAuthState) => void;
  private readonly onChanged: (provider: ProviderKind) => void;
  private readonly timeoutMs: number;

  constructor(opts: {
    drivers: readonly ProviderAuthDriver[];
    onState?: (state: ProviderAuthState) => void;
    onChanged?: (provider: ProviderKind) => void;
    timeoutMs?: number;
  }) {
    this.drivers = new Map(opts.drivers.map((d) => [d.provider, d]));
    this.onState = opts.onState ?? (() => {});
    this.onChanged = opts.onChanged ?? (() => {});
    this.timeoutMs = opts.timeoutMs ?? AUTH_FLOW_TIMEOUT_MS;
  }

  supports(provider: ProviderKind): boolean {
    return this.drivers.has(provider);
  }

  canLogout(provider: ProviderKind): boolean {
    return typeof this.drivers.get(provider)?.logout === 'function';
  }

  get(provider: ProviderKind): ProviderAuthState {
    return this.states.get(provider) ?? idle(provider);
  }

  private driver(provider: ProviderKind): ProviderAuthDriver {
    const driver = this.drivers.get(provider);
    if (!driver) throw new InvariantError('PROVIDER_AUTH_UNSUPPORTED', `Sign-in is not available for ${provider} here`);
    return driver;
  }

  private set(provider: ProviderKind, patch: Partial<ProviderAuthState>): ProviderAuthState {
    const next: ProviderAuthState = { ...this.get(provider), ...patch, provider, updatedAt: new Date().toISOString() };
    this.states.set(provider, next);
    this.onState(next);
    return next;
  }

  /** Starts a sign-in. Refused while one is running for the provider. */
  start(provider: ProviderKind, opts: { method?: string } = {}): ProviderAuthState {
    const driver = this.driver(provider);
    if (ACTIVE.has(this.get(provider).phase)) {
      throw new InvariantError('PROVIDER_AUTH_BUSY', 'A sign-in is already running for this provider. Cancel it first.');
    }
    const flow: Flow = { id: crypto.randomUUID(), abort: new AbortController(), onRespond: undefined, responded: false };
    this.flows.set(provider, flow);
    const current = () => this.flows.get(provider) === flow && !flow.abort.signal.aborted;
    const started = this.set(provider, { flowId: flow.id, phase: 'starting', interaction: null, message: 'Starting the sign-in…' });

    const timer = setTimeout(() => flow.abort.abort(new AuthFlowError('Sign-in took too long and was stopped. Start it again.')), this.timeoutMs);
    timer.unref?.();
    const ctx: AuthFlowContext = {
      signal: flow.abort.signal,
      waiting: (interaction, onRespond, message) => {
        if (!current()) return;
        flow.onRespond = onRespond;
        this.set(provider, { phase: 'waiting', interaction, message: message ?? null });
      },
      verifying: (message) => {
        if (!current()) return;
        flow.onRespond = undefined;
        this.set(provider, { phase: 'verifying', interaction: null, message: message ?? 'Confirming the sign-in…' });
      },
    };

    void (async () => {
      try {
        const message = await driver.signIn(ctx, opts);
        if (this.flows.get(provider) !== flow) return;
        if (flow.abort.signal.aborted) throw flow.abort.signal.reason;
        this.set(provider, { phase: 'succeeded', interaction: null, message });
      } catch (err) {
        if (this.flows.get(provider) !== flow) return;
        const reason = flow.abort.signal.aborted ? flow.abort.signal.reason : err;
        if (reason instanceof CancelledError) this.set(provider, { phase: 'cancelled', interaction: null, message: 'Sign-in was cancelled.' });
        else
          this.set(provider, {
            phase: 'failed',
            interaction: null,
            message: reason instanceof AuthFlowError ? reason.message : 'Sign-in could not finish. Start it again.',
          });
      } finally {
        clearTimeout(timer);
        if (this.flows.get(provider) === flow) {
          this.flows.delete(provider);
          // The CLI may have saved (or removed) an account even when the flow failed.
          this.onChanged(provider);
        }
      }
    })();
    return started;
  }

  /** Passes what the user pasted (a one-time code) to the running flow. The text is never kept or logged. */
  respond(provider: ProviderKind, flowId: string, text: string): ProviderAuthState {
    this.driver(provider);
    const flow = this.flows.get(provider);
    if (!flow || flow.id !== flowId) throw new InvariantError('PROVIDER_AUTH_STALE', 'That sign-in has ended. Start sign-in again.');
    if (this.get(provider).phase !== 'waiting' || !flow.onRespond) {
      throw new InvariantError('PROVIDER_AUTH_NO_CODE', 'This sign-in does not take a code right now.');
    }
    if (flow.responded) throw new InvariantError('PROVIDER_AUTH_NO_CODE', 'A code was already sent. Start sign-in again to retry.');
    const respond = flow.onRespond;
    flow.responded = true;
    try {
      respond(text);
    } catch (err) {
      flow.responded = false;
      if (err instanceof AuthFlowError) throw new InvariantError('PROVIDER_AUTH_CODE', err.message);
      throw err;
    }
    flow.onRespond = undefined;
    return this.set(provider, { phase: 'verifying', interaction: null, message: 'Code sent. Confirming the sign-in…' });
  }

  /** Stops the running flow (the CLI is killed). `flowId`, when given, must name it. */
  cancel(provider: ProviderKind, flowId?: string): ProviderAuthState {
    this.driver(provider);
    const flow = this.flows.get(provider);
    if (!flow) return this.get(provider);
    if (flowId !== undefined && flow.id !== flowId) throw new InvariantError('PROVIDER_AUTH_STALE', 'That sign-in has already ended.');
    flow.abort.abort(new CancelledError());
    this.flows.delete(provider);
    const state = this.set(provider, { phase: 'cancelled', interaction: null, message: 'Sign-in was cancelled.' });
    this.onChanged(provider);
    return state;
  }

  /** Runs the CLI's own sign-out. */
  async logout(provider: ProviderKind): Promise<ProviderAuthState> {
    const driver = this.driver(provider);
    if (!driver.logout) throw new InvariantError('PROVIDER_LOGOUT_UNSUPPORTED', 'This CLI has no sign-out command.');
    if (ACTIVE.has(this.get(provider).phase)) throw new InvariantError('PROVIDER_AUTH_BUSY', 'Cancel the running sign-in first.');
    try {
      const message = await driver.logout();
      return this.set(provider, { flowId: null, phase: 'idle', interaction: null, message });
    } catch (err) {
      throw new InvariantError('PROVIDER_LOGOUT_FAILED', err instanceof AuthFlowError ? err.message : 'Sign-out failed.');
    } finally {
      this.onChanged(provider);
    }
  }

  /** Stops every running flow (server shutdown). */
  dispose(): void {
    for (const [, flow] of this.flows) flow.abort.abort(new CancelledError());
    this.flows.clear();
  }
}

/** The reason a flow's signal carries when the user cancelled it. */
export class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
  }
}

/** Resolves when `signal` aborts; rejects with its reason. Used to race a CLI against cancel. */
export function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** A one-time code a user pasted: one token, bounded. Anything else is refused (and never echoed back). */
export function oneTimeCode(text: string, pattern: RegExp = /^[\w./~#+=:-]{1,4096}$/): string {
  const code = text.trim();
  if (!pattern.test(code)) throw new AuthFlowError('Paste only the code the sign-in page shows, then try again.');
  return code;
}

function quoteSh(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Points `env.BROWSER` at a tiny helper in `dir` that writes the link a CLI wanted to open into a file instead of
 * opening a browser on the server; `read()` returns that link once it is there and is one of `provider`'s sign-in
 * links. Windows has no portable helper: `BROWSER=true` there (the CLI prints its link instead).
 */
export function captureBrowser(provider: ProviderKind, dir: string, env: NodeJS.ProcessEnv): { read(): string | null } {
  const captured = path.join(dir, 'url');
  if (process.platform === 'win32') {
    env.BROWSER = 'true';
    return { read: () => null };
  }
  const helper = path.join(dir, 'browser');
  const partial = path.join(dir, 'url.partial');
  fs.writeFileSync(helper, `#!/bin/sh\nprintf '%s\\n' "$1" > ${quoteSh(partial)} && mv ${quoteSh(partial)} ${quoteSh(captured)}\n`, { mode: 0o700 });
  env.BROWSER = helper;
  return {
    read: () => {
      try {
        return vendorSignInUrl(provider, fs.readFileSync(captured, 'utf8'));
      } catch {
        return null;
      }
    },
  };
}
