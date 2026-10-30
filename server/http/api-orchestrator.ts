// Owner-facing orchestrator API (O1): work mode, the org chart's nodes, raw agent events, and tickets (read-only).
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import type { AgentSupervisor } from '../orchestrator/supervisor.ts';
import type { Tickets } from '../orchestrator/tickets.ts';

export function registerOrchestratorRoutes(r: Router, deps: { store: Store; bus: EventBus; supervisor: AgentSupervisor; tickets: Tickets }) {
  const { store, bus, supervisor, tickets } = deps;
  const agents = supervisor.store;
  const project = (id: string) => { const p = store.project(id); if (!p) throw new HttpError(404, 'project not found'); return p; };
  const node = (id: string) => { const n = agents.node(id); if (!n) throw new HttpError(404, 'agent not found'); return n; };

  r.get('/projects/:id/agents', ({ params }) => {
    const p = project(params.id);
    return { workMode: p.workMode, nodes: agents.nodes(p.id), running: supervisor.running().filter(id => agents.node(id)?.projectId === p.id) };
  });

  r.get('/agents/:id/events', ({ params, query }) => {
    const n = node(params.id);
    const events = agents.events(n.rootId, Number(query.get('after')) || 0, Math.min(2000, Number(query.get('limit')) || 500));
    return { rootId: n.rootId, events };
  });

  r.post('/agents/:id/stop', async ({ params }) => {
    const n = node(params.id);
    return { stopped: await supervisor.stop(n.rootId, 'owner') };
  });

  /** Turning work mode off stops the project's running agents (recorded as stopped, never as failures). */
  r.post('/projects/:id/work-mode', async ({ params, body }) => {
    const p = project(params.id);
    if (typeof body?.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
    const updated = store.setWorkMode(p.id, body.on);
    let stopped = 0;
    if (!body.on) {
      const mine = supervisor.running().filter(id => agents.node(id)?.projectId === p.id);
      await Promise.all(mine.map(id => supervisor.stop(id, 'owner')));
      stopped = mine.length;
    }
    bus.emit({ type: 'work_mode.updated', projectId: p.id, on: updated.workMode });
    return { workMode: updated.workMode, stopped };
  });

  r.get('/projects/:id/tickets', ({ params }) => ({ tickets: tickets.list(project(params.id).id) }));
  r.get('/tickets/:id', ({ params }) => {
    const t = tickets.get(params.id);
    if (!t) throw new HttpError(404, 'ticket not found');
    return { ticket: t, attempts: tickets.attempts(t.id), log: tickets.log(t.id) };
  });
}
