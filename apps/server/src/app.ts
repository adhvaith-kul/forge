import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { BlueprintWriter } from '#blueprint';
import { BuildOrchestrator, playwrightBrowserCheck, PreviewManager, PrWatcher, PR_WATCH_INTERVAL_MS, type MergeLimits, type PreviewTimeLimits } from '#build';
import { ContextEngine } from '#context';
import { GitHubClient, inspectRepo, type RepoInspection } from '#git';
import { DefaultRuntimeRegistry, createProviderSetup, type ProviderSetup, type RuntimeRegistry } from '#runtime';
import {
  BlueprintKindSchema,
  InitiativePatchInputSchema,
  AttachmentInvariantError,
  InvariantError,
  assert,
  MOCKUP_FRAME_CSP,
  MockupValidationError,
  PIPELINE_LIMITS,
  PlanRevisionSchema,
  StudioMessageInputSchema,
  TaskTrackSchema,
  type ProjectSettings,
  type ProviderAuthState,
  type ProviderInstallState,
  type ProviderKind,
  type ServerEvent,
  type Task,
} from '#shared';
import { ATTACHMENT_DRAIN_MS, defaultSecretsDir, isSecretName, openDatabase, SecretStore, Store } from '#store';
import { StudioService } from '#studio';
import { DEFAULT_ATTACHMENT_LIMITS, mountAttachmentRoutes, sendClaiming, trackMessageArrival, type AttachmentLimits } from './attachment-routes.ts';
import { seedDemoData } from './demo.ts';
import { createMcpSessionFactory, McpSessionRegistry, mountMcp } from './mcp.ts';
import { mountPrRoutes } from './pr-routes.ts';
import { mountProviderRoutes } from './provider-routes.ts';
import { mountSideChatRoutes } from './side-chat-routes.ts';
import { readTaskDiff } from './task-diff.ts';
import { assertProjectSettings, mountTaskRoutes, optionalJson, statusOfInvariant, type TaskRoutesDeps } from './task-routes.ts';
import { createTrustPolicy, isJsonContentType, refuseRequest } from './trust.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, '../../web/dist');

/** Bounded, short-lived mockup preview tickets (TigerStyle: nothing unbounded). */
export const MOCKUP_TICKET_TTL_MS = 10 * 60_000;
export const MAX_MOCKUP_TICKETS = 64;

/**
 * The ONLY task fields a human may PATCH. Build-owned fields (prNumber, prUrl, worktreePath, branch,
 * ciStatus, reviews, diffmap, verifications, headSha, …) are rejected, and status may only move
 * between backlog ↔ ready.
 */
const TaskPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(20_000),
    track: TaskTrackSchema,
    acceptanceCriteria: z.array(z.string().max(2_000)).max(50),
    verificationOracle: z.string().max(4_000).nullable(),
    dependsOn: z.array(z.string().min(1)).max(50),
    status: z.enum(['backlog', 'ready']),
  })
  .partial()
  .strict();

const SaveDocSchema = z.object({
  initiativeId: z.string().nullish(),
  kind: BlueprintKindSchema,
  slug: z.string().min(1),
  title: z.string().min(1),
  content: z.string(),
  summary: z.string().optional(),
  approve: z.boolean().optional(),
  /** The version the content was made from; absent = a new document. */
  baseVersion: z.number().int().positive().optional(),
});

const VaultQuerySchema = z.object({
  handle: z.string().optional(),
  query: z.string().optional(),
  startLine: z.number().optional(),
  endLine: z.number().optional(),
  /** The session whose context is being inspected: it decides which entries are there. */
  sessionId: z.string().optional(),
});

const ApproveDocSchema = z.object({ version: z.number().int().positive().optional() }).strict();

const ApprovePlanSchema = z
  .object({
    /** The plan that was reviewed. */
    planRevision: PlanRevisionSchema,
    tasks: z
      .array(
        z.object({
          title: z.string().trim().min(1).max(300),
          description: z.string().max(20_000).optional(),
          track: TaskTrackSchema.optional(),
          acceptanceCriteria: z.array(z.string().max(2_000)).max(50).optional(),
        }),
      )
      .max(PIPELINE_LIMITS.maxProposedTasks)
      .optional(),
  })
  .strict();

/** `patches=0`: only what changed and how much. */
const DiffQuerySchema = z.object({ patches: z.enum(['0', '1']).default('1') });

const ArchitectureRunSchema = z.object({ secondOpinion: z.boolean().optional() }).strict();

/** A project's base branch is one of the repo's; nothing is taken for it when the repo does not say which. */
function assertBaseBranch(repo: RepoInspection, branch: unknown): void {
  assert(repo.isGitRepo, 'REPO_UNAVAILABLE', 'The repository cannot be read, so its branches are not known');
  assert(typeof branch === 'string' && branch !== '', 'BASE_BRANCH_REQUIRED', 'Choose the branch tasks start from and merge into');
  const there = repo.branches.length === 0 ? branch === repo.currentBranch : repo.branches.includes(branch);
  assert(there, 'BASE_BRANCH_MISSING', `There is no branch "${branch}" in this repository`);
}

