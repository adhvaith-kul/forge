// The providers' model catalogs (GET /providers/:id/models), fetched once per provider and shared: the model pickers, the
// friendly model names (modelNames.ts) and the image notes in the message box read them from here.
import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { modelName } from './modelNames.ts';
import type { ModelCatalog } from './types.ts';

const loaded = new Map<string, ModelCatalog>();
const pending = new Map<string, Promise<ModelCatalog>>();
const listeners = new Set<() => void>();
let version = 0;
const notify = () => { version++; for (const l of listeners) l(); };

/** The provider's catalog (cached; `refresh` asks the provider again). A failed fetch is forgotten so it can be retried. */
export function fetchCatalog(provider: string, refresh = false): Promise<ModelCatalog> {
  if (!refresh && pending.has(provider)) return pending.get(provider)!;
  const p = api.models(provider, refresh);
  pending.set(provider, p);
  p.then(c => { loaded.set(provider, c); notify(); }, () => { if (pending.get(provider) === p) pending.delete(provider); });
  return p;
}

/** The providers that have a model catalog (server ProviderId); other names (e.g. a usage row's harness) have none. */
const CATALOG_PROVIDERS = ['chatgpt', 'claude-cli', 'openrouter', 'fake'];

/** The loaded catalogs (re-renders when one arrives); loads the named providers' catalogs on first use. */
export function useCatalogs(providers: readonly string[]): ReadonlyMap<string, ModelCatalog> {
  useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l); }; }, () => version);
  const key = [...new Set(providers)].filter(p => CATALOG_PROVIDERS.includes(p)).sort().join(',');
  useEffect(() => { for (const p of key ? key.split(',') : []) if (!pending.has(p)) void fetchCatalog(p).catch(() => {}); }, [key]);
  return loaded;
}

/** A model's display name (the raw id until its catalog has loaded, or when the catalog has none). */
export function useModelName(provider: string, id: string): string {
  return modelName(useCatalogs([provider]).get(provider), id);
}
