import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentApp,
  type ContentBlock,
  type InitializeResponse,
  type McpServer,
  type PermissionOption,
  type PromptCapabilities,
  type SessionNotification,
  type Stream,
  type ToolKind,
} from '@agentclientprotocol/sdk';
import { ATTACHMENT_LIMITS, assert, type ProviderKind } from '#shared';
import { ACP_DRIVERS, familyOfProvider } from './drivers.ts';
import { attachmentNotes, attachmentUri, resourceLinkText } from './attachment-notes.ts';
import type { AgentRuntime, PermissionPolicy, RuntimeTurnRequest, RuntimeTurnResult } from './types.ts';

/** Hard upper bound on one ACP turn when the caller sets no `timeoutMs` (TigerStyle: nothing unbounded). */
export const ACP_DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000;
const ACP_MAX_TURN_TIMEOUT_MS = 2 * 60 * 60_000;
const KILL_GRACE_MS = 2_000;
const STDERR_TAIL_CHARS = 8_000;
/** Concurrent tool calls whose names are remembered; beyond it an update is named by its own title or id. */
const MAX_RUNNING_TOOLS = 200;

function safeChildEnv(): NodeJS.ProcessEnv {
  // Scrub API keys so subscription CLIs never silently bill API credits unless explicitly desired
  const env = { ...process.env };
  for (const key of SCRUBBED_API_KEY_ENV) delete env[key];
  return env;
}

/** Provider API keys never inherited by subscription CLIs (they would silently bill API credits). */
export const SCRUBBED_API_KEY_ENV = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
] as const;

/** ACP tool kinds that cannot mutate the workspace or execute commands. Everything else is a write. */
export const READ_ONLY_TOOL_KINDS: ReadonlySet<ToolKind> = new Set<ToolKind>(['read', 'search', 'think']);

/**
 * Explicit permission rule by policy:
 *  - `workspace_write`: {@link choosePermissionOption} (allow once, else always, else reject).
 *  - `read_only` (default): allow ONLY when the agent declares the tool kind as read/search/think.
 *    Any other or missing kind (edit, delete, move, execute, fetch, other, …) is rejected: the
 *    reject option if offered, else the request is cancelled.
 */
export function decidePermission(
  options: PermissionOption[],
  toolKind: ToolKind | null | undefined,
  policy: PermissionPolicy,
): { optionId: string } | null {
  if (policy === 'workspace_write') return choosePermissionOption(options);
  if (toolKind && READ_ONLY_TOOL_KINDS.has(toolKind)) return choosePermissionOption(options);
  const reject = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
  return reject ? { optionId: reject.optionId } : null;
}

/** Explicit permission rule: allow once, else allow always, else reject, else cancel. */
export function choosePermissionOption(options: PermissionOption[]): { optionId: string } | null {
  const pick =
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind === 'allow_always') ??
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always');
  return pick ? { optionId: pick.optionId } : null;
}

/** SIGTERM now, SIGKILL after a grace period unless the child already exited. Idempotent. */
export function killChildReliably(child: ChildProcess, graceMs = KILL_GRACE_MS): void {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited()) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // already gone
  }
  const timer = setTimeout(() => {
    if (exited()) return;
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }, graceMs);
  timer.unref();
  child.once('exit', () => clearTimeout(timer));
}

export interface AcpTurnOutcome {
  text: string;
  externalSessionId: string;
  toolCalls: RuntimeTurnResult['toolCalls'];
}

type ResumeMode = 'resume' | 'load' | 'new';

/** Explicit session-continuity rule: resume if advertised, else load if advertised, else a new session. */
export function chooseResumeMode(externalSessionId: string | undefined, init: InitializeResponse): ResumeMode {
  if (!externalSessionId) return 'new';
  const caps = init.agentCapabilities;
  if (caps?.sessionCapabilities?.resume) return 'resume';
  if (caps?.loadSession) return 'load';
  return 'new';
}

/** What a turn sends: all of `messages`, or to a resumed session (which holds the rest) what it has not seen. */
function sentMessages(req: RuntimeTurnRequest, resumed: boolean) {
  return resumed ? (req.resumeMessages ?? req.messages) : req.messages;
}

