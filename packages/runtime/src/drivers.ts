import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ModelFamily, ProviderAuthStatus, ProviderKind, ProviderReadiness, ProviderSetupInfo, ProviderStatus, RuntimeTier } from '#shared';
import {
  MANAGED_ADAPTERS,
  adapterEntryPath,
  adapterInstallCommand,
  managedAdapter,
  pinnedSpec,
  readAdapterReceipt,
  type ManagedAdapter,
} from './adapter-install.ts';
import { claudeAuthStatus, type CliAuth } from './auth/claude.ts';
import { codexLoginStatus } from './auth/codex.ts';
import { cliEnv, runCommand, stripAnsi, type CommandRunner } from './auth/flow.ts';
import { vendorInstallCommand, vendorInstallDirs } from './auth/install.ts';

export interface ResolvedCommand {
  bin: string;
  args: string[];
  reason?: string;
  /** Where the agent command came from: a binary on PATH, the pinned managed install, the pinned npx fallback, or the CLI itself. */
  source?: 'path' | 'managed' | 'npx' | 'cli';
}

/**
 * A managed CLI driver. `defaultModel` and `models` are what the UI offers; the agent itself decides what it runs:
 * the runtime asks for the chosen model over ACP (`session/set_config_option`) and reports the model the agent says is
 * active. The pi-ai lists name only ids in pi-ai's own catalog (a test proves it), so a choice is never silently swapped.
 */
export interface AcpDriverSpec {
  id: Extract<ProviderKind, 'claude-acp' | 'codex-acp' | 'antigravity-acp' | 'opencode-acp'>;
  label: string;
  family: ModelFamily;
  defaultModel: string;
  models: string[];
  /**
   * The command that starts the agent. `toolsDir` is where pinned adapters are installed
   * (`<toolsDir>/<agentId>/<version>/`); without one (null or omitted) no managed install is used.
   */
  resolveCommand: (toolsDir?: string | null) => Promise<ResolvedCommand | null>;
}

// ---------------------------------------------------------------------------
// Binary lookup
// ---------------------------------------------------------------------------

export type WhichFn = (bin: string) => Promise<string | null>;

function isExecutable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds `bin` on PATH, then in the folders the vendor install scripts use (they do not change a running server's
 * PATH, so a CLI installed from Settings is found without a restart).
 */
export const which: WhichFn = (bin) => {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('where', [bin], { timeout: 3000 }, (err, stdout) => {
        if (!err) return resolve(String(stdout ?? '').trim().split('\n')[0]?.trim() || null);
        for (const dir of vendorInstallDirs()) {
          for (const ext of ['.exe', '.cmd', '']) {
            const full = path.join(dir, bin + ext);
            if (fs.existsSync(full)) return resolve(full);
          }
        }
        resolve(null);
      });
    });
  }
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), ...vendorInstallDirs()];
  for (const dir of dirs) {
    const full = path.join(dir, bin);
    if (isExecutable(full)) return Promise.resolve(full);
  }
  return Promise.resolve(null);
};

export interface ResolveDeps {
  which: WhichFn;
  toolsDir: string | null;
  /** The Node that runs a managed adapter's JS entry. */
  nodePath: string;
  platform: NodeJS.Platform;
}

function resolveDeps(over: Partial<ResolveDeps> = {}): ResolveDeps {
  return { which, toolsDir: null, nodePath: process.execPath, platform: process.platform, ...over };
}

/**
 * The command that starts a pinned ACP adapter, in this order: its binary on PATH; the pinned install under the tools
 * folder (run with Node directly, no npx); else `npx -y <package>@<pinned version>` (still pinned). Never installs.
 */
export async function resolveAdapterCommand(adapter: ManagedAdapter, deps: ResolveDeps): Promise<ResolvedCommand | null> {
  const direct = await deps.which(adapter.bin);
  if (direct) return { bin: direct, args: [], source: 'path' };
  if (deps.toolsDir) {
    const receipt = readAdapterReceipt(deps.toolsDir, adapter);
    if (receipt) return { bin: deps.nodePath, args: [adapterEntryPath(deps.toolsDir, adapter, receipt)], source: 'managed' };
  }
  const npx = await deps.which('npx');
  return npx ? { bin: npx, args: ['-y', pinnedSpec(adapter)], source: 'npx' } : null;
}

/**
 * Runs `cmd` with `CODEX_PATH` set to the Codex CLI that status and sign-in use, so the adapter drives that same
 * binary instead of the copy bundled in its npm package. The runtime spawns commands with its own environment, so
 * the variable is set through `env NAME=value …` (POSIX); on Windows the adapter's bundled Codex is used.
 */
