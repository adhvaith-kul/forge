// Composition root: wires storage, providers, engine, tools and HTTP together.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type AppConfig } from './config.ts';
import { openDb } from './db/index.ts';
import { Store } from './core/store.ts';
import { EventBus } from './core/events.ts';
import { Engine } from './core/engine.ts';
import { Artifacts } from './core/artifacts.ts';
import { Knowledge } from './core/knowledge.ts';
import { buildBriefing } from './core/briefing.ts';
import { buildTools, toolProvider, type AppTool } from './core/tools.ts';
import { buildApi } from './http/api.ts';
import { registerKnowledgeRoutes, harvestSynthesis } from './http/api-knowledge.ts';
import { startServer } from './http/server.ts';
import { defaultSecretStore } from './secrets/store.ts';
import { createMcpRegistry } from './mcp/registry.ts';
import { SiwcAuth } from './providers/siwc/oauth.ts';
import { ChatGptAdapter, jsonFileCapabilities } from './providers/siwc/adapter.ts';
import { ClaudeCliAdapter } from './providers/claude-cli/index.ts';
import type { ProviderAdapter } from './providers/types.ts';
import { loadSkills, skillTools, explicitSkills, skillContent, type Skill } from './skills/loader.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface AppOptions {
  config?: Partial<AppConfig>;
  /** Replace the real providers (tests / offline dev). */
  providers?: ProviderAdapter[];
  token?: string;
  staticDir?: string;
  extraTools?: (deps: { store: Store; artifacts: Artifacts; kb: Knowledge }) => AppTool[];
}

export async function createApp(opts: AppOptions = {}) {
  const config = loadConfig(opts.config);
  const db = openDb(config.dataDir);
  const store = new Store(db);
  const bus = new EventBus();
  const artifacts = new Artifacts(db);
  const kb = new Knowledge(db);
  const mcp = createMcpRegistry();

  let siwc: SiwcAuth | undefined;
  let providers = opts.providers;
  if (!providers) {
    const secrets = defaultSecretStore(config.dataDir);
    siwc = new SiwcAuth({ secrets, appName: 'Founders Office', oauthPort: config.oauthPort });
    const chatgpt = new ChatGptAdapter({ auth: siwc, capabilities: jsonFileCapabilities(config.dataDir) });
    const claude = new ClaudeCliAdapter({
      dataDir: config.dataDir, bin: config.claudeBin,
      mcp: { registry: mcp, url: `http://127.0.0.1:${config.port}/mcp` },
      // Resume the native Claude session after an app restart if its configuration is unchanged.
      getStoredSession: key => {
        const [discussionId, participantId, fp] = key.split(':');
        const s = store.session(discussionId, participantId);
        return s && s.fingerprint === fp ? s.providerSessionId ?? undefined : undefined;
      },
    });
    providers = [chatgpt, claude];
  }

  // Skills: built-in (<repo>/skills) and the owner's own (<dataDir>/skills, overrides built-ins). Reloaded on demand.
  let skills: Skill[] = [];
  const reloadSkills = () => {
    const res = loadSkills([{ path: path.join(ROOT, 'skills'), origin: 'builtin' }, { path: path.join(config.dataDir, 'skills'), origin: 'user' }]);
    skills = res.skills;
    for (const w of res.warnings) console.warn('[skills]', w);
    return res;
  };
  reloadSkills();

  const tools = buildTools({ store, artifacts, kb,
    extra: [...skillTools(() => skills), ...(opts.extraTools?.({ store, artifacts, kb }) ?? [])] });
  const engine = new Engine(store, bus, providers, {
    expandSkills: text => {
      const picked = explicitSkills(text, skills);
      return picked.length ? picked.map(skillContent).join('\n') : undefined;
    },
    briefing: (projectId, discussionId) =>
      buildBriefing(kb, artifacts, projectId, { groupId: store.discussion(discussionId)?.groupId }),
    tools: toolProvider(store, () => tools, (ctx, name) => {
      if (name === 'propose_knowledge') bus.emit({ type: 'kb.updated', projectId: ctx.projectId });
      else bus.emit({ type: 'artifact.updated', projectId: ctx.projectId, artifactId: '', discussionId: ctx.discussionId });
    }),
  });
  engine.recover();

  const kdeps = { store, artifacts, kb, bus };
  const router = buildApi({
    store, engine, providers,
    signIn: siwc ? {
      chatgpt: {
        beginSignIn: async () => {
          const r = await siwc!.beginSignIn();
          r.completion.then(() => bus.emit({ type: 'provider.status', provider: 'chatgpt', detail: 'signed-in' }),
            (e: Error) => bus.emit({ type: 'provider.status', provider: 'chatgpt', detail: { error: e.message } }));
          return { authorizeUrl: r.authorizeUrl };
        },
        signOut: async () => { await siwc!.signOut(); },
      },
    } : undefined,
    onDiscussionEnded: id => harvestSynthesis(kdeps, id),
    extend: r => {
      registerKnowledgeRoutes(r, kdeps);
      r.get('/skills', () => ({ skills: skills.map(({ body: _b, dir: _d, ...rest }) => rest) }));
      r.post('/skills/reload', () => { const res = reloadSkills(); return { count: res.skills.length, warnings: res.warnings }; });
    },
  });
  const http = await startServer({
    port: config.port, bus, router, token: opts.token,
    staticDir: opts.staticDir ?? path.join(ROOT, 'web', 'dist'),
    mcp: (req, res) => mcp.handle(req, res),
  });

  return {
    config, db, store, bus, engine, artifacts, kb, providers, http,
    url: `http://127.0.0.1:${http.port}/`,
    async close() {
      await engine.shutdown();
      await http.close();
      db.close();
    },
  };
}