function buildPrompt(req: RuntimeTurnRequest, resumed: boolean): string {
  // A resumed session already holds the instructions and prior turns: it gets only what it has not seen.
  const messages = sentMessages(req, resumed);
  return [
    !resumed && req.systemPrompt ? `<instructions>\n${req.systemPrompt}\n</instructions>` : '',
    ...messages.map((m) => `[${m.role.toUpperCase()}]:\n${m.content}`),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * A turn's `session/prompt` content: the transcript as one text block, then a block for each attachment of the messages
 * sent, in order. By what the agent said it takes (`initialize`): an image as itself, else a note that it cannot read
 * images; a text as an embedded resource, else inside `<attachment>`; a PDF always as a resource link (ACP baseline);
 * a note as text. An image's bytes are read only when it is sent as an image.
 */
export function promptBlocks(req: RuntimeTurnRequest, resumed: boolean, promptCapabilities: PromptCapabilities | undefined): ContentBlock[] {
  const blocks: ContentBlock[] = [{ type: 'text', text: buildPrompt(req, resumed) }];
  for (const message of sentMessages(req, resumed)) {
    for (const a of message.attachments ?? []) {
      if (a.kind === 'image') {
        blocks.push(
          promptCapabilities?.image
            ? { type: 'image', data: a.data(), mimeType: a.mimeType }
            : { type: 'text', text: attachmentNotes.imageUnreadable(a.name, req.model) },
        );
      } else if (a.kind === 'text') {
        blocks.push(
          promptCapabilities?.embeddedContext
            ? { type: 'resource', resource: { uri: attachmentUri(a.path), mimeType: a.mimeType, text: a.text } }
            : { type: 'text', text: attachmentNotes.textBlock(a) },
        );
      } else if (a.kind === 'note') {
        blocks.push({ type: 'text', text: a.text });
      } else {
        blocks.push({ type: 'resource_link', uri: attachmentUri(a.path), name: a.name, mimeType: a.mimeType, size: a.sizeBytes });
      }
    }
  }
  return blocks;
}

/**
 * The input tokens a `session/prompt` is counted as: every block sent, a text by its text, an embedded resource by its
 * text, a resource link by its name and uri (~3.8 characters a token), an image as `ATTACHMENT_LIMITS.imageTokens`.
 */
export function promptTokens(blocks: readonly ContentBlock[]): number {
  let chars = 0;
  let images = 0;
  for (const block of blocks) {
    if (block.type === 'text') chars += block.text.length;
    else if (block.type === 'resource') chars += 'text' in block.resource ? block.resource.text.length : 0;
    else if (block.type === 'resource_link') chars += resourceLinkText(block).length;
    else if (block.type === 'image') images += 1;
  }
  return Math.ceil(chars / 3.8) + images * ATTACHMENT_LIMITS.imageTokens;
}

/**
 * Drive one prompt turn over an already-connected ACP transport (a child's stdio stream, or an
 * in-process `AgentApp` for tests). Streams updates through the request callbacks.
 */
export async function runAcpClientTurn(
  target: Stream | AgentApp,
  req: RuntimeTurnRequest,
  cwd: string,
): Promise<AcpTurnOutcome & { prompt: string; inputTokens: number }> {
  let fullText = '';
  let activeSessionId: string | null = null;
  let replaying = false;
  const toolCalls: RuntimeTurnResult['toolCalls'] = [];
  /** Tool calls running now, by id: updates after the first may leave out the title. */
  const running = new Map<string, string>();

  const onUpdate = ({ sessionId, update }: SessionNotification) => {
    if (replaying || sessionId !== activeSessionId) return; // history replay from session/load is not new output
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      fullText += update.content.text;
      req.onTextDelta?.(update.content.text);
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const known = running.get(update.toolCallId);
      const name = known ?? (update.title || update.toolCallId);
      if (update.sessionUpdate === 'tool_call' && known === undefined) {
        if (running.size < MAX_RUNNING_TOOLS) running.set(update.toolCallId, name);
        req.onToolEvent?.({ phase: 'start', name });
      }
      // A call may also be reported already finished.
      if (update.status === 'completed' || update.status === 'failed') {
        running.delete(update.toolCallId);
        req.onToolEvent?.({ phase: 'end', name });
        toolCalls.push({ name, args: {}, result: update.status });
      }
    }
  };

  const policy: PermissionPolicy = req.permissionPolicy ?? 'read_only';
  const acpClient = client({ name: 'assembly-line' })
    .onRequest('session/request_permission', async (ctx) => {
      const chosen = decidePermission(ctx.params.options, ctx.params.toolCall?.kind, policy);
      return chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } };
    })
    .onNotification('session/update', (ctx) => onUpdate(ctx.params));

  const mcpServers: McpServer[] = req.mcpServerUrl
    ? [
        {
          type: 'http',
          name: 'assembly-line',
          url: req.mcpServerUrl,
          headers: req.mcpBearerToken ? [{ name: 'Authorization', value: `Bearer ${req.mcpBearerToken}` }] : [],
        },
      ]
    : [];

  let prompt = '';
  let inputTokens = 0;
  const sessionId = await acpClient.connectWith(target, async (agent) => {
    const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    const mode = chooseResumeMode(req.externalSessionId, init);
    let id: string;
    if (mode === 'resume' || mode === 'load') {
      id = req.externalSessionId!;
      activeSessionId = id;
      replaying = mode === 'load';
      try {
        await agent.request(mode === 'resume' ? 'session/resume' : 'session/load', { sessionId: id, cwd, mcpServers });
      } finally {
        replaying = false;
      }
    } else {
      const created = await agent.request('session/new', { cwd, mcpServers });
      id = created.sessionId;
      activeSessionId = id;
    }
    const blocks = promptBlocks(req, mode !== 'new', init.agentCapabilities?.promptCapabilities);
    prompt = blocks[0]!.type === 'text' ? blocks[0]!.text : '';
    inputTokens = promptTokens(blocks);
    const res = await agent.request('session/prompt', { sessionId: id, prompt: blocks });
    // An aborted or refused turn is a failure, never a successful (possibly partial) answer.
    assert(
      res.stopReason !== 'cancelled' && res.stopReason !== 'refusal',
      'ACP_TURN_NOT_COMPLETED',
      `Agent ended the turn with stopReason "${res.stopReason}"`,
    );
    return id;
  });

  return { text: fullText, externalSessionId: sessionId, toolCalls, prompt, inputTokens };
}

