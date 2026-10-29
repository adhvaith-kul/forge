// OpenRouter key management + read-only account info. Keys go in, never come out:
// responses carry only OpenRouter's reported key status and credit totals.
import { HttpError, type Router } from './server.ts';
import { OpenRouterError, type OpenRouterAccount } from '../providers/openrouter/account.ts';

export interface OpenRouterRouteDeps {
  account: OpenRouterAccount;
  /** Called after a key is added or removed (e.g. to tell clients to refresh provider status). */
  changed?: () => void;
}

const keyField = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${name} is required`);
  if (v.length > 500) throw new HttpError(400, `${name} is too long`);
  return v;
};

/** OpenRouter failures as client-visible errors (messages are already redacted by the account). */
function asHttp(e: unknown): never {
  if (e instanceof OpenRouterError) {
    const status = e.code === 'invalid_key' ? 400 : e.code === 'auth' ? 409 : e.code === 'rate_limited' ? 429 : 502;
    throw new HttpError(status, e.message);
  }
  throw e;
}

export function registerOpenRouterRoutes(r: Router, deps: OpenRouterRouteDeps) {
  const { account } = deps;
  r.put('/providers/openrouter/key', async ({ body }) => {
    const keyStatus = await account.setKey(keyField(body?.apiKey, 'apiKey')).catch(asHttp);
    deps.changed?.();
    return { ok: true, keyStatus };
  });
  r.delete('/providers/openrouter/key', async () => {
    await account.clearKey();
    deps.changed?.();
    return { ok: true };
  });
  r.put('/providers/openrouter/management-key', async ({ body }) => {
    const credits = await account.setManagementKey(keyField(body?.key, 'key')).catch(asHttp);
    deps.changed?.();
    return { ok: true, credits };
  });
  r.delete('/providers/openrouter/management-key', async () => {
    await account.clearManagementKey();
    deps.changed?.();
    return { ok: true };
  });
  r.get('/providers/openrouter/account', async () => {
    // Each half reports its own failure so a bad management key doesn't hide the key status (and vice versa).
    const settle = <T>(p: Promise<T>) => p.then(value => ({ value, error: null as string | null }), (e: unknown) => {
      if (e instanceof OpenRouterError) return { value: null, error: e.message };
      throw e;
    });
    const [k, c] = await Promise.all([settle(account.keyStatus()), settle(account.credits())]);
    return {
      hasKey: await account.hasKey(), hasManagementKey: await account.hasManagementKey(),
      keyStatus: k.value, keyError: k.error, credits: c.value, creditsError: c.error,
    };
  });
}
