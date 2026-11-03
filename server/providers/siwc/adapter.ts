// ChatGPT adapter over Sign in with ChatGPT plan usage.
//
// Protocol (public docs, https://developers.openai.com/siwc/token-sharing-open-source/...):
// - POST {apiBase}/responses with Authorization: Bearer <access>, store:false, stream:true.
// - Persona in `instructions`; system messages are rejected on this route.
// - Unsupported request fields (preview-limitations) are never sent: background, conversation,
//   max_output_tokens, max_tool_calls, metadata, moderation, multi_agent, prompt,
//   prompt_cache_retention, safety_identifier, temperature, top_logprobs, top_p, truncation,
//   user, previous_response_id.
// - Function tools are grouped in a namespace: {type:'namespace', name, description, tools:[{type:'function',...}]}.
// - Stateless: every tool round resends input + prior output items (reasoning items carry
//   encrypted_content by default when store:false) + function_call_output items.
// - Success only on response.completed; response.failed can arrive mid-stream.
// There is never a fallback to another provider or billing path.
import fs from 'node:fs';
import path from 'node:path';
import type {
  Effort, LimitsReported, ModelCatalog, ModelInfo, ProviderAdapter, ProviderStatus, ToolCall,
  ToolResult, TurnEvent, TurnRequest, UsageMeasured,
} from '../types.ts';
import { ModelMismatchError, NO_IMAGES, type ImageData, type ImageSupport } from '../types.ts';
import { DEFAULT_RESOURCE, SiwcError, USAGE_SETTINGS_HINT } from './oauth.ts';
import type { SiwcStatus } from './oauth.ts';
import { sseEvents } from '../sse.ts';

/** What the adapter needs from SiwcAuth (an interface so tests can stub it). */
export interface AccessTokenSource {
  getAccessToken(): Promise<string>;
  refreshAfterReject(rejected: string): Promise<string>;
  status(): Promise<SiwcStatus>;
  redact?(text: string): string;
}

export type CapabilityState = 'supported' | 'unsupported';
export interface ModelCapabilities {
  /** Per effort value. Absent = unknown. */
  efforts?: Partial<Record<Effort, CapabilityState>>;
  /** The `reasoning` parameter as a whole was rejected for this model. */
  reasoning?: CapabilityState;
  /** `reasoning.summary` (streamed reasoning summaries): learned from the first reply that asks for it. */
  summary?: CapabilityState;
  probedAt?: string;
}
export type CapabilityCache = Record<string, ModelCapabilities>;

export interface CapabilityPersistence {
  load(): CapabilityCache;
  save(cache: CapabilityCache): void;
}

/** Atomic JSON file in dataDir (no secrets in it). */
export function jsonFileCapabilities(dataDir: string, file = 'siwc-capabilities.json'): CapabilityPersistence {
  const p = path.join(dataDir, file);
  return {
    load() { try { return JSON.parse(fs.readFileSync(p, 'utf8')) as CapabilityCache; } catch { return {}; } },
    save(cache) {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, p);
    },
  };
}

export interface ChatGptAdapterOptions {
  auth: AccessTokenSource;
  apiBase?: string;
  fetch?: typeof fetch;
  capabilities?: CapabilityPersistence;
  /** Namespace that groups our function tools. */
  toolNamespace?: string;
  toolNamespaceDescription?: string;
  /** Used when TurnRequest.maxToolRounds is undefined. */
  defaultMaxToolRounds?: number;
  now?: () => number;
}

/** Effort values worth probing on this route (OpenAI reasoning values; 'max' is Claude-only). */
export const PROBE_EFFORTS: Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/** Request fields the SIWC route rejects. Exported for tests. */
export const REJECTED_FIELDS = [
  'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation',
  'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature',
  'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id',
];

/** True if `reported` is `requested` or a dated snapshot of it (e.g. gpt-x-2026-08-01). */
export function sameModel(requested: string, reported: string): boolean {
  if (reported === requested) return true;
  if (!reported.startsWith(`${requested}-`)) return false;
  const suffix = reported.slice(requested.length + 1);
  return /^\d{4}-\d{2}-\d{2}$/.test(suffix) || /^\d{8}$/.test(suffix);
}

interface ApiErrorInfo {
  status?: number;
  code?: string;
  param?: string;
  message?: string;
  requestId?: string;
}

