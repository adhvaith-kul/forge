import crypto from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { McpSessionHandle, McpSessionRequest } from '#build';
import type { ContextEngine } from '#context';
import type { GitHubClient } from '#git';
import { assert, InboxOptionSchema, type InboxItem } from '#shared';
import type { Store } from '#store';

/**
 * Local per-turn MCP endpoint (JSON-RPC 2.0 over HTTP, single-message POST) so Tier 2 ACP CLIs
 * can call Assembly Line tools. Auth is a random per-turn token in the URL path; it is revoked
 * in the orchestrator's `finally` and also expires on its own.
 */
export const MCP_TOKEN_TTL_MS = 60 * 60_000;
export const MCP_MAX_ACTIVE_SESSIONS = 64;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 12_000;
const MAX_DECISION_OPTIONS = 6;
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

interface McpSession extends McpSessionRequest {
  expiresAt: number;
}

export class McpSessionRegistry {
  private readonly sessions = new Map<string, McpSession>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  create(req: McpSessionRequest, ttlMs = MCP_TOKEN_TTL_MS): { token: string; revoke: () => void } {
    this.sweep();
    assert(
      [req.taskId, req.initiativeId, req.sideChatId].filter((id) => id !== undefined).length === 1,
      'MCP_BAD_SCOPE',
      'An MCP session is scoped to exactly one of taskId, initiativeId or sideChatId',
    );
    const unknown = req.tools?.find((name) => !TOOLS.some((t) => t.name === name));
    assert(unknown === undefined, 'MCP_BAD_TOOLS', `Unknown tool "${unknown}"`);
    // A side chat only looks things up; it cannot raise anything.
    assert(
      req.sideChatId === undefined || (req.tools?.length === 1 && req.tools[0] === 'context_query'),
      'MCP_BAD_TOOLS',
      'A side chat is offered context_query and nothing else',
    );
    assert(this.sessions.size < MCP_MAX_ACTIVE_SESSIONS, 'MCP_TOO_MANY_SESSIONS', 'Too many concurrent MCP sessions');
    assert(ttlMs > 0 && ttlMs <= MCP_TOKEN_TTL_MS, 'MCP_BAD_TTL', `MCP token ttl must be in (0, ${MCP_TOKEN_TTL_MS}]`);
    const token = crypto.randomBytes(24).toString('hex');
    this.sessions.set(token, { ...req, expiresAt: this.now() + ttlMs });
    return { token, revoke: () => this.sessions.delete(token) };
  }

  resolve(token: string): McpSessionRequest | undefined {
    const session = this.sessions.get(token);
    if (!session) return undefined;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(token);
      return undefined;
    }
    return session;
  }

  get size(): number {
    return this.sessions.size;
  }

  private sweep(): void {
    for (const [token, s] of this.sessions) if (s.expiresAt <= this.now()) this.sessions.delete(token);
  }
}

export interface McpDeps {
  store: Store;
  context: ContextEngine;
  registry: McpSessionRegistry;
  /** Called when a tool wrote a Sacred Inbox item, so the UI refreshes. */
  onInboxUpdated?: (projectId: string) => void;
  /** GitHub, for the PR tools of a task with a PR; without it they are not offered. */
  github?: Pick<GitHubClient, 'getFailingCiLogs' | 'rerunFailedCi' | 'replyToReviewThread' | 'reviewThreadBelongsToPr'>;
  /** Called when a tool changed a task (its CI status), so the UI refreshes. */
  onTaskUpdated?: (projectId: string, taskId: string) => void;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>, session: McpSessionRequest, deps: McpDeps) => string | Promise<string>;
  /** Offered only to a task's session whose task has a PR, when the server has GitHub. */
  needsPr?: boolean;
}

const optionalString = z.string().optional();
const QueryArgs = z.object({
  handle: optionalString,
  query: optionalString,
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});
const BlueprintReadArgs = z.object({ kind: optionalString, slug: optionalString });
const BlueprintSearchArgs = z.object({ query: z.string().min(1) });
const DecisionArgs = z.object({
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(8_000),
  options: z.array(InboxOptionSchema).max(MAX_DECISION_OPTIONS).default([]),
});
const MemoryArgs = z.object({
  convention: z.string().min(1).max(600),
  rationale: z.string().min(1).max(1_200),
});

