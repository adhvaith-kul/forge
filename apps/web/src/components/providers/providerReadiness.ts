import type { ProviderAuthPhase, ProviderAuthState, ProviderInstallState, ProviderReadiness, ProviderStatus } from '#shared';

/**
 * A provider's readiness, by the server's explicit rule (`install` → `signIn` → `attention` → `ready`). A status
 * from an older server without `readiness` is `ready` only when it says `available`.
 */
export function readinessOf(provider: ProviderStatus): ProviderReadiness {
  return provider.readiness ?? (provider.available ? 'ready' : 'attention');
}

export const READINESS_BADGE: Record<ProviderReadiness, { label: string; tone: 'approved' | 'draft' | 'info' | 'danger' }> = {
  ready: { label: 'Ready', tone: 'approved' },
  install: { label: 'Install', tone: 'draft' },
  signIn: { label: 'Sign in', tone: 'info' },
  attention: { label: 'Needs attention', tone: 'danger' },
};

const ACTIVE_AUTH: ReadonlySet<ProviderAuthPhase> = new Set(['starting', 'waiting', 'verifying']);

export function isAuthActive(auth: ProviderAuthState | null | undefined): boolean {
  return auth ? ACTIVE_AUTH.has(auth.phase) : false;
}

export function isInstallRunning(install: ProviderInstallState | null | undefined): boolean {
  return install?.phase === 'running';
}

/** The one primary action a provider card offers. */
export type PrimaryAction = 'install' | 'signIn' | 'installAdapter' | 'cancelSignIn' | 'cancelInstall' | 'refresh';

/**
 * The card's primary action, by explicit rule: a running install or sign-in can be cancelled; else a missing CLI is
 * installed (when Settings can run its official command); a signed-out CLI is signed in (when Settings can drive its
 * sign-in); a CLI whose pinned adapter cannot be started gets the adapter installed; anything else is refreshed.
 */
export function primaryAction(
  provider: ProviderStatus,
  auth?: ProviderAuthState | null,
  install?: ProviderInstallState | null,
): PrimaryAction {
  if (isInstallRunning(install)) return 'cancelInstall';
  if (isAuthActive(auth)) return 'cancelSignIn';
  const readiness = readinessOf(provider);
  if (readiness === 'install' && provider.setup?.canInstall) return 'install';
  if (readiness === 'signIn' && provider.setup?.canAuthenticate) return 'signIn';
  // Only when no adapter command could be found at all: a CLI that fails `--version` is not fixed by installing one.
  if (
    readiness === 'attention' &&
    provider.setup?.adapterPackage &&
    provider.setup.adapterSource === null &&
    !provider.setup.adapterInstalled &&
    provider.setup.adapterInstallCommand
  ) {
    return 'installAdapter';
  }
  return 'refresh';
}

/**
 * Whether a sign-in or install state answered by a request (or read on reconnect) replaces the one shown: when none is
 * shown, or it is strictly newer. Server events are applied as they come (they arrive in order); a request's answer
 * must not undo a newer event that got here first.
 */
export function newerState(shown: { updatedAt: string } | null | undefined, next: { updatedAt: string }): boolean {
  if (!shown) return true;
  const a = Date.parse(shown.updatedAt);
  const b = Date.parse(next.updatedAt);
  if (Number.isNaN(a)) return true;
  if (Number.isNaN(b)) return false;
  return b > a;
}

/** Subscription (official CLI) providers come first in Settings; API-key providers after. */
export function splitProviders(providers: readonly ProviderStatus[]): { subscriptions: ProviderStatus[]; apiKeys: ProviderStatus[] } {
  return {
    subscriptions: providers.filter((p) => p.tier === 'managed_cli'),
    apiKeys: providers.filter((p) => p.tier === 'owned' && p.id !== 'fake'),
  };
}

/** One line about the account and versions, from what the CLI reported. */
export function providerDetail(provider: ProviderStatus): string {
  const parts: string[] = [];
  if (provider.version) parts.push(provider.version);
  if (provider.auth?.status === 'authenticated') parts.push(provider.auth.label ? `Signed in · ${provider.auth.label}` : 'Signed in');
  else if (provider.auth?.status === 'unauthenticated') parts.push('Signed out');
  if (provider.setup?.adapterPackage) {
    const source = provider.setup.adapterSource;
    const how = source === 'managed' ? 'installed' : source === 'path' ? 'on PATH' : source === 'npx' ? 'via npx' : 'not available';
    parts.push(`${provider.setup.adapterPackage} (${how})`);
  }
  return parts.join(' · ');
}
