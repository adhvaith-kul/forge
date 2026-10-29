// Routes for documents (artifacts), knowledge, briefing and discussion finalization.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { Artifacts } from '../core/artifacts.ts';
import { KB_KINDS, proposalsFromSynthesis, type Knowledge, type KbKind } from '../core/knowledge.ts';
import { buildBriefing } from '../core/briefing.ts';
import type { EventBus } from '../core/events.ts';

export interface KnowledgeDeps { store: Store; artifacts: Artifacts; kb: Knowledge; bus: EventBus }

/** Turn the discussion's wrap-up synthesis into proposed knowledge items (once, no model call). */
export function harvestSynthesis(deps: KnowledgeDeps, discussionId: string): number {
  const { store, kb } = deps;
  const d = store.discussion(discussionId);
  if (!d?.synthesisMessageId) return 0;
  const key = `harvested:${d.id}:${d.synthesisMessageId}`;
  if (store.db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) return 0;
  const msg = store.message(d.synthesisMessageId)!;
  const group = store.group(d.groupId)!;
  const items = proposalsFromSynthesis(msg.text);
  store.tx(() => {
    for (const i of items) {
      kb.create({ projectId: group.projectId, kind: i.kind, title: i.title, body: i.body, proposedBy: msg.participantId ?? 'synthesis',
        discussionId: d.id, evidence: [{ type: 'message', ref: msg.id, note: 'wrap-up synthesis' }] });
    }
    store.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify({ count: items.length }));
  });
  if (items.length) deps.bus.emit({ type: 'kb.updated', projectId: group.projectId });
  return items.length;
}