const CiLogsArgs = z.object({
  check: z.string().min(1).max(200).optional(),
  tailLines: z.number().int().positive().max(1_000).optional(),
});
const CiRerunArgs = z.object({ check: z.string().min(1).max(200).optional() });
const MAX_REPLY_CHARS = 4_000;
const RespondArgs = z.object({
  threadId: z.string().regex(/^[A-Za-z0-9_=-]{1,128}$/, 'a review thread id as GitHub gives it'),
  body: z.string().trim().min(1).max(MAX_REPLY_CHARS),
});
/** Lines of failing CI log a tool answer shows; the rest is in the vault. */
const CI_TAIL_LINES = 60;
const CI_TAIL_CHARS = 4_000;

/** The task of a session with a PR, its PR and where its repo is; refused otherwise. */
function prOf(session: McpSessionRequest, deps: McpDeps) {
  assert(deps.github !== undefined, 'MCP_NO_GITHUB', 'GitHub is not available to this server');
  assert(session.taskId !== undefined, 'MCP_BAD_SCOPE', 'PR tools are for a task session');
  const task = deps.store.getTask(session.taskId);
  assert(task !== undefined, 'TASK_NOT_FOUND', `Task ${session.taskId} not found`);
  assert(task.prNumber !== null, 'TASK_NO_PR', `Task "${task.title}" has no pull request`);
  const project = deps.store.getProject(task.projectId);
  assert(project !== undefined && project.id === session.projectId, 'PROJECT_NOT_FOUND', `Project ${task.projectId} not found`);
  assert(project.githubRepo !== null, 'PROJECT_NO_GITHUB', `Project "${project.name}" is not on GitHub`);
  return { github: deps.github, task, prNumber: task.prNumber, cwd: project.repoPath, repo: project.githubRepo };
}

function clip(text: string): string {
  return text.length <= MAX_TOOL_OUTPUT_CHARS ? text : `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n…[truncated]`;
}

/** The Inbox entity a session's agent raises items against (its task, or its Studio initiative). */
function sessionEntity(session: McpSessionRequest): { entityType: InboxItem['entityType']; entityId: string } {
  if (session.taskId !== undefined) return { entityType: 'task', entityId: session.taskId };
  assert(session.initiativeId !== undefined, 'MCP_BAD_SCOPE', 'MCP session has no task or initiative scope');
  return { entityType: 'initiative', entityId: session.initiativeId };
}

