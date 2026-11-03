// JSON API routes. Thin: validation + delegation to Store / Engine.
import { HttpError, Router, type Ctx } from './server.ts';
import type { Engine } from '../core/engine.ts';
import { MAX_TOOL_ROUNDS_RANGE, type Store, type Mode } from '../core/store.ts';
import { ROLE_ICONS, isRoleIcon, type RoleIcon } from '../core/role-icons.ts';
import { PROJECT_COLORS, PROJECT_ICONS, isProjectColor, isProjectIcon, type ProjectColor, type ProjectIcon } from '../core/project-icons.ts';
import type { Effort, ModelCatalog, ProviderAdapter, ProviderId } from '../providers/types.ts';

export interface SignInCapable {
  beginSignIn(): Promise<{ authorizeUrl: string }>;
  signOut(): Promise<void>;
}

export interface ApiDeps {
  store: Store;
  engine: Engine;
  providers: ProviderAdapter[];
  signIn?: Partial<Record<ProviderId, SignInCapable>>;
  /** Called after a discussion ends (e.g. to turn its synthesis into knowledge proposals). */
  onDiscussionEnded?: (discussionId: string) => unknown;
  /** Extra routes registered by later milestones (artifacts, knowledge, sources...). */
  extend?: (r: Router) => void;
  /** App-wide defaults copied into a new group when its request leaves them out (Settings → Defaults). */
  groupDefaults?: () => { mode: Mode; autoLimit: number; settleCeiling: number; maxToolRounds?: number };
  /** Called after the owner creates a project, to copy the app-wide Work defaults into it. Returns notes for the owner. */
  onProjectCreated?: (projectId: string) => Promise<string[]> | string[];
  /** Adds reported facts to a provider's model list (e.g. Codex default efforts for ChatGPT models). */
  decorateModels?: (catalog: ModelCatalog) => ModelCatalog;
  /** Extra discussion fields owned by later milestones (e.g. the connected repo): PATCH input and GET output. */
  discussionExtras?: { patch(discussionId: string, body: any): void; view(discussionId: string): Record<string, unknown> };
}

const MODES: Mode[] = ['manual', 'auto', 'settle'];

