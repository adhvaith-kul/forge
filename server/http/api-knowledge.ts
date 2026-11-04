// Routes for documents (artifacts), knowledge, briefing and discussion finalization.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { Artifacts } from '../core/artifacts.ts';
import { KB_KINDS, type Knowledge, type KbKind } from '../core/knowledge.ts';
import { buildBriefing } from '../core/briefing.ts';
import type { EventBus } from '../core/events.ts';
import type { Approvals } from '../core/approvals.ts';
import type { SectionNotes } from '../core/sectionNotes.ts';

export interface KnowledgeDeps {
  store: Store; artifacts: Artifacts; kb: Knowledge; bus: EventBus;
  /** Undo of approvals (approvals.ts). */
  approvals?: Approvals;
  /** The owner's notes on sections of the spec and the technical design (sectionNotes.ts). */
  notes?: SectionNotes;
}

/** Knowledge items still awaiting the owner's review that came from this discussion. */
export function pendingKnowledgeCount(deps: KnowledgeDeps, discussionId: string): number {
  return (deps.store.db.prepare(`SELECT COUNT(*) n FROM kb_items WHERE discussion_id=? AND status='proposed'`).get(discussionId) as { n: number }).n;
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
    const group = query.get('group');
    return {
      // The room's own document (explicit, groups.document_id) when a room is given; its switcher lists it first.
      ...(group ? { roomDocumentId: artifacts.roomDocumentId(group) } : {}),
      documents: artifacts.list(params.id, { groupId: query.get('group') ?? undefined }).map(a => ({
        ...a, headNumber: artifacts.version(a.headVersionId!)?.number, approvedNumber: a.approvedVersionId ? artifacts.version(a.approvedVersionId)?.number : null,
        pendingProposals: artifacts.proposals(a.id, 'pending').length,
      })),
    };
  });
  // Documents come only from the stage's lead agent (single writer: its create_document tool). The owner edits, renames
  // and approves them but never creates one, so the owner's create path refuses.
  r.post('/projects/:id/documents', ({ params }) => {
    must(store.project(params.id), 'project');
    throw new HttpError(403, "Documents are written by the stage's lead agent. You can edit and approve them.");
  });
  r.get('/documents/:id', ({ params }) => {
    const a = must(artifacts.get(params.id), 'document');
    return { document: a, head: artifacts.head(a.id), approved: artifacts.approved(a.id) ?? null,
      versions: artifacts.versions(a.id).map(v => ({ ...v, content: undefined, sections: artifacts.sectionsOf(v) })), proposals: artifacts.proposals(a.id),
      // The sections changed since the approved version, from the versions' records (null when nothing is approved yet).
      changes: artifacts.changesSince(a.id) ?? null };
  });
  /** The sections changed after a version (default: the approved one), from the versions' records. */
  r.get('/documents/:id/changes', ({ params, query }) => wrap(() => {
    must(artifacts.get(params.id), 'document');
    return { changes: artifacts.changesSince(params.id, query.get('since') ?? undefined) ?? null };
  }));
  /** Owner: make this document its room's document (the one the room's agents edit and its Spec view shows). */
  r.put('/groups/:id/document', ({ params, body }) => wrap(() => {
    const g = must(store.group(params.id), 'room');
    const a = artifacts.setRoomDocument(g.id, text(body.documentId, 'documentId', 100));
    changed(a.id);
    return { roomDocumentId: a.id };
  }));
  r.patch('/documents/:id', ({ params, body }) => wrap(() => {
    must(artifacts.get(params.id), 'document');
    if (body.title !== undefined) artifacts.rename(params.id, text(body.title, 'title', 200));
    if (body.kind !== undefined) artifacts.setKind(params.id, String(body.kind));
    const a = artifacts.get(params.id)!;
    changed(a.id);
    return a;
  }));
  r.get('/documents/:id/versions/:vid', ({ params }) => must(artifacts.version(params.vid), 'version'));
  r.post('/documents/:id/edit', ({ params, body }) => wrap(() => {
    const v = artifacts.ownerEdit(params.id, text(body.content, 'content'), { baseVersionId: body.baseVersionId, note: body.note });
    changed(params.id);
    return v;
  }));
  // The approval's id comes back with the version, for the toast's Undo (approvals.ts).
  r.post('/documents/:id/versions/:vid/approve', ({ params }) => wrap(() => {
    const v = artifacts.approveVersion(params.vid);
    changed(params.id);
    return { ...v, approvalId: deps.approvals?.latest(v.artifactId)?.id ?? null };
  }));
  /** Undo one approval within its window: the approved version goes back to the one it replaced (or none); refused with the reason when something newer depends on it. */
  r.post('/documents/:id/approvals/:aid/undo', ({ params }) => wrap(() => {
    if (!deps.approvals) throw new HttpError(501, 'Undo is not available.');
    const approved = deps.approvals.undo(params.aid, params.id);
    changed(params.id);
    return { approved: approved ?? null };
  }));

  // ---------- notes on sections (the spec and the technical design) ----------
  const notes = () => { if (!deps.notes) throw new HttpError(501, 'Notes are not available.'); return deps.notes; };
  // A note changed: the document's own event (its views reload their notes with it).
  const noteChanged = changed;
  r.get('/documents/:id/notes/sections', ({ params }) => { must(artifacts.get(params.id), 'document'); return { notes: notes().list(params.id) }; });
  r.post('/documents/:id/notes/sections', ({ params, body }) => wrap(() => {
    const n = notes().add(params.id, body?.section, body?.text);
    noteChanged(n.documentId);
    return n;
  }));
  r.patch('/section-notes/:id', ({ params, body }) => wrap(() => {
    const cur = must(notes().get(params.id), 'note');
    const n = body?.status === 'resolved' ? notes().resolve(cur.id, 'owner') : body?.status === 'open' ? notes().reopen(cur.id)
      : typeof body?.text === 'string' ? notes().edit(cur.id, body.text) : (() => { throw new HttpError(400, 'Give text, or status "open" or "resolved".'); })();
    noteChanged(n.documentId);
    return n;
  }));
  r.delete('/section-notes/:id', ({ params }) => wrap(() => {
    const cur = must(notes().get(params.id), 'note');
    notes().remove(cur.id);
    noteChanged(cur.documentId);
    return { ok: true };
  }));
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
    // The owner decides like the writer would: a stale proposal is marked stale (409), never merged.
    const proposer = p.participantId ? store.participant(p.participantId) : undefined;
    try {
      return artifacts.accept(p.id, { editedText: typeof body?.editedText === 'string' ? text(body.editedText, 'editedText') : undefined,
        by: { kind: 'owner' }, proposerName: proposer?.name });
    } finally { changed(p.artifactId); }
  }));
  r.post('/proposals/:id/reject', ({ params, body }) => wrap(() => {
    const p = artifacts.reject(params.id, { by: { kind: 'owner' }, reason: body?.reason == null ? undefined : text(body.reason, 'reason', 1000) });
    changed(p.artifactId);
    return p;
  }));

  // ---------- knowledge ----------
  r.get('/projects/:id/knowledge', ({ params }) => {
    must(store.project(params.id), 'project');
    const topics = new Map((store.db.prepare(`SELECT d.id, d.topic FROM discussions d JOIN groups g ON g.id = d.group_id WHERE g.project_id=?`)
      .all(params.id) as { id: string; topic: string }[]).map(r => [r.id, r.topic]));
    return { items: kb.list(params.id).map(i => ({ ...i, discussionTopic: i.discussionId ? topics.get(i.discussionId) ?? null : null })) };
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
  r.post('/projects/:id/knowledge/bulk', ({ params, body }) => wrap(() => {
    must(store.project(params.id), 'project');
    const ids = Array.isArray(body.ids) ? body.ids.map((x: unknown) => text(x, 'id', 100)).slice(0, 500) : [];
    if (body.status !== 'approved' && body.status !== 'rejected') throw new HttpError(400, 'status must be approved or rejected');
    const items = kb.setStatusMany(params.id, ids, body.status);
    bus.emit({ type: 'kb.updated', projectId: params.id });
    return { items };
  }));
}
