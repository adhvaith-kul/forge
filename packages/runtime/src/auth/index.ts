import type { ProviderAuthState, ProviderInstallState, ProviderKind } from '#shared';
import { findProviderCli } from '../drivers.ts';
import { AntigravityAuthDriver } from './antigravity.ts';
import { ClaudeAuthDriver } from './claude.ts';
import { CodexAuthDriver } from './codex.ts';
import { ProviderAuthFlows, type ProviderAuthDriver } from './flow.ts';
import { ProviderInstalls, type ShellRunner } from './install.ts';
import type { NpmRunner } from '../adapter-install.ts';

export { AntigravityAuthDriver, antigravityLoginResponse } from './antigravity.ts';
export { ClaudeAuthDriver, claudeAuthStatus, parseClaudeAuthStatus, type CliAuth } from './claude.ts';
export { CodexAuthDriver, codexLoginStatus, parseCodexLoginStatus } from './codex.ts';
export {
  AUTH_FLOW_TIMEOUT_MS,
  AuthFlowError,
  CLI_SCRUBBED_ENV,
  ProviderAuthFlows,
  VENDOR_SIGN_IN_HOSTS,
  cliEnv,
  httpsTokens,
  killOnAbort,
  lineSplitter,
  oneTimeCode,
  runCommand,
  stripAnsi,
  vendorSignInUrl,
  type AuthFlowContext,
  type CommandResult,
  type CommandRunner,
  type InteractiveProcess,
  type InteractiveSpawner,
  type ProviderAuthDriver,
} from './flow.ts';
export { INSTALL_KILL_GRACE_MS, INSTALL_TIMEOUT_MS, InstallTimeoutError, ProviderInstalls, runShell, VENDOR_CLI_INSTALL, vendorInstallCommand, vendorInstallDirs, type ShellRunner } from './install.ts';

/** The sign-in drivers for the official CLIs, each finding its CLI the same way status detection does. */
export function defaultAuthDrivers(): ProviderAuthDriver[] {
  return [
    new ClaudeAuthDriver({ resolveBin: () => findProviderCli('claude-acp') }),
    new CodexAuthDriver({ resolveBin: () => findProviderCli('codex-acp') }),
    new AntigravityAuthDriver({ resolveBin: () => findProviderCli('antigravity-acp') }),
  ];
}

export interface ProviderSetup {
  readonly auth: ProviderAuthFlows;
  readonly installs: ProviderInstalls;
  dispose(): void;
}

/** Sign-in flows and confirmed installs for the managed providers, reporting each change through the callbacks. */
export function createProviderSetup(opts: {
  toolsDir: string | null;
  onAuth?: (state: ProviderAuthState) => void;
  onInstall?: (state: ProviderInstallState) => void;
  onChanged?: (provider: ProviderKind) => void;
  drivers?: readonly ProviderAuthDriver[];
  shell?: ShellRunner;
  npm?: NpmRunner;
}): ProviderSetup {
  // A provider's sign-in (or sign-out) and its install never run at once: an install may replace the CLI being signed in.
  const auth: ProviderAuthFlows = new ProviderAuthFlows({
    drivers: opts.drivers ?? defaultAuthDrivers(),
    onState: opts.onAuth,
    onChanged: opts.onChanged,
    blockedBy: (provider) => (installs.isRunning(provider) ? 'An install is running for this provider. Wait for it to finish.' : null),
  });
  const installs: ProviderInstalls = new ProviderInstalls({
    toolsDir: opts.toolsDir,
    onState: opts.onInstall,
    onChanged: opts.onChanged,
    shell: opts.shell,
    npm: opts.npm,
    blockedBy: (provider) => (auth.isBusy(provider) ? 'A sign-in or sign-out is running for this provider. Finish or cancel it first.' : null),
  });
  return {
    auth,
    installs,
    dispose() {
      auth.dispose();
      installs.dispose();
    },
  };
}