export interface CreateAppOptions {
  dbPath?: string;
  runtime?: RuntimeRegistry;
  github?: GitHubClient;
  demo?: boolean;
  webDistDir?: string;
  /** Base URL Tier 2 agents use to reach /mcp/:token. Defaults to the address `listen()` binds. */
  mcpBaseUrl?: string;
  /** Extra hostnames (besides loopback) accepted in the Host header. */
  allowedHosts?: string[];
  /** Extra origins (`http://name:port`) whose pages may call this server; by default only its own. */
  allowedOrigins?: string[];
  /** Editor lookup and launch, replaceable in tests. */
  editors?: TaskRoutesDeps['editors'];
  /** App preview time limits, shorter in tests. */
  previewLimits?: Partial<PreviewTimeLimits>;
  /** Merge time limits, shorter in tests. */
  mergeLimits?: Partial<MergeLimits>;
  /**
   * Where uploaded attachments are kept. Default: beside the database, `<file>.attachments/` for the database file
   * `<file>` (e.g. `assembly-line.sqlite.attachments/`); for an in-memory database a temporary directory that
   * `dispose()` removes. A folder holds the id of the database it belongs to (see `AttachmentStore.folder`).
   */
  attachmentsDir?: string;
  /** Upload limits, smaller in tests. */
  attachmentLimits?: Partial<AttachmentLimits>;
  /**
   * While another server holds the attachments folder's lock, how often this one tries to take it after its first five
   * seconds (see `LockRetry`). Default `ATTACHMENT_LOCK_RETRY_MS`; shorter in tests.
   */
  attachmentLockRetryMs?: number;
  /**
   * Where API keys are kept, one `0600` file each in a `0700` folder. Default: beside the database file as
   * `<file>.secrets` (e.g. `assembly-line.sqlite.secrets/`); for an in-memory database a temporary directory that
   * `dispose()` removes. Keys are never written to the database.
   */
  secretsDir?: string;
  /**
   * The app's data folder. Pinned ACP adapters installed from Settings go to `<dataDir>/tools/<agentId>/<version>/`;
   * without one, none are installed or used (the pinned npx fallback still is).
   */
  dataDir?: string;
  /** Provider sign-in and install, replaceable in tests (default: the official CLIs). */
  providerSetup?: (callbacks: {
    toolsDir: string | null;
    onAuth: (state: ProviderAuthState) => void;
    onInstall: (state: ProviderInstallState) => void;
    onChanged: (provider: ProviderKind) => void;
  }) => ProviderSetup;
  /**
   * How often open PRs are read from GitHub for CI and conflicts (see `PrWatcher`); 0 never. Default every two
   * minutes, never in demo mode (its PRs are not on GitHub).
   */
  prWatchIntervalMs?: number;
}

/** How often a server that started while another held the attachments folder tries to take its lock (see `LockRetry`). */
export const ATTACHMENT_LOCK_RETRY_MS = 30_000;

/** How often uploads nobody sent, and attachments of deleted messages, are removed. */
export const ATTACHMENT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The default attachments directory for a database (see `CreateAppOptions.attachmentsDir`); null for an in-memory one. */
export function defaultAttachmentsDir(dbPath: string | undefined): string | null {
  if (dbPath === undefined || dbPath === ':memory:') return null;
  // The whole file name, so `state.sqlite` and `state.db` never share a folder. The earlier `<stem>-attachments` name
  // existed only on the unreleased attachments branch: no folder of that name is moved here.
  return path.join(path.dirname(dbPath), `${path.basename(dbPath)}.attachments`);
}

/** The `settings` key API keys were kept under, in the database, before they moved to the secrets folder. */
const LEGACY_API_KEYS_SETTING = 'api_keys';
const NO_ROW = Symbol('no settings row');

/**
 * Moves API keys an earlier version kept in the database into the secrets folder, then removes them from the database.
 * A key already in the folder is not replaced. The database row is removed only once every key in it is safe in the
 * folder (or cannot be kept: a name the folder refuses is reported, without its value, and dropped with the row).
 */
function migrateLegacyApiKeys(store: Store, secrets: SecretStore): void {
  // The row's own existence decides, so a row that is not valid JSON is still found and removed.
  if (!store.hasSetting(LEGACY_API_KEYS_SETTING)) return;
  const legacy = store.getSetting<unknown>(LEGACY_API_KEYS_SETTING, NO_ROW);
  if (legacy === NO_ROW) {
    console.error('The API keys an earlier version kept in the database could not be read (not valid JSON); they were dropped.');
  } else if (typeof legacy === 'object' && legacy !== null && !Array.isArray(legacy)) {
    const held = new Set(secrets.listNames());
    for (const [name, value] of Object.entries(legacy as Record<string, unknown>)) {
      if (typeof value !== 'string' || value.trim() === '') continue;
      if (!isSecretName(name)) {
        console.error(`An API key named ${JSON.stringify(name)} was not moved to the secrets folder: the name is not valid.`);
        continue;
      }
      if (value.includes('\0')) {
        console.error(`An API key named ${JSON.stringify(name)} was not moved to the secrets folder: the value is not valid.`);
        continue;
      }
      if (!held.has(name)) secrets.set(name, value.trim());
    }
  }
  store.deleteSetting(LEGACY_API_KEYS_SETTING);
}

/**
 * The server. A start that fails anywhere gives back what it had taken before it rethrows: the attachments folder's
 * lock and its timers, the database connection, the temporary folders, the demo repo (see `assembleApp`).
 */
export function createApp(opts: CreateAppOptions = {}) {
  const undo: Array<() => void> = [];
  try {
    return assembleApp(opts, undo);
  } catch (err) {
    for (const step of undo.reverse()) {
      try {
        step();
      } catch (cleanupErr) {
        console.error('A failed start could not clean up:', cleanupErr);
      }
    }
    throw err;
  }
}

