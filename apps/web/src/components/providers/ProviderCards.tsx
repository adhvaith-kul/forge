import { useEffect, useRef, useState } from 'react';
import type { ProviderAuthState, ProviderInstallState, ProviderKind, ProviderStatus } from '#shared';
import { api } from '../../api.ts';
import { useServerEvents } from '../../live.ts';
import { ProviderCard } from './ProviderCard.tsx';
import { READINESS_BADGE, readinessOf } from './providerReadiness.ts';
import { Badge } from '../ui/index.ts';

/**
 * The subscription providers as cards. Sign-in and install progress arrives as `provider.auth` / `provider.install`
 * events; `provider.updated` (a sign-in or install ended) checks every provider again.
 */
export function ProviderCards({ providers, onRefresh }: { providers: ProviderStatus[]; onRefresh: () => void }) {
  const [auth, setAuth] = useState<Partial<Record<ProviderKind, ProviderAuthState>>>({});
  const [install, setInstall] = useState<Partial<Record<ProviderKind, ProviderInstallState>>>({});
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const ids = providers.map((p) => p.id).join(',');

  // A flow or install that was running before this view opened (or the page reloaded) is shown again.
  useEffect(() => {
    let live = true;
    for (const id of ids.split(',').filter(Boolean) as ProviderKind[]) {
      api
        .providerSetup(id)
        .then((snap) => {
          if (!live) return;
          setAuth((prev) => (prev[id] ? prev : { ...prev, [id]: snap.auth }));
          setInstall((prev) => (prev[id] ? prev : { ...prev, [id]: snap.install }));
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [ids]);

  useEffect(() => () => clearTimeout(refreshTimer.current), []);

  useServerEvents((event) => {
    if (event.type === 'provider.auth') setAuth((prev) => ({ ...prev, [event.provider]: event.state }));
    else if (event.type === 'provider.install') setInstall((prev) => ({ ...prev, [event.provider]: event.state }));
    else if (event.type === 'provider.updated') {
      clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(onRefresh, 300);
    }
  });

  return (
    <ul className="divide-y divide-[var(--line)] overflow-hidden rounded-lg border border-[var(--line)]">
      {providers.map((p) => (
        <ProviderCard key={p.id} provider={p} auth={auth[p.id] ?? null} install={install[p.id] ?? null} onRefresh={onRefresh} />
      ))}
    </ul>
  );
}

/** API-key providers: one row each with whether a key is set. */
export function ApiProviderList({ providers }: { providers: ProviderStatus[] }) {
  return (
    <ul className="mb-4 divide-y divide-[var(--line)] overflow-hidden rounded-lg border border-[var(--line)]">
      {providers.map((p) => {
        const readiness = readinessOf(p);
        const badge = readiness === 'signIn' ? { label: 'No key', tone: 'draft' as const } : READINESS_BADGE[readiness];
        return (
          <li key={p.id} className="flex items-center justify-between gap-3 px-4 py-2 text-xs">
            <span className="min-w-0 truncate font-medium text-[var(--ink)]">{p.label}</span>
            <Badge tone={badge.tone}>{badge.label}</Badge>
          </li>
        );
      })}
    </ul>
  );
}
