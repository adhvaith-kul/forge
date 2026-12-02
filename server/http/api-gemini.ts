// Gemini API key management. Keys go in, never come out: responses carry only whether a key is set
// and the model count reported when validating it.
import { HttpError, type Router } from './server.ts';
import { GeminiError, type GeminiAccount } from '../providers/gemini/account.ts';

export interface GeminiRouteDeps {
  account: GeminiAccount;
  /** Called after a key is added or removed (e.g. to tell clients to refresh provider status). */
  changed?: () => void;
}

const keyField = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${name} is required`);
  if (v.length > 500) throw new HttpError(400, `${name} is too long`);
  return v;
};

function asHttp(e: unknown): never {
  if (e instanceof GeminiError) {
    const status = e.code === 'invalid_key' ? 400 : e.code === 'auth' ? 409 : e.code === 'rate_limited' ? 429 : 502;
    throw new HttpError(status, e.message);
  }
  throw e;
}

export function registerGeminiRoutes(r: Router, deps: GeminiRouteDeps) {
  const { account } = deps;
  r.put('/providers/gemini/key', async ({ body }) => {
    const status = await account.setKey(keyField(body?.apiKey, 'apiKey')).catch(asHttp);
    deps.changed?.();
    return { ok: true, ...status };
  });
  r.delete('/providers/gemini/key', async () => {
    await account.clearKey();
    deps.changed?.();
    return { ok: true };
  });
  r.get('/providers/gemini/account', async () => {
    return { hasKey: await account.hasKey() };
  });
}