const TOOLS: ToolDef[] = [
  {
    name: 'context_query',
    description: 'Query vaulted tool outputs or logs by handle (line range or text match) without polluting your context window.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Vault handle, e.g. from a "[Vaulted output: …]" preview' },
        query: { type: 'string', description: 'Case-insensitive text to find (within the handle, or across the project vault)' },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
      },
    },
    run: (args, session, deps) => clip(deps.context.vault.query(session.projectId, QueryArgs.parse(args), session.sideChatId ?? null)),
  },
  {
    name: 'blueprint_read',
    description:
      'Read the APPROVED version of Blueprint docs (incl. .assembly-line/memory.md and map.md). With no arguments lists readable docs; with `kind` lists that kind; with `kind` + `slug` returns the content.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['spec', 'design', 'tech', 'decisions', 'memory', 'map'] },
        slug: { type: 'string' },
      },
    },
    run: (args, session, deps) => {
      const { kind, slug } = BlueprintReadArgs.parse(args);
      assert(!slug || kind, 'MCP_BAD_ARGS', '`slug` requires `kind`');
      const kindParsed = kind ? z.enum(['spec', 'design', 'tech', 'decisions', 'memory', 'map']).parse(kind) : undefined;
      // Approved snapshots only: an unapproved draft edit to an approved doc never leaks.
      if (kindParsed && slug) {
        const doc = deps.store.getApprovedBlueprintDocBySlug(session.projectId, kindParsed, slug);
        return doc
          ? clip(`# ${doc.title} [${doc.kind}/${doc.slug}] approved v${doc.version}\n\n${doc.content}`)
          : `No readable ${kindParsed} doc "${slug}" (only approved docs are readable).`;
      }
      const docs = deps.store.listApprovedBlueprintDocs(session.projectId, kindParsed);
      if (docs.length === 0) return 'No readable Blueprint docs.';
      return docs.map((d) => `- ${d.kind}/${d.slug}: ${d.title}`).join('\n');
    },
  },
  {
    name: 'blueprint_search',
    description: 'Full-text search the APPROVED versions of Blueprint docs (incl. .assembly-line/memory.md). Returns matching doc titles and snippets.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    run: (args, session, deps) => {
      const { query } = BlueprintSearchArgs.parse(args);
      const hits = deps.store
        .searchApprovedBlueprint(session.projectId, query, 8)
        .map((h) => ({ hit: h, doc: deps.store.getBlueprintDoc(h.docId) }))
        .filter((x) => x.doc !== undefined)
        .map((x) => ({ hit: x.hit, doc: x.doc! }));
      if (hits.length === 0) return `No approved Blueprint docs matched "${query}".`;
      return clip(hits.map(({ hit, doc }) => `- ${doc.kind}/${doc.slug} (${hit.title}): ${hit.snippet}`).join('\n'));
    },
  },
  {
    name: 'request_decision',
    description:
      'Raise an ambiguous product or architecture fork to the human via the Sacred Inbox. Never guess on a fork that changes product behaviour — call this and continue with the safest reversible work.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              consequence: { type: 'string' },
              recommended: { type: 'boolean' },
            },
            required: ['id', 'label', 'consequence'],
          },
        },
      },
      required: ['title', 'body'],
    },
    run: (args, session, deps) => {
      const input = DecisionArgs.parse(args);
      const item = deps.store.createInboxItem({
        projectId: session.projectId,
        kind: 'decision',
        title: input.title,
        body: input.body,
        ...sessionEntity(session),
        options: input.options,
        requestedBy: session.actor,
      });
      deps.onInboxUpdated?.(session.projectId);
      return `Raised Inbox decision ${item.id}. A human will answer it; do not guess.`;
    },
  },
  {
    name: 'memory_propose',
    description:
      'Propose ONE concise convention for .assembly-line/memory.md. It is staged as an Inbox item; only if the human accepts it is it appended (within the 16KB cap) and synced to git.',
    inputSchema: {
      type: 'object',
      properties: { convention: { type: 'string' }, rationale: { type: 'string' } },
      required: ['convention', 'rationale'],
    },
    run: (args, session, deps) => {
      const input = MemoryArgs.parse(args);
      const item = deps.store.createInboxItem({
        projectId: session.projectId,
        kind: 'decision',
        title: `Memory proposal: ${input.convention.slice(0, 80)}`,
        body: `Proposed addition to \`.assembly-line/memory.md\`:\n\n> ${input.convention}\n\n**Rationale:** ${input.rationale}`,
        ...sessionEntity(session),
        // The exact text to apply lives in the structured payload, never re-parsed from the body.
        payload: { type: 'memory_proposal', convention: input.convention, rationale: input.rationale },
        options: [
          { id: 'add_memory', label: 'Add to memory.md', consequence: 'Appends the convention to .assembly-line/memory.md (within the 16KB cap) and syncs it to the repo', recommended: true },
          { id: 'reject', label: 'Do not add', consequence: 'Memory stays unchanged' },
        ],
        requestedBy: session.actor,
      });
      deps.onInboxUpdated?.(session.projectId);
      return `Staged memory proposal ${item.id} for human review; memory.md was not modified.`;
    },
  },
  {
    name: 'ci_logs',
    needsPr: true,
    description:
      "Read the logs of the failed jobs of the failing GitHub Actions checks on this task's PR. The whole log is vaulted; you get its last lines and a handle for context_query.",
    inputSchema: {
      type: 'object',
      properties: {
        check: { type: 'string', description: 'Only the check with exactly this name' },
        tailLines: { type: 'number', description: 'Last lines kept of each failing run (default 200, at most 1000)' },
      },
    },
    run: async (args, session, deps) => {
      const input = CiLogsArgs.parse(args);
      const { github, prNumber, cwd, repo } = prOf(session, deps);
      const res = await github.getFailingCiLogs(cwd, prNumber, { ...input, repo });
      if (!res.ok) throw new Error(`Could not read the CI logs of PR #${prNumber}: ${res.error}`);
      if (res.runIds.length === 0) {
        return res.checkNames.length === 0
          ? `No failing checks on PR #${prNumber}.`
          : `Failing checks on PR #${prNumber} (${res.checkNames.join(', ')}) are not GitHub Actions runs; their logs are not on GitHub.`;
      }
      // Raw CI logs never go into the agent's context whole: all of it is vaulted, a short tail is shown.
      const vaulted = deps.context.vault.captureIfLarge({
        projectId: session.projectId,
        sourceTool: 'ci_logs',
        label: `Failing CI logs of PR #${prNumber}`,
        rawContent: res.logs,
        inlineLimit: 0,
      });
      const lines = res.logs.split('\n');
      let tail = lines.slice(-CI_TAIL_LINES).join('\n');
      if (tail.length > CI_TAIL_CHARS) tail = tail.slice(-CI_TAIL_CHARS);
      return clip(
        [
          `Failing checks on PR #${prNumber}: ${res.checkNames.join(', ')} (runs ${res.runIds.join(', ')}).`,
          vaulted.handle
            ? `Full log vaulted as ${vaulted.handle} (${lines.length} lines): context_query(handle="${vaulted.handle}", query="error") to search it.`
            : '',
          `Last ${Math.min(lines.length, CI_TAIL_LINES)} lines:`,
          tail,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    },
  },
  {
    name: 'ci_rerun',
    needsPr: true,
    description: "Rerun the failed jobs of the failing GitHub Actions checks on this task's PR (at most 5 runs).",
    inputSchema: { type: 'object', properties: { check: { type: 'string', description: 'Only the check with exactly this name' } } },
    run: async (args, session, deps) => {
      const input = CiRerunArgs.parse(args);
      const { github, task, prNumber, cwd, repo } = prOf(session, deps);
      const res = await github.rerunFailedCi(cwd, prNumber, { ...input, repo });
      if (!res.ok) throw new Error(`Could not rerun CI on PR #${prNumber}: ${res.error}`);
      // Only if the task is still there with that PR at that head: a run may have pushed another, or opened another PR.
      const now = deps.store.getTask(task.id);
      if (now && now.prNumber === prNumber && now.headSha === task.headSha && now.ciStatus !== 'pending') {
        deps.store.updateTask(task.id, { ciStatus: 'pending' });
        deps.onTaskUpdated?.(session.projectId, task.id);
      }
      return `Rerunning the failed jobs of run(s) ${res.rerunIds.join(', ')} on PR #${prNumber}; CI is pending.`;
    },
  },
  {
    name: 'pull_request_respond',
    needsPr: true,
    description: "Reply to a review thread on this task's PR (only one of its threads), e.g. to say how a review comment was addressed.",
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'The review thread id (PRRT_…)' },
        body: { type: 'string', description: `The reply, Markdown, at most ${MAX_REPLY_CHARS} characters` },
      },
      required: ['threadId', 'body'],
    },
    run: async (args, session, deps) => {
      const input = RespondArgs.parse(args);
      const { github, prNumber, cwd, repo } = prOf(session, deps);
      // Only a thread of this task's PR in this project's repo: the id alone could name any thread gh can reach.
      const owner = await github.reviewThreadBelongsToPr(cwd, input.threadId, prNumber, repo);
      if (!owner.ok) throw new Error(`Could not read review thread ${input.threadId}: ${owner.error}`);
      assert(owner.belongs, 'PR_THREAD_NOT_FOUND', `PR #${prNumber} has no review thread ${input.threadId}`);
      const res = await github.replyToReviewThread(cwd, input.threadId, input.body);
      if (!res.ok) throw new Error(`Could not reply on PR #${prNumber}: ${res.error}`);
      return `Replied on PR #${prNumber}: ${res.url}`;
    },
  },
];

