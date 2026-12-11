import type { Hono } from 'hono';
import { z } from 'zod';
import type { ContextEngine } from '#context';
import { assert, type ServerEvent } from '#shared';
import type { Store } from '#store';
import { optionalJson } from './task-routes.ts';

export interface SessionRoutesDeps {
  store: Store;
  context: ContextEngine;
  broadcast: (event: ServerEvent) => void;
}

const VaultQuerySchema = z.object({
  handle: z.string().optional(),
  query: z.string().optional(),
  startLine: z.number().optional(),
  endLine: z.number().optional(),
  /** The session whose context is being inspected: it decides which entries are there. */
  sessionId: z.string().optional(),
});

/** The Sacred Inbox, the Context Engine's `/context` grid API, the vault, and local zero-telemetry observability. */
export function mountSessionRoutes(app: Hono, { store, context, broadcast }: SessionRoutesDeps): void {
  // Sacred Inbox
  app.get('/api/projects/:id/inbox', (c) => {
    const includeResolved = c.req.query('all') === '1';
    return c.json({ items: store.listInbox(c.req.param('id'), includeResolved) });
  });

  // Context Engine & /context Visual Grid API
  app.get('/api/projects/:id/sessions', (c) => {
    const sessions = store.listSessions(c.req.param('id')).map((s) => context.snapshot(s.id));
    return c.json({ sessions });
  });

  app.get('/api/sessions/:id/context', (c) => {
    return c.json({ snapshot: context.snapshot(c.req.param('id')) });
  });

  app.post('/api/sessions/:id/context/pin', async (c) => {
    const { itemId, pinned } = (await c.req.json()) as { itemId: string; pinned: boolean };
    const snapshot = context.pinItem(c.req.param('id'), itemId, pinned);
    broadcast({ type: 'context.updated', projectId: snapshot.projectId, sessionId: snapshot.sessionId, snapshot });
    return c.json({ snapshot });
  });

  app.post('/api/sessions/:id/context/prune-item', async (c) => {
    const { itemId } = (await c.req.json()) as { itemId: string };
    const result = context.pruneItem(c.req.param('id'), itemId);
    broadcast({ type: 'context.updated', projectId: result.snapshot.projectId, sessionId: result.sessionId, snapshot: result.snapshot });
    return c.json(result);
  });

  app.post('/api/sessions/:id/context/epoch-prune', (c) => {
    const result = context.runEpochPrune(c.req.param('id'));
    broadcast({ type: 'context.updated', projectId: result.snapshot.projectId, sessionId: result.sessionId, snapshot: result.snapshot });
    return c.json(result);
  });

  app.get('/api/sessions/:id/context/handoff-preview', (c) => {
    return c.json({ preview: context.previewHandoff(c.req.param('id')) });
  });

  app.post('/api/sessions/:id/context/handoff', (c) => {
    const result = context.rotateHandoff(c.req.param('id'));
    broadcast({ type: 'context.updated', projectId: result.snapshot.projectId, sessionId: result.snapshot.sessionId, snapshot: result.snapshot });
    return c.json(result);
  });

  app.post('/api/projects/:id/vault/query', async (c) => {
    const { sessionId, ...params } = VaultQuerySchema.parse(await optionalJson(c));
    const projectId = c.req.param('id');
    assert(sessionId === undefined || store.getSession(sessionId)?.projectId === projectId, 'SESSION_NOT_FOUND', `Session ${sessionId} is not of this project`);
    return c.json({ result: context.vault.query(projectId, params, sessionId === undefined ? null : store.sideChatOf(sessionId)) });
  });

  // Local Zero-Telemetry Observability
  app.get('/api/projects/:id/observability', (c) => {
    return c.json({ summary: store.getObservabilitySummary(c.req.param('id')) });
  });
}
