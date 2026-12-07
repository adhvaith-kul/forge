import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ProviderSetup } from '#runtime';
import { InvariantError, ProviderKindSchema, type ProviderKind } from '#shared';
import { optionalJson } from './task-routes.ts';

export interface ProviderRoutesDeps {
  setup: ProviderSetup;
}

const StartSchema = z.object({ method: z.enum(['browser', 'deviceCode']).optional() }).strict();
/** The code is passed straight to the CLI's stdin and never logged or stored. */
const RespondSchema = z.object({ flowId: z.string().min(1).max(100), code: z.string().min(1).max(4096) }).strict();
const CancelSchema = z.object({ flowId: z.string().min(1).max(100).optional() }).strict();
/** `confirmCommand` must be exactly `true`: the user saw and confirmed the command that will run. */
const InstallSchema = z.object({ confirmCommand: z.unknown().optional(), target: z.enum(['cli', 'adapter']).optional() }).strict();

/** Codes of this file's refusals that are not a 400 (the app's error boundary answers every other one). */
const STATUS: Readonly<Record<string, 404 | 409>> = {
  PROVIDER_NOT_FOUND: 404,
  PROVIDER_AUTH_BUSY: 409,
  PROVIDER_AUTH_STALE: 409,
  INSTALL_BUSY: 409,
};

type Handler = (c: Context) => Response | Promise<Response>;

/** Answers this file's own refusals with their status; anything else goes to the app's error boundary. */
function guarded(handler: Handler): Handler {
  return async (c) => {
    try {
      return await handler(c);
    } catch (err) {
      const status = err instanceof InvariantError ? STATUS[err.code] : undefined;
      if (err instanceof InvariantError && status) return c.json({ error: err.message, code: err.code }, status);
      throw err;
    }
  };
}

function providerParam(raw: string): ProviderKind {
  const parsed = ProviderKindSchema.safeParse(raw);
  if (!parsed.success) throw new InvariantError('PROVIDER_NOT_FOUND', `Unknown provider "${raw}"`);
  return parsed.data;
}

/**
 * Sign-in and install for the managed providers, driving each vendor's unmodified CLI:
 *  - `GET  /api/providers/:id/auth` — the current sign-in flow and install of the provider
 *  - `POST /api/providers/:id/auth/start` `{ method? }` — starts the CLI's sign-in
 *  - `POST /api/providers/:id/auth/respond` `{ flowId, code }` — passes a pasted one-time code to the CLI
 *  - `POST /api/providers/:id/auth/cancel` `{ flowId? }`, `POST /api/providers/:id/auth/logout`
 *  - `POST /api/providers/:id/install` `{ confirmCommand: true, target? }` — runs the official install command
 * Progress is broadcast as `provider.auth` / `provider.install`, and `provider.updated` when the status may have changed.
 */
export function mountProviderRoutes(app: Hono, deps: ProviderRoutesDeps): void {
  const { auth, installs } = deps.setup;

  app.get('/api/providers/:id/auth', guarded((c) => {
    const id = providerParam(c.req.param('id') ?? '');
    return c.json({
      auth: auth.get(id),
      install: installs.get(id),
      supportsAuth: auth.supports(id),
      supportsLogout: auth.canLogout(id),
      installCommands: { cli: installs.commandFor(id, 'cli'), adapter: installs.commandFor(id, 'adapter') },
    });
  }));

  app.post('/api/providers/:id/auth/start', guarded(async (c) => {
    const id = providerParam(c.req.param('id') ?? '');
    const body = StartSchema.parse(await optionalJson(c));
    return c.json({ auth: auth.start(id, body.method ? { method: body.method } : {}) }, 202);
  }));

  app.post('/api/providers/:id/auth/respond', guarded(async (c) => {
    const id = providerParam(c.req.param('id') ?? '');
    const body = RespondSchema.safeParse(await optionalJson(c));
    // The schema's error would quote the input: the code is never echoed back.
    if (!body.success) throw new InvariantError('INVALID_INPUT', 'Send the flow id and the code the sign-in page shows.');
    return c.json({ auth: auth.respond(id, body.data.flowId, body.data.code) });
  }));

  app.post('/api/providers/:id/auth/cancel', guarded(async (c) => {
    const id = providerParam(c.req.param('id') ?? '');
    const body = CancelSchema.parse(await optionalJson(c));
    return c.json({ auth: auth.cancel(id, body.flowId) });
  }));

  app.post('/api/providers/:id/auth/logout', guarded(async (c) => {
    const id = providerParam(c.req.param('id') ?? '');
    return c.json({ auth: await auth.logout(id) });
  }));

  app.post('/api/providers/:id/install', guarded(async (c) => {
    const id = providerParam(c.req.param('id') ?? '');
    const body = InstallSchema.parse(await optionalJson(c));
    if (body.confirmCommand !== true) {
      throw new InvariantError('INSTALL_NOT_CONFIRMED', 'Confirm the install command (confirmCommand: true) before it runs.');
    }
    return c.json({ install: installs.start(id, { target: body.target ?? 'cli', confirmCommand: body.confirmCommand }) }, 202);
  }));

  app.post('/api/providers/:id/install/cancel', guarded((c) => {
    const id = providerParam(c.req.param('id') ?? '');
    return c.json({ install: installs.cancel(id) });
  }));
}
