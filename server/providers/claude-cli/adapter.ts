// ClaudeCliAdapter: drives the owner's own `claude` binary under their claude.ai subscription.
// One long-lived stream-json process per sessionKey; see docs/ARCHITECTURE.md §4.2.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ModelMismatchError,
  type LimitsReported, type ModelCatalog, type ModelInfo, type ProviderAdapter, type ProviderStatus,
  type ImageSupport, type ToolCall, type ToolExecutor, type TurnEvent, type TurnRequest, type UsageMeasured,
} from '../types.ts';
import type { McpRegistry } from '../../mcp/registry.ts';
import type { ToolLabel } from '../../core/toolLabel.ts';
import { newMcpToken } from '../../mcp/registry.ts';
import {
  CLI_EFFORTS, MCP_SERVER_NAME, buildArgs, buildEnv, checkCli, mcpToolName, runCli, type CliCheck, type SpawnConfig,
} from './flags.ts';
import {
  CLAUDE_IMAGE_INPUT, isCreditModel, isIgnorableReportedModel, mapCliModels, modelMatches, staticModels,
} from './models.ts';
import { ClaudeProcess, type Json } from './process.ts';
import { describeClaudeTool } from './builtinTools.ts';

export interface ClaudeCliOptions {
  /** App data dir; the adapter uses `<dataDir>/claude-cli/`. */
  dataDir: string;
  bin?: string;
  /** Args placed before ours (e.g. a script path when `bin` is node). */
  binArgs?: string[];
  /** App MCP endpoint. `url` is what the CLI connects to, e.g. http://127.0.0.1:4317/mcp */
  mcp?: { registry: McpRegistry; url: string };
  /** Caller-persisted provider session id, used to `--resume` after an app restart. */
  getStoredSession?: (sessionKey: string) => string | undefined | Promise<string | undefined>;
  idleTimeoutMs?: number;        // default 15 min
  interruptGraceMs?: number;     // default 3 s before SIGINT
  killGraceMs?: number;          // default 2 s before SIGKILL
  initTimeoutMs?: number;        // default 30 s for the initialize preflight
  defaultMaxToolRounds?: number; // default 8 → --max-turns 9
  /** Allow Fable and [1m] models (they can bill usage credits). Default false. */
  allowCreditModels?: boolean;
  catalogTtlMs?: number;         // default 1 h
  maxInputBytes?: number;        // default 2 MiB per turn
  /** Extra child env (tests). Billing variables are scrubbed regardless. */
  env?: Record<string, string>;
}

interface Live {
  key: string;
  proc: ClaudeProcess;
  fingerprint: string;
  sessionId: string;
  mcpToken?: string;
  runDir: string;
  idleTimer?: NodeJS.Timeout;
  poisoned: boolean;
  turn?: TurnState;
}

interface TurnState {
  onMessage(m: Json): void;
  onExit(): void;
  onWarning(msg: string): void;
}

const ACCOUNT_OK_KEY_SOURCES = new Set([undefined, 'none']);
const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required']);
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

class Queue<T> {
  private items: T[] = [];
  private waiter?: () => void;
  closed = false;
  push(v: T) { if (this.closed) return; this.items.push(v); this.waiter?.(); }
  close() { this.closed = true; this.waiter?.(); }
  async *drain(): AsyncGenerator<T> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => { this.waiter = r; });
      this.waiter = undefined;
    }
  }
}

export class ClaudeCliAdapter implements ProviderAdapter {
  readonly id = 'claude-cli' as const;
  private readonly o: Required<Omit<ClaudeCliOptions, 'mcp' | 'getStoredSession' | 'env'>> & ClaudeCliOptions;
  private readonly root: string;
  private readonly live = new Map<string, Live>();
  /** Running turn per sessionKey; a turn being cancelled is waited for instead of rejected. */
  private readonly busy = new Map<string, { done: Promise<void>; signal: AbortSignal }>();
  private readonly knownSessions = new Map<string, string>();
  private readonly badSessions = new Set<string>();
  private cliCheck?: Promise<CliCheck>;
  private catalog?: ModelCatalog;
  private aliases = new Map<string, string>();
  private closed = false;

  constructor(opts: ClaudeCliOptions) {
    this.o = {
      bin: 'claude', binArgs: [], idleTimeoutMs: 15 * 60_000, interruptGraceMs: 3000, killGraceMs: 2000,
      initTimeoutMs: 30_000, defaultMaxToolRounds: 8, allowCreditModels: false, catalogTtlMs: 3600_000,
      maxInputBytes: 2 * 1024 * 1024, ...opts,
    };
    this.root = path.join(opts.dataDir, 'claude-cli');
  }

