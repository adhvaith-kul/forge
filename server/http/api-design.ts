// The Design stage's API (docs/ARCHITECTURE.md §6.5): design discussions (group chats with stage 'design' and the
// UI/UX designer preset) and the mockups on design documents, including which mockup versions an approval covers.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { Artifacts } from '../core/artifacts.ts';
import type { EventBus } from '../core/events.ts';
import { MockupError, type MockupFrames, type Mockups } from '../core/mockups.ts';
import { designerParticipant } from '../core/design.ts';
import type { OrchSettingsStore } from '../orchestrator/settings.ts';

export interface DesignDeps {
  store: Store; artifacts: Artifacts; mockups: Mockups; frames: MockupFrames; bus: EventBus; settings: OrchSettingsStore;
  /** Settings → Defaults → Discussions, copied into new group chats. */
  groupDefaults?: () => { mode?: 'manual' | 'auto' | 'settle'; autoLimit?: number; settleCeiling?: number; maxToolRounds?: number };
}

export function registerDesignRoutes(r: Router, deps: DesignDeps) {
  const { store, artifacts, mockups, bus } = deps;
  const wrap = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof MockupError) throw new HttpError(e.status, e.message); throw e; }
  };
  const designDoc = (id: string) => {
    const d = artifacts.get(id);
    if (!d) throw new HttpError(404, 'document not found');
    if (d.kind !== 'design') throw new HttpError(400, `"${d.title}" is a ${d.kind} document; mockups belong to design documents.`);
    return d;
  };

  /**
   * A new design discussion: a group chat in the Design stage with the designer (Claude, per the project's designer setting)
   * plus any participants the owner picked from the project's Define group chats (copied, not shared).
   */
  r.post('/projects/:id/design-groups', ({ params, body }) => {
    const project = store.project(params.id);
    if (!project) throw new HttpError(404, 'project not found');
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
    const providerMap = { gpt: 'chatgpt', claude: 'claude-cli', openrouter: 'openrouter', gemini: 'gemini' } as const;
    const designerProvider = providerMap[s.kind ?? 'claude'];
    const defaults = deps.groupDefaults?.() ?? {};
    return store.tx(() => {
      const g = store.createGroup({ projectId: project.id, name, stage: 'design', defaultMode: defaults.mode, autoLimit: defaults.autoLimit,
        settleCeiling: defaults.settleCeiling, maxToolRounds: defaults.maxToolRounds });
      store.addParticipant({ groupId: g.id, ...designerParticipant(s.model, s.effort, designerProvider) });
      for (const p of copies) {
        store.addParticipant({ groupId: g.id, name: p.name, handle: p.handle, provider: p.provider, model: p.model, effort: p.effort,
          roleTitle: p.roleTitle, rolePrompt: p.rolePrompt, color: p.color });
      }
      store.createDiscussion({ groupId: g.id, topic });
      return { group: store.group(g.id), participants: store.participants(g.id, true), discussions: store.discussions(g.id) };
    });
  });

  /** The design document's screens: current version, approved version (if any) and whether each changed since. */
  r.get('/documents/:id/mockups', ({ params }) => {
    const d = designDoc(params.id);
    const approved = d.approvedVersionId ? artifacts.version(d.approvedVersionId) : undefined;
    return { documentId: d.id, screens: wrap(() => mockups.overview(d.id)),
      approved: approved ? { versionId: approved.id, number: approved.number, mockups: mockups.approvedWith(approved.id) } : null };
  });
  /** One screen version, with its HTML (rendered by the app only in a sandboxed iframe). */
  r.get('/documents/:id/mockups/:screen/:version', ({ params }) => {
    const d = designDoc(params.id);
    const m = mockups.byVersion(d.id, params.screen, Number(params.version));
    if (!m) throw new HttpError(404, 'mockup not found');
    return m;
  });
  /** The mockup versions an approved document version covers. */
  r.get('/documents/:id/versions/:vid/mockups', ({ params }) => {
    designDoc(params.id);
    const v = artifacts.version(params.vid);
    if (!v || v.artifactId !== params.id) throw new HttpError(404, 'version not found');
    return { versionId: v.id, number: v.number, status: v.status, mockups: mockups.approvedWith(v.id) };
  });

  /** A short-lived link for the preview iframe (an iframe navigation cannot send the API token). */
  r.post('/mockups/:id/frame', ({ params }) => wrap(() => ({ url: `/mockup-frame/${deps.frames.issue(params.id)}` })));

  void bus;
}