/** Turns a provider error into a TurnEvent error (code, message, retryable). */
export function mapApiError(e: ApiErrorInfo): { code: string; message: string; retryable: boolean } {
  const rid = e.requestId ? ` (request ${e.requestId})` : '';
  const detail = e.message ? `: ${e.message.slice(0, 300)}` : '';
  switch (e.code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return { code: 'usage_limit', retryable: false,
        message: `ChatGPT plan usage limit reached for this app (your plan's limit or an app limit). Review it in ${USAGE_SETTINGS_HINT}.${rid}` };
    case 'subscription_sharing_user_not_eligible':
      return { code: 'not_eligible', retryable: false, message: `ChatGPT plan usage isn't available for this account, workspace or policy${detail}${rid}` };
    case 'subscription_sharing_unsupported_capability':
      return { code: 'unsupported_capability', retryable: false,
        message: `ChatGPT plan usage doesn't support part of this request${e.param ? ` (${e.param})` : ''}${detail}${rid}` };
    case 'subscription_sharing_usage_unavailable':
      return { code: 'usage_unavailable', retryable: true, message: `ChatGPT couldn't check plan usage right now; try again shortly${rid}` };
    case 'subscription_sharing_user_unavailable':
      return { code: 'usage_unavailable', retryable: true, message: `ChatGPT account information is temporarily unavailable; try again shortly${rid}` };
    case 'subscription_sharing_route_not_supported':
      return { code: 'route_not_supported', retryable: false, message: `This endpoint isn't supported for ChatGPT plan usage${rid}` };
    case 'subscription_sharing_invalid_user':
      return { code: 'auth', retryable: false, message: `ChatGPT couldn't validate your sign-in; sign in again${rid}` };
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return { code: 'not_authorized', retryable: false, message: `ChatGPT didn't authorize this request (${e.code})${rid}` };
  }
  const s = e.status;
  if (s === 401) return { code: 'auth', retryable: false, message: `ChatGPT didn't accept the sign-in${detail}. Sign in with ChatGPT again.${rid}` };
  if (s === 403) return { code: 'forbidden', retryable: false, message: `ChatGPT refused the request${detail}${rid}` };
  if (s === 429) return { code: 'rate_limited', retryable: true, message: `ChatGPT rate-limited the request${detail}${rid}` };
  if (s === 503) return { code: 'unavailable', retryable: true, message: `ChatGPT plan usage is temporarily unavailable${detail}${rid}` };
  if (s !== undefined && s >= 500) return { code: 'server_error', retryable: true, message: `ChatGPT server error (${s})${detail}${rid}` };
  if (s === 400) return { code: 'bad_request', retryable: false, message: `ChatGPT rejected the request${e.code ? ` (${e.code})` : ''}${e.param ? ` [${e.param}]` : ''}${detail}${rid}` };
  return { code: e.code ?? 'provider_error', retryable: false, message: `ChatGPT error${e.code ? ` (${e.code})` : ''}${detail}${rid}` };
}

async function readErrorBody(res: Response): Promise<ApiErrorInfo> {
  const text = await res.text().catch(() => '');
  const info: ApiErrorInfo = { status: res.status, requestId: res.headers.get('x-request-id') ?? undefined };
  try {
    const j = JSON.parse(text) as { error?: unknown; detail?: unknown; message?: unknown };
    if (j.error && typeof j.error === 'object') {
      const er = j.error as { code?: unknown; param?: unknown; message?: unknown; type?: unknown };
      if (typeof er.code === 'string') info.code = er.code;
      if (typeof er.param === 'string') info.param = er.param;
      if (typeof er.message === 'string') info.message = er.message;
    } else if (typeof j.error === 'string') info.message = j.error;
    if (!info.message && typeof j.detail === 'string') info.message = j.detail; // admission errors: {"detail": "..."}
    if (!info.message && typeof j.message === 'string') info.message = j.message;
  } catch {
    if (text) info.message = text.slice(0, 300);
  }
  return info;
}

/** Collects x-ratelimit-* style headers if the route sends any. */
function limitsFromHeaders(h: Headers): LimitsReported | undefined {
  const raw: Record<string, string> = {};
  h.forEach((v, k) => { if (/ratelimit|rate-limit|usage-limit/i.test(k)) raw[k] = v; });
  if (Object.keys(raw).length === 0) return undefined;
  const windows: NonNullable<LimitsReported['windows']> = [];
  for (const kind of ['requests', 'tokens']) {
    const limit = Number(raw[`x-ratelimit-limit-${kind}`]);
    const remaining = Number(raw[`x-ratelimit-remaining-${kind}`]);
    const reset = raw[`x-ratelimit-reset-${kind}`];
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
      windows.push({ name: kind, utilization: 1 - remaining / limit, ...(reset ? { resetsAt: reset } : {}) });
    }
  }
  return { ...(windows.length ? { windows } : {}), raw };
}

