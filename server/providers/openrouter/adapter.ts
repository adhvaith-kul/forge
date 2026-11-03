// OpenRouter adapter (optional; reports not-ready until the owner adds an API key).
//
// Protocol (OpenRouter's OpenAI-compatible API, https://openrouter.ai/docs/api-reference):
// - Before every turn: GET {base}/key. If the key's limit_remaining is not null and <= 0 the turn is
//   refused with 'usage_limit' and nothing is sent. The key limit is the owner's spending cap.
// - POST {base}/chat/completions, stream:true, usage:{include:true} (measured usage + provider-reported
//   cost arrive in the last chunk). messages = system (instructions) + input items; tools are OpenAI
//   function tools; stateless tool loop resends the assistant tool_calls + tool messages.
// - No model substitution, ever: the request never carries a `models` fallback array, never sets
//   `route`, and the streamed `model` must equal the requested id (or the catalog's canonical_slug
//   for that id, which is OpenRouter's own exact echo of the same model) or the turn fails with
//   'model_mismatch'.
// - Provider routing: we do NOT send a `provider` object. OpenRouter's default routing only chooses
//   among upstream hosts serving the SAME model id (the model never changes), so allowing its
//   same-model host fallbacks keeps turns reliable without substituting anything. Spending stays
//   bounded by the key limit / credit balance, which OpenRouter enforces server-side (402).
// - 402 is a hard stop ('usage_limit'); the app never tops up credits or changes key limits.
// - Reasoning effort is sent only when the model's supported_parameters includes 'reasoning' and the
//   value is one OpenRouter accepts; anything else fails with 'effort_unsupported' (never dropped).
import type {
  Effort, ImageSupport, LimitsReported, ModelCatalog, ModelInfo, ProviderAdapter, ProviderStatus, ToolCall,
  ToolResult, TurnEvent, TurnRequest, UsageMeasured,
} from '../types.ts';
import { ModelMismatchError } from '../types.ts';
import { sseEvents } from '../sse.ts';
import {
  OPENROUTER_CREDITS_URL, OPENROUTER_KEYS_URL, OpenRouterError, keyLimitExhausted, readOpenRouterError,
} from './account.ts';
import type { KeyStatus, OpenRouterAccount } from './account.ts';

/** `reasoning.effort` values OpenRouter accepts (its reasoning-tokens docs). 'max' is not one of them. */
export const OPENROUTER_EFFORTS: Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

export const NO_KEY_DETAIL = 'No OpenRouter API key yet.';

/** Request fields that could make OpenRouter serve a different model. Never sent. Exported for tests. */
export const FORBIDDEN_FIELDS = ['models', 'route'];

export interface OpenRouterAdapterOptions {
  account: OpenRouterAccount;
  /** Defaults to the account's base URL (https://openrouter.ai/api/v1). */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Model catalog cache lifetime (default 10 minutes). */
  modelsTtlMs?: number;
  /** Used when TurnRequest.maxToolRounds is undefined. */
  defaultMaxToolRounds?: number;
  now?: () => number;
}

/** What we keep from GET /models per model id. */
interface RawModel {
  id: string;
  canonicalSlug?: string;
  /** undefined = OpenRouter did not report supported_parameters. */
  supportedParameters?: string[];
}

type Msg = Record<string, unknown>;

class TurnAbort extends Error {}

/**
 * Converts OpenRouter's per-token USD price string to USD per 1M tokens by shifting the decimal
 * point (exact; no floating-point rounding). undefined when the value isn't a plain number.
 */
export function perMillion(price: unknown): string | undefined {
  const s = typeof price === 'number' ? String(price) : price;
  if (typeof s !== 'string') return undefined;
  const m = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s.trim());
  if (!m || (!m[2] && !m[3])) return undefined;
  const sign = m[1];
  const ip = m[2] ?? '';
  const fp = m[3] ?? '';
  const digits = ip + fp;
  const point = ip.length + Number(m[4] ?? '0') + 6;
  let intPart: string;
  let fracPart: string;
  if (point <= 0) { intPart = '0'; fracPart = '0'.repeat(-point) + digits; }
  else if (point >= digits.length) { intPart = digits + '0'.repeat(point - digits.length); fracPart = ''; }
  else { intPart = digits.slice(0, point); fracPart = digits.slice(point); }
  intPart = intPart.replace(/^0+(?=\d)/, '') || '0';
  fracPart = fracPart.replace(/0+$/, '');
  const out = fracPart ? `${intPart}.${fracPart}` : intPart;
  return sign && out !== '0' ? `-${out}` : out;
}

