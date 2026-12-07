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
  type SessionConfigOption,
  type SessionNotification,
  type Stream,
  type ToolKind,
} from '@agentclientprotocol/sdk';
import { ATTACHMENT_LIMITS, assert, type ProviderKind } from '#shared';
import { ACP_DRIVERS, familyOfProvider, type AcpDriverSpec } from './drivers.ts';
import { attachmentNotes, attachmentUri, resourceLinkText } from './attachment-notes.ts';
import type { AgentRuntime, PermissionPolicy, RuntimeTurnRequest, RuntimeTurnResult } from './types.ts';

/** Hard upper bound on one ACP turn when the caller sets no `timeoutMs` (TigerStyle: nothing unbounded). */
export const ACP_DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000;
const ACP_MAX_TURN_TIMEOUT_MS = 2 * 60 * 60_000;
const KILL_GRACE_MS = 2_000;
/** After SIGKILL, how long a caller waits for the child's `exit` before it stops waiting (bounded: nothing hangs forever). */
const KILL_EXIT_WAIT_MS = 3_000;
const STDERR_TAIL_CHARS = 8_000;
/** What of a failed turn's message and stderr reaches the UI (after {@link redactPromptEcho}). */
const ERROR_MESSAGE_MAX_CHARS = 600;
const ERROR_STDERR_MAX_CHARS = 600;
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

/**
 * SIGTERM now, SIGKILL after a grace period unless the child already exited. Idempotent. Resolves once the child has
 * exited, or (bounded) `exitWaitMs` after the SIGKILL, or at once when it never started (no pid).
 */
export function killChildReliably(child: ChildProcess, graceMs = KILL_GRACE_MS, exitWaitMs = KILL_EXIT_WAIT_MS): Promise<void> {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited() || child.pid === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let killTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(killTimer);
      clearTimeout(giveUpTimer);
      child.off('exit', finish);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
    killTimer = setTimeout(() => {
      if (exited()) return finish();
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      giveUpTimer = setTimeout(finish, exitWaitMs);
    }, graceMs);
  });
}

export interface AcpTurnOutcome {
  text: string;
  externalSessionId: string;
  toolCalls: RuntimeTurnResult['toolCalls'];
  /** The model the agent says the session ran on; null when it reported none. */
  activeModel: string | null;
  /** Why the requested model is not the one that ran (the agent refused it); absent when it is, or nothing was asked. */
  modelNote?: string;
  /** True when a resume/load of `req.externalSessionId` failed and the turn ran on a new session instead. */
  resumeFailed: boolean;
}

/**
 * How a session says which model it runs, read from a `session/new|resume|load` or `session/set_config_option` answer:
 *  - `config`: the `select` config option of category `'model'`, else the one with id `'model'` (ACP stable).
 *  - `legacy`: the `models` state (`currentModelId`) some agents also return (ACP unstable; set via `session/set_model`).
 * `config` wins when both are present. Null when the agent reports no model.
 */
export type SessionModelState =
  | { source: 'config'; configId: string; current: string; values: string[] }
  | { source: 'legacy'; current: string; values: string[] };

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>;

/** The session's model selector: the `select` option of category `'model'`, else the `select` option with id `'model'`. */
export function findModelConfigOption(configOptions: readonly SessionConfigOption[] | null | undefined): SelectOption | null {
  const selects = (configOptions ?? []).filter((o): o is SelectOption => o.type === 'select');
  return selects.find((o) => o.category === 'model') ?? selects.find((o) => o.id === 'model') ?? null;
}

/** Every value a select option offers, groups flattened. */
export function selectValues(option: SelectOption): string[] {
  return option.options.flatMap((o) => ('group' in o ? o.options.map((v) => v.value) : [o.value]));
}

export function readSessionModelState(response: unknown): SessionModelState | null {
  if (!response || typeof response !== 'object') return null;
  const r = response as { configOptions?: SessionConfigOption[] | null; models?: unknown };
  const option = findModelConfigOption(r.configOptions);
  if (option) return { source: 'config', configId: option.id, current: option.currentValue, values: selectValues(option) };
  const models = r.models as { currentModelId?: unknown; availableModels?: unknown } | null | undefined;
  if (models && typeof models === 'object' && typeof models.currentModelId === 'string' && models.currentModelId) {
    const available = Array.isArray(models.availableModels) ? models.availableModels : [];
    const values = available
      .map((m) => (m && typeof m === 'object' ? (m as { modelId?: unknown }).modelId : undefined))
      .filter((v): v is string => typeof v === 'string');
    return { source: 'legacy', current: models.currentModelId, values };
  }
  return null;
}

