import type { Hono } from 'hono';
import type { GitHubClient } from '#git';
import type { RuntimeRegistry } from '#runtime';
import { isSecretName, type SecretStore } from '#store';

export interface SettingsRoutesDeps {
  runtime: RuntimeRegistry;
  github: GitHubClient;
  secrets: SecretStore;
  getApiKeys: () => Partial<Record<string, string>>;
}

/** Health, the providers found on this machine, and the API keys kept in the secrets folder. */
export function mountSettingsRoutes(app: Hono, { runtime, github, secrets, getApiKeys }: SettingsRoutesDeps): void {
  /** Which keys are set (not empty); the one answer both routes give. */
  const configuredKeys = (): Record<string, boolean> =>
    Object.fromEntries(Object.entries(getApiKeys()).map(([k, v]) => [k, Boolean(v && v.trim().length > 0)]));

  app.get('/api/health', (c) => c.json({ ok: true, version: '2.0.0-alpha.1' }));

  app.get('/api/providers', async (c) => {
    const providers = await runtime.detectProviders(getApiKeys());
    const gh = await github.isAuthenticated();
    return c.json({ providers, github: gh });
  });

  app.get('/api/settings/api-keys', (c) => {
    return c.json({ configured: configuredKeys() });
  });

  app.put('/api/settings/api-keys', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      // A parser's message quotes part of the text it could not read, which may hold a key.
      return c.json({ error: 'Invalid JSON body.', code: 'INVALID_INPUT' }, 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Send an object of key names to values.', code: 'INVALID_INPUT' }, 400);
    }
    const changes = Object.entries(body as Record<string, unknown>);
    // Everything is checked before anything is written.
    for (const [k, v] of changes) {
      if (!isSecretName(k)) return c.json({ error: `${JSON.stringify(k)} is not a valid key name.`, code: 'INVALID_INPUT' }, 400);
      if (v !== null && typeof v !== 'string') return c.json({ error: `The value of ${JSON.stringify(k)} must be a string or null.`, code: 'INVALID_INPUT' }, 400);
      if (typeof v === 'string' && v.includes('\0')) return c.json({ error: `The value of ${JSON.stringify(k)} is not valid.`, code: 'INVALID_INPUT' }, 400);
    }
    for (const [k, v] of changes) {
      const value = typeof v === 'string' ? v.trim() : '';
      if (value === '') secrets.delete(k);
      else secrets.set(k, value);
    }
    return c.json({ configured: configuredKeys() });
  });
}