/** Builds the server; each resource it takes is given back by a step added to `undo` (run, last first, if it throws). */
function assembleApp(opts: CreateAppOptions, undo: Array<() => void>) {
  const db = openDatabase(opts.dbPath ?? ':memory:');
  undo.push(() => db.close());
  const besideDb = defaultAttachmentsDir(opts.dbPath);
  const tempAttachmentsDir = opts.attachmentsDir === undefined && besideDb === null ? fs.mkdtempSync(path.join(os.tmpdir(), 'al-attachments-')) : null;
  if (tempAttachmentsDir !== null) undo.push(() => fs.rmSync(tempAttachmentsDir, { recursive: true, force: true }));
  const attachmentsDir = opts.attachmentsDir ?? besideDb ?? tempAttachmentsDir!;
  const besideDbSecrets = defaultSecretsDir(opts.dbPath);
  const tempSecretsDir = opts.secretsDir === undefined && besideDbSecrets === null ? fs.mkdtempSync(path.join(os.tmpdir(), 'al-secrets-')) : null;
  if (tempSecretsDir !== null) undo.push(() => fs.rmSync(tempSecretsDir, { recursive: true, force: true }));
  const secrets = new SecretStore(opts.secretsDir ?? besideDbSecrets ?? tempSecretsDir!);
  const store = new Store(db, { attachmentsDir, attachmentsLockRetry: { everyMs: opts.attachmentLockRetryMs ?? ATTACHMENT_LOCK_RETRY_MS } });
  // Gives up the folder's lock and cancels its retry timer.
  undo.push(() => store.attachments.release());
  const attachmentLimits: AttachmentLimits = { ...DEFAULT_ATTACHMENT_LIMITS, ...opts.attachmentLimits };
  /** Never fails the request it follows: what is left is removed by the next sweep. */
  const sweepAttachments = () => {
    try {
      store.attachments.sweep(Date.now());
    } catch (err) {
      console.error('Attachment sweep failed:', err);
    }
  };
  sweepAttachments();
  const attachmentSweeper = setInterval(sweepAttachments, ATTACHMENT_SWEEP_INTERVAL_MS);
  attachmentSweeper.unref();
  undo.push(() => clearInterval(attachmentSweeper));
  // A server that started read-only and has now taken the folder's lock sweeps at once, then on the schedule above.
  store.attachments.onOwner(sweepAttachments);
  const context = new ContextEngine(store);
  // Pinned adapters installed from Settings live under `<dataDir>/tools` (resolved: a relative data dir works too).
  const toolsDir = opts.dataDir ? path.resolve(opts.dataDir, 'tools') : null;
  const runtime = opts.runtime ?? new DefaultRuntimeRegistry({ toolsDir });
  const github = opts.github ?? new GitHubClient();

  const sockets = new Set<WebSocket>();
  const broadcast = (event: ServerEvent) => {
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  };

  migrateLegacyApiKeys(store, secrets);

  const getApiKeys = (): Partial<Record<string, string>> => secrets.getAll();
  /** Which keys are set (not empty); the one answer both routes give. */
  const configuredKeys = (): Record<string, boolean> =>
    Object.fromEntries(Object.entries(getApiKeys()).map(([k, v]) => [k, Boolean(v && v.trim().length > 0)]));

  // Provider sign-in and confirmed installs, into the same tools folder the runtime reads.
  const providerCallbacks = {
    toolsDir,
    onAuth: (state: ProviderAuthState) => broadcast({ type: 'provider.auth', projectId: '', provider: state.provider, state }),
    onInstall: (state: ProviderInstallState) => broadcast({ type: 'provider.install', projectId: '', provider: state.provider, state }),
    onChanged: (provider: ProviderKind) => broadcast({ type: 'provider.updated', projectId: '', provider }),
  };
  const providerSetup = opts.providerSetup ? opts.providerSetup(providerCallbacks) : createProviderSetup(providerCallbacks);
  undo.push(() => providerSetup.dispose());

  // Per-turn MCP tokens for Tier 2 ACP CLIs; the URL is finalized once `listen()` knows the real port.
  const mcpRegistry = new McpSessionRegistry();
  let mcpBaseUrl = opts.mcpBaseUrl ?? 'http://127.0.0.1:4317';
  const createMcpSession = createMcpSessionFactory(mcpRegistry, () => mcpBaseUrl);

  const blueprint = new BlueprintWriter({
    store,
    onUpdated: (projectId, docId) => broadcast({ type: 'blueprint.updated', projectId, docId }),
  });
  // What a stopped process had approved but not yet written to the repo is written first.
  blueprint.recover();

  const studio = new StudioService({
    store,
    runtime,
    context,
    blueprint,
    getApiKeys,
    createMcpSession,
    hooks: {
      onDelta: (projectId, { initiativeId, authorId, turnId, kind }, delta) =>
        broadcast({ type: 'studio.delta', projectId, initiativeId, authorId, turnId, kind, delta }),
      onTurn: (projectId, turn, state) =>
        broadcast({ type: 'studio.turn', projectId, initiativeId: turn.initiativeId, turn, state }),
      onThought: (projectId, { initiativeId, turnId }, delta) => broadcast({ type: 'studio.thought', projectId, initiativeId, turnId, delta }),
      onSideThought: (projectId, { initiativeId, sideChatId, turnId }, delta) => broadcast({ type: 'sidechat.thought', projectId, initiativeId, sideChatId, turnId, delta }),
      onTool: (projectId, turn, phase, name) =>
        broadcast({ type: 'studio.tool', projectId, initiativeId: turn.initiativeId, turnId: turn.turnId, phase, name }),
      onMessage: (projectId, initiativeId, message) =>
        broadcast({ type: 'studio.message', projectId, initiativeId, message }),
      onSideChatUpdated: (projectId, { id, initiativeId }) =>
        broadcast({ type: 'sidechat.updated', projectId, initiativeId, sideChatId: id }),
      onSideMessage: (projectId, message) =>
        broadcast({ type: 'sidechat.message', projectId, initiativeId: message.initiativeId, sideChatId: message.sideChatId, message }),
      onSideTurn: (projectId, turn, state) =>
        broadcast({ type: 'sidechat.turn', projectId, initiativeId: turn.initiativeId, sideChatId: turn.sideChatId, turn, state }),
      onSideDelta: (projectId, { initiativeId, sideChatId, authorId, turnId }, delta) =>
        broadcast({ type: 'sidechat.delta', projectId, initiativeId, sideChatId, authorId, turnId, delta }),
      onSideTool: (projectId, { initiativeId, sideChatId, turnId }, phase, name) =>
        broadcast({ type: 'sidechat.tool', projectId, initiativeId, sideChatId, turnId, phase, name }),
      onInitiativeUpdated: (projectId, initiativeId) =>
        broadcast({ type: 'initiative.updated', projectId, initiativeId }),
      onBlueprintUpdated: (projectId, docId) =>
        broadcast({ type: 'blueprint.updated', projectId, docId }),
      onInboxUpdated: (projectId) =>
        broadcast({ type: 'inbox.updated', projectId }),
      onContextUpdated: (projectId, sessionId) =>
        broadcast({ type: 'context.updated', projectId, sessionId, snapshot: context.snapshot(sessionId) }),
    },
  });

  const previews = new PreviewManager({
    store,
    isTaskBusy: (taskId) => build.isTaskBusy(taskId),
    onUpdated: (preview) => broadcast({ type: 'preview.updated', projectId: preview.projectId, taskId: preview.taskId, preview }),
    limits: opts.previewLimits,
  });

  const build: BuildOrchestrator = new BuildOrchestrator({
    store,
    runtime,
    context,
    github,
    blueprint,
    getApiKeys,
    createMcpSession,
    browserCheck: playwrightBrowserCheck,
    mergeLimits: opts.mergeLimits,
    previews,
    hooks: {
      onTaskUpdated: (projectId, taskId) =>
        broadcast({ type: 'task.updated', projectId, taskId }),
      onInboxUpdated: (projectId) =>
        broadcast({ type: 'inbox.updated', projectId }),
      onContextUpdated: (projectId, sessionId) =>
        broadcast({ type: 'context.updated', projectId, sessionId, snapshot: context.snapshot(sessionId) }),
      onTaskEvent: (projectId, taskId, event) =>
        broadcast({ type: 'task.event', projectId, taskId, event }),
    },
  });

  undo.push(() => {
    build.merger.close();
    void previews.dispose();
  });
  // Builds interrupted by a previous process exit are moved to `blocked` (in-memory locks don't survive restarts).
  build.recoverInterruptedTasks();
  // Merges an earlier process began are settled, and what they left to do is done, while the server already answers.
  const mergesRecovered = build.merger.recover();

  // Open PRs are read from GitHub on a timer: CI that fails or passes, conflicts, PRs merged or closed elsewhere.
  const prWatcher = new PrWatcher({
    store,
    github,
    intervalMs: opts.prWatchIntervalMs ?? (opts.demo ? 0 : PR_WATCH_INTERVAL_MS),
    isTaskBusy: (taskId) => build.isTaskBusy(taskId),
    onTaskUpdated: (projectId, taskId) => broadcast({ type: 'task.updated', projectId, taskId }),
    onInboxUpdated: (projectId) => broadcast({ type: 'inbox.updated', projectId }),
    onTaskEvent: (projectId, taskId, event) => broadcast({ type: 'task.event', projectId, taskId, event }),
  });
  prWatcher.start();
  undo.push(() => void prWatcher.dispose());

  // Demo mode seeds once into an empty database, backed by a real local git repo.
  const demoSeed = opts.demo && store.listProjects().length === 0 ? seedDemoData(store, context, { dbPath: opts.dbPath ?? ':memory:' }) : null;
  if (demoSeed !== null) undo.push(() => demoSeed.dispose());

  // Short-lived opaque tickets for sandboxed HTML mockup iframes (swept on every creation, capped).
  const mockupTickets = new Map<string, { html: string; expiresAt: number }>();
  const issueMockupTicket = (html: string): string => {
    const now = Date.now();
    for (const [t, entry] of mockupTickets) if (entry.expiresAt <= now) mockupTickets.delete(t);
    while (mockupTickets.size >= MAX_MOCKUP_TICKETS) {
      const oldest = mockupTickets.keys().next().value; // Map iterates in insertion order
      if (oldest === undefined) break;
      mockupTickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(16).toString('hex');
    mockupTickets.set(ticket, { html, expiresAt: now + MOCKUP_TICKET_TTL_MS });
    return ticket;
  };

  const trust = createTrustPolicy(opts.allowedHosts, opts.allowedOrigins);
  const app = new Hono();

  // Error boundary
  app.onError((err, c) => {
    // The same body as any invariant's, with the ids of the attachments that caused it.
    if (err instanceof AttachmentInvariantError) {
      return c.json({ error: err.message, code: err.code, attachmentIds: err.attachmentIds }, statusOfInvariant(err.code));
    }
    if (err instanceof InvariantError) {
      return c.json({ error: err.message, code: err.code }, statusOfInvariant(err.code));
    }
    if (err instanceof z.ZodError) {
      return c.json({ error: z.prettifyError(err), code: 'INVALID_INPUT' }, 400);
    }
    if (err instanceof MockupValidationError) {
      return c.json({ error: err.message, code: 'MOCKUP_INVALID' }, 400);
    }
    return c.json({ error: err.message || 'Internal server error' }, 500);
  });

  // A message may claim uploads: it is tracked from its arrival, before its body is read below (see `sendClaiming`).
  app.use('/api/initiatives/:id/messages', trackMessageArrival(store));
  app.use('/api/side-chats/:id/messages', trackMessageArrival(store));

  // -------------------------------------------------------------------------
  // Trust boundary: loopback/allowed Host, same-trust Origin, JSON-only API bodies
  // -------------------------------------------------------------------------
  app.use('*', async (c, next) => {
    const host = c.req.header('host') ?? new URL(c.req.url).host;
    const refused = refuseRequest({ host, origin: c.req.header('origin') }, trust);
    if (refused) {
      return c.json({ error: refused === 'FORBIDDEN_HOST' ? 'Forbidden host' : 'Cross-origin request rejected', code: refused }, 403);
    }
    const method = c.req.method;
    // An upload checks its own body, which may be a file (see attachment-routes.ts); it is not read here.
    const isUpload = method === 'POST' && c.req.path === '/api/attachments';
    if (!isUpload && c.req.path.startsWith('/api/') && (method === 'POST' || method === 'PUT' || method === 'PATCH') && c.req.raw.body !== null) {
      // Cached by Hono, so handlers can still call c.req.json().
      const body = await c.req.text();
      if (body.length > 0 && !isJsonContentType(c.req.header('content-type'))) {
        return c.json({ error: 'Content-Type must be application/json', code: 'UNSUPPORTED_MEDIA_TYPE' }, 415);
      }
    }
    await next();
  });

  mountMcp(app, {
    store,
    context,
    registry: mcpRegistry,
    github,
    onInboxUpdated: (projectId) => broadcast({ type: 'inbox.updated', projectId }),
    onTaskUpdated: (projectId, taskId) => broadcast({ type: 'task.updated', projectId, taskId }),
  });
  /** A run or merge is using the task's records and worktree: nothing that holds them can be deleted. */
  const assertNotBusy = (task: Task) =>
    assert(!build.isTaskBusy(task.id), 'TASK_BUSY', `Task "${task.title}" is building or merging; delete it when that ends`);
  mountTaskRoutes(app, { store, build, previews, broadcast, editors: opts.editors });
  mountPrRoutes(app, { store, github, broadcast });
  mountSideChatRoutes(app, { store, studio, afterDelete: sweepAttachments });
  mountAttachmentRoutes(app, { store, limits: attachmentLimits });
  mountProviderRoutes(app, { setup: providerSetup });

  // -------------------------------------------------------------------------
  // Health, Providers & Settings
  // -------------------------------------------------------------------------
  app.get('/api/health', (c) => c.json({ ok: true, version: '2.0.0-alpha.1' }));

  app.get('/api/providers', async (c) => {
    const providers = await runtime.detectProviders(getApiKeys());
    const gh = await github.isAuthenticated();
    return c.json({ providers, github: gh });
  });

  app.get('/api/settings/api-keys', (c) => {
    return c.json({ configured: configuredKeys() });
  });

  app.put('/api/settings/api-keys', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      // A parser's message quotes part of the text it could not read, which may hold a key.
      return c.json({ error: 'Invalid JSON body.', code: 'INVALID_INPUT' }, 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Send an object of key names to values.', code: 'INVALID_INPUT' }, 400);
    }
    const changes = Object.entries(body as Record<string, unknown>);
    // Everything is checked before anything is written.
    for (const [k, v] of changes) {
      if (!isSecretName(k)) return c.json({ error: `${JSON.stringify(k)} is not a valid key name.`, code: 'INVALID_INPUT' }, 400);
      if (v !== null && typeof v !== 'string') return c.json({ error: `The value of ${JSON.stringify(k)} must be a string or null.`, code: 'INVALID_INPUT' }, 400);
      if (typeof v === 'string' && v.includes('\0')) return c.json({ error: `The value of ${JSON.stringify(k)} is not valid.`, code: 'INVALID_INPUT' }, 400);
    }
    for (const [k, v] of changes) {
      const value = typeof v === 'string' ? v.trim() : '';
      if (value === '') secrets.delete(k);
      else secrets.set(k, value);
    }
    return c.json({ configured: configuredKeys() });
  });

  // -------------------------------------------------------------------------
  // Projects & Repo Inspection
  // -------------------------------------------------------------------------
  app.post('/api/projects/inspect-repo', async (c) => {
    const { repoPath } = (await c.req.json()) as { repoPath: string };
    return c.json(await inspectRepo(repoPath));
  });

  app.get('/api/projects', (c) => c.json({ projects: store.listProjects() }));

  app.post('/api/projects', async (c) => {
    const body = (await c.req.json()) as {
      name: string;
      description?: string;
      repoPath: string;
      githubRepo?: string | null;
      icon?: string;
      color?: string;
      settings?: Partial<ProjectSettings>;
    };
    assertProjectSettings(body.settings);
    const inspection = await inspectRepo(body.repoPath);
    const defaultBranch = body.settings?.defaultBranch ?? inspection.defaultBranch;
    if (inspection.isGitRepo) assertBaseBranch(inspection, defaultBranch);
    const project = store.createProject({
      ...body,
      githubRepo: body.githubRepo ?? inspection.githubRepo,
      settings: {
        ...(body.settings ?? {}),
        ...(defaultBranch === null ? {} : { defaultBranch }),
      },
    });
    try {
      // Auto-import existing .assembly-line/ Blueprint docs if present
      studio.importRepoBlueprints(project.id);
    } catch (err) {
      // Refused: there is no half-made project, so it can be asked for again.
      store.deleteProject(project.id);
      throw err;
    }
    broadcast({ type: 'project.updated', projectId: project.id });
    return c.json({ project, inspection }, 201);
  });

  app.get('/api/projects/:id', (c) => {
    const project = store.getProject(c.req.param('id'));
    if (!project) return c.json({ error: 'Project not found' }, 404);
    return c.json({ project });
  });

  app.patch('/api/projects/:id', async (c) => {
    const patch = await c.req.json();
    assertProjectSettings(patch?.settings);
    const now = store.getProject(c.req.param('id'));
    const defaultBranch = patch?.settings?.defaultBranch;
    if (now && defaultBranch !== undefined && defaultBranch !== now.settings.defaultBranch) {
      assertBaseBranch(await inspectRepo(patch.repoPath ?? now.repoPath), defaultBranch);
    }
    const project = store.updateProject(c.req.param('id'), patch);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    broadcast({ type: 'project.updated', projectId: project.id });
    return c.json({ project });
  });

  app.delete('/api/projects/:id', async (c) => {
    // Studio turns write replies and plans into the project: stop them (or let them end) first.
    if (studio.hasActiveWork(c.req.param('id'))) {
      return c.json({ error: 'An agent is still working in this project; stop it or wait for it to finish before deleting', code: 'STUDIO_BUSY' }, 409);
    }
    const tasks = store.listTasks(c.req.param('id'));
    tasks.forEach(assertNotBusy);
    const taskIds = tasks.map((t) => t.id);
    const deleted = store.deleteProject(c.req.param('id'));
    if (deleted) sweepAttachments();
    if (deleted) await Promise.all(taskIds.map((id) => previews.forget(id)));
    return deleted ? c.json({ ok: true }) : c.json({ error: 'Project not found' }, 404);
  });

  // -------------------------------------------------------------------------
  // Studio: Initiatives, Messages, Scope → Architecture (+ Second Opinion) → Approve
  // -------------------------------------------------------------------------
  app.get('/api/projects/:id/initiatives', (c) => {
    const projectId = c.req.param('id');
    return c.json({
      initiatives: store.listInitiatives(projectId),
      turns: studio.listTurns(projectId),
      sideChats: store.sideChats.listForProject(projectId),
      sideTurns: studio.listSideTurns(projectId),
    });
  });

  app.post('/api/projects/:id/initiatives', async (c) => {
    const body = (await c.req.json()) as { title: string; intent: string };
    const initiative = studio.createInitiative({
      projectId: c.req.param('id'),
      title: body.title,
      intent: body.intent,
    });
    return c.json({ initiative }, 201);
  });

  app.get('/api/initiatives/:id', (c) => {
    const initiative = store.getInitiative(c.req.param('id'));
    if (!initiative) return c.json({ error: 'Initiative not found' }, 404);
    const messages = store.listStudioMessages(initiative.id);
    return c.json({ initiative, messages });
  });

  app.post('/api/initiatives/:id/messages', async (c) => {
    const body = StudioMessageInputSchema.parse(await optionalJson(c));
    return c.json(await sendClaiming(c, body.attachments, () => studio.sendMessage({ initiativeId: c.req.param('id'), ...body })));
  });

  app.patch('/api/initiatives/:id', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    const { planRevision, ...patch } = InitiativePatchInputSchema.parse(await c.req.json());
    return c.json({ initiative: studio.updateInitiativePlan(c.req.param('id'), patch, planRevision) });
  });

  // Stops what the initiative's agents are answering or drafting; nothing of it is stored.
  app.post('/api/initiatives/:id/cancel', (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    return c.json(studio.cancelInitiativeTurn(c.req.param('id')));
  });

  // Pipeline: each route is exactly one model call (Architecture: two only with secondOpinion: true).
  app.post('/api/initiatives/:id/scope', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    return c.json(await studio.draftScope(c.req.param('id')));
  });

  app.post('/api/initiatives/:id/architecture', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    const body = ArchitectureRunSchema.parse(await optionalJson(c));
    return c.json(await studio.draftArchitecture(c.req.param('id'), body));
  });

  app.post('/api/initiatives/:id/second-opinion', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    return c.json(await studio.runSecondOpinion(c.req.param('id')));
  });

  // Legacy single passes (pre-pipeline clients).
  app.post('/api/initiatives/:id/deepen', async (c) => {
    return c.json(await studio.runDeepenPass(c.req.param('id')));
  });

  app.post('/api/initiatives/:id/challenge', async (c) => {
    return c.json(await studio.runChallengePass(c.req.param('id')));
  });

  app.post('/api/initiatives/:id/approve', async (c) => {
    const body = ApprovePlanSchema.parse(await optionalJson(c));
    return c.json(studio.approveInitiative(c.req.param('id'), body.planRevision, body.tasks));
  });

  // -------------------------------------------------------------------------
  // Blueprint Docs & Sandboxed Mockups
  // -------------------------------------------------------------------------
  /** Approved files that are not in the repo yet. */
  const pendingFiles = (projectId: string) => store.listQueuedBlueprintFiles(projectId).length;

  app.get('/api/projects/:id/blueprint', (c) => {
    const kindParam = c.req.query('kind');
    const kind = kindParam ? BlueprintKindSchema.parse(kindParam) : undefined;
    return c.json({
      docs: store.listBlueprintDocs(c.req.param('id'), kind),
      mockups: store.listMockups(c.req.param('id')),
      pendingFiles: pendingFiles(c.req.param('id')),
    });
  });

  app.post('/api/projects/:id/blueprint', async (c) => {
    const { baseVersion, ...input } = SaveDocSchema.parse(await optionalJson(c));
    const doc = studio.saveBlueprintDoc({ projectId: c.req.param('id'), ...input, base: baseVersion ?? 'new' });
    return c.json({ doc }, 201);
  });

  app.get('/api/blueprint/:docId/versions', (c) => {
    return c.json({ versions: store.listBlueprintVersions(c.req.param('docId')) });
  });

  app.post('/api/blueprint/:docId/approve', async (c) => {
    const docId = c.req.param('docId');
    // Without a version (older clients) the current one is approved.
    const { version } = ApproveDocSchema.parse(await optionalJson(c));
    // `version` is the version the approver saw. Check and approve run in one synchronous step, so a newer
    // version saved in the meantime is refused instead of being approved unseen.
    const current = store.getBlueprintDoc(docId);
    if (!current) return c.json({ error: 'Blueprint doc not found' }, 404);
    if (version !== undefined && current.version !== version) {
      return c.json({ error: `This document changed to v${current.version}. Review v${current.version} before approving.` }, 409);
    }
    return c.json({ doc: studio.approveBlueprintDoc(docId, version) });
  });

  app.post('/api/projects/:id/blueprint/import', (c) => {
    return c.json({ docs: studio.importRepoBlueprints(c.req.param('id')) });
  });

  app.post('/api/projects/:id/blueprint/write-files', (c) => {
    const projectId = c.req.param('id');
    studio.writeBlueprintFiles(projectId);
    return c.json({ pendingFiles: pendingFiles(projectId) });
  });

  app.get('/api/projects/:id/blueprint/search', (c) => {
    const q = c.req.query('q') ?? '';
    return c.json({ hits: store.searchBlueprint(c.req.param('id'), q) });
  });

  app.post('/api/projects/:id/mockups', async (c) => {
    const body = (await c.req.json()) as {
      docId: string;
      slug: string;
      title: string;
      html: string;
      summary?: string;
      approved?: boolean;
    };
    const mockup = studio.saveMockup({ ...body, projectId: c.req.param('id') });
    return c.json({ mockup }, 201);
  });

  app.post('/api/mockups/:id/approve', (c) => {
    const mockup = store.approveMockup(c.req.param('id'));
    if (!mockup) return c.json({ error: 'Mockup not found' }, 404);
    return c.json({ mockup });
  });

  app.post('/api/mockups/:id/frame', (c) => {
    const mockup = store.getMockup(c.req.param('id'));
    if (!mockup) return c.json({ error: 'Mockup not found' }, 404);
    const ticket = issueMockupTicket(mockup.html);
    return c.json({ url: `/mockup-frame/${ticket}` });
  });

  app.get('/mockup-frame/:ticket', (c) => {
    const entry = mockupTickets.get(c.req.param('ticket'));
    if (!entry || entry.expiresAt < Date.now()) {
      mockupTickets.delete(c.req.param('ticket'));
      return c.text('Mockup preview expired.', 404);
    }
    c.header('Content-Security-Policy', MOCKUP_FRAME_CSP);
    c.header('X-Content-Type-Options', 'nosniff');
    return c.html(entry.html);
  });

  // -------------------------------------------------------------------------
  // Plan & Build: Tasks, Orchestrator, Diffmap, PR Merge
  // -------------------------------------------------------------------------
  app.get('/api/projects/:id/tasks', (c) => {
    return c.json({ tasks: store.listTasks(c.req.param('id')) });
  });

  app.post('/api/projects/:id/tasks', async (c) => {
    const body = (await c.req.json()) as {
      initiativeId?: string | null;
      title: string;
      description?: string;
      track?: string;
      acceptanceCriteria?: string[];
      verificationOracle?: string | null;
      dependsOn?: string[];
    };
    const task = store.createTask({
      projectId: c.req.param('id'),
      initiativeId: body.initiativeId,
      title: body.title,
      description: body.description,
      track: body.track ? TaskTrackSchema.parse(body.track) : 'feature',
      acceptanceCriteria: body.acceptanceCriteria,
      verificationOracle: body.verificationOracle,
      dependsOn: body.dependsOn,
    });
    broadcast({ type: 'task.updated', projectId: task.projectId, taskId: task.id });
    return c.json({ task }, 201);
  });

  app.patch('/api/tasks/:id', async (c) => {
    const current = store.getTask(c.req.param('id'));
    if (!current) return c.json({ error: 'Task not found' }, 404);
    const patch = TaskPatchSchema.parse(await c.req.json());
    if (patch.status !== undefined) {
      assert(
        current.status === 'backlog' || current.status === 'ready',
        'TASK_STATUS_LOCKED',
        `Task is ${current.status}; only backlog ↔ ready can be changed by hand`,
      );
    }
    if (patch.dependsOn !== undefined) {
      const projectTaskIds = new Set(store.listTasks(current.projectId).map((t) => t.id));
      for (const dep of patch.dependsOn) {
        assert(dep !== current.id, 'TASK_DEP_SELF', 'A task cannot depend on itself');
        assert(projectTaskIds.has(dep), 'TASK_DEP_UNKNOWN', `Unknown dependency ${dep}`);
      }
    }
    const allowed: Partial<Task> = patch;
    const task = store.updateTask(current.id, allowed)!;
    broadcast({ type: 'task.updated', projectId: task.projectId, taskId: task.id });
    return c.json({ task });
  });

  app.delete('/api/tasks/:id', async (c) => {
    const task = store.getTask(c.req.param('id'));
    if (task) assertNotBusy(task);
    const deleted = store.deleteTask(c.req.param('id'));
    if (deleted) await previews.forget(c.req.param('id'));
    return deleted ? c.json({ ok: true }) : c.json({ error: 'Task not found' }, 404);
  });

  app.get('/api/tasks/:id/diff', async (c) => {
    const task = store.getTask(c.req.param('id'));
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const project = store.getProject(task.projectId);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    const { patches } = DiffQuerySchema.parse({ patches: c.req.query('patches') });
    return c.json(await readTaskDiff(store, project, task, patches === '1'));
  });

  app.get('/api/projects/:id/orchestrator', (c) => {
    return c.json(build.getOverview(c.req.param('id')));
  });

  // -------------------------------------------------------------------------
  // Sacred Inbox
  // -------------------------------------------------------------------------
  app.get('/api/projects/:id/inbox', (c) => {
    const includeResolved = c.req.query('all') === '1';
    return c.json({ items: store.listInbox(c.req.param('id'), includeResolved) });
  });

  // -------------------------------------------------------------------------
  // Context Engine & /context Visual Grid API
  // -------------------------------------------------------------------------
  app.get('/api/projects/:id/sessions', (c) => {
    const sessions = store.listSessions(c.req.param('id')).map((s) => context.snapshot(s.id));
    return c.json({ sessions });
  });

  app.get('/api/sessions/:id/context', (c) => {
    return c.json({ snapshot: context.snapshot(c.req.param('id')) });
  });

  app.post('/api/sessions/:id/context/pin', async (c) => {
    const { itemId, pinned } = (await c.req.json()) as { itemId: string; pinned: boolean };
    const snapshot = context.pinItem(c.req.param('id'), itemId, pinned);
    broadcast({ type: 'context.updated', projectId: snapshot.projectId, sessionId: snapshot.sessionId, snapshot });
    return c.json({ snapshot });
  });

  app.post('/api/sessions/:id/context/prune-item', async (c) => {
    const { itemId } = (await c.req.json()) as { itemId: string };
    const result = context.pruneItem(c.req.param('id'), itemId);
    broadcast({ type: 'context.updated', projectId: result.snapshot.projectId, sessionId: result.sessionId, snapshot: result.snapshot });
    return c.json(result);
  });

  app.post('/api/sessions/:id/context/epoch-prune', (c) => {
    const result = context.runEpochPrune(c.req.param('id'));
    broadcast({ type: 'context.updated', projectId: result.snapshot.projectId, sessionId: result.sessionId, snapshot: result.snapshot });
    return c.json(result);
  });

  app.get('/api/sessions/:id/context/handoff-preview', (c) => {
    return c.json({ preview: context.previewHandoff(c.req.param('id')) });
  });

  app.post('/api/sessions/:id/context/handoff', (c) => {
    const result = context.rotateHandoff(c.req.param('id'));
    broadcast({ type: 'context.updated', projectId: result.snapshot.projectId, sessionId: result.snapshot.sessionId, snapshot: result.snapshot });
    return c.json(result);
  });

  app.post('/api/projects/:id/vault/query', async (c) => {
    const { sessionId, ...params } = VaultQuerySchema.parse(await optionalJson(c));
    const projectId = c.req.param('id');
    assert(sessionId === undefined || store.getSession(sessionId)?.projectId === projectId, 'SESSION_NOT_FOUND', `Session ${sessionId} is not of this project`);
    return c.json({ result: context.vault.query(projectId, params, sessionId === undefined ? null : store.sideChatOf(sessionId)) });
  });

  // -------------------------------------------------------------------------
  // Local Zero-Telemetry Observability
  // -------------------------------------------------------------------------
  app.get('/api/projects/:id/observability', (c) => {
    return c.json({ summary: store.getObservabilitySummary(c.req.param('id')) });
  });

  // -------------------------------------------------------------------------
  // Static Web App Serving (production build)
  // -------------------------------------------------------------------------
  const distDir = opts.webDistDir ?? WEB_DIST_DIR;
  app.get('*', (c) => {
    if (c.req.path.startsWith('/api/')) return c.json({ error: 'Not found' }, 404);
    const rel = c.req.path === '/' ? 'index.html' : c.req.path.replace(/^\/+/, '');
    const resolved = path.resolve(distDir, rel);
    if (resolved.startsWith(distDir) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      const ext = path.extname(resolved);
      const mime: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.woff2': 'font/woff2',
        '.json': 'application/json',
      };
      c.header('Content-Type', mime[ext] ?? 'application/octet-stream');
      return c.body(fs.readFileSync(resolved));
    }
    const indexHtml = path.join(distDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      return c.html(fs.readFileSync(indexHtml, 'utf8'));
    }
    return c.text('Assembly Line web UI not built yet. Run: npm run build:web', 503);
  });

  return {
    app,
    db,
    store,
    context,
    runtime,
    studio,
    build,
    previews,
    /** Every merge an earlier process left has been looked at. */
    mergesRecovered,
    mcpRegistry,
    createMcpSession,
    prWatcher,
    /** Path of the seeded demo git repo (demo mode only). */
    demoRepoPath: demoSeed?.repoPath ?? null,
    /**
     * Release what outlives this instance otherwise: app previews (asked to end before this returns; the promise
     * resolves once their processes are gone), then the temp demo repo they may be running in. The attachments folder:
     * new uploads, claims, `keep`s and removals are refused from the start; those already under way may finish (for up
     * to `ATTACHMENT_DRAIN_MS`), and only then is the folder's lock given up. Where none is under way, before this
     * returns.
     */
    dispose(): Promise<void> {
      clearInterval(attachmentSweeper);
      providerSetup.dispose();
      store.attachments.stopAccepting();
      const releaseAttachments = () => {
        store.attachments.release();
        if (tempAttachmentsDir !== null) fs.rmSync(tempAttachmentsDir, { recursive: true, force: true });
      };
      if (tempSecretsDir !== null) fs.rmSync(tempSecretsDir, { recursive: true, force: true });
      let attachmentsReleased: Promise<void>;
      if (store.attachments.idleNow) {
        releaseAttachments();
        attachmentsReleased = Promise.resolve();
      } else {
        attachmentsReleased = store.attachments.drained(ATTACHMENT_DRAIN_MS).then(releaseAttachments);
      }
      build.merger.close();
      const watchStopped = prWatcher.dispose();
      const stopped = previews.dispose();
      const previewsDone = previews.activeCount > 0 ? stopped.then(() => demoSeed?.dispose()) : (demoSeed?.dispose(), stopped);
      return Promise.all([previewsDone, attachmentsReleased, watchStopped]).then(() => undefined);
    },
    listen(port = 4317, hostname = '127.0.0.1') {
      const server = serve({ fetch: app.fetch, port, hostname });
      const wss = new WebSocketServer({ noServer: true });

      // Advertise the address actually bound (works for port 0); wildcard binds are reached via loopback.
      if (!opts.mcpBaseUrl) {
        server.once('listening', () => {
          const addr = server.address();
          if (addr === null || typeof addr === 'string') return;
          const host = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address;
          mcpBaseUrl = `http://${host.includes(':') ? `[${host}]` : host}:${addr.port}`;
        });
      }

      server.on('upgrade', (req, socket, head) => {
        let pathname = '';
        try {
          pathname = new URL(req.url ?? '', 'http://placeholder').pathname;
        } catch {
          // malformed URL → rejected below
        }
        if (pathname !== '/ws' || refuseRequest(req.headers, trust)) {
          socket.on('error', () => {}); // the peer may already be gone
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          sockets.add(ws);
          ws.on('close', () => sockets.delete(ws));
        });
      });

      return {
        server,
        wss,
        close: () =>
          new Promise<void>((resolve) => {
            for (const ws of sockets) ws.close();
            wss.close(() => server.close(() => resolve()));
          }),
      };
    },
  };
}