/**
 * Text that must never reach the UI from an agent's error or stderr: the `<instructions>` block this client sends
 * (whole, or the part cut by the stderr window) and the system prompt itself, verbatim.
 */
export function redactPromptEcho(text: string, systemPrompt?: string): string {
  let out = text.replace(/<instructions>[\s\S]*?<\/instructions>/g, '[instructions redacted]');
  out = out.replace(/^[\s\S]*?<\/instructions>/, '[instructions redacted]'); // its start fell outside the window
  out = out.replace(/<instructions>[\s\S]*$/, '[instructions redacted]'); // its end fell outside the window
  // Any non-blank system prompt, however short, verbatim and trimmed (a CLI may echo either).
  for (const echo of new Set([systemPrompt ?? '', systemPrompt?.trim() ?? ''])) {
    if (echo.trim().length > 0) out = out.split(echo).join('[instructions redacted]');
  }
  return out;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPES = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|[@-Z\\-_])/g;

/** An agent's text as the UI may see it: ANSI escapes stripped, prompt echoes redacted. */
export function scrubAgentText(text: string, systemPrompt?: string): string {
  return redactPromptEcho(text.replace(ANSI_ESCAPES, ''), systemPrompt);
}

/** A failed turn as the UI sees it: the error and the end of the agent's stderr, prompt echoes redacted, both bounded. */
export function formatAcpFailure(providerId: string, err: unknown, stderrLog: string, systemPrompt?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const clip = (t: string, max: number, from: 'start' | 'end') =>
    t.length <= max ? t : from === 'start' ? `${t.slice(0, max)}…` : `…${t.slice(-max)}`;
  const message = clip(scrubAgentText(raw, systemPrompt).trim(), ERROR_MESSAGE_MAX_CHARS, 'start');
  const stderr = clip(scrubAgentText(stderrLog, systemPrompt).trim(), ERROR_STDERR_MAX_CHARS, 'end');
  return `ACP turn failed (${providerId}): ${message}${stderr ? `\n${stderr}` : ''}`;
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
 *
 * Output rule: text and tool calls count only while `session/prompt` runs on the active session. Anything an agent
 * sends while a session is set up (`session/load` history replay, a `session/resume` that fails partway and falls back
 * to `session/new`, model selection) is not this turn's output and is dropped.
 */
export async function runAcpClientTurn(
  target: Stream | AgentApp,
  req: RuntimeTurnRequest,
  cwd: string,
): Promise<AcpTurnOutcome & { prompt: string; inputTokens: number }> {
  let fullText = '';
  let activeSessionId: string | null = null;
  /** `setup`: a session is being resumed, loaded or created; `ready`: it exists; `prompting`: `session/prompt` runs. */
  let phase: 'setup' | 'ready' | 'prompting' = 'setup';
  let modelState: SessionModelState | null = null;
  let selection: ModelSelection | null = null;
  const toolCalls: RuntimeTurnResult['toolCalls'] = [];
  /** Tool calls running now, by id: updates after the first may leave out the title. */
  const running = new Map<string, string>();

  const onUpdate = ({ sessionId, update }: SessionNotification) => {
    if (sessionId !== activeSessionId) return;
    if (update.sessionUpdate === 'config_option_update') {
      // The agent changed its options (e.g. a model fallback): report what it says now. History replayed during setup
      // is superseded by the session's own answer.
      if (phase === 'setup') return;
      const next = readSessionModelState(update);
      if (next) {
        modelState = next;
        if (selection?.outcome === 'unconfirmed') selection = { ...selection, outcome: 'confirmed' };
      }
      return;
    }
    if (phase !== 'prompting') return; // not this turn's output (see the output rule above)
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
  let resumeFailed = false;
  const sessionId = await acpClient.connectWith(target, async (agent) => {
    const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    const mode = chooseResumeMode(req.externalSessionId, init);
    let id: string | null = null;
    let resumed = false;
    if (mode === 'resume' || mode === 'load') {
      activeSessionId = req.externalSessionId!;
      try {
        const res = await agent.request(mode === 'resume' ? 'session/resume' : 'session/load', { sessionId: activeSessionId, cwd, mcpServers });
        modelState = readSessionModelState(res);
        id = activeSessionId;
        resumed = true;
      } catch {
        // A stale, expired or foreign session id: start a new session and send it everything (instructions included).
        resumeFailed = true;
        activeSessionId = null;
      }
    }
    if (id === null) {
      const created = await agent.request('session/new', { cwd, mcpServers });
      id = created.sessionId;
      activeSessionId = id;
      modelState = readSessionModelState(created);
    }
    phase = 'ready';
    selection = await selectModel(agent, id, req.model, req.systemPrompt, () => modelState, (next) => (modelState = next));
    const blocks = promptBlocks(req, resumed, init.agentCapabilities?.promptCapabilities);
    prompt = blocks[0]!.type === 'text' ? blocks[0]!.text : '';
    inputTokens = promptTokens(blocks);
    phase = 'prompting';
    const res = await agent.request('session/prompt', { sessionId: id, prompt: blocks });
    // An aborted or refused turn is a failure, never a successful (possibly partial) answer.
    assert(
      res.stopReason !== 'cancelled' && res.stopReason !== 'refusal',
      'ACP_TURN_NOT_COMPLETED',
      `Agent ended the turn with stopReason "${res.stopReason}"`,
    );
    return id;
  });

  const finalState = modelState as SessionModelState | null;
  const finalSelection = selection as ModelSelection | null;
  // An accepted but unconfirmed selection names no model: the agent never said which one ran.
  const activeModel = finalSelection?.outcome === 'unconfirmed' ? null : (finalState?.current ?? null);
  const modelNote = describeModelOutcome(req.model, finalState, finalSelection);
  return { text: fullText, externalSessionId: sessionId, toolCalls, prompt, inputTokens, activeModel, modelNote, resumeFailed };
}

/** The model id a driver uses to mean "whatever the agent runs by default". */
const AGENT_DEFAULT_MODEL = 'default';

type AgentConnection = Parameters<Parameters<ReturnType<typeof client>['connectWith']>[1]>[0];

/**
 * A model selection sent to the agent and how it ended:
 *  - `confirmed`: the agent reported the model option after the change (its answer, or a later `config_option_update`),
 *    or accepted `session/set_model` (whose answer carries no state by protocol).
 *  - `unconfirmed`: `session/set_config_option` succeeded but its answer left the model option out.
 *  - `refused`: the agent rejected the value; `reason` is its error, scrubbed and bounded.
 */
export type ModelSelection = { want: string; outcome: 'confirmed' | 'unconfirmed' | 'refused'; reason?: string };

/**
 * Ask the session for `requested` when it reports a model and runs another one: over `session/set_config_option`
 * (ACP stable), else `session/set_model` (the legacy `models` state). The agent validates the value; when it refuses,
 * the session keeps its model. Nothing is sent (null) when the agent reports no model, nothing was requested, or
 * `default` was asked of an agent that does not list it.
 */
async function selectModel(
  agent: AgentConnection,
  sessionId: string,
  requested: string,
  systemPrompt: string | undefined,
  read: () => SessionModelState | null,
  write: (next: SessionModelState | null) => void,
): Promise<ModelSelection | null> {
  const state = read();
  const want = requested.trim();
  if (!state || !want || state.current === want) return null;
  // `default` (e.g. OpenCode's driver default) means "the agent's own default" unless the agent lists it as a value.
  if (want === AGENT_DEFAULT_MODEL && !state.values.includes(want)) return null;
  try {
    if (state.source === 'config') {
      const res = await agent.request('session/set_config_option', { sessionId, configId: state.configId, value: want });
      // The answer lists every option as it now is; one without the model option confirms nothing.
      const reported = readSessionModelState(res);
      if (!reported) return { want, outcome: 'unconfirmed' };
      write(reported);
    } else {
      await agent.request('session/set_model', { sessionId, modelId: want });
      write({ ...state, current: want });
    }
    return { want, outcome: 'confirmed' };
  } catch (err) {
    const reason = scrubAgentText((err as Error).message ?? String(err), systemPrompt).trim().slice(0, 200);
    return { want, outcome: 'refused', reason };
  }
}

/** What the turn says about its model, when it is not simply the one asked for and confirmed by the agent. */
export function describeModelOutcome(requested: string, state: SessionModelState | null, selection: ModelSelection | null): string | undefined {
  const want = scrubAgentText(requested).trim();
  const cleanCurrent = state ? scrubAgentText(state.current).trim() : null;
  const cleanSelWant = selection ? scrubAgentText(selection.want).trim() : null;
  if (selection?.outcome === 'refused') {
    const ran = cleanCurrent ? `"${cleanCurrent}"` : 'a model the agent did not report';
    return `The agent refused model "${cleanSelWant}" (${selection.reason}); the turn ran on ${ran}.`;
  }
  if (selection?.outcome === 'unconfirmed') {
    return `The agent accepted model "${cleanSelWant}" but did not report the model it runs; it is unconfirmed.`;
  }
  if (!cleanCurrent) {
    return want && want !== AGENT_DEFAULT_MODEL
      ? `The agent did not report which model it runs; "${want}" was asked for and is unconfirmed.`
      : 'The agent did not report which model it runs.';
  }
  if (selection && cleanCurrent !== cleanSelWant) return `Asked for model "${cleanSelWant}"; the agent runs "${cleanCurrent}".`;
  return undefined;
}

/**
 * Tier 2 Runtime: Managed CLI agents via the open Agent Client Protocol (@agentclientprotocol/sdk).
 * Supports Claude Code, Codex CLI, Antigravity / Gemini CLI, and OpenCode on the user's own
 * subscriptions/accounts without maintaining per-CLI bespoke stream parsers.
 */
export class AcpRuntime implements AgentRuntime {
  readonly id = 'acp';

  /** `drivers` defaults to the real CLIs; tests pass their own (e.g. a deferred `resolveCommand`). */
  private readonly drivers: readonly AcpDriverSpec[];

  constructor(drivers: readonly AcpDriverSpec[] = ACP_DRIVERS) {
    this.drivers = drivers;
  }

  supports(provider: ProviderKind): boolean {
    return this.drivers.some((d) => d.id === provider);
  }

  tierOf() {
    return 'managed_cli' as const;
  }

  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const start = Date.now();
    const spec = this.drivers.find((d) => d.id === req.provider);
    assert(spec, 'ACP_UNSUPPORTED_PROVIDER', `AcpRuntime does not support ${req.provider}`);
    assert(!req.signal?.aborted, 'ACP_ABORTED', 'ACP turn aborted before start');

    const cmd = await spec.resolveCommand();
    // A cancel that came while the command was looked up never starts a child.
    assert(!req.signal?.aborted, 'ACP_ABORTED', 'ACP turn aborted before start');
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
    // Abort and timeout fail the turn now and start ending the child; `finally` waits for it to exit.
    const onAbort = () => {
      failTurn(new Error('aborted'));
      void killChildReliably(child);
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => failTurn(err));
    child.once('exit', (code, sig) => failTurn(new Error(`agent process exited early (code ${code}, signal ${sig})`)));
    const timer = setTimeout(() => {
      failTurn(new Error(`timed out after ${timeoutMs}ms`));
      void killChildReliably(child);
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
      throw new Error(formatAcpFailure(spec.id, err, stderrLog, req.systemPrompt));
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      // The turn settles only once the child is gone (bounded): a caller that releases the worktree and retries never
      // overlaps a CLI that is still writing to it.
      await killChildReliably(child);
    }

    const inputTokens = Math.max(50, outcome.inputTokens);
    const outputTokens = Math.max(10, Math.ceil(outcome.text.length / 3.8));

    return {
      text: outcome.text,
      provider: req.provider,
      // What the agent reported it ran; when the agent reports no model (or only escapes), never present an unconfirmed or empty id.
      model: (outcome.activeModel ? scrubAgentText(outcome.activeModel).trim() : '') || 'unconfirmed',
      ...(outcome.modelNote ? { modelNote: outcome.modelNote } : {}),
      tier: 'managed_cli',
      family: familyOfProvider(req.provider),
      usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      externalSessionId: outcome.externalSessionId,
      toolCalls: outcome.toolCalls,
      durationMs: Date.now() - start,
    };
  }
}
