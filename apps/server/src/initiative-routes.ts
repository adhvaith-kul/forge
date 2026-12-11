import type { Hono } from 'hono';
import { z } from 'zod';
import {
  InitiativePatchInputSchema,
  PIPELINE_LIMITS,
  PlanRevisionSchema,
  StudioMessageInputSchema,
  TaskTrackSchema,
} from '#shared';
import type { Store } from '#store';
import type { StudioService } from '#studio';
import { sendClaiming } from './attachment-routes.ts';
import { optionalJson } from './task-routes.ts';

const ApprovePlanSchema = z
  .object({
    /** The plan that was reviewed. */
    planRevision: PlanRevisionSchema,
    tasks: z
      .array(
        z.object({
          title: z.string().trim().min(1).max(300),
          description: z.string().max(20_000).optional(),
          track: TaskTrackSchema.optional(),
          acceptanceCriteria: z.array(z.string().max(2_000)).max(50).optional(),
        }),
      )
      .max(PIPELINE_LIMITS.maxProposedTasks)
      .optional(),
  })
  .strict();

const ArchitectureRunSchema = z.object({ secondOpinion: z.boolean().optional() }).strict();

/** Studio: initiatives, messages, Scope → Architecture (+ Second Opinion) → Approve. */
export function mountInitiativeRoutes(app: Hono, { store, studio }: { store: Store; studio: StudioService }): void {
  app.get('/api/projects/:id/initiatives', (c) => {
    const projectId = c.req.param('id');
    return c.json({
      initiatives: store.listInitiatives(projectId),
      turns: studio.listTurns(projectId),
      sideChats: store.sideChats.listForProject(projectId),
      sideTurns: studio.listSideTurns(projectId),
    });
  });

  app.post('/api/projects/:id/initiatives', async (c) => {
    const body = (await c.req.json()) as { title: string; intent: string };
    const initiative = studio.createInitiative({
      projectId: c.req.param('id'),
      title: body.title,
      intent: body.intent,
    });
    return c.json({ initiative }, 201);
  });

  app.get('/api/initiatives/:id', (c) => {
    const initiative = store.getInitiative(c.req.param('id'));
    if (!initiative) return c.json({ error: 'Initiative not found' }, 404);
    const messages = store.listStudioMessages(initiative.id);
    return c.json({ initiative, messages });
  });

  app.post('/api/initiatives/:id/messages', async (c) => {
    const body = StudioMessageInputSchema.parse(await optionalJson(c));
    return c.json(await sendClaiming(c, body.attachments, () => studio.sendMessage({ initiativeId: c.req.param('id'), ...body })));
  });

  app.patch('/api/initiatives/:id', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    const { planRevision, ...patch } = InitiativePatchInputSchema.parse(await c.req.json());
    return c.json({ initiative: studio.updateInitiativePlan(c.req.param('id'), patch, planRevision) });
  });

  // Stops what the initiative's agents are answering or drafting; nothing of it is stored.
  app.post('/api/initiatives/:id/cancel', (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    return c.json(studio.cancelInitiativeTurn(c.req.param('id')));
  });

  // Pipeline: each route is exactly one model call (Architecture: two only with secondOpinion: true).
  app.post('/api/initiatives/:id/scope', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    return c.json(await studio.draftScope(c.req.param('id')));
  });

  app.post('/api/initiatives/:id/architecture', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    const body = ArchitectureRunSchema.parse(await optionalJson(c));
    return c.json(await studio.draftArchitecture(c.req.param('id'), body));
  });

  app.post('/api/initiatives/:id/second-opinion', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    return c.json(await studio.runSecondOpinion(c.req.param('id')));
  });

  // Legacy single passes (pre-pipeline clients).
  app.post('/api/initiatives/:id/deepen', async (c) => {
    return c.json(await studio.runDeepenPass(c.req.param('id')));
  });

  app.post('/api/initiatives/:id/challenge', async (c) => {
    return c.json(await studio.runChallengePass(c.req.param('id')));
  });

  app.post('/api/initiatives/:id/approve', async (c) => {
    const body = ApprovePlanSchema.parse(await optionalJson(c));
    return c.json(studio.approveInitiative(c.req.param('id'), body.planRevision, body.tasks));
  });
}
