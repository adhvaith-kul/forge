import { Plus } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import type { Project, ProviderStatus } from '#shared';
import type { LiveStatus } from '../../api.ts';
import { onboardingDismissed } from '../../shell/prefs.ts';
import { Button } from '../ui/index.ts';
import { ApiProviderList, ProviderCards } from './ProviderCards.tsx';
import { isRealReady, shouldShowOnboarding } from './onboarding.ts';
import { splitProviders } from './providerReadiness.ts';

export { shouldShowOnboarding } from './onboarding.ts';

/**
 * The first-run page: each subscription provider with its state and one action (Install / Sign in), then a way into
 * the app. Shown over the app until a real provider is ready (then it offers the first project) or it is skipped.
 */
export function OnboardingGate({
  projects,
  providers,
  live,
  onRefresh,
  onCreateProject,
}: {
  projects: Project[];
  providers: ProviderStatus[];
  live: LiveStatus;
  onRefresh: () => void;
  onCreateProject: () => void;
}) {
  const dismissed = useSyncExternalStore(onboardingDismissed.subscribe, onboardingDismissed.get) === 'dismissed';
  // First-run is decided by "no real provider ready", which turns false the moment sign-in succeeds. Once the page has
  // shown, it stays until the owner continues, skips or creates a project, so "Create your first project" is reachable.
  const [engaged, setEngaged] = useState(false);
  const first = shouldShowOnboarding({ projects, providers, dismissed });
  if (first && !engaged) setEngaged(true);
  if (!first && !(engaged && !dismissed && projects.length === 0)) return null;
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
            <Button variant={ready ? 'ghost' : 'secondary'} onClick={() => onboardingDismissed.set('dismissed')}>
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