/**
 * Tier 2 Runtime: Managed CLI agents via the open Agent Client Protocol (@agentclientprotocol/sdk).
 * Supports Claude Code, Codex CLI, Antigravity / Gemini CLI, and OpenCode on the user's own
 * subscriptions/accounts without maintaining per-CLI bespoke stream parsers.
 */
export class AcpRuntime implements AgentRuntime {
  readonly id = 'acp';

  supports(provider: ProviderKind): boolean {
    return ACP_DRIVERS.some((d) => d.id === provider);
  }

  tierOf() {
    return 'managed_cli' as const;
  }

  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const start = Date.now();
    const spec = ACP_DRIVERS.find((d) => d.id === req.provider);
    assert(spec, 'ACP_UNSUPPORTED_PROVIDER', `AcpRuntime does not support ${req.provider}`);
    assert(!req.signal?.aborted, 'ACP_ABORTED', 'ACP turn aborted before start');

    const cmd = await spec.resolveCommand();
    assert(cmd, 'ACP_BINARY_MISSING', `${spec.label} binary not found on PATH. Install it or select another provider.`);

    const timeoutMs = Math.min(req.timeoutMs ?? ACP_DEFAULT_TURN_TIMEOUT_MS, ACP_MAX_TURN_TIMEOUT_MS);
    const cwd = req.cwd || process.cwd();
    const child = spawn(cmd.bin, cmd.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: safeChildEnv() });

    let stderrLog = '';
    child.stderr?.on('data', (chunk) => {
      stderrLog = (stderrLog + String(chunk)).slice(-STDERR_TAIL_CHARS);
    });

    // Everything that must end the turn early funnels through one rejecting promise.
    let failTurn: (err: Error) => void = () => {};
    const failure = new Promise<never>((_, reject) => {
      failTurn = reject;
    });
    failure.catch(() => {}); // never an unhandled rejection when the turn wins the race
    const onAbort = () => {
      failTurn(new Error('aborted'));
      killChildReliably(child);
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => failTurn(err));
    child.once('exit', (code, sig) => failTurn(new Error(`agent process exited early (code ${code}, signal ${sig})`)));
    const timer = setTimeout(() => {
      failTurn(new Error(`timed out after ${timeoutMs}ms`));
      killChildReliably(child);
    }, timeoutMs);

    let outcome: AcpTurnOutcome & { prompt: string; inputTokens: number };
    try {
      assert(child.stdin && child.stdout, 'ACP_STDIO_MISSING', 'Failed to open stdio pipes for ACP child process');
      const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      outcome = await Promise.race([runAcpClientTurn(stream, req, cwd), failure]);
    } catch (err) {
      const tail = stderrLog ? `\n${stderrLog.slice(-600)}` : '';
      throw new Error(`ACP turn failed (${spec.id}): ${(err as Error).message}${tail}`);
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      killChildReliably(child);
    }

    const inputTokens = Math.max(50, outcome.inputTokens);
    const outputTokens = Math.max(10, Math.ceil(outcome.text.length / 3.8));

    return {
      text: outcome.text,
      provider: req.provider,
      model: req.model || spec.defaultModel,
      tier: 'managed_cli',
      family: familyOfProvider(req.provider),
      usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      externalSessionId: outcome.externalSessionId,
      toolCalls: outcome.toolCalls,
      durationMs: Date.now() - start,
    };
  }
}