/** The tools this session is offered: PR tools only to a task's session whose task has a PR, when there is GitHub. */
function toolsOf(session: McpSessionRequest, deps: McpDeps): ToolDef[] {
  const hasPr = (): boolean => {
    if (deps.github === undefined || session.taskId === undefined) return false;
    const task = deps.store.getTask(session.taskId);
    return task !== undefined && task.prNumber !== null && Boolean(deps.store.getProject(session.projectId)?.githubRepo);
  };
  return TOOLS.filter((t) => (session.tools === undefined || session.tools.includes(t.name)) && (!t.needsPr || hasPr()));
}

type JsonRpcId = string | number | null;
const RpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function callTool(params: Record<string, unknown> | undefined, session: McpSessionRequest, deps: McpDeps) {
  const name = typeof params?.name === 'string' ? params.name : '';
  const tool = toolsOf(session, deps).find((t) => t.name === name);
  if (!tool) return null;
  const args = (params?.arguments ?? {}) as Record<string, unknown>;
  try {
    return { content: [{ type: 'text', text: await tool.run(args, session, deps) }], isError: false };
  } catch (err) {
    const message = err instanceof z.ZodError ? `Invalid arguments: ${z.prettifyError(err)}` : (err as Error).message;
    return { content: [{ type: 'text', text: clip(message) }], isError: true };
  }
}