type Item = Record<string, unknown>;

/** An image as a Responses API input_image item. */
const imageItem = (im: ImageData): Item => ({ type: 'input_image', image_url: `data:${im.mime};base64,${im.base64}` });

/** The /models row's `input_modalities` (Codex's ModelInfo.input_modalities): true/false when it is an array, else unreported. */
export function imageInputOf(modalities: unknown): boolean | undefined {
  return Array.isArray(modalities) ? modalities.includes('image') : undefined;
}

/** Turns a returned output item into an input item for the next stateless round. */
function replayItem(item: Item): Item | undefined {
  switch (item.type) {
    case 'reasoning': {
      // Keep id + encrypted_content + summary so the model can continue its reasoning.
      const { status: _s, ...rest } = item;
      return rest;
    }
    case 'function_call': {
      const out: Item = { type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments ?? '' };
      if (typeof item.namespace === 'string') out.namespace = item.namespace;
      return out;
    }
    case 'message': {
      const content = Array.isArray(item.content)
        ? (item.content as Item[]).filter((c) => c.type === 'output_text' || c.type === 'refusal')
          .map((c) => c.type === 'output_text' ? { type: 'output_text', text: c.text ?? '' } : { type: 'refusal', refusal: c.refusal ?? '' })
        : [];
      return { type: 'message', role: 'assistant', content };
    }
    default:
      return undefined; // other item kinds are not produced by our tool set
  }
}

class TurnAbort extends Error {}

/** A provider error that keeps the Responses `error.param`. */
class ApiError extends SiwcError {
  readonly param?: string;
  constructor(code: string, message: string, opts: { retryable?: boolean; status?: number; param?: string }) {
    super(code, message, opts);
    this.param = opts.param;
  }
}

interface RoundResult {
  outputItems: Item[];
  usage?: UsageMeasured;
}

export class ChatGptAdapter implements ProviderAdapter {
  readonly id = 'chatgpt' as const;
  private readonly auth: AccessTokenSource;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly persistence?: CapabilityPersistence;
  private readonly toolNamespace: string;
  private readonly toolNamespaceDescription: string;
  private readonly defaultMaxToolRounds: number;
  private readonly now: () => number;
  private capabilities: CapabilityCache;
  private catalog?: ModelCatalog;
  private readonly active = new Set<AbortController>();

  constructor(opts: ChatGptAdapterOptions) {
    this.auth = opts.auth;
    this.apiBase = (opts.apiBase ?? DEFAULT_RESOURCE).replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.persistence = opts.capabilities;
    this.toolNamespace = opts.toolNamespace ?? 'assembly_line';
    this.toolNamespaceDescription = opts.toolNamespaceDescription
      ?? 'Assembly Line tools: search and read project history, sources, artifacts and knowledge; propose edits.';
    this.defaultMaxToolRounds = opts.defaultMaxToolRounds ?? 8;
    this.now = opts.now ?? Date.now;
    this.capabilities = this.persistence?.load() ?? {};
  }

  private redact(s: string): string {
    return this.auth.redact ? this.auth.redact(s) : s;
  }

  // ---------------------------------------------------------------- status / models

  async status(): Promise<ProviderStatus> {
    const s = await this.auth.status();
    if (!s.signedIn) {
      return { provider: 'chatgpt', ready: false, detail: s.needsSignIn ? 'ChatGPT sign-in expired; sign in again' : 'Not signed in with ChatGPT' };
    }
    const account = [s.email, s.plan].filter(Boolean).join(' · ') || undefined;
    if (!s.scopesOk) {
      return { provider: 'chatgpt', ready: false, account, detail: 'ChatGPT plan usage was not granted (chatgpt.tokens.use.direct missing); sign in again and allow it' };
    }
    return { provider: 'chatgpt', ready: true, account };
  }

