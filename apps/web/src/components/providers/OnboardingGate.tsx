import { Plus } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Project, ProviderStatus } from '#shared';
import type { LiveStatus } from '../../api.ts';
import { onboardingDismissed } from '../../shell/prefs.ts';
import { Button } from '../ui/index.ts';
import { ProviderCards } from './ProviderCards.tsx';
import { isRealReady, shouldShowOnboarding } from './onboarding.ts';
import { splitProviders } from './providerReadiness.ts';

export { shouldShowOnboarding } from './onboarding.ts';

/** Skips (or finishes) first-run setup for good on this browser. */
export function dismissOnboarding(): void {
  onboardingDismissed.set('dismissed');
}

/**
 * Whether the first-run page is up. First-run is decided by "no real provider ready", which turns false the moment
 * sign-in succeeds, so once the page has shown it stays until the owner continues, skips or creates a project. The
 * first time a project exists, setup is recorded as done, so deleting the last project later never brings it back.
 */
export function useOnboardingVisible(input: { globalLoaded: boolean; projects: readonly Pick<Project, 'id'>[]; providers: readonly ProviderStatus[] }): boolean {
  const { globalLoaded, projects, providers } = input;
  const dismissed = useSyncExternalStore(onboardingDismissed.subscribe, onboardingDismissed.get) === 'dismissed';
  const [engaged, setEngaged] = useState(false);
  const first = shouldShowOnboarding({ globalLoaded, projects, providers, dismissed });
  if (first && !engaged) setEngaged(true);
  const hasProject = projects.length > 0;
  useEffect(() => {
    if (globalLoaded && hasProject) dismissOnboarding();
  }, [globalLoaded, hasProject]);
  return first || (engaged && !dismissed && !hasProject);
}

/**
 * The first-run page: each subscription provider with its state and one action (Install / Sign in), then a way into
 * the app. Shown instead of the app (see `useOnboardingVisible`) until a real provider is ready (then it offers the
 * first project) or it is skipped.
 */
export function OnboardingGate({
  providers,
  live,
  onRefresh,
  onCreateProject,
}: {
  providers: ProviderStatus[];
  live: LiveStatus;
  onRefresh: () => void;
  onCreateProject: () => void;
}) {
  const { subscriptions, apiKeys } = splitProviders(providers);
  const ready = providers.some(isRealReady);
  return (
    <div className="fixed inset-0 z-40 overflow-y-auto bg-[var(--canvas)] text-[var(--ink)]" role="region" aria-label="Welcome setup">
      <div className="mx-auto flex min-h-full w-full max-w-[640px] flex-col justify-center px-6 py-12">
        <h1 className="text-xl font-semibold">Welcome to Assembly Line</h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--ink-2)]">
          Connect an AI provider to get started. Assembly Line runs the official CLIs you already pay for, signed in with your own plan. It never
          reads or stores their credentials.
        </p>
        <div className="mt-6">
          <ProviderCards providers={subscriptions} live={live} onRefresh={onRefresh} />
        </div>
        {apiKeys.length > 0 && (
          <p className="mt-3 text-[11px] leading-relaxed text-[var(--ink-3)]">
            Prefer API keys? Add them in Settings after setup ({apiKeys.map((p) => p.label).join(', ')}).
          </p>
        )}
        <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-[var(--ink-3)]">{ready ? 'A provider is ready.' : 'No provider is ready yet. You can skip and set one up later.'}</p>
          <div className="flex items-center gap-2">
            <Button variant={ready ? 'ghost' : 'secondary'} onClick={dismissOnboarding}>
              {ready ? 'Continue to app' : 'Skip for now'}
            </Button>
            {ready && (
              <Button variant="primary" onClick={onCreateProject}>
                <Plus />
                Create your first project
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
