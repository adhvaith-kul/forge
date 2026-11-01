// The Design stage's API (docs/ARCHITECTURE.md §6.5): design discussions (group chats with stage 'design' and the
// UI/UX designer preset), the mockups on design documents, approval sets (which screen versions an approval covers), the
// owner's notes on screens, and the roadmap items the Design stage works on.
import { HttpError, type Router } from './server.ts';
import type { MessageMeta, Store } from '../core/store.ts';
import type { Artifacts } from '../core/artifacts.ts';
import type { EventBus } from '../core/events.ts';
import { FRAME_TTL_MS, MockupError, type MockupFrames, type Mockups } from '../core/mockups.ts';
import { DESIGNER_HANDLE, designerParticipant } from '../core/design.ts';
import { NoteError, type MockupNotes, type NoteRef } from '../core/mockupNotes.ts';
import type { Roadmap, TreeNode } from '../core/roadmap.ts';
import type { OrchSettingsStore } from '../orchestrator/settings.ts';

export interface DesignDeps {
  store: Store; artifacts: Artifacts; mockups: Mockups; frames: MockupFrames; bus: EventBus; settings: OrchSettingsStore;
  /** Settings → Defaults → Discussions, copied into new group chats. */
  groupDefaults?: () => { mode?: 'manual' | 'auto' | 'settle'; autoLimit?: number; settleCeiling?: number; maxToolRounds?: number };
  /** The roadmap (Needs design / Designed items, and "Mark designed" on approval). */
  roadmap?: Roadmap;
  /** The owner's notes on screens. */
  notes?: MockupNotes;
  /** The room's current chapter (core/rooms.ts). */
  currentChapter?: (groupId: string) => string | undefined;
  /** Posts an owner message (engine.postOwnerMessage with mentions ignored: the recipients are explicit). */
  post?: (input: { discussionId: string; text: string; targets: string[]; meta: MessageMeta }) => { message: { id: string } };
}

