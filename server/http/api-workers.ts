// Owner-facing API for workers and reviewers (docs/ORCHESTRATOR.md §6, §8 O3): the project's orchestrator settings
// (reviewers, merge policy, protected paths, check commands, worker limits, sandbox network) with their change log,
// each ticket's outputs, checks, reviews and merge readiness, and the owner's ticket actions (resume, needs owner).
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import type { Tickets } from '../orchestrator/tickets.ts';
import type { TicketController } from '../orchestrator/controller.ts';
import type { OrchSettingsStore } from '../orchestrator/settings.ts';

export function registerWorkerRoutes(r: Router, deps: {
  store: Store; bus: EventBus; tickets: Tickets; controller: TicketController; settings: OrchSettingsStore; openrouterReady: () => Promise<boolean>;
}) {
  const { store, bus, tickets, controller, settings } = deps;
  const wrap = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { const s = (e as { status?: number }).status; throw s && !(e instanceof HttpError) ? new HttpError(s, (e as Error).message) : e; }
  };
  const project = (id: string) => { if (!store.project(id)) throw new HttpError(404, 'project not found'); return id; };
  const ticket = (id: string) => { const t = tickets.get(id); if (!t) throw new HttpError(404, 'ticket not found'); return t; };

  r.get('/projects/:id/orchestrator/settings', ({ params }) => settings.get(project(params.id)));
  r.patch('/projects/:id/orchestrator/settings', ({ params, body }) => wrap(async () => {
    const pid = project(params.id);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send the settings to change as an object.');
    const out = settings.update(pid, body, { openrouterReady: await deps.openrouterReady() });
    bus.emit({ type: 'cto.updated', projectId: pid, what: 'settings' });
    return out;
  }));
  r.get('/projects/:id/orchestrator/settings/log', ({ params }) => ({ log: settings.log(project(params.id)) }));

  r.get('/tickets/:id/work', ({ params }) => { const t = ticket(params.id); return { ticket: t, attempts: tickets.attempts(t.id), ...controller.view(t.id) }; });
  r.get('/projects/:id/merges', ({ params, query }) => {
    const status = query.get('status');
    return { merges: controller.merges(project(params.id), status === 'ready_to_merge' || status === 'awaiting_owner' ? status : undefined) };
  });
  /** The owner ends any pause (stopped workers, waiting for them, failed reviews, usage limits). */
  r.post('/tickets/:id/resume', ({ params }) => wrap(() => {
    const t = ticket(params.id);
    if (!t.state.paused) throw new HttpError(409, 'This ticket is not paused.');
    controller.resume(t.id);
    return tickets.get(t.id);
  }));
  r.post('/tickets/:id/needs-owner', ({ params, body }) => wrap(() => {
    const t = ticket(params.id);
    if (typeof body?.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
    return tickets.setNeedsOwner(t.id, body.on);
  }));
}
