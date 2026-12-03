// Owner-facing orchestrator API (O1): work mode, the org chart's nodes, raw agent events, and tickets (read-only).
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import type { AgentSupervisor } from '../orchestrator/supervisor.ts';
import type { Ticket, Tickets } from '../orchestrator/tickets.ts';
import type { AgentNode } from '../orchestrator/types.ts';
import type { OutputTimelineEntry, TicketContext, TicketLatest } from '../orchestrator/nodeView.ts';

/** Typed reasons an owner message to an agent is refused. */
export type AgentMessageRefusal = 'empty' | 'too_long' | 'not_root' | 'not_live' | 'busy' | 'work_mode_off';

export function registerOrchestratorRoutes(r: Router, deps: {
  store: Store; bus: EventBus; supervisor: AgentSupervisor; tickets: Tickets;
  /** The CTO's chat (its messages go through the CTO's own queue and memory, never straight into its process). */
  ctoMessage?: (projectId: string, text: string) => unknown;
  /** The org chart's view: explicit facts from the ticket procedure added to nodes and tickets (orchestrator/nodeView.ts). */
  view?: {
    nodes(nodes: AgentNode[]): AgentNode[];
    ticket(t: Ticket): Ticket & { latest: TicketLatest } & TicketContext;
    /** GET /tickets/:id: every output's commit, checks and reviews with findings, and the QA runs. */
    detail?(t: Ticket): { outputs: OutputTimelineEntry[]; qaRuns: unknown[] };
  };
}) {
  const { store, bus, supervisor, tickets } = deps;
  const agents = supervisor.store;
  const project = (id: string) => { const p = store.project(id); if (!p) throw new HttpError(404, 'project not found'); return p; };
  const node = (id: string) => { const n = agents.node(id); if (!n) throw new HttpError(404, 'agent not found'); return n; };

  r.get('/projects/:id/agents', ({ params }) => {
    const p = project(params.id);
    const nodes = agents.nodes(p.id);
    return { workMode: p.workMode, nodes: deps.view ? deps.view.nodes(nodes) : nodes, running: supervisor.running().filter(id => agents.node(id)?.projectId === p.id) };
  });

  r.get('/agents/:id/events', ({ params, query }) => {
    const n = node(params.id);
    const events = agents.events(n.rootId, Number(query.get('after')) || 0, Math.min(2000, Number(query.get('limit')) || 500));
    return { rootId: n.rootId, events };
  });

  /**
   * The owner writes to a running worker, reviewer or the CTO. Recorded as an input event (shown in the transcript).
   * Refused with a typed `code` when the agent can't take it. A worker's reply turn is part of its conversation: any
   * changes it makes belong to its next output (the ticket procedure is unchanged).
   */
  r.post('/agents/:id/messages', ({ params, body }) => {
    const n = node(params.id);
    const refuse = (status: number, code: AgentMessageRefusal, msg: string) => { throw new HttpError(status, msg, code); };
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text) refuse(400, 'empty', 'Message is empty.');
    if (text.length > 20_000) refuse(400, 'too_long', 'Messages are limited to 20000 characters.');
    if (n.externalKey !== 'root') refuse(409, 'not_root', 'Sub-agents take messages only from the agent that started them.');
    if (!store.project(n.projectId)?.workMode) refuse(409, 'work_mode_off', 'Work mode is off for this project.');
    if (n.kind === 'cto') {
      if (!deps.ctoMessage) refuse(409, 'not_live', 'The CTO chat is not available.');
      return { sent: true, via: 'cto_chat', message: deps.ctoMessage!(n.projectId, text) };
    }
    if (!supervisor.isRunning(n.id)) refuse(409, 'not_live', `${n.name} is not running (${n.state}).`);
    if (supervisor.busy(n.id)) refuse(409, 'busy', `${n.name} is in the middle of a turn; send your message when it ends.`);
    if (!supervisor.send(n.id, text, 'owner')) refuse(409, 'not_live', `${n.name} is not running.`);
    return { sent: true, via: 'agent' };
  });

  /** The owner dismisses a failed agent from Needs you (recorded as an event; the node keeps its history). */
  r.post('/agents/:id/dismiss', ({ params }) => {
    const n = node(params.id);
    if (n.externalKey !== 'root') throw new HttpError(400, 'Only top-level agents are dismissed.');
    agents.ingest(n.id, n.projectId, 'al', 'dismissed', {});
    return { dismissedAt: agents.node(n.id)!.dismissedAt };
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

  r.get('/projects/:id/tickets', ({ params }) => {
    const list = tickets.list(project(params.id).id);
    return { tickets: deps.view ? list.map(t => deps.view!.ticket(t)) : list };
  });
  r.get('/tickets/:id', ({ params }) => {
    const t = tickets.get(params.id);
    if (!t) throw new HttpError(404, 'ticket not found');
    const view = deps.view;
    return { ticket: view ? view.ticket(t) : t, attempts: tickets.attempts(t.id), log: tickets.log(t.id), ...(view?.detail ? view.detail(t) : {}) };
  });
  r.post('/tickets/:id/cancel', async ({ params }) => {
    const t = tickets.get(params.id);
    if (!t) throw new HttpError(404, 'ticket not found');
    if (t.state.phase === 'merged' || t.state.phase === 'cancelled') throw new HttpError(409, `Ticket is already ${t.state.phase}.`);
    const { ticket, effects } = tickets.apply(t.id, { type: 'cancel' }, 'owner');
    for (const fx of effects) {
      if (fx.type === 'stop_worker') {
        const a = tickets.attempt(t.id, fx.attempt);
        if (a?.workerNodeId && supervisor.isRunning(a.workerNodeId)) await supervisor.stop(a.workerNodeId);
      }
    }
    bus.emit({ type: 'ticket.updated', projectId: t.projectId, ticketId: t.id });
    return { ticket: deps.view ? deps.view.ticket(ticket) : ticket };
  });
}