/** A role icon: one of ROLE_ICONS, or null (initials); absent leaves it unchanged. Anything else is refused. */
const roleIcon = (v: unknown): RoleIcon | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!isRoleIcon(v)) throw new HttpError(400, `icon must be null or one of: ${ROLE_ICONS.join(', ')}`);
  return v;
};
/** A project's icon and colour: absent leaves it unchanged (the default on create); anything not in the list, null included, is refused. */
const projectIcon = (v: unknown): ProjectIcon | undefined => {
  if (v === undefined) return undefined;
  if (!isProjectIcon(v)) throw new HttpError(400, `icon must be one of: ${PROJECT_ICONS.join(', ')}`);
  return v;
};
const projectColor = (v: unknown): ProjectColor | undefined => {
  if (v === undefined) return undefined;
  if (!isProjectColor(v)) throw new HttpError(400, `color must be one of: ${PROJECT_COLORS.join(', ')}`);
  return v;
};
const EFFORTS: Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** A message's attachments: an array of source ids (each checked by the engine), or nothing. */
const sourceIds = (v: unknown): string[] | undefined => {
  if (v == null) return undefined;
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x || x.length > 100)) throw new HttpError(400, 'sourceIds must be an array of source ids');
  return v as string[];
};
const str = (v: unknown, name: string, opts: { max?: number; optional?: boolean; allowEmpty?: boolean } = {}): string | undefined => {
  if (v == null) { if (opts.optional) return undefined; throw new HttpError(400, `${name} is required`); }
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be a string`);
  if (!opts.allowEmpty && !v.trim() && !opts.optional) throw new HttpError(400, `${name} must not be empty`);
  if (v.length > (opts.max ?? 200_000)) throw new HttpError(400, `${name} is too long`);
  return v;
};
const int = (v: unknown, name: string): number | undefined => {
  if (v == null) return undefined;
  if (!Number.isInteger(v)) throw new HttpError(400, `${name} must be an integer`);
  return v as number;
};
/** Tool-call rounds per reply: an integer within MAX_TOOL_ROUNDS_RANGE. */
const toolRounds = (v: unknown): number | undefined => {
  const n = int(v, 'maxToolRounds');
  if (n === undefined) return undefined;
  const [lo, hi] = MAX_TOOL_ROUNDS_RANGE;
  if (n < lo || n > hi) throw new HttpError(400, `maxToolRounds must be from ${lo} to ${hi}`);
  return n;
};
const oneOf = <T extends string>(v: unknown, list: readonly T[], name: string): T | undefined => {
  if (v == null) return undefined;
  if (!list.includes(v as T)) throw new HttpError(400, `${name} must be one of ${list.join(', ')}`);
  return v as T;
};
const effortOrNull = (v: unknown): Effort | null | undefined => (v === null ? null : oneOf(v, EFFORTS, 'effort'));

export function buildApi(deps: ApiDeps): Router {
  const { store, engine } = deps;
  const r = new Router();
  const providerIds = () => deps.providers.map(p => p.id);
  const must = <T>(v: T | undefined, what: string): T => { if (!v) throw new HttpError(404, `${what} not found`); return v; };

  // ---------- providers ----------
  r.get('/providers', async () => ({
    providers: await Promise.all(deps.providers.map(async p => {
      try { return await p.status(); } catch (e) { return { provider: p.id, ready: false, detail: (e as Error).message }; }
    })),
  }));
  r.get('/providers/:id/models', async ({ params, query }) => {
    const p = must(deps.providers.find(x => x.id === params.id), 'provider');
    const catalog = await p.listModels({ refresh: query.get('refresh') === '1' });
    return deps.decorateModels ? deps.decorateModels(catalog) : catalog;
  });
  r.post('/providers/:id/signin', async ({ params }) => {
    const s = deps.signIn?.[params.id as ProviderId];
    if (!s) throw new HttpError(400, 'This provider does not use in-app sign-in');
    return s.beginSignIn();
  });
  r.post('/providers/:id/signout', async ({ params }) => {
    const s = deps.signIn?.[params.id as ProviderId];
    if (!s) throw new HttpError(400, 'This provider does not use in-app sign-in');
    await s.signOut();
    return { ok: true };
  });

  // ---------- projects ----------
  r.get('/projects', ({ query }) => ({ projects: store.projectSummaries(query.get('include') === 'archived') }));
  r.post('/projects', async ({ body }) => {
    const project = store.createProject({
      name: str(body.name, 'name', { max: 200 })!, description: str(body.description, 'description', { optional: true }),
      instructions: str(body.instructions, 'instructions', { optional: true }),
      icon: projectIcon(body.icon), color: projectColor(body.color),
    });
    // Settings → Defaults → Work: copied into the new project now; later changes to the defaults never reach it.
    const defaultsNotes = deps.onProjectCreated ? await deps.onProjectCreated(project.id) : [];
    return { ...project, ...(defaultsNotes.length ? { defaultsNotes } : {}) };
  });
  r.get('/projects/:id', ({ params }) => {
    const project = must(store.project(params.id), 'project');
    return { project, groups: store.groups(project.id) };
  });
  r.patch('/projects/:id', ({ params, body }) => {
    const id = must(store.project(params.id), 'project').id;
    if (body.archived !== undefined && typeof body.archived !== 'boolean') throw new HttpError(400, 'archived must be a boolean');
    return store.tx(() => {
      store.updateProject(id, {
        name: str(body.name, 'name', { optional: true, max: 200 }), description: str(body.description, 'description', { optional: true, allowEmpty: true }),
        instructions: str(body.instructions, 'instructions', { optional: true, allowEmpty: true }),
        icon: projectIcon(body.icon), color: projectColor(body.color),
      });
      if (typeof body.archived === 'boolean') store.setProjectArchived(id, body.archived);
      return store.project(id);
    });
  });
  r.get('/projects/:id/search', ({ params, query }) => ({
    results: store.searchMessages(must(store.project(params.id), 'project').id, str(query.get('q'), 'q', { max: 500 })!, 30),
  }));

  // ---------- groups ----------
  r.post('/projects/:id/groups', ({ params, body }) => {
    const project = must(store.project(params.id), 'project');
    const participants = Array.isArray(body.participants) ? body.participants : [];
    // Settings → Defaults → Discussions fill what the request leaves out (copied now, never updated later).
    const defaults = deps.groupDefaults?.();
    return store.tx(() => {
      const g = store.createGroup({
        projectId: project.id, name: str(body.name, 'name', { max: 200 })!, instructions: str(body.instructions, 'instructions', { optional: true }),
        defaultMode: oneOf(body.defaultMode, MODES, 'defaultMode') ?? defaults?.mode, autoLimit: int(body.autoLimit, 'autoLimit') ?? defaults?.autoLimit,
        settleCeiling: int(body.settleCeiling, 'settleCeiling') ?? defaults?.settleCeiling, defaultRoute: str(body.defaultRoute, 'defaultRoute', { optional: true }),
        maxToolRounds: toolRounds(body.maxToolRounds) ?? defaults?.maxToolRounds,
      });
      for (const p of participants) addParticipant(g.id, p);
      store.createDiscussion({ groupId: g.id, topic: str(body.topic, 'topic', { optional: true, allowEmpty: true }) ?? '' });
      return groupView(g.id);
    });
  });
  const groupView = (id: string) => {
    const group = must(store.group(id), 'group');
    return { group, participants: store.participants(id, true), discussions: store.discussions(id) };
  };
  r.get('/groups/:id', ({ params }) => groupView(params.id));
  r.patch('/groups/:id', ({ params, body }) => {
    must(store.group(params.id), 'group');
    if (body.synthesizerId != null) must(store.participant(body.synthesizerId), 'participant');
    store.updateGroup(params.id, {
      name: str(body.name, 'name', { optional: true, max: 200 }), instructions: str(body.instructions, 'instructions', { optional: true, allowEmpty: true }),
      defaultMode: oneOf(body.defaultMode, MODES, 'defaultMode'), autoLimit: int(body.autoLimit, 'autoLimit'),
      settleCeiling: int(body.settleCeiling, 'settleCeiling'), defaultRoute: str(body.defaultRoute, 'defaultRoute', { optional: true }),
      synthesizerId: body.synthesizerId, approveEach: typeof body.approveEach === 'boolean' ? body.approveEach : undefined,
      maxToolRounds: toolRounds(body.maxToolRounds),
    } as never);
    return groupView(params.id);
  });

  const addParticipant = (groupId: string, b: any) => {
    const provider = oneOf(b.provider, providerIds(), 'provider')!;
    if (!provider) throw new HttpError(400, 'provider is required');
    return store.addParticipant({
      groupId, name: str(b.name, 'name', { max: 60 })!, handle: str(b.handle, 'handle', { optional: true, max: 40 }), provider,
      model: str(b.model, 'model', { max: 200 })!, effort: effortOrNull(b.effort) ?? null,
      roleTitle: str(b.roleTitle, 'roleTitle', { optional: true, max: 100 }), rolePrompt: str(b.rolePrompt, 'rolePrompt', { optional: true, max: 20_000 }),
      color: str(b.color, 'color', { optional: true, max: 20 }), icon: roleIcon(b.icon),
    });
  };
  r.post('/groups/:id/participants', ({ params, body }) => { must(store.group(params.id), 'group'); return addParticipant(params.id, body); });
  r.patch('/participants/:id', ({ params, body }) => {
    must(store.participant(params.id), 'participant');
    return store.updateParticipant(params.id, {
      name: str(body.name, 'name', { optional: true, max: 60 }), model: str(body.model, 'model', { optional: true, max: 200 }),
      effort: effortOrNull(body.effort), roleTitle: str(body.roleTitle, 'roleTitle', { optional: true, allowEmpty: true, max: 100 }),
      rolePrompt: str(body.rolePrompt, 'rolePrompt', { optional: true, allowEmpty: true, max: 20_000 }),
      color: str(body.color, 'color', { optional: true, max: 20 }), active: typeof body.active === 'boolean' ? body.active : undefined,
      provider: oneOf(body.provider, providerIds(), 'provider'), icon: roleIcon(body.icon),
    } as never);
  });

  // ---------- discussions ----------
  r.post('/groups/:id/discussions', ({ params, body }) => {
    const g = must(store.group(params.id), 'group');
    // A room has exactly one open chapter; the next one starts only by New topic or Close chapter (api-rooms.ts).
    if (g.isRoom) throw new HttpError(409, 'Start a new chapter with New topic or Close chapter.');
    return store.createDiscussion({ groupId: g.id, topic: str(body.topic, 'topic', { optional: true, allowEmpty: true, max: 300 }) ?? '',
      mode: oneOf(body.mode, MODES, 'mode') });
  });
  r.get('/discussions/:id', ({ params }) => {
    const discussion = must(store.discussion(params.id), 'discussion');
    const runIds = [...new Set(store.messages(discussion.id).map(m => m.runId).filter((x): x is string => !!x))];
    return {
      discussion, messages: store.messages(discussion.id),
      /** Stored activity entries per run (whether a reply has activity to show). */
      activity: engine.activity.counts(runIds),
      /** Per run: tool calls by verb, failures, reasoning (the reply's "Ran 2 commands, read 3 items ▸" line). */
      activitySummary: engine.activity.summaries(runIds),
      runs: store.runs(discussion.id).filter(x => ['queued', 'awaiting_approval', 'running'].includes(x.status)),
      sessions: store.sessions(discussion.id).map(s => ({ ...s, providerSessionId: s.providerSessionId ? 'set' : null })),
      budgets: store.db.prepare('SELECT root_id rootId, max_auto maxAuto, launches, closed, close_reason closeReason FROM budgets WHERE discussion_id=?').all(discussion.id),
      ...deps.discussionExtras?.view(discussion.id),
    };
  });
  r.get('/discussions/:id/runs', ({ params }) => ({ runs: store.runs(must(store.discussion(params.id), 'discussion').id) }));
  r.patch('/discussions/:id', ({ params, body }) => {
    must(store.discussion(params.id), 'discussion');
    if (body.topic != null) store.updateDiscussion(params.id, { topic: str(body.topic, 'topic', { allowEmpty: true, max: 300 }) });
    deps.discussionExtras?.patch(params.id, body);
    const d = engine.setMode(params.id, {
      mode: oneOf(body.mode, MODES, 'mode'), autoLimit: int(body.autoLimit, 'autoLimit'),
      settleCeiling: int(body.settleCeiling, 'settleCeiling'), approveEach: typeof body.approveEach === 'boolean' ? body.approveEach : undefined,
    });
    return deps.discussionExtras ? { ...d, ...deps.discussionExtras.view(params.id) } : d;
  });
  r.put('/discussions/:id/overrides/:pid', ({ params, body }) => {
    must(store.participant(params.pid), 'participant');
    engine.setOverride(params.id, params.pid, { model: str(body.model, 'model', { optional: true, max: 200 }), effort: effortOrNull(body.effort) });
    return store.discussion(params.id);
  });
  r.delete('/discussions/:id/overrides/:pid', ({ params }) => { engine.setOverride(params.id, params.pid, null); return store.discussion(params.id); });
  r.post('/discussions/:id/messages', ({ params, body }) => engine.postOwnerMessage({
    discussionId: params.id, text: str(body.text, 'text', { max: 100_000, allowEmpty: true })!, clientId: str(body.clientId, 'clientId', { optional: true, max: 100 }),
    replyToId: str(body.replyToId, 'replyToId', { optional: true, max: 100 }),
    targets: Array.isArray(body.targets) ? body.targets.map((t: unknown) => str(t, 'target', { max: 100 })!) : undefined,
    sourceIds: sourceIds(body.sourceIds),
  }));
  r.post('/discussions/:id/stop', ({ params }) => { engine.stop(params.id); return { ok: true }; });
  r.post('/discussions/:id/wrap', ({ params, body }) => {
    engine.wrapUp(params.id, str(body?.synthesizerId, 'synthesizerId', { optional: true, max: 100 }));
    return { ok: true };
  });
  r.post('/discussions/:id/end', async ({ params }) => {
    await engine.endDiscussion(params.id);
    const proposals = deps.onDiscussionEnded?.(params.id);
    return { discussion: store.discussion(params.id), knowledgeProposals: proposals ?? 0 };
  });

  // ---------- messages & runs ----------
  r.get('/messages/:id', ({ params }) => {
    const message = must(store.message(params.id), 'message');
    const discussion = store.discussion(message.discussionId)!;
    return { message, discussion, groupId: discussion.groupId, projectId: store.group(discussion.groupId)?.projectId };
  });
  r.post('/messages/:id/retry', ({ params }) => engine.retry(params.id));
  r.post('/messages/:id/edit', ({ params, body }) => engine.editAndResend(params.id, str(body.text, 'text', { max: 100_000, allowEmpty: true })!,
    str(body.clientId, 'clientId', { optional: true, max: 100 })));
  r.post('/messages/:id/send-pending', ({ params, body }) => engine.sendPending(params.id, str(body.participantId, 'participantId', { max: 100 })!));
  r.get('/runs/:id/activity', ({ params, query }) => {
    const run = must(store.run(params.id), 'run');
    return { runId: run.id, entries: engine.activity.list(run.id, Number(query.get('after')) || 0) };
  });
  r.post('/runs/:id/stop', ({ params }) => { engine.stopRun(params.id); return { ok: true }; });
  r.post('/runs/:id/approve', ({ params }) => { engine.approveRun(params.id); return { ok: true }; });
  r.post('/runs/:id/reject', ({ params }) => { engine.rejectRun(params.id); return { ok: true }; });

  deps.extend?.(r);
  return r;
}

export type { Ctx };
