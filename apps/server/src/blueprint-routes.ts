import crypto from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { BlueprintKindSchema, MOCKUP_FRAME_CSP } from '#shared';
import type { Store } from '#store';
import type { StudioService } from '#studio';
import { optionalJson } from './task-routes.ts';

/** Bounded, short-lived mockup preview tickets (TigerStyle: nothing unbounded). */
export const MOCKUP_TICKET_TTL_MS = 10 * 60_000;
export const MAX_MOCKUP_TICKETS = 64;

const SaveDocSchema = z.object({
  initiativeId: z.string().nullish(),
  kind: BlueprintKindSchema,
  slug: z.string().min(1),
  title: z.string().min(1),
  content: z.string(),
  summary: z.string().optional(),
  approve: z.boolean().optional(),
  /** The version the content was made from; absent = a new document. */
  baseVersion: z.number().int().positive().optional(),
});

const ApproveDocSchema = z.object({ version: z.number().int().positive().optional() }).strict();

/**
 * Blueprint docs and sandboxed mockups. Every document write goes through the studio (and so the BlueprintWriter):
 * this module only reads the store, and approves mockups, which are not Blueprint content.
 */
export function mountBlueprintRoutes(app: Hono, { store, studio }: { store: Store; studio: StudioService }): void {
  /** Approved files that are not in the repo yet. */
  const pendingFiles = (projectId: string) => store.listQueuedBlueprintFiles(projectId).length;

  // Short-lived opaque tickets for sandboxed HTML mockup iframes (swept on every creation, capped).
  const mockupTickets = new Map<string, { html: string; expiresAt: number }>();
  const issueMockupTicket = (html: string): string => {
    const now = Date.now();
    for (const [t, entry] of mockupTickets) if (entry.expiresAt <= now) mockupTickets.delete(t);
    while (mockupTickets.size >= MAX_MOCKUP_TICKETS) {
      const oldest = mockupTickets.keys().next().value; // Map iterates in insertion order
      if (oldest === undefined) break;
      mockupTickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(16).toString('hex');
    mockupTickets.set(ticket, { html, expiresAt: now + MOCKUP_TICKET_TTL_MS });
    return ticket;
  };

  app.get('/api/projects/:id/blueprint', (c) => {
    const kindParam = c.req.query('kind');
    const kind = kindParam ? BlueprintKindSchema.parse(kindParam) : undefined;
    return c.json({
      docs: store.listBlueprintDocs(c.req.param('id'), kind),
      mockups: store.listMockups(c.req.param('id')),
      pendingFiles: pendingFiles(c.req.param('id')),
    });
  });

  app.post('/api/projects/:id/blueprint', async (c) => {
    const { baseVersion, ...input } = SaveDocSchema.parse(await optionalJson(c));
    const doc = studio.saveBlueprintDoc({ projectId: c.req.param('id'), ...input, base: baseVersion ?? 'new' });
    return c.json({ doc }, 201);
  });

  app.get('/api/blueprint/:docId/versions', (c) => {
    return c.json({ versions: store.listBlueprintVersions(c.req.param('docId')) });
  });

  app.post('/api/blueprint/:docId/approve', async (c) => {
    const docId = c.req.param('docId');
    // Without a version (older clients) the current one is approved.
    const { version } = ApproveDocSchema.parse(await optionalJson(c));
    // `version` is the version the approver saw. Check and approve run in one synchronous step, so a newer
    // version saved in the meantime is refused instead of being approved unseen.
    const current = store.getBlueprintDoc(docId);
    if (!current) return c.json({ error: 'Blueprint doc not found' }, 404);
    if (version !== undefined && current.version !== version) {
      return c.json({ error: `This document changed to v${current.version}. Review v${current.version} before approving.` }, 409);
    }
    return c.json({ doc: studio.approveBlueprintDoc(docId, version) });
  });

  app.post('/api/projects/:id/blueprint/import', (c) => {
    return c.json({ docs: studio.importRepoBlueprints(c.req.param('id')) });
  });

  app.post('/api/projects/:id/blueprint/write-files', (c) => {
    const projectId = c.req.param('id');
    studio.writeBlueprintFiles(projectId);
    return c.json({ pendingFiles: pendingFiles(projectId) });
  });

  app.get('/api/projects/:id/blueprint/search', (c) => {
    const q = c.req.query('q') ?? '';
    return c.json({ hits: store.searchBlueprint(c.req.param('id'), q) });
  });

  app.post('/api/projects/:id/mockups', async (c) => {
    const body = (await c.req.json()) as {
      docId: string;
      slug: string;
      title: string;
      html: string;
      summary?: string;
      approved?: boolean;
    };
    const mockup = studio.saveMockup({ ...body, projectId: c.req.param('id') });
    return c.json({ mockup }, 201);
  });

  app.post('/api/mockups/:id/approve', (c) => {
    const mockup = store.approveMockup(c.req.param('id'));
    if (!mockup) return c.json({ error: 'Mockup not found' }, 404);
    return c.json({ mockup });
  });

  app.post('/api/mockups/:id/frame', (c) => {
    const mockup = store.getMockup(c.req.param('id'));
    if (!mockup) return c.json({ error: 'Mockup not found' }, 404);
    const ticket = issueMockupTicket(mockup.html);
    return c.json({ url: `/mockup-frame/${ticket}` });
  });

  app.get('/mockup-frame/:ticket', (c) => {
    const entry = mockupTickets.get(c.req.param('ticket'));
    if (!entry || entry.expiresAt < Date.now()) {
      mockupTickets.delete(c.req.param('ticket'));
      return c.text('Mockup preview expired.', 404);
    }
    c.header('Content-Security-Policy', MOCKUP_FRAME_CSP);
    c.header('X-Content-Type-Options', 'nosniff');
    return c.html(entry.html);
  });
}
