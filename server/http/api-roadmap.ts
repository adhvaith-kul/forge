// Owner-facing roadmap API. The owner may do anything the contract allows the owner (docs/ORCHESTRATOR.md §2).
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import { LEVELS, PLAN_VIEWS, STATUSES, type Roadmap, type Level, type Status, type LinkType, type PlanView, type RoadmapEvent } from '../core/roadmap.ts';
import { parseSections, type Artifacts } from '../core/artifacts.ts';
import { acceptRoadmapProposal, rejectRoadmapProposal, type RoadmapApply, type RoadmapProposals } from '../core/roadmapProposals.ts';

/** A ticket as Plan's Ticket column shows it (the latest step ticket of an item). */
export interface ItemTicket { id: string; title: string; phase: string }

export interface RoadmapRouteDeps {
  store: Store; roadmap: Roadmap; bus: EventBus;
  /** Documents the owner can link (Plan's link pickers list their sections). */
  artifacts?: Artifacts;
  /** The project's tickets (Plan's Ticket column). */
  tickets?: (projectId: string) => { id: string; title: string; roadmapItemId: string; kind: string; state: { phase: string } }[];
  /**
   * The owner resolves a blocked item (docs/ORCHESTRATOR.md §2.2a, orchestrator/feedback.ts). A block with an open
   * question is resolved by answering that question (the same path as the Inbox); otherwise directly.
   */
  resolveBlock?: (itemId: string, body: { resolution: unknown; text?: string | null; acceptance?: string[] }) => unknown;
  /** Agents' roadmap proposals (core/roadmapProposals.ts): the owner may accept or reject any pending one. */
  proposals?: { list: RoadmapProposals; apply: RoadmapApply };
}

export function registerRoadmapRoutes(r: Router, deps: RoadmapRouteDeps) {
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

  /** Each event with `undoable`: whether the owner's Undo would be accepted now (Roadmap.undoable, the undo rules). */
  const withUndo = (pid: string, events: RoadmapEvent[]) => {
    const ok = roadmap.undoable(pid, events);
    return events.map(e => ({ ...e, undoable: ok.has(e.id) }));
  };
  /**
   * The whole roadmap in one call: the tree, Next up, unseen changes, and Plan's data — readiness of every item (gates,
   * Path to Ready, blocked by / blocks, views), the view counts, and each item's latest ticket.
   */
  r.get('/projects/:id/roadmap', ({ params }) => {
    const pid = project(params.id);
    const seen = roadmap.seenSeq(pid);
    const tree = roadmap.tree(pid);
    const readiness = roadmap.readiness(pid, tree);
    const views = Object.fromEntries(PLAN_VIEWS.map(v => [v, Object.values(readiness).filter(x => x.views.includes(v)).length])) as Record<PlanView, number>;
    const tickets: Record<string, ItemTicket> = {};
    for (const t of deps.tickets?.(pid) ?? []) if (t.kind !== 'docs') tickets[t.roadmapItemId] = { id: t.id, title: t.title, phase: t.state.phase };
    return { tree, nextUp: roadmap.nextUp(pid), lastSeq: roadmap.lastSeq(pid), seenSeq: seen,
      unseen: withUndo(pid, roadmap.events(pid, { afterSeq: seen })), readiness, views, tickets };
  });
  // Roadmap proposals (docs/ARCHITECTURE.md §6.8b): agents that are not their room's lead propose one roadmap tool call;
  // the lead decides in its turn, or the owner here (accepting runs the call as the owner's).
  r.get('/projects/:id/roadmap/proposals', ({ params, query }) => {
    const pid = project(params.id);
    if (!deps.proposals) return { proposals: [] };
    const status = query.get('status');
    return { proposals: deps.proposals.list.forProject(pid, status === 'pending' || status === 'accepted' || status === 'rejected' ? status : undefined) };
  });
  const decide = () => { if (!deps.proposals) throw new HttpError(501, 'Roadmap proposals are not available.'); return { store, proposals: deps.proposals.list, apply: deps.proposals.apply }; };
  r.post('/roadmap/proposals/:id/accept', ({ params }) => wrap(() => {
    const res = acceptRoadmapProposal(decide(), params.id, null);
    changed(res.proposal.projectId);
    return res;
  }));
  r.post('/roadmap/proposals/:id/reject', ({ params, body }) => wrap(() => {
    const proposal = rejectRoadmapProposal(decide(), params.id, null, str(body?.reason, 'reason', 2000)?.trim() ?? '');
    changed(proposal.projectId);
    return { proposal };
  }));
  r.get('/projects/:id/roadmap/events', ({ params, query }) => {
    const pid = project(params.id);
    return { events: withUndo(pid, roadmap.events(pid, { afterSeq: Number(query.get('after')) || 0, limit: Math.min(500, Number(query.get('limit')) || 200),
      discussionId: query.get('discussion') || undefined })) };
  });
  /**
   * Owner: Mark Ready for several items. Each item is marked on its own through the gates (a UI item not Designed yet is
   * marked Designed first); the result lists every item with ok, or the exact refusal.
   */
  r.post('/projects/:id/roadmap/ready', ({ params, body }) => wrap(() => {
    const pid = project(params.id);
    const ids = list(body.ids, 'ids') ?? [];
    if (!ids.length) throw new HttpError(400, 'ids must list at least one item');
    if (ids.length > 500) throw new HttpError(400, 'At most 500 items at once');
    const results = roadmap.markReadyMany(pid, ids, str(body.reason, 'reason', 300));
    if (results.some(x => x.ok)) changed(pid);
    return { results };
  }));
  /** Documents the owner can link an item to (spec, design, technical design), with their section paths (headings of the latest version). */
  r.get('/projects/:id/roadmap/link-targets', ({ params }) => {
    const pid = project(params.id);
    const a = deps.artifacts;
    if (!a) return { documents: [] };
    return {
      documents: a.list(pid).filter(d => d.kind === 'spec' || d.kind === 'design' || d.kind === 'tech').map(d => {
        const head = d.headVersionId ? a.version(d.headVersionId) : undefined;
        const approved = d.approvedVersionId ? a.version(d.approvedVersionId) : undefined;
        return { id: d.id, title: d.title, kind: d.kind, headNumber: head?.number ?? null, approvedNumber: approved?.number ?? null,
          sections: head ? parseSections(head.content).map(x => x.path) : [] };
      }),
    };
  });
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
  /** Owner: resolve a blocked item — { resolution: clarify | relax | change_approach | drop, text?, acceptance? } (§2.2a). */
  r.post('/roadmap/items/:id/resolve-block', ({ params, body }) => wrap(() => {
    const pid = itemProject(params.id);
    if (!deps.resolveBlock) throw new HttpError(501, 'Resolving blocks is not available.');
    const out = deps.resolveBlock(params.id, { resolution: body?.resolution, text: str(body?.text, 'text', 4000) ?? null, acceptance: list(body?.acceptance, 'acceptance') });
    changed(pid);
    return { item: roadmap.item(params.id), result: out };
  }));
  r.delete('/roadmap/items/:id', ({ params }) => wrap(() => {
    const pid = itemProject(params.id);
    const { eventId } = roadmap.delete(params.id, owner, 'Removed by owner');
    changed(pid);
    return { ok: true, eventId };
  }));
  r.post('/roadmap/events/:id/undo', ({ params }) => wrap(() => {
    const item = roadmap.undo(params.id);
    changed(item.projectId);
    return item;
  }));
}