  private env() { return buildEnv(this.o.env); }
  private dir(...p: string[]) {
    const d = path.join(this.root, ...p);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  /** Cached `--help` check; refuses to run if a lockdown flag is unsupported. */
  verifyCli(refresh = false): Promise<CliCheck> {
    if (!this.cliCheck || refresh) {
      this.cliCheck = checkCli(this.o.bin, this.o.binArgs, this.env());
      this.cliCheck.then((c) => { if (!c.ok) this.cliCheck = undefined; }, () => { this.cliCheck = undefined; });
    }
    return this.cliCheck;
  }

  async status(): Promise<ProviderStatus> {
    const base = { provider: this.id } as const;
    const cli = await this.verifyCli();
    if (!cli.ok) return { ...base, ready: false, detail: cli.detail };
    const r = await runCli(this.o.bin, [...this.o.binArgs, 'auth', 'status', '--json'], this.env());
    let s: Record<string, unknown>;
    try { s = JSON.parse(r.stdout); } catch { return { ...base, ready: false, detail: 'could not read `claude auth status`' }; }
    // Only whitelisted, non-secret fields are read.
    const loggedIn = s.loggedIn === true;
    const authMethod = typeof s.authMethod === 'string' ? s.authMethod : undefined;
    const apiProvider = typeof s.apiProvider === 'string' ? s.apiProvider : undefined;
    const email = typeof s.email === 'string' ? s.email : undefined;
    const plan = typeof s.subscriptionType === 'string' ? s.subscriptionType : undefined;
    const account = email ? `${email}${plan ? ` (${plan})` : ''}` : plan;
    if (!loggedIn) return { ...base, ready: false, detail: 'Claude CLI is not logged in. Run `claude auth login` in a terminal.' };
    if (authMethod !== 'claude.ai') {
      return { ...base, ready: false, account,
        detail: `Claude CLI auth method is "${authMethod ?? 'unknown'}"; only a claude.ai subscription login is allowed (API-key billing is never used).` };
    }
    if (apiProvider && apiProvider !== 'firstParty') {
      return { ...base, ready: false, account, detail: `Claude CLI API provider is "${apiProvider}"; only firstParty is allowed.` };
    }
    return { ...base, ready: true, account, detail: cli.version ? `claude ${cli.version}` : undefined };
  }

  async listModels(opts: { refresh?: boolean } = {}): Promise<ModelCatalog> {
    if (this.catalog && !opts.refresh && Date.now() - Date.parse(this.catalog.fetchedAt) < this.o.catalogTtlMs) return this.catalog;
    try {
      const cli = await this.verifyCli();
      if (!cli.ok) throw new Error(cli.detail);
      const cfg: SpawnConfig = { mode: 'discussion', maxTurns: 1, mcpTools: [], noSessionPersistence: true };
      const proc = new ClaudeProcess(this.o.bin, [...this.o.binArgs, ...buildArgs(cfg)], { cwd: this.dir('probe'), env: this.env() });
      try {
        const init = await proc.control({ subtype: 'initialize' }, this.o.initTimeoutMs);
        this.acceptInit(init);
        if (!Array.isArray(init.models) || init.models.length === 0) throw new Error('no models in initialize response');
      } finally {
        await proc.close(this.o.killGraceMs);
      }
      if (!this.catalog) throw new Error('no catalog');
      return this.catalog;
    } catch {
      return { provider: this.id, models: staticModels(this.o.allowCreditModels), fetchedAt: new Date().toISOString(), source: 'static-fallback' };
    }
  }

  /** Cache the model list from an initialize response (free: no model call). */
  private acceptInit(init: Json) {
    if (!Array.isArray(init.models) || init.models.length === 0) return;
    const { models, aliases } = mapCliModels(init.models, this.o.allowCreditModels);
    this.aliases = aliases;
    this.catalog = { provider: this.id, models, fetchedAt: new Date().toISOString(), source: 'provider' };
  }

  /**
   * Claude Code passes image content blocks in a stream-json user message to the model, and an MCP tool result's image
   * content to the model too; every Claude model takes image input (CLAUDE_IMAGE_INPUT).
   */
  async imageSupport(): Promise<ImageSupport> {
    return { input: CLAUDE_IMAGE_INPUT, toolResults: CLAUDE_IMAGE_INPUT };
  }

  async closeSession(sessionKey: string): Promise<void> {
    const l = this.live.get(sessionKey);
    if (l) await this.closeLive(l);
    this.knownSessions.delete(sessionKey);
    try { fs.rmdirSync(path.join(this.root, 'sessions', sha(sessionKey).slice(0, 32))); } catch { /* not empty / absent */ }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.live.values()].map((l) => this.closeLive(l)));
  }

  private async closeLive(l: Live, hard = false) {
    if (this.live.get(l.key) === l) this.live.delete(l.key);
    clearTimeout(l.idleTimer);
    if (l.mcpToken) this.o.mcp?.registry.unregister(l.mcpToken);
    if (hard) l.proc.kill();
    await l.proc.close(this.o.killGraceMs);
    fs.rmSync(l.runDir, { recursive: true, force: true });
  }

  private armIdle(l: Live) {
    clearTimeout(l.idleTimer);
    l.idleTimer = setTimeout(() => { if (!l.turn) void this.closeLive(l); }, this.o.idleTimeoutMs);
    l.idleTimer.unref();
  }

  /** Claude Code's own tools (Read, Grep, Glob…) from a fixed table (builtinTools.ts). */
  describeTool(call: ToolCall, ctx: { repoDir?: string }): ToolLabel | undefined { return describeClaudeTool(call, ctx); }

  runTurn(req: TurnRequest): AsyncIterable<TurnEvent> {
    const q = new Queue<TurnEvent>();
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.signal?.addEventListener('abort', onAbort, { once: true });
    if (req.signal?.aborted) ac.abort();
    let finished = false;
    const emit = (ev: TurnEvent) => {
      if (finished) return;
      q.push(ev);
      if (ev.type === 'done' || ev.type === 'error' || ev.type === 'cancelled') { finished = true; q.close(); }
    };
    void this.execTurn(req, emit, ac.signal)
      .catch((err) => emit({ type: 'error', code: 'internal', message: (err as Error)?.message ?? String(err), retryable: false }))
      .finally(() => {
        emit({ type: 'error', code: 'internal', message: 'turn ended without a result', retryable: true });
        req.signal?.removeEventListener('abort', onAbort);
      });
    return {
      [Symbol.asyncIterator]: () => {
        const it = q.drain();
        return {
          next: () => it.next(),
          return: async (v?: unknown) => { if (!finished) ac.abort(); return it.return(v as undefined); },
        };
      },
    };
  }

  private async execTurn(req: TurnRequest, emit: (e: TurnEvent) => void, signal: AbortSignal): Promise<void> {
    const err = (code: string, message: string, retryable = false) => emit({ type: 'error', code, message, retryable });
    if (this.closed) return err('shutdown', 'adapter is shut down');
    if (signal.aborted) return emit({ type: 'cancelled', partialText: '' });

    // ---- validation (never silently adjust a request) ----
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@\/\[\]-]*$/.test(req.model)) return err('invalid_request', `invalid model id "${req.model}"`);
    if (isCreditModel(req.model) && !this.o.allowCreditModels) {
      return err('model_blocked', `"${req.model}" may bill usage credits and is disabled. Enable credit models explicitly to use it.`);
    }
    if (req.effort && !CLI_EFFORTS.includes(req.effort)) {
      return err('unsupported_effort', `Claude CLI does not accept effort "${req.effort}" (allowed: ${CLI_EFFORTS.join(', ')})`);
    }
    const known = this.catalog?.models.find((m) => m.id === req.model || m.id === this.aliases.get(req.model));
    if (req.effort && known?.efforts && !known.efforts.includes(req.effort)) {
      return err('unsupported_effort', `${req.model} does not support effort "${req.effort}"`);
    }
    const text = req.input.map((i) => i.text).join('\n\n');
    if (!text.trim()) return err('invalid_request', 'empty turn input');
    if (Buffer.byteLength(text) > this.o.maxInputBytes) return err('input_too_large', `turn input exceeds ${this.o.maxInputBytes} bytes`);
    let repoDir: string | undefined;
    if (req.repoDir) {
      try {
        repoDir = fs.realpathSync(req.repoDir);
        if (!path.isAbsolute(req.repoDir) || !fs.statSync(repoDir).isDirectory()) throw new Error();
      } catch { return err('invalid_request', `repoDir is not an absolute existing directory: ${req.repoDir}`); }
    }
    const tools = req.tools ?? [];
    if (tools.length && (!req.executeTool || !this.o.mcp)) {
      return err('config', tools.length && !this.o.mcp ? 'app tools requested but no MCP endpoint is configured' : 'tools given without executeTool');
    }
    const cli = await this.verifyCli();
    if (!cli.ok) return err('cli_unsupported', cli.detail ?? 'claude CLI check failed');

    for (let prev = this.busy.get(req.sessionKey); prev; prev = this.busy.get(req.sessionKey)) {
      if (!prev.signal.aborted) return err('busy', 'a turn is already running for this session', true);
      await prev.done; // previous turn is being stopped; it ends within the interrupt/kill grace
    }
    let release!: () => void;
    const slot = { done: new Promise<void>((r) => { release = r; }), signal };
    this.busy.set(req.sessionKey, slot);
    try {
      await this.turnInner(req, text, repoDir, emit, signal);
    } finally {
      if (this.busy.get(req.sessionKey) === slot) this.busy.delete(req.sessionKey);
      release();
    }
  }

  private async turnInner(req: TurnRequest, text: string, repoDir: string | undefined,
    emit: (e: TurnEvent) => void, signal: AbortSignal): Promise<void> {
    const tools = req.tools ?? [];
    const maxTurns = Math.max(1, (req.maxToolRounds ?? this.o.defaultMaxToolRounds) + 1);
    const mode: SpawnConfig['mode'] = repoDir ? 'repo' : 'discussion';
    const fingerprint = JSON.stringify({
      mode, repoDir, model: req.model, effort: req.effort ?? null, instr: sha(req.instructions),
      tools: tools.map((t) => t.name).sort(), maxTurns,
    });

    let l = this.live.get(req.sessionKey);
    if (l && (!l.proc.alive || l.poisoned)) { await this.closeLive(l); l = undefined; }
    if (l && l.fingerprint !== fingerprint) {
      emit({ type: 'notice', level: 'info', code: 'session_respawn',
        message: 'Claude session settings changed (mode/repo/model/effort/instructions/tools); restarting the CLI process with --resume.' });
      await this.closeLive(l);
      l = undefined;
    }

    let resumed = true;
    if (!l) {
      let sessionId = this.knownSessions.get(req.sessionKey) ?? (await this.o.getStoredSession?.(req.sessionKey)) ?? undefined;
      if (sessionId && this.badSessions.has(sessionId)) sessionId = undefined;
      if (sessionId && !/^[A-Za-z0-9-]{8,128}$/.test(sessionId)) sessionId = undefined;
      resumed = !!sessionId;
      sessionId ??= crypto.randomUUID();
      if (signal.aborted) return emit({ type: 'cancelled', partialText: '' });
      const spawned = await this.spawnLive(req, mode, repoDir, sessionId, resumed, maxTurns, fingerprint, emit);
      if (!spawned) return;
      l = spawned;
    }
    clearTimeout(l.idleTimer);
    this.knownSessions.set(req.sessionKey, l.sessionId);
    emit({ type: 'session', providerSessionId: l.sessionId, resumed });

    if (l.mcpToken && req.executeTool) {
      this.o.mcp!.registry.update(l.mcpToken, { tools, execute: req.executeTool as ToolExecutor });
    }
    if (signal.aborted) { this.armIdle(l); return emit({ type: 'cancelled', partialText: '' }); }
    await this.runOnProcess(l, req, text, emit, signal);
  }

  private async spawnLive(req: TurnRequest, mode: SpawnConfig['mode'], repoDir: string | undefined, sessionId: string,
    resume: boolean, maxTurns: number, fingerprint: string, emit: (e: TurnEvent) => void): Promise<Live | undefined> {
    const runDir = fs.mkdtempSync(path.join(this.dir('run'), 's-'));
    fs.chmodSync(runDir, 0o700);
    const promptFile = path.join(runDir, 'system-prompt.txt');
    fs.writeFileSync(promptFile, req.instructions, { mode: 0o600 });
    const tools = req.tools ?? [];
    let mcpToken: string | undefined;
    let mcpConfigFile: string | undefined;
    if (tools.length && this.o.mcp) {
      mcpToken = newMcpToken();
      this.o.mcp.registry.register(mcpToken, { tools, execute: req.executeTool! });
      mcpConfigFile = path.join(runDir, 'mcp.json');
      fs.writeFileSync(mcpConfigFile, JSON.stringify({
        mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url: this.o.mcp.url, headers: { Authorization: `Bearer ${mcpToken}` } } },
      }), { mode: 0o600 });
    }
    const cfg: SpawnConfig = {
      mode, model: req.model, effort: req.effort, systemPromptFile: promptFile, maxTurns,
      sessionId, resume, mcpConfigFile, mcpTools: tools.map((t) => mcpToolName(t.name)),
    };
    const cwd = repoDir ?? this.dir('sessions', sha(req.sessionKey).slice(0, 32));
    const proc = new ClaudeProcess(this.o.bin, [...this.o.binArgs, ...buildArgs(cfg)], { cwd, env: this.env() });
    const l: Live = { key: req.sessionKey, proc, fingerprint, sessionId, mcpToken, runDir, poisoned: false };
    proc.onWarning = (m) => l.turn?.onWarning(m);
    proc.onMessage = (m) => l.turn?.onMessage(m);
    void proc.exited.then(() => {
      l.turn?.onExit();
      if (this.live.get(l.key) === l) void this.closeLive(l);
    });

    // Preflight: initialize (a local control request, no model call) proves the CLI accepted every
    // flag and lets us check the billing source before any user message is written.
    let init: Json;
    try {
      init = await proc.control({ subtype: 'initialize' }, this.o.initTimeoutMs);
    } catch {
      await proc.exited.catch(() => {});
      await this.closeLive(l, true);
      const stderr = proc.stderr;
      if (/unknown option|unknown argument|error: option/i.test(stderr)) {
        emit({ type: 'error', code: 'cli_unsupported', message: `claude rejected a required flag: ${firstLine(stderr)}`, retryable: false });
      } else if (/No conversation found with session ID|Failed to resume session/i.test(stderr)) {
        this.badSessions.add(sessionId);
        this.knownSessions.delete(req.sessionKey);
        emit({ type: 'error', code: 'session_not_found',
          message: `Claude session ${sessionId} can no longer be resumed; retry to start a fresh session (send the bounded transcript).`, retryable: true });
      } else {
        emit({ type: 'error', code: 'process_exit', message: `claude did not start: ${firstLine(stderr) || 'no output'}`, retryable: true });
      }
      return undefined;
    }
    const account = (init.account ?? {}) as Json;
    const keySrc = account.apiKeySource as string | undefined;
    const provider = account.apiProvider as string | undefined;
    if (!ACCOUNT_OK_KEY_SOURCES.has(keySrc) || (provider !== undefined && provider !== 'firstParty')) {
      await this.closeLive(l, true);
      emit({ type: 'error', code: 'billing_source',
        message: `Refusing to run: Claude CLI would bill via ${keySrc ?? provider} instead of the claude.ai subscription.`, retryable: false });
      return undefined;
    }
    this.acceptInit(init);
    if (this.closed) {
      await this.closeLive(l, true);
      emit({ type: 'error', code: 'shutdown', message: 'adapter is shut down', retryable: false });
      return undefined;
    }
    this.live.set(req.sessionKey, l);
    return l;
  }

  private runOnProcess(l: Live, req: TurnRequest, input: string, emit: (e: TurnEvent) => void, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      let text = '';
      let forced: Extract<TurnEvent, { type: 'error' }> | undefined;
      let userAborted = false;
      let interruptSent = false;
      let lastAssistantError: string | undefined;
      let apiStatus: number | undefined;
      let rejectedLimit = false;
      // Reasoning (thinking) activity: whether any was shown this turn, and whether this message's thinking already streamed as deltas.
      let reasoningSeen = false;
      let thinkingStreamed = false;
      const reported = new Set<string>();
      const timers: NodeJS.Timeout[] = [];
      let ended = false;

      const end = (ev: TurnEvent) => {
        if (ended) return;
        ended = true;
        for (const t of timers) clearTimeout(t);
        signal.removeEventListener('abort', onAbort);
        l.turn = undefined;
        emit(ev);
        if (l.poisoned || !l.proc.alive) void this.closeLive(l);
        else this.armIdle(l);
        resolve();
      };

      const interrupt = () => {
        if (interruptSent) return;
        interruptSent = true;
        l.proc.control({ subtype: 'interrupt' }, this.o.interruptGraceMs).catch(() => {});
        timers.push(setTimeout(() => {
          l.poisoned = true;
          l.proc.signalGroup('SIGINT');
          timers.push(setTimeout(() => l.proc.kill(), this.o.killGraceMs));
        }, this.o.interruptGraceMs));
      };

      const checkModel = (m: unknown, where: string) => {
        if (isIgnorableReportedModel(m)) return;
        const id = m as string;
        if (!reported.has(id)) { reported.add(id); emit({ type: 'model', reported: id }); }
        if (!forced && !modelMatches(req.model, id, this.aliases)) {
          forced = { type: 'error', code: 'model_mismatch', retryable: false,
            message: `${new ModelMismatchError(req.model, id).message} (${where}); turn stopped.` };
          l.poisoned = true;
          interrupt();
        }
      };

      const onAbort = () => { userAborted = true; interrupt(); };
      signal.addEventListener('abort', onAbort, { once: true });

      const finishFromResult = (r: Json) => {
        const usage = mapUsage(r.usage);
        if (usage) emit({ type: 'usage', usage });
        // The reply text is verified strictly via system/init and every assistant message. modelUsage may also
        // list helper models the CLI used internally; surface those as a warning instead of failing the turn.
        const mu = r.modelUsage && typeof r.modelUsage === 'object' ? Object.keys(r.modelUsage as Json) : [];
        for (const k of mu) {
          if (isIgnorableReportedModel(k) || modelMatches(req.model, k, this.aliases)) continue;
          emit({ type: 'notice', level: 'warn', code: 'helper_model_usage',
            message: `Claude Code also reported usage on ${k} (not the reply model) during this turn.` });
        }
        if (typeof r.api_error_status === 'number') apiStatus = r.api_error_status;
        if (forced) return end(forced);
        const subtype = String(r.subtype ?? '');
        const resultText = typeof r.result === 'string' ? r.result : '';
        if (userAborted && (subtype !== 'success' || r.terminal_reason === 'aborted_streaming' || r.terminal_reason === 'aborted_tools')) {
          return end({ type: 'cancelled', partialText: text });
        }
        if (subtype === 'success' && r.is_error !== true) return end({ type: 'done', text: text || resultText });
        const errors = Array.isArray(r.errors) ? (r.errors as unknown[]).map(String) : [];
        const msg = resultText || errors.join('; ') || subtype || 'Claude turn failed';
        end(classifyError(msg, subtype, lastAssistantError, apiStatus, rejectedLimit));
      };

      l.turn = {
        onWarning: (w) => emit({ type: 'notice', level: 'warn', code: 'stream_warning', message: w }),
        onExit: () => {
          if (forced) return end(forced);
          if (userAborted) return end({ type: 'cancelled', partialText: text });
          const stderr = l.proc.stderr;
          if (/hit your .*limit|usage limit/i.test(stderr)) return end({ type: 'error', code: 'usage_limit', message: firstLine(stderr), retryable: false });
          end({ type: 'error', code: 'process_exit', message: `claude exited mid-turn${stderr ? `: ${firstLine(stderr)}` : ''}`, retryable: true });
        },
        onMessage: (m) => {
          const top = m.parent_tool_use_id == null;
          switch (m.type) {
            case 'system': {
              const st = m.subtype;
              if (st === 'init') {
                if (typeof m.session_id === 'string' && m.session_id && m.session_id !== l.sessionId) {
                  l.sessionId = m.session_id;
                  this.knownSessions.set(l.key, l.sessionId);
                  emit({ type: 'session', providerSessionId: l.sessionId, resumed: true });
                }
                if (m.apiKeySource !== undefined && m.apiKeySource !== 'none') {
                  forced = { type: 'error', code: 'billing_source', retryable: false,
                    message: `Refusing to run: Claude CLI reported apiKeySource "${String(m.apiKeySource)}"; only the claude.ai subscription may be used.` };
                  l.poisoned = true;
                  l.proc.kill();
                  return;
                }
                checkModel(m.model, 'system/init');
              } else if (st === 'model_refusal_fallback') {
                checkModel(typeof m.fallback_model === 'string' ? m.fallback_model : '<unknown fallback>', 'model_refusal_fallback');
                if (!forced) {
                  forced = { type: 'error', code: 'model_mismatch', retryable: false, message: 'Claude CLI attempted a model fallback; turn stopped.' };
                  l.poisoned = true;
                  interrupt();
                }
              } else if (st === 'api_retry') {
                if (m.error === 'rate_limit') lastAssistantError = 'rate_limit';
                emit({ type: 'notice', level: 'info', code: 'api_retry',
                  message: `Claude API retry ${String(m.attempt ?? '?')}/${String(m.max_retries ?? '?')}${m.error ? ` (${String(m.error)})` : ''}` });
              } else if (st === 'compact_boundary') {
                const cm = (m.compact_metadata ?? {}) as Json;
                emit({ type: 'notice', level: 'info', code: 'compact_boundary',
                  message: `Claude compacted its context (${String(cm.trigger ?? 'auto')}, ${String(cm.pre_tokens ?? '?')} tokens before).` });
              } else if (st === 'permission_denied') {
                emit({ type: 'notice', level: 'warn', code: 'permission_denied',
                  message: `Tool ${String(m.tool_name ?? '?')} was denied${m.message ? `: ${String(m.message)}` : ''}` });
              }
              return;
            }
            case 'stream_event': {
              if (!top || forced) return;
              const ev = (m.event ?? {}) as Json;
              if (ev.type === 'message_start') { checkModel(((ev.message ?? {}) as Json).model, 'message_start'); thinkingStreamed = false; }
              else if (ev.type === 'content_block_start') {
                // Separate text blocks (e.g. before and after a tool call) with a blank line.
                const cb = (ev.content_block ?? {}) as Json;
                if (cb.type === 'text' && text && !text.endsWith('\n')) {
                  text += '\n\n';
                  emit({ type: 'text', delta: '\n\n' });
                }
                // Thinking blocks are the reply's reasoning activity (display only); each starts a new paragraph.
                if (cb.type === 'thinking' || cb.type === 'redacted_thinking') {
                  if (reasoningSeen) emit({ type: 'reasoning', delta: '\n\n' });
                  if (cb.type === 'redacted_thinking') emit({ type: 'reasoning', delta: '(redacted)' });
                  reasoningSeen = true;
                  thinkingStreamed = true;
                }
              } else if (ev.type === 'content_block_delta') {
                const d = (ev.delta ?? {}) as Json;
                if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
                  text += d.text;
                  emit({ type: 'text', delta: d.text });
                } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
                  reasoningSeen = true;
                  thinkingStreamed = true;
                  emit({ type: 'reasoning', delta: d.thinking });
                }
              }
              return;
            }
            case 'assistant': {
              if (!top) return;
              const msg = (m.message ?? {}) as Json;
              checkModel(msg.model, 'assistant');
              if (typeof m.error === 'string') lastAssistantError = m.error;
              for (const b of Array.isArray(msg.content) ? (msg.content as Json[]) : []) {
                // Full thinking blocks only when they were not already streamed as deltas for this message.
                if (!thinkingStreamed && (b?.type === 'thinking' || b?.type === 'redacted_thinking')) {
                  if (reasoningSeen) emit({ type: 'reasoning', delta: '\n\n' });
                  emit({ type: 'reasoning', delta: b.type === 'redacted_thinking' ? '(redacted)' : String(b.thinking ?? '') });
                  reasoningSeen = true;
                }
                if (b?.type === 'tool_use') {
                  const name = String(b.name ?? '');
                  const prefix = `mcp__${MCP_SERVER_NAME}__`;
                  emit({ type: 'tool_call', call: { id: String(b.id ?? ''), name: name.startsWith(prefix) ? name.slice(prefix.length) : name, arguments: b.input ?? {} } });
                }
              }
              return;
            }
            case 'user': {
              if (!top) return;
              const msg = (m.message ?? {}) as Json;
              for (const b of Array.isArray(msg.content) ? (msg.content as Json[]) : []) {
                if (b?.type === 'tool_result') {
                  emit({ type: 'tool_result', result: { callId: String(b.tool_use_id ?? ''), output: toolResultText(b.content), ...(b.is_error ? { isError: true } : {}) } });
                }
              }
              return;
            }
            case 'rate_limit_event': {
              const info = (m.rate_limit_info ?? m) as Json;
              const limits = mapLimits(info);
              if (limits.status === 'rejected') rejectedLimit = true;
              emit({ type: 'limits', limits });
              if (info.isUsingOverage === true || info.overageInUse === true) {
                emit({ type: 'notice', level: 'warn', code: 'overage_in_use',
                  message: 'Claude reports this usage is drawing on extra usage credits. Check claude.ai usage settings.' });
              }
              return;
            }
            case 'result':
              return finishFromResult(m);
            default:
              return; // unknown event types are ignored
          }
        },
      };

      // With images: the Anthropic content blocks stream-json passes to the model — the text, then each image as a
      // base64 image block (https://docs.anthropic.com/en/docs/build-with-claude/vision).
      const images = req.input.flatMap((i) => i.images ?? []);
      const content = images.length
        ? [{ type: 'text', text: input }, ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.base64 } }))]
        : input;
      if (!l.proc.write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null })) {
        end({ type: 'error', code: 'process_exit', message: 'could not write to the claude process', retryable: true });
        l.poisoned = true;
        return;
      }
      if (signal.aborted) onAbort();
    });
  }
}