function priceNote(kind: 'input' | 'output', raw: unknown): string {
  const v = perMillion(raw);
  if (v === undefined) return `${kind} price not reported`;
  // OpenRouter reports negative prices (e.g. "-1") for router models whose price depends on the model chosen.
  if (v.startsWith('-')) return `${kind} price not fixed (OpenRouter reports ${String(raw)})`;
  return `$${v} / 1M ${kind} tokens`;
}

/** The /key response as a LimitsReported event (USD amounts exactly as returned). */
export function limitsFromKey(k: KeyStatus): LimitsReported {
  const windows: NonNullable<LimitsReported['windows']> = [];
  if (k.limit !== null && k.limit > 0 && k.limitRemaining !== null) {
    windows.push({ name: k.limitReset ? `key_limit_${k.limitReset}` : 'key_limit', utilization: (k.limit - k.limitRemaining) / k.limit });
  }
  return {
    status: keyLimitExhausted(k) ? 'rejected' : 'allowed',
    ...(windows.length ? { windows } : {}),
    raw: {
      limit: k.limit, limit_remaining: k.limitRemaining, limit_reset: k.limitReset, usage: k.usage,
      usage_daily: k.usageDaily, usage_weekly: k.usageWeekly, usage_monthly: k.usageMonthly, is_free_tier: k.isFreeTier,
    },
  };
}

const usd = (n: number) => `$${String(n)}`;

function keyLimitMessage(k: KeyStatus): string {
  const reset = k.limitReset ? ` It resets ${k.limitReset}.` : '';
  return `This OpenRouter API key's spending limit is used up (limit ${k.limit === null ? 'none' : usd(k.limit)}, `
    + `remaining ${k.limitRemaining === null ? 'n/a' : usd(k.limitRemaining)}).${reset} Raise or reset it in the OpenRouter dashboard `
    + `(${OPENROUTER_KEYS_URL}). Assembly Line never tops up credits or changes limits.`;
}

const LIMIT_SOURCES: Record<string, string> = {
  openrouter_credits: 'your OpenRouter credit balance is exhausted',
  openrouter_key_limit: "this API key's spending limit was reached",
};

/** Finds limit_source wherever OpenRouter put it in a 402 body. */
function limitSource(info: { metadata?: Record<string, unknown>; raw?: Record<string, unknown> }): string | undefined {
  const er = info.raw?.error && typeof info.raw.error === 'object' ? info.raw.error as Record<string, unknown> : undefined;
  for (const v of [info.metadata?.limit_source, er?.limit_source, info.raw?.limit_source]) if (typeof v === 'string' && v) return v;
  return undefined;
}

/** Maps an OpenRouter HTTP status (or a numeric in-stream error code) to a TurnEvent error. */
export function mapOpenRouterError(status: number | undefined, message: string | undefined, source?: string): { code: string; message: string; retryable: boolean } {
  const detail = message ? `: ${message.slice(0, 300)}` : '';
  switch (status) {
    case 401:
      return { code: 'auth', retryable: false, message: `OpenRouter rejected the API key${detail}. Replace it in Providers.` };
    case 402: {
      const why = source ? (LIMIT_SOURCES[source] ? `${LIMIT_SOURCES[source]} (limit_source: ${source})` : `limit_source: ${source}`) : 'limit source not reported';
      const where = source === 'openrouter_key_limit' ? OPENROUTER_KEYS_URL : OPENROUTER_CREDITS_URL;
      return { code: 'usage_limit', retryable: false,
        message: `OpenRouter refused the request: ${why}${detail}. Review it in the OpenRouter dashboard (${where}). Assembly Line never tops up credits or changes limits.` };
    }
    case 403:
      return { code: 'forbidden', retryable: false, message: `OpenRouter refused the request${detail}` };
    case 404:
      return { code: 'model_unavailable', retryable: false, message: `OpenRouter has no endpoint for this request${detail}` };
    case 408:
      return { code: 'timeout', retryable: true, message: `OpenRouter timed out${detail}` };
    case 429:
      return { code: 'rate_limited', retryable: true, message: `OpenRouter rate-limited the request${detail}` };
    case 400:
      return { code: 'bad_request', retryable: false, message: `OpenRouter rejected the request${detail}` };
  }
  if (status !== undefined && status >= 500) return { code: 'server_error', retryable: true, message: `OpenRouter server error (${status})${detail}` };
  return { code: 'provider_error', retryable: false, message: `OpenRouter error${status ? ` (${status})` : ''}${detail}` };
}