  async listModels(opts: { refresh?: boolean } = {}): Promise<ModelCatalog> {
    if (this.catalog && !opts.refresh) return { ...this.catalog, models: this.catalog.models.map((m) => this.decorate(m)) };
    const res = await this.authedFetch(`${this.apiBase}/models`, { method: 'GET', headers: { accept: 'application/json' } });
    if (!res.ok) {
      const m = mapApiError(await readErrorBody(res));
      throw new SiwcError(m.code, this.redact(m.message), { retryable: m.retryable, status: res.status });
    }
    const json = await res.json() as { models?: { slug?: unknown; display_name?: unknown; visibility?: unknown; input_modalities?: unknown }[] };
    if (!Array.isArray(json.models)) throw new SiwcError('bad_response', 'ChatGPT /models response had no models array');
    const models: ModelInfo[] = json.models
      .filter((m) => typeof m.slug === 'string' && m.visibility === 'list')
      .map((m) => {
        const info: ModelInfo = { id: m.slug as string, displayName: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug as string };
        const image = imageInputOf(m.input_modalities);
        if (image !== undefined) info.imageInput = image;
        return info;
      });
    this.catalog = { provider: 'chatgpt', models, fetchedAt: new Date(this.now()).toISOString(), source: 'provider' };
    return { ...this.catalog, models: models.map((m) => this.decorate(m)) };
  }

  /** Images go in the input and in tool results when the catalog reports image input for the model (else none). */
  async imageSupport(model: string): Promise<ImageSupport> {
    const m = (await this.listModels().catch(() => undefined))?.models.find((x) => x.id === model);
    return m?.imageInput === true ? { input: true, toolResults: true } : NO_IMAGES;
  }

  /** Adds effort info from the capability cache. Unknown → efforts undefined. */
  private decorate(m: ModelInfo): ModelInfo {
    const cap = this.capabilities[m.id];
    const out: ModelInfo = { ...m };
    if (!cap) {
      out.notes = ['Reasoning-effort support not yet verified for this model (run the effort probe).'];
      return out;
    }
    if (cap.reasoning === 'unsupported') { out.efforts = []; out.notes = ['Reasoning effort is not supported for this model on ChatGPT plan usage.']; return out; }
    if (cap.summary === 'unsupported') out.notes = ['Reasoning summaries are not available for this model.'];
    const supported = PROBE_EFFORTS.filter((e) => cap.efforts?.[e] === 'supported');
    const known = PROBE_EFFORTS.filter((e) => cap.efforts?.[e] !== undefined);
    if (known.length === 0) return out;
    out.efforts = supported;
    if (known.length < PROBE_EFFORTS.length) out.notes = [...(out.notes ?? []), 'Some reasoning-effort values have not been probed yet.'];
    return out;
  }

  getCapabilities(model: string): ModelCapabilities | undefined {
    return this.capabilities[model];
  }

  private record(model: string, effort: Effort | 'reasoning' | 'summary', state: CapabilityState) {
    const cap = this.capabilities[model] ?? {};
    if (effort === 'reasoning') cap.reasoning = state;
    else if (effort === 'summary') {
      cap.summary = state;
      if (state === 'supported') cap.reasoning = 'supported';
    } else {
      cap.efforts = { ...cap.efforts, [effort]: state };
      if (state === 'supported') cap.reasoning = 'supported';
    }
    cap.probedAt = new Date(this.now()).toISOString();
    this.capabilities = { ...this.capabilities, [model]: cap };
    try { this.persistence?.save(this.capabilities); } catch { /* cache only */ }
  }

  private effortState(model: string, effort: Effort): CapabilityState | undefined {
    const cap = this.capabilities[model];
    if (!cap) return undefined;
    if (cap.reasoning === 'unsupported') return 'unsupported';
    return cap.efforts?.[effort];
  }

  // ---------------------------------------------------------------- HTTP

