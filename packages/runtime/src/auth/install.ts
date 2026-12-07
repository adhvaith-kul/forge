import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { InvariantError, type ProviderInstallState, type ProviderInstallTarget, type ProviderKind } from '#shared';
import { adapterInstallCommand, installAdapter, managedAdapter, type NpmRunner } from '../adapter-install.ts';
import { cliEnv, killTree, stripAnsi } from './flow.ts';

/**
 * The vendors' own install commands for their CLIs, exactly as each vendor documents them. None needs sudo or Node.
 * Settings shows the command and runs it only after the user confirms that exact command.
 */
export const VENDOR_CLI_INSTALL: Readonly<Partial<Record<ProviderKind, { binary: string; posix: string; windows: string | null }>>> = {
  'claude-acp': {
    binary: 'claude',
    posix: 'curl -fsSL https://claude.ai/install.sh | bash',
    windows: 'irm https://claude.ai/install.ps1 | iex',
  },
  'codex-acp': {
    binary: 'codex',
    // CODEX_NON_INTERACTIVE skips the script's "Start Codex now?" prompt.
    posix: 'curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh',
    windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  'antigravity-acp': {
    binary: 'agy',
    posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    windows: 'irm https://antigravity.google/cli/install.ps1 | iex',
  },
  'opencode-acp': {
    binary: 'opencode',
    posix: 'curl -fsSL https://opencode.ai/install | bash',
    windows: null,
  },
};

/** The official install command for `provider` on this platform, or null when there is none to run from Settings. */
export function vendorInstallCommand(provider: ProviderKind, platform: NodeJS.Platform = process.platform): string | null {
  const entry = VENDOR_CLI_INSTALL[provider];
  if (!entry) return null;
  return platform === 'win32' ? entry.windows : entry.posix;
}

/**
 * Where the vendor scripts put their CLIs. None of them changes the PATH of a running process, so CLI lookup also
 * searches these folders (after PATH).
 */
export function vendorInstallDirs(platform: NodeJS.Platform = process.platform, home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform !== 'win32') return [path.join(env.HOME?.trim() || home, '.local', 'bin'), path.join(env.HOME?.trim() || home, '.opencode', 'bin')];
  const profile = env.USERPROFILE?.trim() || home;
  const local = env.LOCALAPPDATA?.trim() || path.join(profile, 'AppData', 'Local');
  return [path.join(profile, '.local', 'bin'), path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'), path.join(local, 'agy', 'bin')];
}

/** Runs one shell command line; replaceable in tests. Resolves with the exit code (null: did not start or killed). */
export type ShellRunner = (command: string, opts: { signal: AbortSignal; onOutput: (text: string) => void }) => Promise<number | null>;

/** How long a stopped install gets after SIGTERM before its process group is killed. */
export const INSTALL_KILL_GRACE_MS = 2_000;

/**
 * Runs `command` in the platform shell (POSIX `sh`, Windows PowerShell) in its own process group, without provider API
 * keys. An abort (before or during the run) stops the whole group: SIGTERM, then SIGKILL after a short grace.
 */
export const runShell: ShellRunner = (command, opts) =>
  new Promise((resolve) => {
    if (opts.signal.aborted) return resolve(null);
    const win = process.platform === 'win32';
    let child: ChildProcess;
    try {
      child = win
        ? spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], { stdio: ['ignore', 'pipe', 'pipe'], env: cliEnv(), windowsHide: true })
        : spawn('/bin/sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'], env: cliEnv(), detached: true });
    } catch {
      return resolve(null);
    }
    const onAbort = () => killTree(child, INSTALL_KILL_GRACE_MS);
    const done = (code: number | null) => {
      opts.signal.removeEventListener('abort', onAbort);
      resolve(code);
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => opts.onOutput(c));
    child.stderr?.on('data', (c: string) => opts.onOutput(c));
    child.once('error', () => done(null));
    child.once('close', (code) => done(code));
  });

/** The reason an install's signal carries when it ran past its time limit (a failure, not a cancel). */
export class InstallTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`The install took longer than ${Math.max(1, Math.round(timeoutMs / 60_000))} minutes and was stopped.`);
    this.name = 'InstallTimeoutError';
  }
}

const OUTPUT_TAIL = 4_000;
/** Installs may take a while (downloads); past this they are stopped. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

function idle(provider: ProviderKind): ProviderInstallState {
  return { provider, target: null, phase: 'idle', command: null, message: null, outputTail: '', updatedAt: new Date().toISOString() };
}

/**
 * Installs run only on an explicit, confirmed user action: the vendor CLI by its official command, or the pinned ACP
 * adapter into the tools folder. One install per provider at a time; on exit the provider is checked again.
 */
export class ProviderInstalls {
  private readonly toolsDir: string | null;
  private readonly states = new Map<ProviderKind, ProviderInstallState>();
  private readonly running = new Map<ProviderKind, AbortController>();
  private readonly onState: (state: ProviderInstallState) => void;
  private readonly onChanged: (provider: ProviderKind) => void;
  private readonly shell: ShellRunner;
  private readonly npm: NpmRunner | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly blockedBy: (provider: ProviderKind) => string | null;