export function withCodexPath(cmd: ResolvedCommand, codexBin: string, platform: NodeJS.Platform): ResolvedCommand {
  if (platform === 'win32') return cmd;
  return { ...cmd, bin: '/usr/bin/env', args: [`CODEX_PATH=${codexBin}`, cmd.bin, ...cmd.args] };
}

/**
 * Locates the Antigravity / Gemini ACP agent:
 *  1. Explicit AL_ANTIGRAVITY_BIN override
 *  2. `antigravity-acp` or `agy_acp_server` on PATH
 *  3. `agy acp`
 *  4. `gemini --experimental-acp` when only the Gemini CLI is installed
 * (Another application's private folders are never searched.)
 */
async function resolveAntigravityAcp(deps: ResolveDeps): Promise<ResolvedCommand | null> {
  const override = process.env.AL_ANTIGRAVITY_BIN?.trim();
  if (override && fs.existsSync(override)) return { bin: override, args: [], source: 'cli' };

  for (const candidate of ['antigravity-acp', 'agy_acp_server']) {
    const found = await deps.which(candidate);
    if (found) return { bin: found, args: [], source: 'cli' };
  }

  const agy = await deps.which('agy');
  if (agy) return { bin: agy, args: ['acp'], source: 'cli' };

  const gemini = await deps.which('gemini');
  if (gemini) return { bin: gemini, args: ['--experimental-acp'], source: 'cli' };

  return null;
}

/** The vendor CLI each managed provider needs (and whose status and sign-in Settings shows). */
const CLI_OF: Record<AcpDriverSpec['id'], string> = {
  'claude-acp': 'claude',
  'codex-acp': 'codex',
  'antigravity-acp': 'agy',
  'opencode-acp': 'opencode',
};

/** The command that starts `id`'s ACP agent, or null when its CLI (or adapter) cannot be found. */
export async function resolveDriverCommand(id: AcpDriverSpec['id'], over: Partial<ResolveDeps> = {}): Promise<ResolvedCommand | null> {
  const deps = resolveDeps(over);
  switch (id) {
    case 'claude-acp': {
      if (!(await deps.which('claude'))) return null;
      return resolveAdapterCommand(MANAGED_ADAPTERS['claude-acp'], deps);
    }
    case 'codex-acp': {
      const codex = await deps.which('codex');
      if (!codex) return null;
      const cmd = await resolveAdapterCommand(MANAGED_ADAPTERS['codex-acp'], deps);
      return cmd ? withCodexPath(cmd, codex, deps.platform) : null;
    }
    case 'antigravity-acp':
      return resolveAntigravityAcp(deps);
    case 'opencode-acp': {
      const oc = await deps.which('opencode');
      return oc ? { bin: oc, args: ['acp'], source: 'cli' } : null;
    }
  }
}

/** The vendor CLI binary of a managed provider (for status, sign-in and sign-out), or null. */
export function findProviderCli(id: AcpDriverSpec['id'], over: Partial<ResolveDeps> = {}): Promise<string | null> {
  return resolveDeps(over).which(CLI_OF[id]);
}

export const ACP_DRIVERS: AcpDriverSpec[] = [
  {
    id: 'claude-acp',
    label: 'Claude Code (ACP · Subscription)',
    family: 'claude',
    defaultModel: 'claude-sonnet-5-5',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
    resolveCommand: (toolsDir) => resolveDriverCommand('claude-acp', { toolsDir: toolsDir ?? null }),
  },
  {
    id: 'codex-acp',
    label: 'Codex CLI (ACP · ChatGPT Subscription)',
    family: 'openai',
    defaultModel: 'gpt-6.2-sol',
    models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    resolveCommand: (toolsDir) => resolveDriverCommand('codex-acp', { toolsDir: toolsDir ?? null }),
  },
  {
    id: 'antigravity-acp',
    label: 'Antigravity / Gemini (ACP)',
    family: 'gemini',
    defaultModel: 'gemini-3-pro',
    models: ['gemini-3-pro', 'gemini-2.5-pro', 'gemini-2.5-flash'],
    resolveCommand: (toolsDir) => resolveDriverCommand('antigravity-acp', { toolsDir: toolsDir ?? null }),
  },
  {
    id: 'opencode-acp',
    label: 'OpenCode (ACP · 75+ Models)',
    family: 'open',
    defaultModel: 'default',
    models: ['default'],
    resolveCommand: (toolsDir) => resolveDriverCommand('opencode-acp', { toolsDir: toolsDir ?? null }),
  },
];