export function registerKnowledgeRoutes(r: Router, deps: KnowledgeDeps) {
  const { store, artifacts, kb, bus } = deps;
  const must = <T>(v: T | undefined, what: string): T => { if (!v) throw new HttpError(404, `${what} not found`); return v; };
  const text = (v: unknown, name: string, max = 500_000) => {
    if (typeof v !== 'string') throw new HttpError(400, `${name} must be a string`);
    if (v.length > max) throw new HttpError(400, `${name} is too long`);
    return v;
  };
  const changed = (artifactId: string) => {
    const a = artifacts.get(artifactId);
    if (a) bus.emit({ type: 'artifact.updated', projectId: a.projectId, artifactId: a.id, discussionId: a.discussionId ?? undefined });
  };
  const wrap = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { const s = (e as { status?: number }).status; throw s ? new HttpError(s, (e as Error).message) : e; }
  };

  // ---------- documents ----------
  r.get('/projects/:id/documents', ({ params, query }) => {
    must(store.project(params.id), 'project');
    return {
      documents: artifacts.list(params.id, { groupId: query.get('group') ?? undefined }).map(a => ({
        ...a, headNumber: artifacts.version(a.headVersionId!)?.number, approvedNumber: a.approvedVersionId ? artifacts.version(a.approvedVersionId)?.number : null,
        pendingProposals: artifacts.proposals(a.id, 'pending').length,
      })),
    };
  });
  r.post('/projects/:id/documents', ({ params, body }) => {
    must(store.project(params.id), 'project');
    const res = artifacts.create({ projectId: params.id, groupId: body.groupId ?? null, discussionId: body.discussionId ?? null,
      title: text(body.title ?? 'Untitled', 'title', 200), content: text(body.content ?? '', 'content'), authorKind: 'owner' });
    changed(res.artifact.id);
    return res;
  });
  r.get('/documents/:id', ({ params }) => {
    const a = must(artifacts.get(params.id), 'document');
    return { document: a, head: artifacts.head(a.id), approved: artifacts.approved(a.id) ?? null,
      versions: artifacts.versions(a.id).map(v => ({ ...v, content: undefined })), proposals: artifacts.proposals(a.id) };
  });
  r.patch('/documents/:id', ({ params, body }) => {
    must(artifacts.get(params.id), 'document');
    const a = artifacts.rename(params.id, text(body.title, 'title', 200));
    changed(a.id);
    return a;
  });
  r.get('/documents/:id/versions/:vid', ({ params }) => must(artifacts.version(params.vid), 'version'));
  r.post('/documents/:id/edit', ({ params, body }) => wrap(() => {
    const v = artifacts.ownerEdit(params.id, text(body.content, 'content'), { baseVersionId: body.baseVersionId, note: body.note });
    changed(params.id);
    return v;
  }));
  r.post('/documents/:id/versions/:vid/approve', ({ params }) => wrap(() => { const v = artifacts.approveVersion(params.vid); changed(params.id); return v; }));
  r.post('/documents/:id/versions/:vid/restore', ({ params }) => wrap(() => { const v = artifacts.restore(params.vid); changed(params.id); return v; }));
  r.get('/documents/:id/export', ({ params, query, res }) => {
    const a = must(artifacts.get(params.id), 'document');
    const v = query.get('which') === 'approved' ? must(artifacts.approved(a.id), 'approved version') : artifacts.head(a.id);
    const name = `${a.title.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'document'}-v${v.number}.md`;
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });
    res.end(v.content);
  });
  r.get('/proposals/:id/preview', ({ params }) => wrap(() => artifacts.previewProposal(params.id)));
  r.post('/proposals/:id/accept', ({ params, body }) => wrap(() => {
    const p = must(artifacts.proposal(params.id), 'proposal');
    const v = artifacts.accept(p.id, { editedText: typeof body?.editedText === 'string' ? body.editedText : undefined });
    changed(p.artifactId);
    return v;
  }));
  r.post('/proposals/:id/reject', ({ params }) => wrap(() => {
    const p = artifacts.reject(params.id);
    changed(p.artifactId);
    return p;
  }));

  // ---------- knowledge ----------
  r.get('/projects/:id/knowledge', ({ params }) => {
    must(store.project(params.id), 'project');
    return { items: kb.list(params.id) };
  });
  r.post('/projects/:id/knowledge', ({ params, body }) => wrap(() => {
    must(store.project(params.id), 'project');
    if (!KB_KINDS.includes(body.kind)) throw new HttpError(400, `kind must be one of ${KB_KINDS.join(', ')}`);
    const i = kb.create({ projectId: params.id, kind: body.kind as KbKind, title: text(body.title, 'title', 300), body: text(body.body ?? '', 'body', 20_000),
      proposedBy: 'owner', status: body.status === 'proposed' ? 'proposed' : 'approved', evidence: Array.isArray(body.evidence) ? body.evidence : [] });
    bus.emit({ type: 'kb.updated', projectId: params.id });
    return i;
  }));
  r.get('/knowledge/:id', ({ params }) => {
    const i = must(kb.get(params.id), 'knowledge item');
    return { item: i, history: kb.historyOf(i.id) };
  });
  r.patch('/knowledge/:id', ({ params, body }) => wrap(() => {
    const cur = must(kb.get(params.id), 'knowledge item');
    let i = cur;
    if (body.title != null || body.body != null || body.kind != null) {
      i = kb.edit(cur.id, { title: body.title != null ? text(body.title, 'title', 300) : undefined, body: body.body != null ? text(body.body, 'body', 20_000) : undefined,
        kind: body.kind });
    }
    if (body.status === 'approved' || body.status === 'rejected' || body.status === 'proposed') i = kb.setStatus(cur.id, body.status);
    bus.emit({ type: 'kb.updated', projectId: cur.projectId });
    return i;
  }));
  r.post('/knowledge/:id/supersede', ({ params, body }) => wrap(() => {
    const cur = must(kb.get(params.id), 'knowledge item');
    const next = kb.supersede(cur.id, { title: text(body.title, 'title', 300), body: text(body.body ?? '', 'body', 20_000) });
    bus.emit({ type: 'kb.updated', projectId: cur.projectId });
    return next;
  }));

  // ---------- briefing & finalization ----------
  r.get('/projects/:id/briefing', ({ params, query }) => {
    must(store.project(params.id), 'project');
    return { text: buildBriefing(kb, artifacts, params.id, { groupId: query.get('group') ?? undefined }) };
  });
  r.post('/discussions/:id/harvest', ({ params }) => ({ created: harvestSynthesis(deps, must(store.discussion(params.id), 'discussion').id) }));
}