interface PendingCall { id: string; name: string; arguments: string }

interface RoundResult {
  text: string;
  calls: PendingCall[];
  reasoningDetails: Msg[];
  finishReason: string;
  usage?: UsageMeasured;
}

function mapUsage(u: Record<string, unknown>): UsageMeasured {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const usage: UsageMeasured = {
    inputTokens: n(u.prompt_tokens),
    outputTokens: n(u.completion_tokens),
    cachedInputTokens: n((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens),
    reasoningTokens: n((u.completion_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens),
    costUsd: n(u.cost),
  };
  for (const k of Object.keys(usage) as (keyof UsageMeasured)[]) if (usage[k] === undefined) delete usage[k];
  return usage;
}

/** Merges streamed reasoning_details fragments (by index) so they can be replayed in the tool loop. */
/** The reasoning text a stream delta carries, exactly as reported (no interpretation). */
export function readableReasoning(delta: Record<string, unknown>): string {
  if (typeof delta.reasoning === 'string' && delta.reasoning) return delta.reasoning;
  if (!Array.isArray(delta.reasoning_details)) return '';
  let s = '';
  for (const p of delta.reasoning_details as Msg[]) {
    if (p?.type === 'reasoning.text' && typeof p.text === 'string') s += p.text;
    else if (p?.type === 'reasoning.summary' && typeof p.summary === 'string') s += p.summary;
  }
  return s;
}

function mergeReasoningDetails(into: Msg[], parts: unknown) {
  if (!Array.isArray(parts)) return;
  for (const [pos, p] of parts.entries()) {
    if (!p || typeof p !== 'object') continue;
    const part = p as Msg;
    const idx = typeof part.index === 'number' ? part.index : into.length + pos;
    const existing = into.find((d) => d.index === idx);
    if (!existing) { into.push({ ...part, index: idx }); continue; }
    for (const [k, v] of Object.entries(part)) {
      if (k === 'index' || v === undefined || v === null) continue;
      if (typeof v === 'string' && typeof existing[k] === 'string' && ['text', 'summary', 'data', 'signature'].includes(k)) existing[k] = (existing[k] as string) + v;
      else existing[k] = v;
    }
  }
}

export class OpenRouterAdapter implements ProviderAdapter {
  readonly id = 'openrouter' as const;
  private readonly account: OpenRouterAccount;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly modelsTtlMs: number;
  private readonly defaultMaxToolRounds: number;
  private readonly now: () => number;
  private catalog?: { at: number; catalog: ModelCatalog; raw: Map<string, RawModel> };
  private readonly active = new Set<AbortController>();

  constructor(opts: OpenRouterAdapterOptions) {
    this.account = opts.account;
    this.baseUrl = (opts.baseUrl ?? opts.account.baseUrl).replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.modelsTtlMs = opts.modelsTtlMs ?? 10 * 60_000;
    this.defaultMaxToolRounds = opts.defaultMaxToolRounds ?? 8;
    this.now = opts.now ?? Date.now;
  }

  private redact(s: string, key?: string): string { return this.account.redactSync(s, [key]); }

  // ---------------------------------------------------------------- status / models

  async status(): Promise<ProviderStatus> {
    if (!(await this.account.hasKey())) return { provider: 'openrouter', ready: false, detail: NO_KEY_DETAIL };
    let k: KeyStatus | null;
    try { k = await this.account.keyStatus(); } catch (e) {
      return { provider: 'openrouter', ready: false, detail: this.redact((e as Error).message) };
    }
    if (!k) return { provider: 'openrouter', ready: false, detail: NO_KEY_DETAIL };
    const parts = [k.label ? `Key "${k.label}"` : 'OpenRouter key'];
    parts.push(k.limit === null ? 'no key limit'
      : `limit ${usd(k.limit)}${k.limitRemaining !== null ? `, ${usd(k.limitRemaining)} remaining` : ''}${k.limitReset ? ` (resets ${k.limitReset})` : ''}`);
    if (k.isFreeTier) parts.push('free tier');
    const account = parts.join(' · ');
    if (keyLimitExhausted(k)) return { provider: 'openrouter', ready: false, account, detail: keyLimitMessage(k) };
    return { provider: 'openrouter', ready: true, account };
  }

  async listModels(opts: { refresh?: boolean } = {}): Promise<ModelCatalog> {
    if (this.catalog && !opts.refresh && this.now() - this.catalog.at < this.modelsTtlMs) return this.catalog.catalog;
    // The model list is public; the key is not sent.
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/models`, { method: 'GET', headers: { accept: 'application/json' } });
    } catch (e) {
      throw new OpenRouterError('network', this.redact(`Could not reach OpenRouter: ${(e as Error)?.message ?? String(e)}`), { retryable: true });
    }
    if (!res.ok) {
      const info = await readOpenRouterError(res);
      const m = mapOpenRouterError(res.status, info.message);
      throw new OpenRouterError(m.code, this.redact(m.message), { retryable: m.retryable, upstreamStatus: res.status });
    }
    const json = await res.json().catch(() => undefined) as { data?: unknown } | undefined;
    if (!Array.isArray(json?.data)) throw new OpenRouterError('bad_response', 'OpenRouter /models response had no data array');
    const raw = new Map<string, RawModel>();
    const models: ModelInfo[] = [];
    for (const item of json.data as Record<string, unknown>[]) {
      if (!item || typeof item.id !== 'string') continue;
      const sp = Array.isArray(item.supported_parameters) ? (item.supported_parameters as unknown[]).filter((x): x is string => typeof x === 'string') : undefined;
      raw.set(item.id, { id: item.id, canonicalSlug: typeof item.canonical_slug === 'string' ? item.canonical_slug : undefined, supportedParameters: sp });
      const pricing = (item.pricing ?? {}) as Record<string, unknown>;
      const notes = [`${priceNote('input', pricing.prompt)} · ${priceNote('output', pricing.completion)} (OpenRouter list price)`];
      if (typeof item.context_length === 'number') notes.push(`Context: ${item.context_length} tokens`);
      notes.push(sp === undefined ? 'Tool support not reported' : sp.includes('tools') ? 'Tools: supported' : 'Tools: not supported');
      notes.push('Billed to your OpenRouter credits');
      const info: ModelInfo = { id: item.id, displayName: typeof item.name === 'string' && item.name ? item.name : item.id, notes };
      // architecture.input_modalities, as OpenRouter lists it; absent = not reported.
      const modalities = (item.architecture as Record<string, unknown> | undefined)?.input_modalities;
      if (Array.isArray(modalities)) info.imageInput = modalities.includes('image');
      if (sp !== undefined) info.efforts = sp.includes('reasoning') ? [...OPENROUTER_EFFORTS] : [];
      models.push(info);
    }
    const catalog: ModelCatalog = { provider: 'openrouter', models, fetchedAt: new Date(this.now()).toISOString(), source: 'provider' };
    this.catalog = { at: this.now(), catalog, raw };
    return catalog;
  }

  /**
   * Images in the input when the catalog lists image input for the model. Never in tool results: chat-completions tool
   * messages carry text only.
   */
  async imageSupport(model: string): Promise<ImageSupport> {
    const m = (await this.listModels().catch(() => undefined))?.models.find((x) => x.id === model);
    return { input: m?.imageInput === true, toolResults: false };
  }

  private async rawModel(id: string): Promise<RawModel | undefined> {
    await this.listModels();
    return this.catalog?.raw.get(id);
  }

  // ---------------------------------------------------------------- turns

  async *runTurn(req: TurnRequest): AsyncGenerator<TurnEvent> {
    if (req.signal?.aborted) { yield { type: 'cancelled', partialText: '' }; return; }
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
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
    const state = { text: '' };
    const fail = (code: string, message: string, retryable = false): TurnEvent => ({ type: 'error', code, message: this.redact(message), retryable });
    const fromError = (e: unknown): TurnEvent => {
      if (e instanceof OpenRouterError) return fail(e.code, e.message, e.retryable);
      return fail('provider_error', (e as Error)?.message ?? String(e));
    };

    const key = await this.account.apiKey();
    if (!key) { yield fail('auth', NO_KEY_DETAIL); return; }

    // 1. The owner's spending cap: check the key's remaining limit before sending anything.
    let keyStatus: KeyStatus | null;
    try { keyStatus = await this.account.keyStatus(ctl.signal); } catch (e) {
      if (ctl.signal.aborted) { yield { type: 'cancelled', partialText: '' }; return; }
      yield fromError(e); return;
    }
    if (!keyStatus) { yield fail('auth', NO_KEY_DETAIL); return; }
    yield { type: 'limits', limits: limitsFromKey(keyStatus) };
    if (keyLimitExhausted(keyStatus)) { yield fail('usage_limit', keyLimitMessage(keyStatus)); return; }

    // 2. Model metadata from OpenRouter's catalog (exact id only).
    let model: RawModel | undefined;
    try { model = await this.rawModel(req.model); } catch (e) {
      const er = fromError(e) as Extract<TurnEvent, { type: 'error' }>;
      yield fail('models_unavailable', `Couldn't load OpenRouter's model list to check ${req.model}: ${er.message}`, true);
      return;
    }
    if (!model) { yield fail('model_unavailable', `OpenRouter's model list has no model "${req.model}". Choose a listed model.`); return; }
    if (ctl.signal.aborted) { yield { type: 'cancelled', partialText: '' }; return; }

    // 3. Effort: only values the model supports; never silently dropped.
    let reasoning: Msg | undefined;
    if (req.effort !== undefined) {
      const ok = model.supportedParameters?.includes('reasoning') === true && OPENROUTER_EFFORTS.includes(req.effort);
      if (!ok) {
        const why = model.supportedParameters?.includes('reasoning')
          ? `OpenRouter accepts ${OPENROUTER_EFFORTS.join(', ')}`
          : `${req.model} does not list 'reasoning' in its supported parameters`;
        yield fail('effort_unsupported', `Reasoning effort "${req.effort}" is not supported for ${req.model} on OpenRouter (${why}). Choose another effort or none.`);
        return;
      }
      reasoning = { effort: req.effort };
    }

    // 4. Tools: sent only to models that report tool support (OpenRouter has no endpoint otherwise).
    let tools: Msg[] | undefined;
    if (req.tools?.length) {
      if (model.supportedParameters?.includes('tools') === false) {
        yield { type: 'notice', level: 'warn', code: 'tools_unsupported',
          message: `${req.model} doesn't support tool calls on OpenRouter; this turn runs without Assembly Line tools.` };
      } else {
        tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      }
    }

    const messages: Msg[] = [
      { role: 'system', content: req.instructions },
      // A user item with images: OpenAI-style content parts, the text then one image_url (a data URL) per image.
      ...req.input.map((m) => ({ role: m.role, content: m.role === 'user' && m.images?.length
        ? [{ type: 'text', text: m.text }, ...m.images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.base64}` } }))]
        : m.text })),
    ];
    const accepted = new Set([req.model, ...(model.canonicalSlug ? [model.canonicalSlug] : [])]);
    const maxRounds = req.maxToolRounds ?? this.defaultMaxToolRounds;
    const totals: UsageMeasured = {};
    let haveUsage = false;
    const addUsage = (u?: UsageMeasured) => {
      if (!u) return;
      haveUsage = true;
      for (const k of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens', 'costUsd'] as const) {
        if (u[k] !== undefined) totals[k] = (totals[k] ?? 0) + u[k]!;
      }
    };
    const usageEvent = (): TurnEvent[] => (haveUsage ? [{ type: 'usage', usage: { ...totals } }] : []);
    const announced = { done: false };
    let toolRounds = 0;

    for (;;) {
      const body: Msg = { model: req.model, messages, stream: true, usage: { include: true } };
      if (tools) body.tools = tools;
      if (reasoning) body.reasoning = reasoning;

      let round: RoundResult;
      try {
        round = yield* this.round(req.model, accepted, key, body, ctl.signal, state, announced, addUsage);
      } catch (e) {
        if (e instanceof TurnAbort || ctl.signal.aborted) {
          yield* usageEvent();
          yield { type: 'cancelled', partialText: state.text };
          return;
        }
        yield* usageEvent();
        yield fromError(e);
        return;
      }

      if (round.finishReason === 'length' || round.finishReason === 'content_filter') {
        yield { type: 'notice', level: 'warn', code: 'incomplete',
          message: `OpenRouter stopped the reply early (${round.finishReason === 'length' ? 'output length limit' : 'content filter'}).` };
      }
      if (round.calls.length === 0) {
        yield* usageEvent();
        yield { type: 'done', text: state.text };
        return;
      }
      if (!req.executeTool || !tools) {
        yield* usageEvent();
        yield fail('tool_unavailable', 'The model requested a tool call but no tool executor is configured for this turn.');
        return;
      }
      if (toolRounds >= maxRounds) {
        yield* usageEvent();
        yield fail('tool_rounds_exceeded', `The model kept calling tools after ${maxRounds} round(s); the per-turn tool limit stopped this turn.`);
        return;
      }
      toolRounds++;

      const assistant: Msg = {
        role: 'assistant',
        content: round.text || null,
        tool_calls: round.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
      };
      if (round.reasoningDetails.length) assistant.reasoning_details = round.reasoningDetails;
      messages.push(assistant);
      const known = new Set(req.tools!.map((t) => t.name));
      for (const c of round.calls) {
        if (ctl.signal.aborted) { yield* usageEvent(); yield { type: 'cancelled', partialText: state.text }; return; }
        let args: unknown = {};
        let parseError: string | undefined;
        try { args = c.arguments ? JSON.parse(c.arguments) : {}; } catch { parseError = 'Arguments were not valid JSON.'; }
        const call: ToolCall = { id: c.id, name: c.name, arguments: args };
        yield { type: 'tool_call', call };
        let result: ToolResult;
        if (!known.has(c.name)) result = { callId: c.id, output: `Unknown tool "${c.name}".`, isError: true };
        else if (parseError) result = { callId: c.id, output: parseError, isError: true };
        else {
          try { result = await req.executeTool(call); } catch (e) {
            result = { callId: c.id, output: `Tool failed: ${(e as Error)?.message ?? String(e)}`, isError: true };
          }
          result = { ...result, callId: c.id };
        }
        yield { type: 'tool_result', result };
        messages.push({ role: 'tool', tool_call_id: c.id, content: result.isError ? `ERROR: ${result.output}` : result.output });
      }
      if (ctl.signal.aborted) { yield* usageEvent(); yield { type: 'cancelled', partialText: state.text }; return; }
    }
  }

  /** One streamed chat completion. Yields model/text events; returns the round; throws OpenRouterError / TurnAbort. */
  private async *round(
    requested: string, accepted: Set<string>, key: string, body: Msg, signal: AbortSignal,
    state: { text: string }, announced: { done: boolean }, addUsage: (u?: UsageMeasured) => void,
  ): AsyncGenerator<TurnEvent, RoundResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${key}`, 'x-title': 'Assembly Line' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal.aborted) throw new TurnAbort('aborted');
      throw new OpenRouterError('network', `Could not reach OpenRouter: ${(e as Error)?.message ?? String(e)}`, { retryable: true });
    }
    if (!res.ok) {
      const info = await readOpenRouterError(res);
      const m = mapOpenRouterError(res.status, info.message, res.status === 402 ? limitSource(info) : undefined);
      throw new OpenRouterError(m.code, m.message, { retryable: m.retryable, upstreamStatus: res.status });
    }
    if (!res.body) throw new OpenRouterError('bad_response', 'OpenRouter returned an empty stream');

    const out: RoundResult = { text: '', calls: [], reasoningDetails: [], finishReason: '' };
    const byIndex = new Map<number, PendingCall>();
    let usage: UsageMeasured | undefined;
    try {
      for await (const chunk of sseEvents(res.body)) {
        if (chunk.error && typeof chunk.error === 'object') {
          const er = chunk.error as Record<string, unknown>;
          const meta = er.metadata && typeof er.metadata === 'object' ? er.metadata as Record<string, unknown> : undefined;
          const status = typeof er.code === 'number' ? er.code : undefined;
          const m = mapOpenRouterError(status, typeof er.message === 'string' ? er.message : undefined,
            status === 402 ? limitSource({ metadata: meta, raw: chunk }) : undefined);
          throw new OpenRouterError(m.code === 'provider_error' ? 'stream_error' : m.code, m.message, { retryable: m.retryable });
        }
        const reported = typeof chunk.model === 'string' ? chunk.model : undefined;
        if (reported) {
          if (!accepted.has(reported)) throw new OpenRouterError('model_mismatch', new ModelMismatchError(requested, reported).message);
          if (!announced.done) { announced.done = true; yield { type: 'model', reported }; }
        }
        const choice = Array.isArray(chunk.choices) ? chunk.choices[0] as Record<string, unknown> | undefined : undefined;
        const delta = (choice?.delta ?? {}) as Record<string, unknown>;
        if (typeof delta.content === 'string' && delta.content) {
          out.text += delta.content;
          state.text += delta.content;
          yield { type: 'text', delta: delta.content };
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls as Record<string, unknown>[]) {
            const idx = typeof tc.index === 'number' ? tc.index : byIndex.size;
            let p = byIndex.get(idx);
            if (!p) { p = { id: '', name: '', arguments: '' }; byIndex.set(idx, p); }
            if (typeof tc.id === 'string' && tc.id) p.id = tc.id;
            const fn = (tc.function ?? {}) as Record<string, unknown>;
            if (typeof fn.name === 'string') p.name += fn.name;
            if (typeof fn.arguments === 'string') p.arguments += fn.arguments;
          }
        }
        // Reasoning activity (display only): the plain `reasoning` delta when present; otherwise the readable parts of
        // `reasoning_details` (reasoning.text → text, reasoning.summary → summary; encrypted parts are skipped).
        const shown = readableReasoning(delta);
        if (shown) yield { type: 'reasoning', delta: shown };
        mergeReasoningDetails(out.reasoningDetails, delta.reasoning_details);
        if (typeof choice?.finish_reason === 'string' && choice.finish_reason) out.finishReason = choice.finish_reason;
        if (chunk.usage && typeof chunk.usage === 'object') usage = mapUsage(chunk.usage as Record<string, unknown>);
      }
    } catch (e) {
      if (signal.aborted) throw new TurnAbort('aborted');
      if (e instanceof OpenRouterError) throw e;
      throw new OpenRouterError('stream_interrupted', `The OpenRouter stream broke: ${(e as Error)?.message ?? String(e)}`, { retryable: true });
    }
    if (signal.aborted) throw new TurnAbort('aborted');
    addUsage(usage);
    if (!out.finishReason) throw new OpenRouterError('stream_interrupted', 'The OpenRouter stream ended before a finish_reason', { retryable: true });
    if (out.finishReason === 'error') throw new OpenRouterError('stream_error', 'OpenRouter reported an error finishing the reply', { retryable: false });
    out.calls = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}` }));
    return out;
  }

  async closeSession(_sessionKey: string): Promise<void> { /* stateless: nothing to drop */ }

  async shutdown(): Promise<void> {
    for (const c of this.active) c.abort();
    this.active.clear();
  }
}
