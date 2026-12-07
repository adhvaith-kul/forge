import type { Project, ProviderStatus } from '#shared';
import { readinessOf } from './providerReadiness.ts';

/** A provider that runs a real model (not the offline simulator) and is ready now. */
export function isRealReady(p: ProviderStatus): boolean {
  return p.id !== 'fake' && p.family !== 'fake' && readinessOf(p) === 'ready';
}

/**
 * True only on a true first run: the projects list and providers have loaded (`globalLoaded`; an empty list before
 * that means not loaded yet, never first run), there is no project, no real provider is ready, and the owner has not skipped setup.
 */
export function shouldShowOnboarding(input: {
  /** The projects list has loaded; until it has, `projects` being empty says nothing. */
  globalLoaded: boolean;
  projects: readonly Pick<Project, 'id'>[];
  providers: readonly ProviderStatus[];
  dismissed: boolean;
}): boolean {
  const { globalLoaded, projects, providers, dismissed } = input;
  if (!globalLoaded || dismissed || providers.length === 0 || projects.length > 0) return false;
  return !providers.some(isRealReady);
}
