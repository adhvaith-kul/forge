// Owner-facing CTO API (docs/ORCHESTRATOR.md §3.5, §8 O2): the CTO chat, settings and reset, and the CTO's memory
// (decisions, notes with their audit log, questions, status posts), which the owner can read and edit.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import type { CtoService } from '../orchestrator/cto/service.ts';
import type { CtoMemory } from '../orchestrator/cto/memory.ts';

export function registerCtoRoutes(r: Router, deps: { store: Store; bus: EventBus; cto: CtoService; memory: CtoMemory }) {
  const { store, bus, cto, memory } = deps;
  const wrap = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { const s = (e as { status?: number }).status; throw s && !(e instanceof HttpError) ? new HttpError(s, (e as Error).message) : e; }
  };
  const project = (id: string) => { if (!store.project(id)) throw new HttpError(404, 'Project not found.'); return id; };
  const text = (v: unknown, n: string) => { if (typeof v !== 'string') throw new HttpError(400, `${n} must be a string`); return v; };
  const changed = (projectId: string) => bus.emit({ type: 'cto.updated', projectId, what: 'memory' });
  const acceptanceList = (v: unknown) => {
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new HttpError(400, 'acceptance must be a list of strings');
    return v as string[];
  };

  r.get('/projects/:id/cto', ({ params }) => cto.view(project(params.id)));
  r.get('/projects/:id/cto/brief', ({ params }) => ({ brief: cto.brief(project(params.id)) }));
  r.get('/projects/:id/cto/events', ({ params, query }) => ({ events: memory.events(project(params.id), { limit: Math.min(500, Number(query.get('limit')) || 200) }) }));
  r.post('/projects/:id/cto/messages', ({ params, body }) => wrap(() => ({ message: cto.postOwnerMessage(project(params.id), text(body?.text, 'text')) })));
  r.post('/projects/:id/cto/reset', ({ params }) => wrap(async () => { await cto.reset(project(params.id)); return cto.view(params.id).session; }));
  r.patch('/projects/:id/cto/settings', ({ params, body }) => wrap(async () => {
    const pid = project(params.id);
    const st = await cto.updateSettings(pid, {
      model: body?.model === undefined ? undefined : text(body.model, 'model'),
      effort: body?.effort === undefined ? undefined : text(body.effort, 'effort'),
      maxCompactions: body?.maxCompactions,
      repoId: body?.repoId === undefined ? undefined : body.repoId === null ? null : text(body.repoId, 'repoId'),
    });
    return { model: st.model, effort: st.effort, maxCompactions: st.maxCompactions, repoId: st.repoId };
  }));

  // Questions: answered from the Review / Needs you inbox; the answer wakes the CTO.
  r.post('/cto/questions/:id/answer', ({ params, body }) => wrap(() => ({
    question: cto.answerQuestion(params.id, { option: body?.option === undefined || body.option === null ? undefined : Number(body.option),
      text: body?.text === undefined ? undefined : text(body.text, 'text'),
      // Relax an acceptance criterion (a blocking question, docs/ORCHESTRATOR.md §2.2a): the item's new criteria.
      acceptance: body?.acceptance === undefined ? undefined : acceptanceList(body.acceptance) }),
  })));

  // Owner edits to the CTO's memory are recorded like the CTO's own (decided_by / updated_by = owner, notes log).
  r.post('/projects/:id/cto/decisions', ({ params, body }) => wrap(() => {
    const pid = project(params.id);
    const d = memory.recordDecision(pid, { text: text(body?.text, 'text'), rationale: body?.rationale === undefined ? '' : text(body.rationale, 'rationale'),
      decidedBy: 'owner', pinned: body?.pinned === true, supersedes: body?.supersedes ? text(body.supersedes, 'supersedes') : undefined });
    changed(pid);
    return d;
  }));
  r.post('/cto/decisions/:id/pin', ({ params, body }) => wrap(() => {
    if (typeof body?.pinned !== 'boolean') throw new HttpError(400, 'pinned must be true or false');
    const d = memory.setPinned(params.id, body.pinned);
    changed(d.projectId);
    return d;
  }));
  r.put('/projects/:id/cto/notes/:key', ({ params, body }) => wrap(() => {
    const pid = project(params.id);
    const note = memory.writeNote(pid, params.key, text(body?.body, 'body'), 'owner');
    changed(pid);
    return { note };
  }));
  r.get('/projects/:id/cto/notes/log', ({ params }) => ({ log: memory.notesLog(project(params.id)) }));
}