/** {@link ACP_DRIVERS} with `toolsDir` bound, so a runtime built from them uses that server's managed adapters. */
export function acpDrivers(toolsDir: string | null): AcpDriverSpec[] {
  return ACP_DRIVERS.map((d) => ({ ...d, resolveCommand: (dir?: string | null) => d.resolveCommand(dir ?? toolsDir) }));
}

export const PI_AI_PROVIDERS: Array<{
  id: Extract<ProviderKind, 'pi-anthropic' | 'pi-openai' | 'pi-google' | 'pi-openrouter'>;
  piProvider: 'anthropic' | 'openai' | 'google' | 'openrouter';
  envVar: string;
  label: string;
  family: ModelFamily;
  defaultModel: string;
  models: string[];
}> = [
  {
    id: 'pi-anthropic',
    piProvider: 'anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    label: 'Anthropic API (pi-ai · Surgical Context)',
    family: 'claude',
    defaultModel: 'claude-sonnet-4-6',
    models: ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  },
  {
    id: 'pi-openai',
    piProvider: 'openai',
    envVar: 'OPENAI_API_KEY',
    label: 'OpenAI API (pi-ai · Surgical Context)',
    family: 'openai',
    defaultModel: 'gpt-5.5',
    models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini'],
  },
  {
    id: 'pi-google',
    piProvider: 'google',
    envVar: 'GEMINI_API_KEY',
    label: 'Google Gemini API (pi-ai · Surgical Context)',
    family: 'gemini',
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-flash'],
  },
  {
    id: 'pi-openrouter',
    piProvider: 'openrouter',
    envVar: 'OPENROUTER_API_KEY',
    label: 'OpenRouter API (pi-ai · Multi-Family)',
    family: 'open',
    defaultModel: 'anthropic/claude-sonnet-4.6',
    models: ['anthropic/claude-sonnet-4.6', 'anthropic/claude-opus-4.7', 'openai/gpt-5.5', 'google/gemini-3.1-pro-preview', 'deepseek/deepseek-v3.2'],
  },
];

export function tierOfProvider(provider: ProviderKind): RuntimeTier {
  if (provider.endsWith('-acp')) return 'managed_cli';
  return 'owned';
}

export function familyOfProvider(provider: ProviderKind, model?: string): ModelFamily {
  if (provider === 'claude-acp' || provider === 'pi-anthropic') return 'claude';
  if (provider === 'codex-acp' || provider === 'pi-openai') return 'openai';
  if (provider === 'antigravity-acp' || provider === 'pi-google') return 'gemini';
  if (provider === 'fake') return 'fake';
  if (provider === 'pi-openrouter' && model) {
    const prefix = model.trim().toLowerCase().split('/')[0];
    if (prefix === 'anthropic') return 'claude';
    if (prefix === 'openai') return 'openai';
    if (prefix === 'google') return 'gemini';
  }
  return 'open';
}

// ---------------------------------------------------------------------------
// Status (passive: bounded `--version` and the CLIs' own status commands; never installs or signs in)
// ---------------------------------------------------------------------------

/** How long one status command may take. */
export const STATUS_TIMEOUT_MS = 8_000;

/**
 * The explicit readiness rule: no CLI → `install`; the CLI (or key store) says signed out → `signIn`; the CLI did not
 * answer or its agent command cannot be built → `attention`; else `ready`. `unknown` sign-in never blocks.
 */
export function deriveReadiness(input: { installed: boolean; auth: ProviderAuthStatus; cliResponds: boolean; commandResolved: boolean }): ProviderReadiness {
  if (!input.installed) return 'install';
  if (input.auth === 'unauthenticated') return 'signIn';
  if (!input.cliResponds || !input.commandResolved) return 'attention';
  return 'ready';
}

/** The first line `--version` printed, without control sequences, bounded. */
export function parseVersion(stdout: string): string | null {
  const line = stripAnsi(stdout)
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return line ? line.slice(0, 80) : null;
}

export interface DetectOptions extends Partial<ResolveDeps> {
  run?: CommandRunner;
  timeoutMs?: number;
}

const authProbes: Partial<Record<AcpDriverSpec['id'], (bin: string, run: CommandRunner, timeoutMs: number) => Promise<CliAuth>>> = {
  'claude-acp': claudeAuthStatus,
  'codex-acp': codexLoginStatus,
};