function firstLine(s: string): string {
  return s.split('\n').map((x) => x.trim()).find(Boolean)?.slice(0, 500) ?? '';
}

function toolResultText(c: unknown): string {
  let s: string;
  if (typeof c === 'string') s = c;
  else if (Array.isArray(c)) s = c.map((p) => (p && typeof p === 'object' && typeof (p as Json).text === 'string' ? (p as Json).text : '')).join('');
  else s = '';
  return s.length > 4000 ? `${s.slice(0, 4000)}…` : s;
}

function num(v: unknown): number | undefined { return typeof v === 'number' && Number.isFinite(v) ? v : undefined; }

/** inputTokens = all prompt tokens incl. cache reads/writes; cachedInputTokens = cache reads. */
export function mapUsage(u: unknown): UsageMeasured | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const x = u as Json;
  const input = num(x.input_tokens), cr = num(x.cache_read_input_tokens), cc = num(x.cache_creation_input_tokens);
  const out: UsageMeasured = {};
  if (input !== undefined || cr !== undefined || cc !== undefined) out.inputTokens = (input ?? 0) + (cr ?? 0) + (cc ?? 0);
  if (num(x.output_tokens) !== undefined) out.outputTokens = num(x.output_tokens);
  if (cr !== undefined) out.cachedInputTokens = cr;
  // Thinking tokens, when Claude Code reports them explicitly (part of output). Absent → not reported.
  const thinking = num((x.output_tokens_details as Json | undefined)?.thinking_tokens);
  if (thinking !== undefined) out.reasoningTokens = thinking;
  return Object.keys(out).length ? out : undefined;
}

