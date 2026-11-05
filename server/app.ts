// Composition root: wires storage, providers, engine, tools and HTTP together.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type AppConfig } from './config.ts';
import { openDb } from './db/index.ts';
import { CTO_PARTICIPANT_ID, Store } from './core/store.ts';
import { EventBus } from './core/events.ts';
import { Engine } from './core/engine.ts';
import { Artifacts } from './core/artifacts.ts';
import { Knowledge } from './core/knowledge.ts';
import { buildBriefing } from './core/briefing.ts';
import { documentTurnNote } from './core/writer.ts';
import { RoadmapProposals, roadmapTurnNote } from './core/roadmapProposals.ts';
import { buildTools, toolProvider, type AppTool } from './core/tools.ts';
import { buildApi } from './http/api.ts';
import { registerKnowledgeRoutes, pendingKnowledgeCount } from './http/api-knowledge.ts';
import { registerReviewRoutes } from './http/api-review.ts';
import { registerInboxRoutes } from './http/api-inbox.ts';
import { Decisions, decisionTool, decisionsTurnNote } from './core/decisions.ts';
import { registerRoadmapRoutes } from './http/api-roadmap.ts';
import { registerStageSummaryRoutes } from './http/api-stage-summary.ts';
import { registerDesignRoutes } from './http/api-design.ts';
import { MOCKUP_FRAME_CSP, MockupFrames, Mockups } from './core/mockups.ts';
import { MockupNotes } from './core/mockupNotes.ts';
import { InboxMarks } from './core/inboxMarks.ts';
import { Approvals } from './core/approvals.ts';
import { SectionNotes, notesContext, resolveNoteTool } from './core/sectionNotes.ts';
import { designTools, renderDesignContext } from './core/design.ts';
import { Rooms, chapterSummaryTool } from './core/rooms.ts';
import { registerRoomRoutes } from './http/api-rooms.ts';
import { Specialists, renderSpecContext } from './orchestrator/specialists/index.ts';
import { BuildDocuments } from './orchestrator/documents.ts';
import { findSection } from './core/artifacts.ts';
import { BLOCK_OPTION_LABELS, BLOCK_RESOLUTIONS, Roadmap, stageOf, summarizeEvents } from './core/roadmap.ts';
import { Feedback } from './orchestrator/feedback.ts';
import { roadmapApplier, roadmapTools } from './core/roadmapTools.ts';
import { HttpError, startServer } from './http/server.ts';
import { defaultSecretStore } from './secrets/store.ts';
import { createMcpRegistry } from './mcp/registry.ts';
import { SiwcAuth } from './providers/siwc/oauth.ts';
import { ChatGptAdapter, jsonFileCapabilities } from './providers/siwc/adapter.ts';
import { ClaudeCliAdapter } from './providers/claude-cli/index.ts';
import { OpenRouterAccount } from './providers/openrouter/account.ts';
import { UsageService, type UsageSources, type OpenRouterUsage } from './usage/service.ts';
import { CodexProfile, codexRefusalReason } from './orchestrator/codexProfile.ts';
import { CodexLimits, readClaudeLimits, claudeUsageDir } from './usage/limits.ts';
import { OpenRouterAdapter } from './providers/openrouter/adapter.ts';
import { registerOpenRouterRoutes } from './http/api-openrouter.ts';
import { registerCodexProfileRoutes } from './http/api-codex.ts';
import type { ProviderAdapter } from './providers/types.ts';
import { loadSkills, skillTools, explicitSkills, skillContent, type Skill } from './skills/loader.ts';
import { registerSourceRoutes, discussionRepoHooks } from './http/api-sources.ts';
import { Sources, type Source } from './sources/sources.ts';
import { sourceTools } from './sources/tools.ts';
import { Repos } from './repos/repos.ts';
import { GitHub } from './repos/gh.ts';
import { repoToolsFor, withRunTools } from './repos/tools.ts';
import { AgentStore } from './orchestrator/store.ts';
import { AgentSupervisor } from './orchestrator/supervisor.ts';
import { Tickets } from './orchestrator/tickets.ts';
import { gate, type StreamLimitState } from './orchestrator/gating.ts';
import { Budgets } from './usage/budgets.ts';
import { registerBudgetRoutes } from './http/api-budgets.ts';
import { registerOrchestratorRoutes } from './http/api-orchestrator.ts';
import { decorateNodes, outputsTimeline, ticketContext, ticketLatest } from './orchestrator/nodeView.ts';
import { ModelEffortCatalog, codexEffortsFromList } from './orchestrator/modelEfforts.ts';
import type { AgentNode } from './orchestrator/types.ts';
import { Worktrees } from './orchestrator/worktrees.ts';
import { CtoMemory } from './orchestrator/cto/memory.ts';
import { CtoService } from './orchestrator/cto/service.ts';
import { registerCtoRoutes } from './http/api-cto.ts';
import { WorkUsage } from './usage/work.ts';
import { OrchSettingsStore } from './orchestrator/settings.ts';
import { TicketController } from './orchestrator/controller.ts';
import { MergeExecutor } from './orchestrator/merger.ts';
import { registerWorkerRoutes } from './http/api-workers.ts';
import type { LimitsSnapshot } from './usage/limits.ts';
import { AppSettings, DEFAULT_WORK } from './core/appSettings.ts';
import { registerSettingsRoutes } from './http/api-settings.ts';
import { RunConfigStore } from './run/config.ts';
import { ProductRunner } from './run/runner.ts';
import { proposeRunConfigTool, proposeRunConfigCtoTool, resolveProposal } from './run/tools.ts';
import { registerRunRoutes } from './http/api-run.ts';
import { diffTarget } from './orchestrator/ticketDiff.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface AppOptions {
  config?: Partial<AppConfig>;
  /** Replace the real providers (tests / offline dev). */
  providers?: ProviderAdapter[];
  token?: string;
  staticDir?: string;
  extraTools?: (deps: { store: Store; artifacts: Artifacts; kb: Knowledge }) => AppTool[];
  /** Replace the GitHub (gh CLI) client (tests). */
  gh?: GitHub;
  /** OpenRouter account for the key/account routes (tests; created automatically with the real providers). */
  openrouter?: OpenRouterAccount;
  /** Orchestrator binaries (tests point these at fake CLIs run through node). */
  /** Codex `model/list` source (tests; with real providers it is read from codex app-server). */
  codexModelList?: () => Promise<unknown>;
  orchestrator?: { claudeBin?: string; claudeBinArgs?: string[]; codexBin?: string; codexBinArgs?: string[]; initTimeoutMs?: number; /** CTO wake batching window (tests). */ ctoWakeBatchMs?: number;
    /** The technical writer's merge batching window (tests). */ writerBatchMs?: number;
    /** The clock budgets read (local calendar days; tests move it). */ budgetNow?: () => Date };
  /** Shows a folder in Finder (tests replace it). Default: macOS `open <dir>`. */
  revealPath?: (dir: string) => Promise<void>;
  /** Run the product (server/run): process timings (tests shorten them). */
  run?: { stopTimeoutMs?: number; healthIntervalMs?: number; logFlushMs?: number; ringLines?: number };
}