/** One managed provider's status. Every command is bounded by `timeoutMs`; none prints or reads a credential. */
export async function detectAcpProvider(spec: AcpDriverSpec, opts: DetectOptions = {}): Promise<ProviderStatus> {
  const deps = resolveDeps(opts);
  const run = opts.run ?? runCommand;
  const timeoutMs = opts.timeoutMs ?? STATUS_TIMEOUT_MS;
  const [command, cli] = await Promise.all([resolveDriverCommand(spec.id, deps), findProviderCli(spec.id, deps)]);
  // Antigravity may run through `antigravity-acp` or the Gemini CLI without `agy`: the agent binary counts as installed.
  const installed = cli !== null || command !== null;
  const versionBin = cli ?? (spec.id === 'antigravity-acp' && command && path.basename(command.bin) === 'gemini' ? command.bin : null);

  const [versionResult, auth] = await Promise.all([
    versionBin ? run(versionBin, ['--version'], { timeoutMs, env: cliEnv() }) : Promise.resolve(null),
    cli && authProbes[spec.id] ? authProbes[spec.id]!(cli, run, timeoutMs) : Promise.resolve<CliAuth>({ status: 'unknown', label: null }),
  ]);
  const cliResponds = versionResult === null || versionResult.code === 0;
  const version = versionResult && versionResult.code === 0 ? parseVersion(versionResult.stdout || versionResult.stderr) : null;
  const readiness = deriveReadiness({ installed, auth: auth.status, cliResponds, commandResolved: command !== null });

  const adapter = managedAdapter(spec.id);
  const adapterInstalled = adapter && deps.toolsDir ? readAdapterReceipt(deps.toolsDir, adapter) !== null : false;
  const installCommand = vendorInstallCommand(spec.id, deps.platform);
  const setup: ProviderSetupInfo = {
    canInstall: installCommand !== null,
    canAuthenticate: spec.id !== 'opencode-acp' && cli !== null,
    canLogout: (spec.id === 'claude-acp' || spec.id === 'codex-acp') && cli !== null,
    ...(installCommand ? { installCommand } : {}),
    ...(adapter
      ? {
          adapterPackage: pinnedSpec(adapter),
          adapterInstalled,
          adapterSource: command?.source === 'path' || command?.source === 'managed' || command?.source === 'npx' ? command.source : null,
          ...(deps.toolsDir ? { adapterInstallCommand: adapterInstallCommand(deps.toolsDir, adapter) } : {}),
        }
      : {}),
  };

  const cliName = CLI_OF[spec.id];
  const reason =
    readiness === 'install'
      ? `${cliName} CLI not found on PATH`
      : readiness === 'signIn'
        ? `Not signed in to ${cliName}. Sign in from Settings.`
        : !cliResponds
          ? `${cliName} did not answer \`--version\`${versionResult?.timedOut ? ' in time' : ''}`
          : command === null
            ? adapter
              ? `The ${pinnedSpec(adapter)} adapter is not installed and npx was not found. Install the adapter from Settings.`
              : `The ${spec.label} agent command could not be found`
            : undefined;

  return {
    id: spec.id,
    label: spec.label,
    tier: 'managed_cli',
    family: spec.family,
    available: readiness === 'ready',
    binaryPath: command ? `${command.bin} ${command.args.join(' ')}`.trim() : undefined,
    ...(reason ? { reason } : {}),
    defaultModel: spec.defaultModel,
    models: spec.models,
    installed,
    version,
    auth: { status: auth.status, label: auth.label },
    readiness,
    setup,
  };
}

export async function detectAllProviders(apiKeys: Partial<Record<string, string>> = {}, opts: DetectOptions = {}): Promise<ProviderStatus[]> {
  const acpStatuses = await Promise.all(ACP_DRIVERS.map((d) => detectAcpProvider(d, opts)));

  const piStatuses: ProviderStatus[] = PI_AI_PROVIDERS.map((p) => {
    const key = apiKeys[p.id] || apiKeys[p.envVar] || process.env[p.envVar];
    const hasKey = Boolean(key && key.trim().length > 0);
    return {
      id: p.id,
      label: p.label,
      tier: 'owned',
      family: p.family,
      available: hasKey,
      reason: hasKey ? undefined : `Set ${p.envVar} or configure key in Settings`,
      defaultModel: p.defaultModel,
      models: p.models,
      installed: true,
      version: null,
      auth: { status: hasKey ? 'authenticated' : 'unauthenticated', label: hasKey ? 'API key' : null },
      readiness: hasKey ? 'ready' : 'signIn',
      setup: { canInstall: false, canAuthenticate: false },
    };
  });

  const fakeStatus: ProviderStatus = {
    id: 'fake',
    label: 'Demo / Offline Simulator (Zero Cost)',
    tier: 'owned',
    family: 'fake',
    available: true,
    defaultModel: 'fake-studio-v2',
    models: ['fake-studio-v2'],
    installed: true,
    version: null,
    readiness: 'ready',
    setup: { canInstall: false, canAuthenticate: false },
  };

  return [...acpStatuses, ...piStatuses, fakeStatus];
}
