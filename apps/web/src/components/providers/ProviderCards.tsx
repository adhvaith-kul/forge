import { useCallback, useEffect, useState } from 'react';
import type { ProviderAuthState, ProviderInstallState, ProviderKind, ProviderStatus } from '#shared';
import { api, type LiveStatus } from '../../api.ts';
import { useServerEvents } from '../../live.ts';
import { ProviderCard } from './ProviderCard.tsx';
import { READINESS_BADGE, newerState, readinessOf } from './providerReadiness.ts';
import { Badge } from '../ui/index.ts';

type ByProvider<T> = Partial<Record<ProviderKind, T>>;

/**
 * The subscription providers as cards. Sign-in and install progress arrives as `provider.auth` / `provider.install`
 * events (in the server's order, so each is applied as is); what a request answers is applied at once too, unless an
 * event already brought something newer. Each provider's sign-in and install are read again when the view opens and
 * whenever the event stream reopens (events sent while it was down were missed). The provider list itself is checked
 * again app-wide on `provider.updated`.
 */
export function ProviderCards({ providers, live, onRefresh }: { providers: ProviderStatus[]; live: LiveStatus; onRefresh: () => void }) {
  const [auth, setAuth] = useState<ByProvider<ProviderAuthState>>({});
  const [install, setInstall] = useState<ByProvider<ProviderInstallState>>({});
  const ids = providers.map((p) => p.id).join(',');

  const applyAuth = useCallback((state: ProviderAuthState) => setAuth((prev) => mergeNewer(prev, state)), []);
  const applyInstall = useCallback((state: ProviderInstallState) => setInstall((prev) => mergeNewer(prev, state)), []);

  // A flow or install that was running before this view opened, the page reloaded or the stream reconnected is shown.
  const streamLive = live === 'live';
  useEffect(() => {
    if (!streamLive) return;
    let current = true;
    for (const id of ids.split(',').filter(Boolean) as ProviderKind[]) {
      api
        .providerSetup(id)
        .then((snap) => {
          if (!current) return;
          applyAuth(snap.auth);
          applyInstall(snap.install);
        })
        .catch(() => {});
    }
    return () => {
      current = false;
    };
  }, [ids, streamLive, applyAuth, applyInstall]);

  useServerEvents((event) => {
    if (event.type === 'provider.auth') setAuth((prev) => ({ ...prev, [event.provider]: event.state }));
    else if (event.type === 'provider.install') setInstall((prev) => ({ ...prev, [event.provider]: event.state }));
  });

  return (
    <ul className="divide-y divide-[var(--line)] overflow-hidden rounded-lg border border-[var(--line)]">
      {providers.map((p) => (
        <ProviderCard
          key={p.id}
          provider={p}
          auth={auth[p.id] ?? null}
          install={install[p.id] ?? null}
          onAuth={applyAuth}
          onInstall={applyInstall}
          onRefresh={onRefresh}
        />
      ))}
    </ul>
  );
}

function mergeNewer<T extends { provider: ProviderKind; updatedAt: string }>(prev: ByProvider<T>, next: T): ByProvider<T> {
  return newerState(prev[next.provider], next) ? { ...prev, [next.provider]: next } : prev;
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