/** macOS: show a folder in Finder. Called only with the app's data folder or its backups folder. */
const openInFinder = (dir: string) => new Promise<void>((resolve, reject) => {
  execFile('/usr/bin/open', [dir], err => (err ? reject(err) : resolve()));
});
const readText = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

export async function createApp(opts: AppOptions = {}) {
  const config = loadConfig(opts.config);
  const db = openDb(config.dataDir);
  const store = new Store(db);
  const bus = new EventBus();
  const projectCache = new Map<string, string>();
  bus.setProjectResolver(discussionId => {
    let p = projectCache.get(discussionId);
    if (!p) { p = store.projectOfDiscussion(discussionId); if (p) projectCache.set(discussionId, p); }
    return p;
  });
  const artifacts = new Artifacts(db);
  const mockups = new Mockups(db, artifacts);
  // The approved documents Build agents work from (docs/ORCHESTRATOR.md §3.7f).
  const buildDocuments = new BuildDocuments({ artifacts, mockups });
  const mockupFrames = new MockupFrames(mockups);
  const mockupNotes = new MockupNotes(db, mockups);
  const inboxMarks = new InboxMarks(db);
  // Undo of approvals and the owner's notes on document sections (docs/DESIGN.md → Undo; → Notes on sections).
  const approvals = new Approvals(db, artifacts);
  const sectionNotes = new SectionNotes(db, artifacts);
  const kb = new Knowledge(db);
  const roadmap = new Roadmap(db);
  const mcp = createMcpRegistry();
  const sources = new Sources(db, config.dataDir);
  const repos = new Repos(db, config.dataDir);
  const gh = opts.gh ?? new GitHub();
  repos.recover();
  await sources.recover();
  if (db.prepare('SELECT 1 FROM repos WHERE github_repo IS NOT NULL LIMIT 1').get()) gh.refresh().catch(() => {});

  let siwc: SiwcAuth | undefined;
  let openrouter = opts.openrouter;
  let providers = opts.providers;
  let realProviders = false;
  if (!providers) {
    const secrets = defaultSecretStore(config.dataDir);
    siwc = new SiwcAuth({ secrets, appName: 'Assembly Line', oauthPort: config.oauthPort });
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
    // Optional: reports not-ready until the owner adds an OpenRouter API key, so it never runs by itself.
    openrouter ??= new OpenRouterAccount({ secrets });
    providers = [chatgpt, claude, new OpenRouterAdapter({ account: openrouter })];
    realProviders = true;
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

  // The CTO is created after the engine (it posts discussion replies through it); the engine reaches it late-bound.
  let cto: CtoService | undefined;
  // Rooms (one per discussion stage) are created after the settings they read; the engine reaches them late-bound.
  let rooms: Rooms | undefined;
  // Decision requests (core/decisions.ts): agents ask the owner to choose; the Inbox shows them.
  const decisions = new Decisions(db);
  // Roadmap proposals (core/roadmapProposals.ts): in a room only the lead changes the roadmap; the others propose.
  const roadmapProposals = new RoadmapProposals(db);
  // Run the product (server/run): the run configuration, agents' proposals of it, and the app-owned runs.
  const runConfigs = new RunConfigStore(db);
  const runConfigChanged = (projectId: string) => bus.emit({ type: 'run_config.updated', projectId });
  const tools = buildTools({ store, artifacts, kb,
    extra: [...roadmapTools({ roadmap, artifacts, kb, store, proposals: roadmapProposals }), decisionTool({ store, artifacts, decisions, changed: projectId => bus.emit({ type: 'decision.updated', projectId }) }),
    proposeRunConfigTool({ store, decisions, configs: runConfigs, changed: projectId => { bus.emit({ type: 'decision.updated', projectId }); runConfigChanged(projectId); } }), ...designTools({ store, artifacts, mockups }), chapterSummaryTool(store),
    resolveNoteTool({ store, artifacts, notes: sectionNotes, changed: id => { const a = artifacts.get(id); if (a) bus.emit({ type: 'artifact.updated', projectId: a.projectId, artifactId: a.id, discussionId: a.discussionId ?? undefined }); } }), ...skillTools(() => skills), ...sourceTools(sources), ...(opts.extraTools?.({ store, artifacts, kb }) ?? [])] });
  // Owner budgets (usage/budgets.ts): Work limits per project and for all projects, and the plan stop-at percentages.
  const budgets = new Budgets(db, { bus, now: opts.orchestrator?.budgetNow });
  // The plan gate for discussion replies, bound once usage limits are known (below).
  let planGate: ((provider: string) => { allowed: boolean; reason?: string }) | undefined;
  const engine = new Engine(store, bus, providers, {
    planGate: provider => planGate?.(provider) ?? { allowed: true },
    cto: { available: projectId => cto?.available(projectId) ?? false, mention: (d, projectId, m) => cto?.mention(d, projectId, m) },
    // Guests: the project's other rooms' participants, reachable by @mention in a room (docs/ARCHITECTURE.md §6.7).
    guests: d => { const g = store.group(d.groupId); return g && rooms?.isRoom(g) ? rooms.guests(d) : []; },
    onChapterRun: (run, outcome, err) => rooms?.onChapterRun(run.discussionId, outcome, err),
    // The owner's attached images, read from Sources for agents whose model takes images.
    image: id => { const im = sources.image(id); return im && { mime: im.mime, base64: im.data.toString('base64') }; },
    expandSkills: text => {
      const picked = explicitSkills(text, skills);
      return picked.length ? picked.map(skillContent).join('\n') : undefined;
    },
    briefing: (projectId, discussionId) => {
      const groupId = store.discussion(discussionId)?.groupId;
      const repo = repos.forDiscussion(discussionId);
      return buildBriefing(kb, artifacts, projectId, {
        groupId,
        sources: groupId ? sources.list(projectId, { groupId }).map(s => ({ id: s.id, title: s.title, line: sourceLine(s) })) : undefined,
        repo: repo ? { name: repo.name, sha: repo.syncedSha!, branch: repo.branch, syncedAt: repo.syncedAt } : undefined,
        roadmap: roadmap.outline(projectId) || undefined,
      }) + (rooms ? `\n\n${rooms.earlierChapters(discussionId)}`.trimEnd() : '');
    },
    tools: withRunTools(toolProvider(store, () => tools, (ctx, name) => {
      if (name === 'propose_knowledge') bus.emit({ type: 'kb.updated', projectId: ctx.projectId });
      else if (name.startsWith('roadmap_')) bus.emit({ type: 'roadmap.updated', projectId: ctx.projectId });
      else bus.emit({ type: 'artifact.updated', projectId: ctx.projectId, artifactId: '', discussionId: ctx.discussionId });
    }), c => repoToolsFor({ repos, gh }, c.participant, c.discussion.id)),
    // Claude CLI runs read the discussion's repo natively (--restricted, Read/Grep/Glob only) inside its checkout.
    repoDir: (_projectId, discussionId) => repos.forDiscussion(discussionId)?.clonePath,
    repoRevision: (_projectId, discussionId) => repos.forDiscussion(discussionId)?.syncedSha ?? undefined,
    // B3: every turn states whether the discussion's living document exists, its version and its writer (§6.8a); the
    // writer also gets the pending proposals to decide, a proposer its own proposals' statuses.
    // The same note carries the roadmap's writer and its pending proposals (lead) or the participant's own proposals, and
    // the room's open decision requests (so an agent links a request to an open one with same_as instead of re-asking).
    documentLine: (discussionId, participantId) => {
      const groupId = store.discussion(discussionId)?.groupId;
      return [documentTurnNote(store, artifacts, discussionId, participantId, doc => notesContext(doc.title, sectionNotes.list(doc.id, 'open'))),
        groupId ? roadmapTurnNote(store, roadmapProposals, groupId, participantId) : '',
        groupId ? decisionsTurnNote(store, decisions, groupId) : ''].filter(Boolean).join('\n\n');
    },
    // Tag each agent message with the document versions its run wrote.
    annotate: run => {
      const versions = artifacts.versionsByRun(run.id);
      const rmEvents = roadmap.events('', { runId: run.id });
      const shots = mockups.byRun(run.id);
      return {
        ...(shots.length ? { mockupEdits: shots.map(m => ({ documentId: m.documentId, screen: m.screen, title: m.title, version: m.version, created: m.version === 1 })) } : {}),
        ...(versions.length ? { documentEdits: versions.map(v => ({ artifactId: v.artifactId, title: artifacts.get(v.artifactId)?.title ?? 'Document',
          versionId: v.id, number: v.number, created: v.parentId === null, sections: artifacts.sectionsOf(v).filter(c => c.change !== 'removed').map(c => c.path) })) } : {}),
        ...(rmEvents.length ? { roadmapChanges: { count: rmEvents.length, summary: summarizeEvents(rmEvents) } } : {}),
      };
    },
  });
  engine.recover();

  // Usage dashboard: provider-reported limits (read from the owner's own CLIs / OpenRouter key) + measured consumption.
  // The app's own Codex profile (orchestrator/codexProfile.ts): CODEX_HOME=<dataDir>/codex for every Codex process, its
  // config.toml written now; the owner's ~/.codex is never read. Sign-in from Settings › Accounts › Codex for agents.
  const codexBin = opts.orchestrator?.codexBin ?? config.codexBin;
  const codexProfile = new CodexProfile({ dataDir: config.dataDir, bin: codexBin, binArgs: opts.orchestrator?.codexBinArgs });
  /** Projects where a Codex agent was refused because the profile is not signed in (their Inbox `account` item). */
  const codexRefusedProjects = new Set<string>();
  codexProfile.onChange = () => bus.emit({ type: 'provider.status', provider: 'codex-agents', detail: 'login-ended' });
  let codexLimits: CodexLimits | undefined;
  const usageSources: UsageSources = {};
  let usage: UsageService;
  if (realProviders) {
    usageSources.claude = () => readClaudeLimits({ bin: config.claudeBin, workDir: claudeUsageDir(config.dataDir) });
    codexLimits = new CodexLimits({ bin: codexBin, home: codexProfile.home, onUpdate: snap => usage.accept('chatgpt', snap) });
    usageSources.chatgpt = () => codexLimits!.read();
  }
  if (openrouter) {
    const account = openrouter;
    usageSources.openrouter = async (): Promise<OpenRouterUsage> => {
      const fetchedAt = new Date().toISOString();
      if (!(await account.hasKey())) return { configured: false, fetchedAt };
      try {
        const [key, credits] = await Promise.all([account.keyStatus(), account.credits().catch(() => null)]);
        return { configured: true, fetchedAt, key: key ?? undefined, credits };
      } catch (e) { return { configured: true, fetchedAt, error: (e as Error).message }; }
    };
  }
  usage = new UsageService(db, bus, usageSources);

  // Model default efforts as the harness reports them (orchestrator/modelEfforts.ts): Codex `model/list` on startup and
  // whenever the ChatGPT account changes. No turn runs; nothing is assumed when a report is missing.
  const modelEfforts = new ModelEffortCatalog();
  const codexModelList = opts.codexModelList ?? (codexLimits ? () => codexLimits!.models() : undefined);
  const refreshModelEfforts = () => {
    if (!codexModelList) return;
    void codexModelList().then(r => modelEfforts.setCodex(codexEffortsFromList(r)), (e: Error) => modelEfforts.setError(e.message));
  };
  refreshModelEfforts();
  const usageKey = { 'claude-cli': 'claude', chatgpt: 'chatgpt', openrouter: 'openrouter' } as const;
  bus.subscribe(({ event }) => {
    if (event.type === 'run.updated' && ['done', 'failed', 'cancelled'].includes(event.run.status)) {
      const key = usageKey[event.run.provider as keyof typeof usageKey];
      if (key) usage.refreshSoon(key);
    }
    if (event.type === 'provider.status' && event.provider === 'openrouter') void usage.refresh('openrouter');
    if (event.type === 'provider.status' && event.provider === 'chatgpt') refreshModelEfforts();
    // The app's Codex profile signed in or out: its limits and model list come from that profile.
    if (event.type === 'provider.status' && event.provider === 'codex-agents') { codexLimits?.stop(); refreshModelEfforts(); if (usageSources.chatgpt) void usage.refresh('chatgpt'); }
  });

  // Orchestrator (docs/ORCHESTRATOR.md §8 O1): app-owned agent processes, their event log and org-chart nodes, tickets.
  const agents = new AgentStore(db);
  // Nodes go out with the org chart's explicit facts from the ticket procedure (reviews, outputs; orchestrator/nodeView.ts).
  let viewNodes: (nodes: AgentNode[]) => AgentNode[] = nodes => nodes;
  agents.onNodes = (projectId, nodes) => bus.emit({ type: 'agent.updated', projectId, nodes: viewNodes(nodes) });
  // Work usage (provider-reported tokens of CTO, workers, reviewers): catch up on stored events, then record live ones.
  const workUsage = new WorkUsage(db);
  workUsage.catchUp();
  workUsage.onRecorded = provider => bus.emit({ type: 'consumption.updated', provider });
  agents.eventListeners.push(ev => workUsage.record(ev));
  agents.markInterruptedOnStartup();
  const streamLimits: StreamLimitState = {};
  const planSnapshots = () => ({ claude: usage.snapshot('claude') as LimitsSnapshot | undefined, chatgpt: usage.snapshot('chatgpt') as LimitsSnapshot | undefined });
  const gateFor = (h: 'claude_code' | 'codex') => gate(h, planSnapshots(), streamLimits, { stopAtPercent: budgets.global().workStopAtPercent });
  // Discussions: the plan gate before every reply on a plan, at hard limits only (early warnings do not refuse a reply);
  // the owner's discussion stop-at percentage only when set.
  const PLAN_HARNESS: Record<string, 'claude_code' | 'codex'> = { 'claude-cli': 'claude_code', chatgpt: 'codex' };
  planGate = provider => {
    const h = PLAN_HARNESS[provider];
    return h ? gate(h, planSnapshots(), streamLimits, { stopAtPercent: budgets.global().discussionStopAtPercent ?? 100, warnings: false }) : { allowed: true };
  };
  // Every Work start (CTO turn, worker, reviewer) asks this; a refusal records the project's budget pause (the Inbox item).
  const budgetFor = (projectId: string) => { const b = budgets.enforce(projectId); return { allowed: b.allowed, reason: b.reason }; };
  budgets.start();
  const supervisor = new AgentSupervisor({
    store: agents, dataDir: config.dataDir,
    claudeBin: opts.orchestrator?.claudeBin ?? config.claudeBin, claudeBinArgs: opts.orchestrator?.claudeBinArgs,
    codexBin, codexBinArgs: opts.orchestrator?.codexBinArgs, codexProfile,
    onCodexSignedOut: projectId => codexRefusedProjects.add(projectId),
    initTimeoutMs: opts.orchestrator?.initTimeoutMs,
    workModeOn: id => store.project(id)?.workMode === true,
    gate: gateFor, budget: budgetFor,
    onClaudeRateLimit: info => {
      streamLimits.claude = { status: String(info.status ?? ''), at: new Date().toISOString(), overageInUse: info.isUsingOverage === true || info.overageInUse === true };
      usage.refreshSoon('claude');
    },
  });
  const tickets = new Tickets(db, roadmap);
  tickets.onChange = t => {
    bus.emit({ type: 'ticket.updated', projectId: t.projectId, ticketId: t.id }); bus.emit({ type: 'roadmap.updated', projectId: t.projectId });
    // A recorded review or output changes how the ticket's agents read (verdict, output number): send them again.
    const mine = agents.nodes(t.projectId).filter(n => n.ticketId === t.id && n.parentId === null);
    if (mine.length) bus.emit({ type: 'agent.updated', projectId: t.projectId, nodes: viewNodes(mine) });
  };

  // The CTO (docs/ORCHESTRATOR.md §3, §8 O2): one read-only Claude Code session per project, woken by events.
  const ctoMemory = new CtoMemory(db);
  let httpPort = config.port;
  const worktrees = new Worktrees(config.dataDir);
  let controller: TicketController | undefined;
  let merger: MergeExecutor | undefined;
  let specialists: Specialists | undefined;
  let feedback: Feedback | undefined;
  const orchSettings = new OrchSettingsStore(db);
  const ctoService = cto = new CtoService({
    store, roadmap, tickets, agents, supervisor, memory: ctoMemory, repos, worktrees, bus, engine, mcp,
    mcpUrl: () => `http://127.0.0.1:${httpPort}/mcp`, dataDir: config.dataDir, gate: gateFor, budget: budgetFor,
    usage: () => ({ claude: usage.snapshot('claude') ?? null, chatgpt: usage.snapshot('chatgpt') ?? null, openrouter: usage.snapshot('openrouter') ?? null }),
    controller: () => controller,
    merger: () => merger,
    reviewers: projectId => orchSettings.get(projectId).reviewers,
    projectSettings: projectId => orchSettings.get(projectId),
    wakeBatchMs: opts.orchestrator?.ctoWakeBatchMs,
    specialists: () => specialists,
    documents: buildDocuments,
    extraTools: [proposeRunConfigCtoTool({ memory: ctoMemory, configs: runConfigs, changed: runConfigChanged, questionsChanged: projectId => bus.emit({ type: 'cto.updated', projectId, what: 'questions' }) })],
    onQuestionAnswered: q => { if (resolveProposal(runConfigs, runConfigs.byQuestion(q.id), q.answerOption)) runConfigChanged(q.projectId); },
    feedback: () => feedback,
  });

  // Workers and reviewers (docs/ORCHESTRATOR.md §8 O3): the attempt procedure's checks, reviews and merge readiness.
  controller = new TicketController({
    db, roadmap, tickets, agents, supervisor, repos, worktrees, settings: orchSettings, bus, mcp,
    mcpUrl: () => `http://127.0.0.1:${httpPort}/mcp`, dataDir: config.dataDir, gate: gateFor, budget: budgetFor, providers,
    repoFor: projectId => { const id = ctoMemory.state(projectId).repoId; const r = id ? repos.get(id) : undefined; return r ? { clonePath: r.clonePath, syncedSha: r.syncedSha, branch: r.branch } : undefined; },
    notify: (projectId, kind, payload, key) => ctoService.notify(projectId, kind, payload, key),
    askOwner: (projectId, q) => { const question = ctoMemory.ask(projectId, q); bus.emit({ type: 'cto.updated', projectId, what: 'questions' }); return question.id; },
    recordReviewUsage: u => workUsage.recordReview(u),
    designContext: item => renderDesignContext(item, { artifacts, mockups }),
    documents: buildDocuments,
    specialists: () => specialists,
  });
  const ticketController = controller;
  const repoFor = (projectId: string) => { const id = ctoMemory.state(projectId).repoId; const r = id ? repos.get(id) : undefined; return r ? { clonePath: r.clonePath, syncedSha: r.syncedSha, branch: r.branch } : undefined; };
  // The specialists (docs/ORCHESTRATOR.md §3.7b): QA before workers, the security reviewer by rule, the writer after merges.
  specialists = new Specialists({
    db, tickets, roadmap, agents, supervisor, worktrees, settings: orchSettings, dataDir: config.dataDir, gate: gateFor, budget: budgetFor, repoFor,
    controller: () => controller,
    notify: (projectId, kind, payload, key) => ctoService.notify(projectId, kind, payload, key),
    specContext: item => renderSpecContext(item, {
      get: id => artifacts.get(id), versionByNumber: (id, n) => artifacts.versionByNumber(id, n), version: id => artifacts.version(id),
      section: (md, path) => { const sec = findSection(md, path); return sec ? { path: sec.path, text: sec.text } : undefined; },
    }),
    designContext: item => renderDesignContext(item, { artifacts, mockups }),
    writerBatchMs: opts.orchestrator?.writerBatchMs,
  });
  const specialistsService = specialists;
  const nodeViewDeps = {
    reviews: (id: string) => ticketController.reviews(id), outputs: (id: string) => ticketController.outputs(id),
    ticket: (id: string) => tickets.get(id), stopRequestedBy: (rootId: string) => agents.stopRequestedBy(rootId),
    effortDefault: (harness: string, model: string | null) => modelEfforts.effortDefault(harness, model),
  };
  viewNodes = nodes => decorateNodes(nodes, nodeViewDeps);
  // The chart's side pane: what a ticket waits on, why its merge waits for the owner, and its roadmap item (explicit records).
  const ticketContextDeps = {
    openQuestions: (projectId: string) => ctoMemory.questions(projectId, 'open'),
    agents: (ticketId: string) => { const t = tickets.get(ticketId); return t ? agents.nodes(t.projectId).filter(n => n.ticketId === ticketId) : []; },
    mergeReasons: (ticketId: string) => ticketController.view(ticketId).merges.filter(m => ['awaiting_owner', 'ready_to_merge'].includes(m.status)).at(-1)?.reasons ?? [],
    item: (itemId: string) => roadmap.item(itemId),
    stageOf: (i: { status: string; hasUi: boolean }) => stageOf(i as never),
    docTitle: (id: string) => artifacts.get(id)?.title ?? null,
  };
  // Merging (docs/ORCHESTRATOR.md §8 O4): in the app's clone only, one per project at a time, never pushed.
  const mergeExecutor = merger = new MergeExecutor({
    db, tickets, controller: ticketController, settings: orchSettings, worktrees, roadmap, bus, dataDir: config.dataDir,
    notify: (projectId, kind, payload, key) => ctoService.notify(projectId, kind, payload, key),
  });

  // Run the product: main (the base branch's tip in the clone) or a ticket's output commit, each in its own checkout.
  const runner = new ProductRunner({
    db, dataDir: config.dataDir, bus, configs: runConfigs, ...opts.run,
    base: async projectId => {
      const repoId = ctoMemory.state(projectId).repoId;
      const b = repoId ? await ticketController.base(projectId) : undefined;
      return b ? { repoId: repoId!, clonePath: b.clonePath, tip: b.tip } : undefined;
    },
    ticketCommit: (ticketId, commit) => {
      const t = tickets.get(ticketId);
      if (!t) return { error: 'Ticket not found.', status: 404 };
      const v = ticketController.view(t.id);
      const target = diffTarget({ outputs: v.outputs, merges: v.merges, commit });
      return target.ok ? { projectId: t.projectId, commitSha: target.commitSha } : { error: target.message, status: target.status };
    },
  });
  runner.recover();

  // Build → Define feedback (docs/ORCHESTRATOR.md §2.2a): spec issues to the rooms, answers saved as knowledge, block resolutions.
  feedback = new Feedback({
    db, roadmap, tickets, memory: ctoMemory, kb, artifacts,
    roomChapter: (projectId, stage) => { const room = rooms?.roomOf(projectId, stage); return room ? (rooms!.current(room.id) ?? rooms!.ensureCurrentChapter(room.id)).id : undefined; },
    postAsCto: (discussionId, text, meta) => engine.postExternalMessage({ discussionId, participantId: CTO_PARTICIPANT_ID, text, meta }),
    postToRoomLead: (projectId, stage, text, meta) => {
      const room = rooms?.roomOf(projectId, stage);
      const lead = room?.synthesizerId ? store.participant(room.synthesizerId) : undefined;
      if (!room || !lead) return undefined;
      const discussionId = (rooms!.current(room.id) ?? rooms!.ensureCurrentChapter(room.id)).id;
      const { message } = engine.postOwnerMessage({ discussionId, text: `@${lead.handle} ${text}`, targets: [lead.id], ignoreMentions: true, meta });
      return { messageId: message.id, discussionId };
    },
    changed: (projectId, what) => {
      if (what === 'questions') bus.emit({ type: 'cto.updated', projectId, what: 'questions' });
      else if (what === 'knowledge') bus.emit({ type: 'kb.updated', projectId });
      else if (what === 'tickets') bus.emit({ type: 'cto.updated', projectId, what: 'tickets' });
      else bus.emit({ type: 'roadmap.updated', projectId });
    },
  });
  const feedbackService = feedback;
  const kdeps = { store, artifacts, kb, bus, approvals, notes: sectionNotes };
  const appSettings = new AppSettings(db);
  const roomService = rooms = new Rooms({
    store, artifacts, kb,
    // A new room's participants: Settings → Defaults → Discussions models, else the newest participant on that provider,
    // else the provider's first listed model (fixed order, explicit data only).
    modelFor: async provider => {
      const set = (appSettings.discussions().models as Record<string, { model: string; effort: string | null } | undefined>)[provider];
      if (set?.model) return { model: set.model, effort: (set.effort ?? null) as never };
      const last = db.prepare('SELECT model, effort FROM participants WHERE provider=? ORDER BY created_at DESC LIMIT 1').get(provider) as { model: string; effort: string | null } | undefined;
      if (last) return { model: last.model, effort: (last.effort ?? null) as never };
      const p = providers.find(x => x.id === provider);
      const first = p ? (await p.listModels().catch(() => null))?.models?.[0] : undefined;
      return first ? { model: first.id, effort: null } : null;
    },
    designer: projectId => { const s = orchSettings.get(projectId).designer; return { model: s.model, effort: s.effort }; },
    groupDefaults: () => { const d = appSettings.discussions(); return { mode: d.mode, autoLimit: d.autoLimit, settleCeiling: d.settleCeiling, maxToolRounds: d.maxToolRounds }; },
    requestSummary: (discussionId, leadId) => engine.requestChapterSummary(discussionId, leadId),
    endDiscussion: id => engine.endDiscussion(id),
    changed: (projectId, groupId) => { bus.emit({ type: 'room.updated', projectId, groupId }); },
  });
  const openrouterReady = async () => { const p = providers.find(x => x.id === 'openrouter'); return p ? (await p.status()).ready : false; };
  const router = buildApi({
    store, engine, providers, decorateModels: catalog => modelEfforts.decorate(catalog),
    groupDefaults: () => { const d = appSettings.discussions(); return { mode: d.mode, autoLimit: d.autoLimit, settleCeiling: d.settleCeiling, maxToolRounds: d.maxToolRounds }; },
    onProjectCreated: async projectId => {
      // Settings → Defaults → Work, copied into the new project. Unchanged defaults write nothing.
      const { ctoModel, ctoEffort, ...orch } = appSettings.work();
      const { ctoModel: _m, ctoEffort: _e, ...builtIn } = DEFAULT_WORK;
      const notes: string[] = [];
      const ready = await openrouterReady();
      let reviewers = orch.reviewers;
      if (!ready && reviewers.some(r => r.kind === 'openrouter')) {
        reviewers = reviewers.filter(r => r.kind !== 'openrouter');
        notes.push('The default OpenRouter reviewer was not added because no OpenRouter key is set.');
      }
      const next = { ...orch, reviewers };
      if (JSON.stringify(next) !== JSON.stringify(builtIn)) orchSettings.update(projectId, next, { openrouterReady: ready });
      if (ctoModel !== DEFAULT_WORK.ctoModel || ctoEffort !== DEFAULT_WORK.ctoEffort) ctoMemory.patchState(projectId, { model: ctoModel, effort: ctoEffort });
      return notes;
    },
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
    onDiscussionEnded: id => pendingKnowledgeCount(kdeps, id),
    discussionExtras: withDocumentView(discussionRepoHooks(repos), artifacts),
    extend: r => {
      r.get('/usage', ({ query }) => usage.view({ days: Math.min(90, Math.max(1, Number(query.get('days')) || 7)) }));
      r.post('/usage/refresh', async ({ body }) => {
        const keys = body?.provider ? [body.provider] : Object.keys(usageSources);
        await Promise.all(keys.filter((k: string) => k in usageSources).map((k: string) => usage.refresh(k as keyof UsageSources)));
        return usage.view();
      });
      registerKnowledgeRoutes(r, kdeps);
      registerReviewRoutes(r, { ...kdeps, engine, ctoMemory, merges: projectId => mergeExecutor.ownerCandidates(projectId).map(m => mergeExecutor.card(m)) });
      registerInboxRoutes(r, {
        store, artifacts, kb, decisions, providers,
        designPending: documentId => mockups.pending(documentId),
        rooms: projectId => roomService.view(projectId),
        ctoQuestions: projectId => ctoMemory.questions(projectId, 'open'),
        questionBlock: questionId => feedbackService.questionBlock(questionId),
        agents: projectId => agents.nodes(projectId),
        tickets: projectId => tickets.list(projectId),
        merges: projectId => mergeExecutor.ownerCandidates(projectId).map(m => mergeExecutor.card(m)),
        budgetPause: projectId => budgets.openPause(projectId),
        codexAgents: async projectId => {
          // Fixed rule: the project uses Codex for agents (a GPT reviewer is selected, or a Codex agent was refused).
          if (!orchSettings.get(projectId).reviewers.some(x => x.kind === 'gpt') && !codexRefusedProjects.has(projectId)) return undefined;
          const why = codexRefusalReason(await codexProfile.status(), codexBin);
          return why ? { detail: why } : undefined;
        },
        answer: {
          currentChapter: groupId => roomService.current(groupId)?.id,
          post: input => engine.postOwnerMessage({ ...input, ignoreMentions: true }),
          changed: projectId => { bus.emit({ type: 'decision.updated', projectId }); bus.emit({ type: 'kb.updated', projectId }); },
          onResolved: (d, option) => { if (resolveProposal(runConfigs, runConfigs.byDecision(d.id), option)) runConfigChanged(d.projectId); },
        },
        runProposal: runConfigs,
        marks: inboxMarks,
        marked: projectId => bus.emit({ type: 'inbox.updated', projectId }),
      });
      registerRoadmapRoutes(r, { store, roadmap, bus, artifacts, tickets: pid => tickets.list(pid),
        proposals: { list: roadmapProposals, apply: roadmapApplier({ roadmap, artifacts, kb, store }) },
        resolveBlock: (itemId, body) => {
          const blocked = roadmap.item(itemId)?.blocked;
          const q = blocked ? feedbackService.openQuestionOf(blocked) : undefined;
          const resolution = BLOCK_RESOLUTIONS.indexOf(body.resolution as never);
          if (q) {
            if (resolution < 0) throw new HttpError(400, `resolution must be one of ${BLOCK_RESOLUTIONS.join(', ')}.`);
            return { question: ctoService.answerQuestion(q.id, { option: resolution, text: body.text ?? undefined, acceptance: body.acceptance }) };
          }
          const r2 = feedbackService.resolveDirect(itemId, body);
          ctoService.blockResolved(r2.item.projectId, { itemId, resolution: String(body.resolution), label: BLOCK_OPTION_LABELS[body.resolution as never],
            text: body.text ?? null, cancelledTicket: r2.cancelledTicket, recheckedTicket: r2.recheckedTicket, kept: r2.kept, roomMessageId: r2.roomMessageId });
          return { cancelledTicket: r2.cancelledTicket, recheckedTicket: r2.recheckedTicket, kept: r2.kept, roomMessageId: r2.roomMessageId };
        } });
      registerRoomRoutes(r, { store, rooms: roomService });
      registerDesignRoutes(r, { store, artifacts, mockups, frames: mockupFrames, bus, settings: orchSettings, roadmap, notes: mockupNotes,
        currentChapter: groupId => roomService.current(groupId)?.id,
        post: input => engine.postOwnerMessage({ ...input, ignoreMentions: true }),
        groupDefaults: () => { const d = appSettings.discussions(); return { mode: d.mode, autoLimit: d.autoLimit, settleCeiling: d.settleCeiling, maxToolRounds: d.maxToolRounds }; } });
      registerStageSummaryRoutes(r, { store, roadmap, artifacts, designPending: documentId => mockups.pending(documentId), tickets: pid => tickets.list(pid), merges: pid => mergeExecutor.list(pid).filter(m => !mergeExecutor.heldBy(m.ticketId)), agents: pid => agents.roots(pid) });
      registerOrchestratorRoutes(r, { store, bus, supervisor, tickets, ctoMessage: (pid, text) => ctoService.postOwnerMessage(pid, text),
        // The CTO's tool calls in its transcript read like the room tools' activity (toolLabel.ts).
        describeTool: (n, call) => (n.kind === 'cto' ? ctoService.describeTool(n.projectId, call, n.cwd ?? undefined) : undefined),
        view: {
          nodes: viewNodes,
          ticket: t => ({ ...t, latest: ticketLatest(t, { view: id => ticketController.view(id), qaRuns: id => specialistsService.runs(id) }), ...ticketContext(t, ticketContextDeps) }),
          detail: t => {
            const v = ticketController.view(t.id);
            return { outputs: outputsTimeline({ outputs: v.outputs, reviews: v.reviews, checks: v.checks, merges: v.merges }), qaRuns: specialistsService.runs(t.id) };
          },
        } });
      registerRunRoutes(r, { store, bus, configs: runConfigs, runner });
      registerCtoRoutes(r, { store, bus, cto: ctoService, memory: ctoMemory });
      registerBudgetRoutes(r, { store, budgets });
      registerWorkerRoutes(r, { store, bus, tickets, controller: ticketController, settings: orchSettings, merger: mergeExecutor, dataDir: config.dataDir, openrouterReady });
      registerSettingsRoutes(r, {
        settings: appSettings, bus, db, dataDir: config.dataDir, openrouterReady, revealPath: opts.revealPath ?? openInFinder,
        version: (JSON.parse(readText(path.join(ROOT, 'package.json')) || '{}') as { version?: string }).version ?? 'unknown',
        notice: () => [readText(path.join(ROOT, 'NOTICE')), readText(path.join(ROOT, 'licenses', 'OFL-1.1.txt'))].filter(Boolean).join('\n\n'),
      });
      if (openrouter) registerOpenRouterRoutes(r, { account: openrouter, changed: () => bus.emit({ type: 'provider.status', provider: 'openrouter', detail: 'key-changed' }) });
      registerCodexProfileRoutes(r, { profile: codexProfile, changed: () => bus.emit({ type: 'provider.status', provider: 'codex-agents', detail: 'changed' }) });
      registerSourceRoutes(r, { store, sources, repos, gh, changed: projectId => bus.emit({ type: 'sources.updated', projectId }) });
      r.get('/skills', () => ({ skills: skills.map(({ body: _b, dir: _d, ...rest }) => rest) }));
      r.post('/skills/reload', () => { const res = reloadSkills(); return { count: res.skills.length, warnings: res.warnings }; });
    },
  });
  const http = await startServer({
    port: config.port, bus, router, token: opts.token,
    staticDir: opts.staticDir ?? path.join(ROOT, 'web', 'dist'),
    mcp: (req, res) => mcp.handle(req, res),
    mockupFrame: { page: ticket => mockupFrames.page(ticket), csp: MOCKUP_FRAME_CSP },
  });
  httpPort = http.port;
  cto.start();
  // Every project has its rooms (existing group chats become them; see migration 17).
  for (const p of store.projects()) void roomService.ensure(p.id).catch(e => console.warn('[rooms]', (e as Error).message));
  void ticketController.recover();

  return {
    config, db, store, bus, engine, usage, roadmap, artifacts, kb, providers, http, sources, repos, gh, agents, supervisor, tickets, cto: ctoService, ctoMemory,
    controller: ticketController, orchSettings, budgets, worktrees, merger: mergeExecutor, workUsage, appSettings, mockups, mockupNotes, approvals, sectionNotes, specialists: specialistsService, rooms: roomService, decisions, roadmapProposals, runConfigs, runner, feedback: feedbackService,
    url: `http://127.0.0.1:${http.port}/`,
    /**
     * Deterministic shutdown: stop starting new work (timers, CTO wakes, procedure steps), stop every agent process,
     * then wait until everything already in flight — CTO turns, the ticket procedure's queued steps, specialists'
     * steps and merge queues — has settled, and only then close the database (nothing writes to a closed db).
     */
    async close() {
      usage.stop();
      budgets.close();
      codexLimits?.stop();
      codexProfile.stop();
      // The owner's product runs: stopped (SIGTERM, then SIGKILL after the timeout) and awaited.
      await runner.stopAll();
      await ctoService.close();
      ticketController.close();
      specialistsService.close();
      await supervisor.stopAll();
      await settleAll([ctoService.idle(), ticketController.idle(), specialistsService.idle(), mergeExecutor.idleAll()]);
      // Steps that were waiting on the stopped processes may have queued one last (skipped) step: drain again.
      await settleAll([ticketController.idle(), specialistsService.idle(), mergeExecutor.idleAll(), ctoService.idle()]);
      await engine.shutdown();
      await http.close();
      db.close();
    },
  };
}

/** Waits for every promise to settle (never rejects; a close must not fail half-way). */
async function settleAll(ps: Promise<unknown>[]) { await Promise.allSettled(ps); }

/** One line of metadata (never content) for the briefing's source list. */
function sourceLine(s: Source): string {
  const kind = s.mime === 'application/pdf' ? 'PDF' : s.mime.includes('wordprocessing') ? 'DOCX' : s.mime === 'text/markdown' ? 'Markdown' : 'text';
  const size = s.pages ? `${s.pages} pages` : `${s.chunkCount} sections`;
  const state = s.status === 'ready' ? (s.note ? ` — ${s.note}` : '') : s.status === 'failed' ? ' — extraction failed' : ' — processing';
  return `${kind}, ${size}, file ${s.filename}${s.groupId ? ', this group only' : ''}${state}`;
}

/** Adds the discussion's living document (B3) to GET/PATCH /discussions/:id responses. */
function withDocumentView(inner: { patch(id: string, body: any): void; view(id: string): Record<string, unknown> }, artifacts: Artifacts) {
  return {
    patch: inner.patch,
    view(discussionId: string) {
      const doc = artifacts.forDiscussion(discussionId);
      const head = doc ? artifacts.version(doc.headVersionId!) : undefined;
      const approved = doc?.approvedVersionId ? artifacts.version(doc.approvedVersionId) : undefined;
      return {
        ...inner.view(discussionId),
        document: doc ? { id: doc.id, title: doc.title, kind: doc.kind, headNumber: head?.number ?? null, approvedNumber: approved?.number ?? null,
          headVersionId: doc.headVersionId } : null,
      };
    },
  };
}