export function registerDesignRoutes(r: Router, deps: DesignDeps) {
  const { store, artifacts, mockups, bus } = deps;
  const wrap = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof MockupError || e instanceof NoteError) throw new HttpError(e.status, e.message); throw e; }
  };
  const designDoc = (id: string) => {
    const d = artifacts.get(id);
    if (!d) throw new HttpError(404, 'Document not found.');
    if (d.kind !== 'design') throw new HttpError(400, `"${d.title}" is a ${d.kind} document; mockups belong to design documents.`);
    return d;
  };
  const changed = (d: { id: string; projectId: string; discussionId: string | null }) =>
    bus.emit({ type: 'artifact.updated', projectId: d.projectId, artifactId: d.id, discussionId: d.discussionId ?? undefined });

  /**
   * A new design discussion: a group chat in the Design stage with the designer (Claude, per the project's designer setting)
   * plus any participants the owner picked from the project's Define group chats (copied, not shared).
   */
  r.post('/projects/:id/design-groups', ({ params, body }) => {
    const project = store.project(params.id);
    if (!project) throw new HttpError(404, 'Project not found.');
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 200) : 'Design';
    const topic = typeof body.topic === 'string' ? body.topic.trim().slice(0, 300) : '';
    const include: string[] = Array.isArray(body.includeParticipantIds) ? body.includeParticipantIds.map(String).slice(0, 10) : [];
    const defineGroups = new Set(store.groups(project.id).filter(g => g.stage === 'define').map(g => g.id));
    const copies = include.map(id => {
      const p = store.participant(id);
      if (!p || !defineGroups.has(p.groupId)) throw new HttpError(400, `Participant ${id} is not in one of this project's Define group chats.`);
      return p;
    });
    const s = deps.settings.get(project.id).designer;
    const defaults = deps.groupDefaults?.() ?? {};
    return store.tx(() => {
      const g = store.createGroup({ projectId: project.id, name, stage: 'design', defaultMode: defaults.mode, autoLimit: defaults.autoLimit,
        settleCeiling: defaults.settleCeiling, maxToolRounds: defaults.maxToolRounds });
      store.addParticipant({ groupId: g.id, ...designerParticipant(s.model, s.effort) });
      for (const p of copies) {
        store.addParticipant({ groupId: g.id, name: p.name, handle: p.handle, provider: p.provider, model: p.model, effort: p.effort,
          roleTitle: p.roleTitle, rolePrompt: p.rolePrompt, color: p.color, icon: p.icon });
      }
      store.createDiscussion({ groupId: g.id, topic });
      return { group: store.group(g.id), participants: store.participants(g.id, true), discussions: store.discussions(g.id) };
    });
  });

  /**
   * The design document's screens: current version, every version, the approved version (from the latest approval set),
   * the state against it (approved | changed | new), the screens each links to and its draft notes; plus the latest set.
   */
  r.get('/documents/:id/mockups', ({ params }) => {
    const d = designDoc(params.id);
    const set = mockups.latestSet(d.id);
    const drafts = deps.notes?.list(d.id, 'draft') ?? [];
    return {
      documentId: d.id,
      screens: wrap(() => mockups.overview(d.id)).map(s => ({ ...s, draftNotes: drafts.filter(n => n.screen === s.screen).length })),
      approved: set ? { setId: set.id, versionId: set.versionId, number: set.number, approvedAt: set.createdAt, mockups: set.screens } : null,
    };
  });
  /** One screen version, with its HTML (rendered by the app only in a sandboxed iframe). */
  r.get('/documents/:id/mockups/:screen/:version', ({ params }) => {
    const d = designDoc(params.id);
    const m = mockups.byVersion(d.id, params.screen, Number(params.version));
    if (!m) throw new HttpError(404, 'Mockup not found.');
    return m;
  });
  /** The screen versions the latest approval of a document version covers. */
  r.get('/documents/:id/versions/:vid/mockups', ({ params }) => {
    designDoc(params.id);
    const v = artifacts.version(params.vid);
    if (!v || v.artifactId !== params.id) throw new HttpError(404, 'Version not found.');
    return { versionId: v.id, number: v.number, status: v.status, mockups: mockups.approvedWith(v.id) };
  });

  /** A short-lived link for the preview iframe (an iframe navigation cannot send the API token). */
  r.post('/mockups/:id/frame', ({ params }) => wrap(() => ({ url: `/mockup-frame/${deps.frames.issue(params.id)}`, expiresInMs: FRAME_TTL_MS })));

  // ------------------------------------------------------------------------------------------------ roadmap items

  const leaves = (projectId: string) => {
    const out: TreeNode[] = [];
    const walk = (n: TreeNode) => { if (!n.children.length) out.push(n); n.children.forEach(walk); };
    deps.roadmap?.tree(projectId).forEach(walk);
    return out;
  };
  const itemRow = (n: TreeNode) => ({ id: n.id, title: n.title, status: n.status, designDocuments: n.links.filter(l => l.type === 'design').map(l => l.ref) });
  /**
   * The Design stage's roadmap items (explicit fields): leaves with a UI that are Specified (they need design) and those
   * already Designed, each with the design documents it links to.
   */
  r.get('/projects/:id/design-items', ({ params }) => {
    if (!store.project(params.id)) throw new HttpError(404, 'Project not found.');
    const ui = leaves(params.id).filter(n => n.hasUi);
    return { needsDesign: ui.filter(n => n.status === 'specified').map(itemRow), designed: ui.filter(n => n.status === 'designed').map(itemRow) };
  });

  /**
   * The roadmap items an approval of this design lets the owner mark Designed: leaves with a UI, Specified, with a design
   * link to this document. `missing`: what the Designed gate would still need once this design is approved (the gate's own
   * list, without the approval this sheet gives).
   */
  const unblocks = (d: { id: string; title: string; projectId: string }) => {
    const roadmap = deps.roadmap;
    if (!roadmap) return [];
    const approvalGap = `an approved version of the design "${d.title}"`;
    return leaves(d.projectId).filter(n => n.hasUi && n.status === 'specified' && n.links.some(l => l.type === 'design' && l.ref === d.id))
      .map(n => ({ ...itemRow(n), missing: roadmap.gateCheck(n.id, 'designed').filter(m => m !== approvalGap) }));
  };

  // ------------------------------------------------------------------------------------------------ approval

  /** What "Approve design…" would approve now: the document head, each screen's state, and the items it unblocks. */
  r.get('/documents/:id/design-approval', ({ params }) => {
    const d = designDoc(params.id);
    const p = wrap(() => mockups.pending(d.id));
    const set = mockups.latestSet(d.id);
    const approved = d.approvedVersionId ? artifacts.version(d.approvedVersionId) : undefined;
    return {
      document: { id: d.id, title: d.title }, head: p.head, approved: approved ? { id: approved.id, number: approved.number } : null,
      documentChanged: p.document, set: set ? { id: set.id, number: set.number, approvedAt: set.createdAt } : null,
      screens: wrap(() => mockups.overview(d.id)).map(s => ({ screen: s.screen, title: s.title, version: s.version, approvedVersion: s.approvedVersion, state: s.state, summary: s.summary })),
      nothingNew: !p.any, draftNotes: deps.notes?.list(d.id, 'draft').length ?? 0, items: unblocks(d),
    };
  });
  /**
   * Approve the design: { versionId, screens: [{ screen, version }] } exactly as shown to the owner (409 if anything changed
   * since), then optionally mark roadmap items Designed ({ markDesigned: [itemId] }: only items this approval unblocks, each
   * through the roadmap's own gate; refusals come back with their reason).
   */
  r.post('/documents/:id/design-approval', ({ params, body }) => {
    const d = designDoc(params.id);
    const screens = Array.isArray(body?.screens)
      ? (body.screens as { screen?: unknown; version?: unknown }[]).map(x => ({ screen: String(x?.screen ?? ''), version: Number(x?.version) })) : null;
    if (typeof body?.versionId !== 'string' || !screens) throw new HttpError(400, 'versionId and screens are required.');
    const mark: string[] = Array.isArray(body.markDesigned) ? body.markDesigned.map(String) : [];
    const allowed = new Set(unblocks(d).map(i => i.id));
    for (const id of mark) if (!allowed.has(id)) throw new HttpError(400, 'Only items this design unblocks can be marked Designed here.');
    const set = wrap(() => mockups.approveDesign(d.id, { versionId: body.versionId, screens }));
    const designed: string[] = [];
    const refused: { id: string; title: string; reason: string }[] = [];
    for (const id of mark) {
      try { deps.roadmap!.setStatus(id, { kind: 'owner' }, 'designed', `Design approved: ${d.title} v${set.number}`); designed.push(id); }
      catch (e) { refused.push({ id, title: deps.roadmap!.item(id)?.title ?? id, reason: (e as Error).message }); }
    }
    changed(d);
    if (designed.length) bus.emit({ type: 'roadmap.updated', projectId: d.projectId });
    return { set, designed, refused };
  });

  // ------------------------------------------------------------------------------------------------ notes

  const notes = () => { if (!deps.notes) throw new HttpError(501, 'Notes are not available.'); return deps.notes; };
  /** The owner's notes on this design's screens (drafts and sent), oldest first. */
  r.get('/documents/:id/notes', ({ params }) => ({ notes: notes().list(designDoc(params.id).id) }));
  /** A draft note on one screen version at one device width: { screen, version, device, text }. */
  r.post('/documents/:id/notes', ({ params, body }) => {
    const d = designDoc(params.id);
    const n = wrap(() => notes().add({ documentId: d.id, screen: body?.screen, version: body?.version, device: body?.device, text: body?.text }));
    changed(d);
    return n;
  });
  r.patch('/notes/:id', ({ params, body }) => {
    const n = wrap(() => notes().edit(params.id, body?.text));
    const d = artifacts.get(n.documentId);
    if (d) changed(d);
    return n;
  });
  r.delete('/notes/:id', ({ params }) => {
    const n = notes().get(params.id);
    wrap(() => notes().remove(params.id));
    const d = n ? artifacts.get(n.documentId) : undefined;
    if (d) changed(d);
    return { ok: true };
  });
  /**
   * Send draft notes to the Designer ({ noteIds }): one owner message in the Design chat's current chapter, addressed to
   * the chat's Designer agent; its text is written from the notes' fields and its meta carries the structured references.
   */
  r.post('/documents/:id/notes/send', ({ params, body }) => {
    const d = designDoc(params.id);
    const post = deps.post;
    if (!post || !deps.currentChapter) throw new HttpError(501, 'Sending notes is not available.');
    const groupId = d.groupId ?? (d.discussionId ? store.discussion(d.discussionId)?.groupId : undefined);
    const chapter = groupId ? deps.currentChapter(groupId) : undefined;
    if (!groupId || !chapter) throw new HttpError(409, 'This design has no open chat to send notes to.');
    const designer = store.participants(groupId).find(p => p.active && p.handle.toLowerCase() === DESIGNER_HANDLE.toLowerCase());
    if (!designer) throw new HttpError(409, 'The Design chat has no active Designer agent. Add one in Chat settings, then send again.');
    const res = wrap(() => notes().send(d.id, body?.noteIds, (text, refs: NoteRef[]) =>
      post({ discussionId: chapter, text, targets: [designer.id], meta: { mockupNotes: refs } }).message));
    changed(d);
    return res;
  });
}
