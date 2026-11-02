// Owner-facing API for workers and reviewers (docs/ORCHESTRATOR.md §6, §8 O3): the project's orchestrator settings
// (reviewers, merge policy, protected paths, check commands, worker limits, sandbox network) with their change log,
// each ticket's outputs, checks, reviews and merge readiness, and the owner's ticket actions (resume, needs owner),
// plus merging (§8 O4): the owner's approve/reject bound to the commit SHA, revert, and the project's merge feed.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import type { Tickets } from '../orchestrator/tickets.ts';
import { SAME_MODEL_NOTE, type TicketController } from '../orchestrator/controller.ts';
import type { OrchSettingsStore, OrchSettings } from '../orchestrator/settings.ts';
import type { MergeExecutor } from '../orchestrator/merger.ts';
import { sameModel } from '../orchestrator/cto/tools.ts';

export function registerWorkerRoutes(r: Router, deps: {
  store: Store; bus: EventBus; tickets: Tickets; controller: TicketController; settings: OrchSettingsStore; merger: MergeExecutor; openrouterReady: () => Promise<boolean>; dataDir?: string;
}) {
  const { store, bus, tickets, controller, settings, merger } = deps;
  /** Information only (the owner decides, §6.4): a selected reviewer that runs on a model workers in this project used. */
  const withNotes = (pid: string, s: OrchSettings) => {
    const models = (tickets.db.prepare('SELECT DISTINCT a.model FROM ticket_attempts a JOIN tickets t ON t.id=a.ticket_id WHERE t.project_id=? AND a.model IS NOT NULL').all(pid) as { model: string }[]).map(r => r.model);
    const same = s.reviewers.filter(r => models.some(m => sameModel(m, r.model)));
    return { ...s, notes: same.map(r => `The ${r.kind} reviewer (${r.model}) runs on a model your workers use. ${SAME_MODEL_NOTE}`) };
  };
  const wrap = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { const s = (e as { status?: number }).status; throw s && !(e instanceof HttpError) ? new HttpError(s, (e as Error).message) : e; }
  };
  const project = (id: string) => { if (!store.project(id)) throw new HttpError(404, 'Project not found.'); return id; };
  const ticket = (id: string) => { const t = tickets.get(id); if (!t) throw new HttpError(404, 'Ticket not found.'); return t; };

  r.get('/projects/:id/orchestrator/settings', ({ params }) => { const pid = project(params.id); return withNotes(pid, settings.get(pid)); });
  r.patch('/projects/:id/orchestrator/settings', ({ params, body }) => wrap(async () => {
    const pid = project(params.id);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send the settings to change as an object.');
    const out = settings.update(pid, body, { openrouterReady: await deps.openrouterReady(), dataDir: deps.dataDir });
    bus.emit({ type: 'cto.updated', projectId: pid, what: 'settings' });
    controller.reevaluate(pid);
    return withNotes(pid, out);
  }));
  r.get('/projects/:id/orchestrator/settings/log', ({ params }) => ({ log: settings.log(project(params.id)) }));

  r.get('/tickets/:id/work', ({ params }) => { const t = ticket(params.id); return { ticket: t, attempts: tickets.attempts(t.id), ...controller.view(t.id) }; });
  /**
   * The ticket's change for the owner (Build › Tickets › Changes; orchestrator/ticketDiff.ts): the file list of
   * `diff <base>...<commit>` (three-dot: against the merge base with the current base branch, or with the base just
   * before its merge once merged). `?commit=` picks one of the ticket's outputs. Each file's patch loads on its own.
   */
  r.get('/tickets/:id/diff', ({ params, query }) => wrap(() => controller.diff(ticket(params.id).id, query.get('commit'))));
  r.get('/tickets/:id/diff/file', ({ params, query }) => wrap(() => {
    const t = ticket(params.id);
    const file = query.get('path');
    if (!file) throw new HttpError(400, 'path is required');
    return controller.diffFile(t.id, query.get('commit'), file);
  }));
  /** The reviewers the ticket's current output needs: the owner's selection and the explicit review rules' reviewers. */
  r.get('/tickets/:id/reviewers', ({ params }) => wrap(async () => ({ reviewers: await controller.requiredReviewers(ticket(params.id).id) })));
  /** Every merge candidate of the project, newest first (the "merged by CTO" feed included), and where merged work lives. */
  r.get('/projects/:id/merges', ({ params, query }) => wrap(async () => {
    const pid = project(params.id);
    const status = query.get('status');
    const rows = merger.list(pid).filter(m => !status || m.status === status);
    let base: Awaited<ReturnType<TicketController['base']>>;
    try { base = await controller.base(pid); } catch { base = undefined; }
    return {
      merges: rows.map(m => merger.card(m)),
      base: base ? { branch: base.branch, clonePath: base.clonePath, tip: base.tip, syncedSha: base.syncedSha, aheadOfSynced: base.aheadOfSynced, behindSynced: base.behindSynced,
        pullCommand: `git pull "${base.clonePath}" ${base.branch}` } : null,
    };
  }));
  /** The owner's decision on the change waiting to merge, bound to its commit SHA. Approve runs the merge in the project's queue. */
  r.post('/tickets/:id/merge', ({ params, body }) => wrap(async () => {
    const t = ticket(params.id);
    if (body?.decision !== 'approve' && body?.decision !== 'reject') throw new HttpError(400, 'decision must be approve or reject');
    if (typeof body.commitSha !== 'string' || !/^[0-9a-f]{7,64}$/.test(body.commitSha)) throw new HttpError(400, 'commitSha (the change you reviewed) is required');
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 4000)) throw new HttpError(400, 'note must be text (max 4000 characters)');
    const { merge } = await merger.ownerDecide(t.id, { decision: body.decision, commitSha: body.commitSha, note: body.note });
    return { merge: merger.card(merge), ticket: tickets.get(t.id) };
  }));
  r.post('/tickets/:id/revert', ({ params }) => wrap(async () => {
    const t = ticket(params.id);
    return { merge: merger.card(await merger.revert(t.id)), ticket: tickets.get(t.id) };
  }));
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
    const out = tickets.setNeedsOwner(t.id, body.on);
    controller.reevaluate(t.projectId);
    return out;
  }));
}
