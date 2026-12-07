import type { Project, ProviderStatus } from '#shared';
import { readinessOf } from './providerReadiness.ts';

/** A provider that runs a real model (not the offline simulator) and is ready now. */
export function isRealReady(p: ProviderStatus): boolean {
  return p.id !== 'fake' && p.family !== 'fake' && readinessOf(p) === 'ready';
}

/**
 * True only on a true first run: nothing has loaded as "no providers" (an empty list means not loaded yet, never
 * first run), there is no project, no real provider is ready, and the owner has not skipped setup.
 */
export function shouldShowOnboarding(input: {
  projects: readonly Pick<Project, 'id'>[];
  providers: readonly ProviderStatus[];
  dismissed: boolean;
}): boolean {
  const { projects, providers, dismissed } = input;
  if (dismissed || providers.length === 0 || projects.length > 0) return false;
  return !providers.some(isRealReady);
}
