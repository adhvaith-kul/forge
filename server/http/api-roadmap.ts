// Owner-facing roadmap API. The owner may do anything the contract allows the owner (docs/ORCHESTRATOR.md §2).
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import { LEVELS, STATUSES, type Roadmap, type Level, type Status, type LinkType } from '../core/roadmap.ts';

export function registerRoadmapRoutes(r: Router, deps: { store: Store; roadmap: Roadmap; bus: EventBus }) {
  const { store, roadmap, bus } = deps;
  const owner = { kind: 'owner' as const };
  const wrap = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { const s = (e as { status?: number }).status; throw s && !(e instanceof HttpError) ? new HttpError(s, (e as Error).message) : e; }
  };
  const changed = (projectId: string) => bus.emit({ type: 'roadmap.updated', projectId });
  const project = (id: string) => { if (!store.project(id)) throw new HttpError(404, 'Project not found.'); return id; };
  const itemProject = (id: string) => { const i = roadmap.item(id); if (!i || i.deletedAt) throw new HttpError(404, 'Roadmap item not found.'); return i.projectId; };
  const str = (v: unknown, n: string, max = 20_000) => { if (v === undefined) return undefined; if (typeof v !== 'string' || v.length > max) throw new HttpError(400, `${n} must be a string`); return v; };
  const list = (v: unknown, n: string) => { if (v === undefined) return undefined; if (!Array.isArray(v)) throw new HttpError(400, `${n} must be a list`); return v.map(x => String(x)); };

  r.get('/projects/:id/roadmap', ({ params }) => {
    const pid = project(params.id);
    const seen = roadmap.seenSeq(pid);
    return { tree: roadmap.tree(pid), nextUp: roadmap.nextUp(pid), lastSeq: roadmap.lastSeq(pid), seenSeq: seen,
      unseen: roadmap.events(pid, { afterSeq: seen }) };
  });
  r.get('/projects/:id/roadmap/events', ({ params, query }) => ({
    events: roadmap.events(project(params.id), { afterSeq: Number(query.get('after')) || 0, limit: Math.min(500, Number(query.get('limit')) || 200),
      discussionId: query.get('discussion') || undefined }),
  }));
  r.post('/projects/:id/roadmap/seen', ({ params, body }) => {
    const pid = project(params.id);
    roadmap.markSeen(pid, Number.isInteger(body.seq) ? body.seq : roadmap.lastSeq(pid));
    return { seenSeq: roadmap.seenSeq(pid) };
  });
  r.post('/projects/:id/roadmap/items', ({ params, body }) => wrap(() => {
    const pid = project(params.id);
    if (!LEVELS.includes(body.level)) throw new HttpError(400, `level must be one of ${LEVELS.join(', ')}`);
    const item = roadmap.add(pid, owner, { level: body.level as Level, parentId: body.parentId ?? null, title: str(body.title, 'title', 200) ?? '',
      summary: str(body.summary, 'summary'), acceptance: list(body.acceptance, 'acceptance'), afterId: body.afterId,
      status: body.status && STATUSES.includes(body.status) ? body.status as Status : undefined, reason: str(body.reason, 'reason', 300) });
    changed(pid);
    return item;
  }));
  r.patch('/roadmap/items/:id', ({ params, body }) => wrap(() => {
    const pid = itemProject(params.id);
    if (body.hasUi !== undefined && typeof body.hasUi !== 'boolean') throw new HttpError(400, 'hasUi must be true or false');
    if (body.needsTechDesign !== undefined && typeof body.needsTechDesign !== 'boolean') throw new HttpError(400, 'needsTechDesign must be true or false');
    const item = roadmap.update(params.id, owner, { title: str(body.title, 'title', 200), summary: str(body.summary, 'summary'),
      acceptance: list(body.acceptance, 'acceptance'), dependsOn: list(body.dependsOn, 'dependsOn'), hasUi: body.hasUi, needsTechDesign: body.needsTechDesign }, str(body.reason, 'reason', 300));
    changed(pid);
    return item;
  }));
  r.post('/roadmap/items/:id/move', ({ params, body }) => wrap(() => {
    const pid = itemProject(params.id);
    const item = roadmap.move(params.id, owner, { parentId: body.parentId, afterId: body.afterId }, str(body.reason, 'reason', 300));
    changed(pid);
    return item;
  }));
  r.post('/roadmap/items/:id/status', ({ params, body }) => wrap(() => {
    const pid = itemProject(params.id);
    if (!STATUSES.includes(body.status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
    const item = roadmap.setStatus(params.id, owner, body.status as Status, str(body.reason, 'reason', 300));
    changed(pid);
    return item;
  }));
  r.post('/roadmap/items/:id/links', ({ params, body }) => wrap(() => {
    const pid = itemProject(params.id);
    const types: LinkType[] = ['spec', 'design', 'tech', 'knowledge', 'message', 'ticket', 'pr', 'commit'];
    if (!types.includes(body.type)) throw new HttpError(400, `type must be one of ${types.join(', ')}`);
    const item = roadmap.addLink(params.id, owner, { type: body.type, ref: str(body.ref, 'ref', 500) ?? '', section: str(body.section, 'section', 500),
      version: Number.isInteger(body.version) ? body.version : undefined, note: str(body.note, 'note', 200) }, str(body.reason, 'reason', 300));
    changed(pid);
    return item;
  }));
  /** What a move to `status` still needs (empty list: allowed), so the UI can show it before the owner tries. */
  r.get('/roadmap/items/:id/gate', ({ params, query }) => wrap(() => {
    itemProject(params.id);
    const status = query.get('status') ?? 'ready';
    if (!STATUSES.includes(status as Status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
    return { status, missing: roadmap.gateCheck(params.id, status as Status) };
  }));
  /** Owner's explicit, audited override: Ready although approvals are missing (reason required; shown distinctly in history). */
  r.post('/roadmap/items/:id/ready-override', ({ params, body }) => wrap(() => {
    const pid = itemProject(params.id);
    const item = roadmap.markReadyWithoutApproval(params.id, str(body.reason, 'reason', 300) ?? '');
    changed(pid);
    return item;
  }));
  r.delete('/roadmap/items/:id', ({ params }) => wrap(() => {
    const pid = itemProject(params.id);
    roadmap.delete(params.id, owner, 'Removed by owner');
    changed(pid);
    return { ok: true };
  }));
  r.post('/roadmap/events/:id/undo', ({ params }) => wrap(() => {
    const item = roadmap.undo(params.id);
    changed(item.projectId);
    return item;
  }));
}