async function dispatch(rpc: z.infer<typeof RpcRequestSchema>, session: McpSessionRequest, deps: McpDeps) {
  const id: JsonRpcId = rpc.id ?? null;
  switch (rpc.method) {
    case 'initialize': {
      const asked = rpc.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.find((v) => v === asked) ?? SUPPORTED_PROTOCOLS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'assembly-line', version: '2.0.0-alpha.1' },
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: toolsOf(session, deps).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const result = await callTool(rpc.params, session, deps);
      return result ? rpcResult(id, result) : rpcError(id, -32602, `Unknown tool "${String(rpc.params?.name)}"`);
    }
    default:
      return rpcError(id, -32601, `Method not found: ${rpc.method}`);
  }
}

/**
 * Explicit Authorization rule: absent → OK (the path token authenticates); present → MUST be exactly
 * `Bearer <token>` matching the path token. Anything else (other scheme, empty, extra parts) is 401.
 */
function authorizationMatches(header: string | undefined, token: string): boolean {
  if (header === undefined) return true;
  const m = /^Bearer ([0-9a-f]+)$/i.exec(header.trim());
  if (!m?.[1]) return false;
  const given = Buffer.from(m[1]);
  const expected = Buffer.from(token);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export function mountMcp(app: Hono, deps: McpDeps): void {
  app.post('/mcp/:token', async (c) => {
    const token = c.req.param('token');
    const unauthorized = () => c.json({ error: 'Invalid or expired MCP token' }, 401);
    if (!deps.registry.resolve(token) || !authorizationMatches(c.req.header('authorization'), token)) {
      return unauthorized();
    }

    // Byte-bounded body: reject on the declared length before reading, and on the actual bytes after.
    const declared = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return c.json(rpcError(null, -32600, 'Request too large'), 413);
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return c.json(rpcError(null, -32600, 'Request too large'), 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return c.json(rpcError(null, -32700, 'Parse error'), 400);
    }
    const rpc = RpcRequestSchema.safeParse(parsed);
    if (!rpc.success) return c.json(rpcError(null, -32600, 'Invalid JSON-RPC request (batches are not supported)'), 400);

    // Re-validate right before acting: the token may have been revoked or expired while the body streamed.
    const session = deps.registry.resolve(token);
    if (!session) return unauthorized();

    // Notifications (no id) get 202 and no body per the MCP streamable-HTTP transport.
    if (rpc.data.id === undefined) return c.body(null, 202);
    return c.json(await dispatch(rpc.data, session, deps));
  });

  // Streamable HTTP lets servers decline the optional SSE stream with 405.
  app.on(['GET', 'DELETE'], '/mcp/:token', (c) => c.json({ error: 'Method not allowed' }, 405));
}

/** Build the `createMcpSession` callback the BuildOrchestrator receives (apps/server → packages/build, never the reverse). */
export function createMcpSessionFactory(registry: McpSessionRegistry, baseUrl: () => string) {
  return (req: McpSessionRequest): McpSessionHandle => {
    const { token, revoke } = registry.create(req);
    return { url: `${baseUrl()}/mcp/${token}`, token, close: revoke };
  };
}