  constructor(opts: {
    toolsDir: string | null;
    onState?: (state: ProviderInstallState) => void;
    onChanged?: (provider: ProviderKind) => void;
    shell?: ShellRunner;
    npm?: NpmRunner;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    /** Why an install cannot start now for another reason (e.g. a sign-in is running), or null. */
    blockedBy?: (provider: ProviderKind) => string | null;
  }) {
    this.toolsDir = opts.toolsDir;
    this.blockedBy = opts.blockedBy ?? (() => null);
    this.onState = opts.onState ?? (() => {});
    this.onChanged = opts.onChanged ?? (() => {});
    this.shell = opts.shell ?? runShell;
    this.npm = opts.npm;
    this.platform = opts.platform ?? process.platform;
    this.timeoutMs = opts.timeoutMs ?? INSTALL_TIMEOUT_MS;
  }

  get(provider: ProviderKind): ProviderInstallState {
    return this.states.get(provider) ?? idle(provider);
  }

  /** An install is running for `provider`. */
  isRunning(provider: ProviderKind): boolean {
    return this.running.has(provider);
  }

  /** The exact command an install of `target` would run, or null when Settings cannot run one. */
  commandFor(provider: ProviderKind, target: ProviderInstallTarget): string | null {
    if (target === 'cli') return vendorInstallCommand(provider, this.platform);
    const adapter = managedAdapter(provider);
    return adapter && this.toolsDir ? adapterInstallCommand(this.toolsDir, adapter, this.platform) : null;
  }

  private set(provider: ProviderKind, patch: Partial<ProviderInstallState>): ProviderInstallState {
    const next: ProviderInstallState = { ...this.get(provider), ...patch, provider, updatedAt: new Date().toISOString() };
    this.states.set(provider, next);
    this.onState(next);
    return next;
  }

  /** Starts an install the user confirmed. `confirmCommand` must be exactly `true`: nothing is installed without it. */
  start(provider: ProviderKind, opts: { target: ProviderInstallTarget; confirmCommand: unknown }): ProviderInstallState {
    if (opts.confirmCommand !== true) {
      throw new InvariantError('INSTALL_NOT_CONFIRMED', 'Confirm the install command before it runs.');
    }
    const command = this.commandFor(provider, opts.target);
    if (!command) throw new InvariantError('INSTALL_UNSUPPORTED', 'There is nothing to install for this provider here.');
    if (this.running.has(provider)) throw new InvariantError('INSTALL_BUSY', 'An install is already running for this provider.');
    const blocked = this.blockedBy(provider);
    if (blocked) throw new InvariantError('INSTALL_BUSY', blocked);
    const abort = new AbortController();
    this.running.set(provider, abort);
    let tail = '';
    let flushed = 0;
    const onOutput = (text: string) => {
      tail = (tail + stripAnsi(text)).slice(-OUTPUT_TAIL);
      // At most a few updates a second reach the clients.
      if (Date.now() - flushed > 250) {
        flushed = Date.now();
        this.set(provider, { outputTail: tail });
      }
    };
    const timer = setTimeout(() => abort.abort(new InstallTimeoutError(this.timeoutMs)), this.timeoutMs);
    timer.unref?.();
    const state = this.set(provider, { target: opts.target, phase: 'running', command, message: 'Installing…', outputTail: '' });

    void (async () => {
      try {
        if (opts.target === 'cli') {
          const code = await this.shell(command, { signal: abort.signal, onOutput });
          if (abort.signal.aborted) throw new Error('cancelled');
          if (code !== 0) throw new Error(`The install command failed (exit ${code ?? 'signal'}).`);
        } else {
          const adapter = managedAdapter(provider)!;
          await installAdapter(this.toolsDir!, adapter, { npm: this.npm, signal: abort.signal, onOutput });
        }
        this.set(provider, { phase: 'succeeded', message: 'Installed.', outputTail: tail });
      } catch (err) {
        if (abort.signal.aborted && abort.signal.reason instanceof InstallTimeoutError) {
          this.set(provider, { phase: 'failed', message: abort.signal.reason.message, outputTail: tail });
        } else if (abort.signal.aborted) {
          this.set(provider, { phase: 'cancelled', message: 'Install was stopped.', outputTail: tail });
        } else {
          this.set(provider, { phase: 'failed', message: err instanceof Error ? err.message : 'Install failed.', outputTail: tail });
        }
      } finally {
        clearTimeout(timer);
        this.running.delete(provider);
        this.onChanged(provider);
      }
    })();
    return state;
  }

  cancel(provider: ProviderKind): ProviderInstallState {
    this.running.get(provider)?.abort();
    return this.get(provider);
  }

  dispose(): void {
    for (const [, abort] of this.running) abort.abort();
  }
}