  /** Fetch with the bearer token; on 401 refreshes once and retries. */
  private async authedFetch(url: string, init: RequestInit): Promise<Response> {
    let token: string;
    try { token = await this.auth.getAccessToken(); } catch (e) { throw this.authError(e); }
    const send = (t: string) => this.fetchImpl(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${t}` } });
    let res: Response;
    try { res = await send(token); } catch (e) { throw this.transportError(e, init.signal); }
    if (res.status !== 401) return res;
    await res.arrayBuffer().catch(() => undefined);
    try { token = await this.auth.refreshAfterReject(token); } catch (e) { throw this.authError(e); }
    try { res = await send(token); } catch (e) { throw this.transportError(e, init.signal); }
    return res;
  }

  private authError(e: unknown): SiwcError {
    if (e instanceof SiwcError) {
      const code = e.code === 'signed_out' ? 'auth' : e.code;
      return new SiwcError(code, this.redact(e.message), { retryable: e.retryable, status: e.status });
    }
    return new SiwcError('auth', this.redact(`ChatGPT sign-in failed: ${(e as Error)?.message ?? String(e)}`));
  }

  private transportError(e: unknown, signal: AbortSignal | null | undefined): Error {
    if (signal?.aborted) return new TurnAbort('aborted');
    return new SiwcError('network', this.redact(`Could not reach ChatGPT: ${(e as Error)?.message ?? String(e)}`), { retryable: true });
  }

  // ---------------------------------------------------------------- turns

  private buildTools(req: TurnRequest): Item[] | undefined {
    if (!req.tools?.length) return undefined;
    return [{
      type: 'namespace',
      name: this.toolNamespace,
      description: this.toolNamespaceDescription,
      tools: req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters })),
    }];
  }

  async *runTurn(req: TurnRequest): AsyncGenerator<TurnEvent> {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (req.signal?.aborted) { yield { type: 'cancelled', partialText: '' }; return; }
    req.signal?.addEventListener('abort', onAbort, { once: true });
    this.active.add(ctl);
    try {
      yield* this.turn(req, ctl);
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
      this.active.delete(ctl);
      ctl.abort();
    }
  }

  private async *turn(req: TurnRequest, ctl: AbortController): AsyncGenerator<TurnEvent> {
    let text = '';
    const totals: UsageMeasured = {};
    let haveUsage = false;
    const addUsage = (u?: UsageMeasured) => {
      if (!u) return;
      haveUsage = true;
      for (const k of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens'] as const) {
        if (u[k] !== undefined) totals[k] = (totals[k] ?? 0) + u[k]!;
      }
    };
    const usageEvent = (): TurnEvent[] => haveUsage ? [{ type: 'usage', usage: { ...totals } }] : [];

    // Effort: send the chosen effort. Unknown efforts are learned from the response (accepted → supported;
    // 400 unsupported_capability → unsupported + clear error). Never silently drop a chosen effort.
    let reasoning: Item | undefined;
    let effortUnverified = false;
    if (req.effort !== undefined) {
      const st = this.effortState(req.model, req.effort);
      if (st === 'unsupported') {
        yield { type: 'error', code: 'effort_unsupported', retryable: false,
          message: `Reasoning effort "${req.effort}" is not supported for ${req.model} on ChatGPT plan usage. Choose another effort.` };
        return;
      }
      effortUnverified = st === undefined;
      reasoning = { effort: req.effort };
    }
    // Reasoning summaries (shown live as the reply's activity): asked for unless this model explicitly rejected them
    // (or the whole `reasoning` parameter) before. Learned like effort: accepted → supported; an explicit rejection of
    // `reasoning.summary` → unsupported, a notice on the reply, and the round is sent again without it (once — the
    // capability is now recorded, so it is never asked for again).
    const capNow = this.capabilities[req.model];
    let summaryOn = capNow?.summary !== 'unsupported' && capNow?.reasoning !== 'unsupported';
    let summaryUnverified = summaryOn && capNow?.summary === undefined;

    const tools = this.buildTools(req);
    const maxRounds = req.maxToolRounds ?? this.defaultMaxToolRounds;
    // A user item with images: input_text then one input_image (a data URL) per image (Codex's ContentItem).
    const baseInput: Item[] = req.input.map((m) => ({ type: 'message', role: m.role,
      content: m.role === 'user' && m.images?.length ? [{ type: 'input_text', text: m.text }, ...m.images.map(imageItem)] : m.text }));
    const carried: Item[] = [];
    let modelAnnounced = false;
    let toolRounds = 0;

    for (;;) {
      const body: Item = {
        model: req.model,
        instructions: req.instructions,
        input: [...baseInput, ...carried],
        store: false,
        stream: true,
      };
      if (tools) body.tools = tools;
      const reasoningParam = summaryOn ? { ...(reasoning ?? {}), summary: 'auto' } : reasoning;
      if (reasoningParam) body.reasoning = reasoningParam;
      const textBefore = text;

      const events: TurnEvent[] = [];
      let round: RoundResult;
      try {
        const gen = this.round(req.model, body, ctl.signal, (ev) => events.push(ev), () => modelAnnounced, () => { modelAnnounced = true; });
        // Stream text live: drain buffered events as the round progresses.
        let r = await gen.next();
        while (!r.done) {
          for (const ev of events.splice(0)) { if (ev.type === 'text') text += ev.delta; yield ev; }
          r = await gen.next();
        }
        for (const ev of events.splice(0)) { if (ev.type === 'text') text += ev.delta; yield ev; }
        round = r.value;
      } catch (e) {
        for (const ev of events.splice(0)) { if (ev.type === 'text') text += ev.delta; yield ev; }
        if (e instanceof TurnAbort || ctl.signal.aborted) {
          yield* usageEvent();
          yield { type: 'cancelled', partialText: text };
          return;
        }
        const se = e instanceof SiwcError ? e : new SiwcError('provider_error', (e as Error)?.message ?? String(e));
        const param = e instanceof ApiError ? e.param ?? '' : '';
        // The summary request itself was rejected (explicit `param`), before any reply text: record it and resend.
        const summaryRejected = summaryOn && text === textBefore && e instanceof ApiError
          && (/^reasoning\.summary$/i.test(param) || (!reasoning && /^reasoning$/i.test(param)));
        if (summaryRejected) {
          this.record(req.model, /^reasoning$/i.test(param) ? 'reasoning' : 'summary', 'unsupported');
          summaryOn = false; summaryUnverified = false;
          yield { type: 'notice', level: 'info', code: 'reasoning_summary_unavailable', message: 'GPT reasoning summaries aren\'t available for this model.' };
          continue;
        }
        if (se.code === 'unsupported_capability' && reasoning && /^reasoning/i.test(param)) {
          this.record(req.model, req.effort!, 'unsupported');
          yield* usageEvent();
          yield { type: 'error', code: 'effort_unsupported', retryable: false, message: this.redact(se.message) };
          return;
        }
        yield* usageEvent();
        yield { type: 'error', code: se.code, message: this.redact(se.message), retryable: se.retryable };
        return;
      }
      addUsage(round.usage);
      if (effortUnverified && reasoning) { this.record(req.model, req.effort!, 'supported'); effortUnverified = false; }
      if (summaryUnverified && summaryOn) { this.record(req.model, 'summary', 'supported'); summaryUnverified = false; }

      const calls = round.outputItems.filter((it) => it.type === 'function_call');
      if (calls.length === 0) {
        yield* usageEvent();
        yield { type: 'done', text };
        return;
      }
      if (!req.executeTool || !req.tools?.length) {
        yield* usageEvent();
        yield { type: 'error', code: 'tool_unavailable', retryable: false, message: 'The model requested a tool call but no tool executor is configured for this turn.' };
        return;
      }
      if (toolRounds >= maxRounds) {
        yield* usageEvent();
        yield { type: 'error', code: 'tool_rounds_exceeded', retryable: false,
          message: `The model kept calling tools after ${maxRounds} round(s); the per-turn tool limit stopped this turn.` };
        return;
      }
      toolRounds++;

      for (const it of round.outputItems) { const r = replayItem(it); if (r) carried.push(r); }
      const known = new Set(req.tools.map((t) => t.name));
      for (const c of calls) {
        if (ctl.signal.aborted) { yield* usageEvent(); yield { type: 'cancelled', partialText: text }; return; }
        const callId = String(c.call_id ?? '');
        const name = String(c.name ?? '');
        let args: unknown = {};
        let parseError: string | undefined;
        try { args = c.arguments ? JSON.parse(String(c.arguments)) : {}; } catch { parseError = 'Arguments were not valid JSON.'; }
        const call: ToolCall = { id: callId, name, arguments: args };
        yield { type: 'tool_call', call };
        let result: ToolResult;
        if (!known.has(name) || (typeof c.namespace === 'string' && c.namespace !== this.toolNamespace)) {
          result = { callId, output: `Unknown tool "${name}".`, isError: true };
        } else if (parseError) {
          result = { callId, output: parseError, isError: true };
        } else {
          try { result = await req.executeTool(call); } catch (e) {
            result = { callId, output: `Tool failed: ${(e as Error)?.message ?? String(e)}`, isError: true };
          }
          result = { ...result, callId };
        }
        yield { type: 'tool_result', result };
        const outText = result.isError ? `ERROR: ${result.output}` : result.output;
        // An image result: the Responses API's function_call_output takes an array of input_text / input_image items
        // (Codex's FunctionCallOutputBody: string | FunctionCallOutputContentItem[]).
        carried.push({ type: 'function_call_output', call_id: callId, output: result.images?.length
          ? [{ type: 'input_text', text: outText }, ...result.images.map(imageItem)] : outText });
      }
      if (ctl.signal.aborted) { yield* usageEvent(); yield { type: 'cancelled', partialText: text }; return; }
    }
  }

  /**
   * One HTTP request/stream. Emits text/model/limits events through `emit`; returns
   * output items + usage on response.completed; throws SiwcError / TurnAbort otherwise.
   * Implemented as a generator so the caller can flush events while streaming.
   */
  private async *round(
    requested: string, body: Item, signal: AbortSignal, emit: (ev: TurnEvent) => void,
    announced: () => boolean, markAnnounced: () => void,
  ): AsyncGenerator<void, RoundResult> {
    const res = await this.authedFetch(`${this.apiBase}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    const limits = limitsFromHeaders(res.headers);
    if (!res.ok) {
      const info = await readErrorBody(res);
      if (info.code === 'subscription_sharing_usage_limit_exceeded') emit({ type: 'limits', limits: { status: 'rejected', ...(limits?.raw ? { raw: limits.raw } : {}) } });
      else if (limits) emit({ type: 'limits', limits });
      const m = mapApiError(info);
      throw new ApiError(m.code, m.message, { retryable: m.retryable, status: res.status, param: info.param });
    }
    if (limits) emit({ type: 'limits', limits });
    if (!res.body) throw new SiwcError('bad_response', 'ChatGPT returned an empty stream');
    const requestId = res.headers.get('x-request-id') ?? undefined;

    const items: Item[] = [];
    const summaryParts = new Set<string>();
    const summaryStreamed = new Set<string>();
    const summaryKey = (ev: Item) => `${String(ev.item_id ?? '')}:${String(ev.summary_index ?? 0)}`;
    const checkModel = (resp: Item | undefined) => {
      const reported = typeof resp?.model === 'string' ? resp.model : undefined;
      if (!reported) return;
      if (!sameModel(requested, reported)) {
        const err = new ModelMismatchError(requested, reported);
        throw new SiwcError('model_mismatch', err.message);
      }
      if (!announced()) { markAnnounced(); emit({ type: 'model', reported }); }
    };

    try {
      for await (const ev of sseEvents(res.body)) {
        const type = ev.type as string | undefined;
        const resp = ev.response as Item | undefined;
        switch (type) {
          case 'response.created':
          case 'response.in_progress':
            checkModel(resp);
            break;
          case 'response.output_text.delta':
            if (typeof ev.delta === 'string' && ev.delta) emit({ type: 'text', delta: ev.delta });
            break;
          // Reasoning summaries: one or more parts per reasoning item; parts after the first start a new paragraph.
          case 'response.reasoning_summary_part.added':
            if (summaryParts.size > 0) emit({ type: 'reasoning', delta: '\n\n' });
            summaryParts.add(summaryKey(ev));
            break;
          case 'response.reasoning_summary_text.delta':
            summaryParts.add(summaryKey(ev));
            if (typeof ev.delta === 'string' && ev.delta) { summaryStreamed.add(summaryKey(ev)); emit({ type: 'reasoning', delta: ev.delta }); }
            break;
          case 'response.reasoning_summary_text.done':
            // Only when no deltas arrived for this part (the full text is otherwise already shown).
            if (!summaryStreamed.has(summaryKey(ev)) && typeof ev.text === 'string' && ev.text) emit({ type: 'reasoning', delta: ev.text });
            break;
          case 'response.output_item.done':
            if (ev.item && typeof ev.item === 'object') items.push(ev.item as Item);
            break;
          case 'response.completed': {
            checkModel(resp);
            const out = Array.isArray(resp?.output) ? resp!.output as Item[] : items;
            const u = resp?.usage as Record<string, unknown> | undefined;
            let usage: UsageMeasured | undefined;
            if (u) {
              const num = (v: unknown) => typeof v === 'number' ? v : undefined;
              usage = {
                inputTokens: num(u.input_tokens),
                outputTokens: num(u.output_tokens),
                cachedInputTokens: num((u.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens),
                reasoningTokens: num((u.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens),
              };
              for (const k of Object.keys(usage) as (keyof UsageMeasured)[]) if (usage[k] === undefined) delete usage[k];
            }
            return { outputItems: out.length ? out : items, usage };
          }
          case 'response.failed': {
            const er = (resp?.error ?? {}) as Record<string, unknown>;
            const info: ApiErrorInfo = {
              code: typeof er.code === 'string' ? er.code : undefined,
              param: typeof er.param === 'string' ? er.param : undefined,
              message: typeof er.message === 'string' ? er.message : undefined,
              requestId,
            };
            if (info.code === 'subscription_sharing_usage_limit_exceeded') emit({ type: 'limits', limits: { status: 'rejected' } });
            const m = mapApiError(info);
            throw new ApiError(m.code === 'provider_error' ? 'response_failed' : m.code, m.message, { retryable: m.retryable, param: info.param });
          }
          case 'response.incomplete': {
            const reason = (resp?.incomplete_details as Record<string, unknown> | undefined)?.reason;
            throw new SiwcError('incomplete', `ChatGPT stopped the reply early${typeof reason === 'string' ? ` (${reason})` : ''}`);
          }
          case 'error': {
            const er = (ev.error && typeof ev.error === 'object' ? ev.error : ev) as Record<string, unknown>;
            const m = mapApiError({
              code: typeof er.code === 'string' ? er.code : undefined,
              param: typeof er.param === 'string' ? er.param : undefined,
              message: typeof er.message === 'string' ? er.message : undefined,
              requestId,
            });
            throw new SiwcError(m.code, m.message, { retryable: m.retryable });
          }
          default:
            break;
        }
        yield;
      }
    } catch (e) {
      if (signal.aborted) throw new TurnAbort('aborted');
      if (e instanceof SiwcError) throw e;
      throw new SiwcError('stream_interrupted', `The ChatGPT stream broke: ${(e as Error)?.message ?? String(e)}`, { retryable: true });
    }
    if (signal.aborted) throw new TurnAbort('aborted');
    throw new SiwcError('stream_interrupted', 'The ChatGPT stream ended before response.completed', { retryable: true });
  }

  // ---------------------------------------------------------------- effort probe

  /**
   * Live probe (never run automatically): sends one minimal request per effort value and
   * records supported / unsupported in the capability cache. Each request consumes a
   * little plan usage. Stops early if the `reasoning` parameter is rejected as a whole.
   */
  async probeEffort(model: string, efforts: Effort[] = PROBE_EFFORTS, signal?: AbortSignal): Promise<ModelCapabilities> {
    for (const effort of efforts) {
      if (signal?.aborted) break;
      const outcome = await this.probeOne(model, effort, signal);
      if (outcome === 'reasoning_unsupported') { this.record(model, 'reasoning', 'unsupported'); break; }
      if (outcome === 'supported' || outcome === 'unsupported') this.record(model, effort, outcome);
    }
    return this.capabilities[model] ?? {};
  }

  private async probeOne(model: string, effort: Effort, signal?: AbortSignal): Promise<CapabilityState | 'reasoning_unsupported' | 'unknown'> {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await this.authedFetch(`${this.apiBase}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          model, instructions: 'Reply with the single word: ok',
          input: [{ type: 'message', role: 'user', content: 'ok' }],
          reasoning: { effort }, store: false, stream: true,
        }),
        signal: ctl.signal,
      });
      if (!res.ok) {
        const info = await readErrorBody(res);
        const param = info.param ?? '';
        const mentionsEffort = /reasoning/i.test(param) || /reasoning|effort/i.test(info.message ?? '');
        if (info.code === 'subscription_sharing_unsupported_capability' && mentionsEffort) {
          return /^reasoning$/.test(param) ? 'reasoning_unsupported' : 'unsupported';
        }
        if (res.status === 400 && /reasoning\.effort/i.test(param)) return 'unsupported'; // standard unsupported_value
        const m = mapApiError(info);
        throw new SiwcError(m.code, this.redact(m.message), { retryable: m.retryable, status: res.status });
      }
      // Accepted: confirm the stream starts cleanly, then stop to save usage.
      if (res.body) {
        for await (const ev of sseEvents(res.body)) {
          if (ev.type === 'response.failed' || ev.type === 'error') {
            const er = ((ev.response as Item | undefined)?.error ?? ev.error ?? ev) as Record<string, unknown>;
            if (er.code === 'subscription_sharing_unsupported_capability' && /reasoning/i.test(String(er.param ?? ''))) return 'unsupported';
            return 'unknown';
          }
          if (ev.type === 'response.output_text.delta' || ev.type === 'response.completed') break;
        }
      }
      return 'supported';
    } finally {
      signal?.removeEventListener('abort', onAbort);
      ctl.abort();
    }
  }

  async closeSession(_sessionKey: string): Promise<void> { /* stateless: nothing to drop */ }

  async shutdown(): Promise<void> {
    for (const c of this.active) c.abort();
    this.active.clear();
  }
}