const isoTime = (v: unknown) => {
  const n = num(v);
  if (n === undefined) return typeof v === 'string' ? v : undefined;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
};

export function mapLimits(info: Json): LimitsReported {
  const windows: NonNullable<LimitsReported['windows']> = [];
  const uw = info.unifiedWindows;
  if (uw && typeof uw === 'object') {
    for (const [name, w] of Object.entries(uw as Json)) {
      const ww = (w ?? {}) as Json;
      windows.push({ name, utilization: num(ww.utilization), resetsAt: isoTime(ww.resetsAt) });
    }
  }
  if (typeof info.rateLimitType === 'string' && !windows.some((w) => w.name === info.rateLimitType)) {
    windows.push({ name: info.rateLimitType, utilization: num(info.utilization), resetsAt: isoTime(info.resetsAt) });
  }
  return {
    ...(typeof info.status === 'string' ? { status: info.status } : {}),
    ...(windows.length ? { windows } : {}),
    raw: info,
  };
}

function classifyError(msg: string, subtype: string, assistantErr: string | undefined, apiStatus: number | undefined, rejected: boolean)
  : Extract<TurnEvent, { type: 'error' }> {
  if (assistantErr === 'rate_limit' || apiStatus === 429 || rejected || /hit your .*limit|usage limit|rate.?limit|\b429\b/i.test(msg)) {
    return { type: 'error', code: 'usage_limit', message: msg, retryable: false };
  }
  if ((assistantErr && AUTH_ERRORS.has(assistantErr)) || apiStatus === 401 || /authenticat|please run \/login|invalid api key|oauth token/i.test(msg)) {
    return { type: 'error', code: 'auth', message: msg, retryable: false };
  }
  if (assistantErr === 'billing_error') return { type: 'error', code: 'billing', message: msg, retryable: false };
  if (subtype === 'error_max_turns') return { type: 'error', code: 'max_turns', message: `Claude hit the tool-round cap: ${msg}`, retryable: false };
  if (assistantErr === 'model_not_found') return { type: 'error', code: 'model_unavailable', message: msg, retryable: false };
  const transient = assistantErr === 'overloaded' || assistantErr === 'server_error' || (apiStatus !== undefined && apiStatus >= 500);
  return { type: 'error', code: 'provider_error', message: msg, retryable: transient };
}

export type { ModelInfo };
