// Google Gemini API adapter (optional; reports not-ready until the owner adds a Gemini API key).
//
// Protocol (Gemini REST API v1beta, https://ai.google.dev/api/generate-content):
// - GET  {base}/models?pageSize=1000 (x-goog-api-key) -> live model list (filtered to generateContent).
// - POST {base}/models/{model}:streamGenerateContent?alt=sse (x-goog-api-key) -> SSE stream of
//   GenerateContentResponse chunks with text, thought parts, functionCall parts, and usageMetadata.
// - Stateless tool loop: resends systemInstruction + contents (user / model with raw parts incl.
//   thoughtSignature / user functionResponse) up to maxToolRounds.
// - No model substitution, ever: if `modelVersion` in the stream does not match the requested
//   model (or a dated/numbered snapshot of it), the turn fails with 'model_mismatch'.
import type {
  Effort, ModelCatalog, ModelInfo, ProviderAdapter, ProviderStatus, ToolCall,
  ToolResult, TurnEvent, TurnRequest, UsageMeasured,
} from '../types.ts';
import { ModelMismatchError } from '../types.ts';
import { sseEvents } from '../sse.ts';
import { GEMINI_KEYS_URL, GeminiError, readGeminiError } from './account.ts';
import type { GeminiAccount } from './account.ts';

export const NO_GEMINI_KEY_DETAIL = 'No Gemini API key yet.';

export interface GeminiAdapterOptions {
  account: GeminiAccount;
  baseUrl?: string;
  fetch?: typeof fetch;
  modelsTtlMs?: number;
  defaultMaxToolRounds?: number;
  now?: () => number;
}

interface RawGeminiModel {
  id: string;
  efforts: Effort[];
  usesThinkingLevel: boolean;
}

type Msg = Record<string, unknown>;
class TurnAbort extends Error {}

const THINKING_BUDGETS: Partial<Record<Effort, number>> = {
  none: 0,
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 24576,
};

const THINKING_LEVELS: Partial<Record<Effort, string>> = {
  minimal: 'MINIMAL',
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
};

/** Efforts supported by a Gemini model based on its version / metadata. */
export function inferGeminiEfforts(id: string, raw: Record<string, unknown>): { efforts: Effort[]; usesThinkingLevel: boolean; defaultEffort?: Effort } {
  const lower = id.toLowerCase();
  // Gemini 3+ models use thinkingLevel (MINIMAL, LOW, MEDIUM, HIGH).
  if (/^gemini-[34]/.test(lower)) {
    return { efforts: ['minimal', 'low', 'medium', 'high'], usesThinkingLevel: true, defaultEffort: 'medium' };
  }
  // Gemini 2.5 Pro supports thinkingBudget >= 128 (cannot disable thinking).
  if (/^gemini-2\.5-pro/.test(lower)) {
    return { efforts: ['minimal', 'low', 'medium', 'high'], usesThinkingLevel: false, defaultEffort: 'medium' };
  }
  // Gemini 2.5 Flash / Flash-Lite and explicit thinking models support thinkingBudget 0..24576.
  if (/^gemini-2\.5/.test(lower) || lower.includes('thinking') || raw.thinking === true) {
    return { efforts: ['none', 'minimal', 'low', 'medium', 'high'], usesThinkingLevel: false, defaultEffort: 'medium' };
  }
  return { efforts: [], usesThinkingLevel: false };
}

/** True if `reported` is `requested` or a numbered/dated snapshot of it (e.g. gemini-2.5-flash-001). */
export function sameGeminiModel(requested: string, reported: string): boolean {
  const norm = (s: string) => s.replace(/^models\//, '');
  const req = norm(requested);
  const rep = norm(reported);
  if (rep === req) return true;
  if (!rep.startsWith(`${req}-`)) return false;
  const suffix = rep.slice(req.length + 1);
  return /^\d{3}$/.test(suffix) || /^\d{4}-\d{2}-\d{2}$/.test(suffix) || /^\d{8}$/.test(suffix);
}

/** Strips JSON Schema keywords that Gemini's FunctionDeclaration.parameters rejects. */
export function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

export function mapGeminiError(status: number | undefined, message: string | undefined): { code: string; message: string; retryable: boolean } {
  const detail = message ? `: ${message.slice(0, 300)}` : '';
  switch (status) {
    case 400:
      return { code: 'bad_request', retryable: false, message: `Gemini rejected the request${detail}` };
    case 401:
    case 403:
      return { code: 'auth', retryable: false, message: `Gemini rejected the API key${detail}. Replace it in Providers (${GEMINI_KEYS_URL}).` };
    case 404:
      return { code: 'model_unavailable', retryable: false, message: `Gemini has no endpoint for this model${detail}` };
    case 408:
    case 504:
      return { code: 'timeout', retryable: true, message: `Gemini timed out${detail}` };
    case 429:
      return { code: 'rate_limited', retryable: true, message: `Gemini rate-limited the request${detail}` };
  }
  if (status !== undefined && status >= 500) return { code: 'server_error', retryable: true, message: `Gemini server error (${status})${detail}` };
  return { code: 'provider_error', retryable: false, message: `Gemini error${status ? ` (${status})` : ''}${detail}` };
}

function mapUsage(u: Record<string, unknown>): UsageMeasured {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const usage: UsageMeasured = {
    inputTokens: n(u.promptTokenCount),
    outputTokens: n(u.candidatesTokenCount),
    cachedInputTokens: n(u.cachedContentTokenCount),
    reasoningTokens: n(u.thoughtsTokenCount),
  };
  for (const k of Object.keys(usage) as (keyof UsageMeasured)[]) if (usage[k] === undefined) delete usage[k];
  return usage;
}

interface PendingCall { id: string; name: string; args: unknown }

interface RoundResult {
  calls: PendingCall[];
  modelParts: Msg[];
  finishReason: string;
  usage?: UsageMeasured;
}

export class GeminiAdapter implements ProviderAdapter {
  readonly id = 'gemini' as const;
  private readonly account: GeminiAccount;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly modelsTtlMs: number;
  private readonly defaultMaxToolRounds: number;
  private readonly now: () => number;
  private catalog?: { at: number; catalog: ModelCatalog; raw: Map<string, RawGeminiModel> };
  private readonly active = new Set<AbortController>();

  constructor(opts: GeminiAdapterOptions) {
    this.account = opts.account;
    this.baseUrl = (opts.baseUrl ?? opts.account.baseUrl).replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.modelsTtlMs = opts.modelsTtlMs ?? 10 * 60_000;
    this.defaultMaxToolRounds = opts.defaultMaxToolRounds ?? 8;
    this.now = opts.now ?? Date.now;
  }

  private redact(s: string, key?: string): string { return this.account.redactSync(s, [key]); }

  async status(): Promise<ProviderStatus> {
    if (!(await this.account.hasKey())) return { provider: 'gemini', ready: false, detail: NO_GEMINI_KEY_DETAIL };
    return { provider: 'gemini', ready: true, account: 'Google AI Studio API key' };
  }

  async listModels(opts: { refresh?: boolean } = {}): Promise<ModelCatalog> {
    if (this.catalog && !opts.refresh && this.now() - this.catalog.at < this.modelsTtlMs) return this.catalog.catalog;
    const key = await this.account.apiKey();
    if (!key) {
      return { provider: 'gemini', models: [], fetchedAt: new Date(this.now()).toISOString(), source: 'static-fallback' };
    }

    const raw = new Map<string, RawGeminiModel>();
    const models: ModelInfo[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < 10; page++) {
      const url = new URL(`${this.baseUrl}/models`);
      url.searchParams.set('pageSize', '1000');
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: { accept: 'application/json', 'x-goog-api-key': key },
        });
      } catch (e) {
        throw new GeminiError('network', this.redact(`Could not reach Gemini API: ${(e as Error)?.message ?? String(e)}`, key), { retryable: true });
      }
      if (!res.ok) {
        const info = await readGeminiError(res);
        const m = mapGeminiError(res.status, info.message);
        throw new GeminiError(m.code, this.redact(m.message, key), { retryable: m.retryable, upstreamStatus: res.status });
      }
      const json = await res.json().catch(() => undefined) as { models?: unknown; nextPageToken?: unknown } | undefined;
      if (!Array.isArray(json?.models)) throw new GeminiError('bad_response', 'Gemini /models response had no models array');

      for (const item of json.models as Record<string, unknown>[]) {
        if (!item || typeof item.name !== 'string') continue;
        const methods = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : [];
        if (!methods.includes('generateContent')) continue;
        const id = item.name.replace(/^models\//, '');
        const { efforts, usesThinkingLevel, defaultEffort } = inferGeminiEfforts(id, item);
        raw.set(id, { id, efforts, usesThinkingLevel });
        const notes: string[] = [];
        if (typeof item.inputTokenLimit === 'number') notes.push(`Input limit: ${item.inputTokenLimit.toLocaleString()} tokens`);
        if (typeof item.outputTokenLimit === 'number') notes.push(`Output limit: ${item.outputTokenLimit.toLocaleString()} tokens`);
        notes.push('Billed to your Gemini API key');
        models.push({
          id,
          displayName: typeof item.displayName === 'string' && item.displayName ? item.displayName : id,
          efforts,
          ...(defaultEffort ? { defaultEffort } : {}),
          notes,
        });
      }
      if (typeof json.nextPageToken === 'string' && json.nextPageToken) pageToken = json.nextPageToken;
      else break;
    }

    const catalog: ModelCatalog = { provider: 'gemini', models, fetchedAt: new Date(this.now()).toISOString(), source: 'provider' };
    this.catalog = { at: this.now(), catalog, raw };
    return catalog;
  }

  private async rawModel(id: string): Promise<RawGeminiModel | undefined> {
    await this.listModels();
    return this.catalog?.raw.get(id);
  }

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
      if (e instanceof GeminiError) return fail(e.code, e.message, e.retryable);
      return fail('provider_error', (e as Error)?.message ?? String(e));
    };

    const key = await this.account.apiKey();
    if (!key) { yield fail('auth', NO_GEMINI_KEY_DETAIL); return; }

    let model: RawGeminiModel | undefined;
    try { model = await this.rawModel(req.model); } catch (e) {
      const er = fromError(e) as Extract<TurnEvent, { type: 'error' }>;
      yield fail('models_unavailable', `Couldn't load Gemini's model list to check ${req.model}: ${er.message}`, true);
      return;
    }
    if (!model) { yield fail('model_unavailable', `Gemini's model list has no model "${req.model}". Choose a listed model.`); return; }
    if (ctl.signal.aborted) { yield { type: 'cancelled', partialText: '' }; return; }

    let thinkingConfig: Msg | undefined;
    if (req.effort !== undefined) {
      if (!model.efforts.includes(req.effort)) {
        const why = model.efforts.length
          ? `supported efforts for ${req.model}: ${model.efforts.join(', ')}`
          : `${req.model} does not support reasoning effort`;
        yield fail('effort_unsupported', `Reasoning effort "${req.effort}" is not supported for ${req.model} on Gemini (${why}).`);
        return;
      }
      if (model.usesThinkingLevel) {
        thinkingConfig = { thinkingLevel: THINKING_LEVELS[req.effort] ?? 'MEDIUM', includeThoughts: true };
      } else {
        const budget = THINKING_BUDGETS[req.effort] ?? 8192;
        thinkingConfig = budget === 0 ? { thinkingBudget: 0 } : { thinkingBudget: budget, includeThoughts: true };
      }
    }

    const tools = req.tools?.length
      ? [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: sanitizeGeminiSchema(t.parameters) })) }]
      : undefined;

    const contents: Msg[] = req.input.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }],
    }));

    const maxRounds = req.maxToolRounds ?? this.defaultMaxToolRounds;
    const totals: UsageMeasured = {};
    let haveUsage = false;
    const addUsage = (u?: UsageMeasured) => {
      if (!u) return;
      haveUsage = true;
      for (const k of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens'] as const) {
        if (u[k] !== undefined) totals[k] = (totals[k] ?? 0) + u[k]!;
      }
    };
    const usageEvent = (): TurnEvent[] => (haveUsage ? [{ type: 'usage', usage: { ...totals } }] : []);
    const announced = { done: false };
    let toolRounds = 0;

    for (;;) {
      const body: Msg = { contents };
      if (req.instructions) body.systemInstruction = { parts: [{ text: req.instructions }] };
      if (tools) body.tools = tools;
      if (thinkingConfig) body.generationConfig = { thinkingConfig };

      let round: RoundResult;
      try {
        round = yield* this.round(req.model, key, body, ctl.signal, state, announced);
        addUsage(round.usage);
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

      if (round.finishReason === 'MAX_TOKENS') {
        yield { type: 'notice', level: 'warn', code: 'incomplete', message: 'Gemini stopped the reply early (output length limit).' };
      } else if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(round.finishReason)) {
        yield { type: 'notice', level: 'warn', code: 'incomplete', message: `Gemini stopped the reply early (${round.finishReason.toLowerCase()}).` };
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

      contents.push({ role: 'model', parts: round.modelParts });
      const known = new Set(req.tools!.map((t) => t.name));
      const responseParts: Msg[] = [];
      for (const c of round.calls) {
        if (ctl.signal.aborted) { yield* usageEvent(); yield { type: 'cancelled', partialText: state.text }; return; }
        const call: ToolCall = { id: c.id, name: c.name, arguments: c.args };
        yield { type: 'tool_call', call };
        let result: ToolResult;
        if (!known.has(c.name)) {
          result = { callId: c.id, output: `Unknown tool "${c.name}".`, isError: true };
        } else {
          try { result = await req.executeTool(call); } catch (e) {
            result = { callId: c.id, output: `Tool failed: ${(e as Error)?.message ?? String(e)}`, isError: true };
          }
          result = { ...result, callId: c.id };
        }
        yield { type: 'tool_result', result };
        responseParts.push({
          functionResponse: {
            name: c.name,
            response: result.isError ? { error: result.output } : { result: result.output },
          },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
    }
  }

  private async *round(
    requestedModel: string, key: string, body: Msg, signal: AbortSignal,
    state: { text: string }, announced: { done: boolean },
  ): AsyncGenerator<TurnEvent, RoundResult> {
    const modelPath = encodeURIComponent(requestedModel.replace(/^models\//, ''));
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/models/${modelPath}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal.aborted) throw new TurnAbort();
      throw new GeminiError('network', this.redact(`Could not reach Gemini API: ${(e as Error)?.message ?? String(e)}`, key), { retryable: true });
    }

    if (!res.ok) {
      const info = await readGeminiError(res);
      const m = mapGeminiError(res.status, info.message);
      throw new GeminiError(m.code, this.redact(m.message, key), { retryable: m.retryable, upstreamStatus: res.status });
    }

    const calls: PendingCall[] = [];
    const modelParts: Msg[] = [];
    let finishReason = 'STOP';
    let usage: UsageMeasured | undefined;
    let callSeq = 0;

    if (!res.body) throw new GeminiError('bad_response', 'Gemini stream had no response body');

    try {
      for await (const chunk of sseEvents(res.body)) {
        if (signal.aborted) throw new TurnAbort();

        if (chunk.error && typeof chunk.error === 'object') {
          const er = chunk.error as Record<string, unknown>;
          const m = mapGeminiError(typeof er.code === 'number' ? er.code : undefined, typeof er.message === 'string' ? er.message : undefined);
          throw new GeminiError(m.code, this.redact(m.message, key), { retryable: m.retryable });
        }

        if (typeof chunk.modelVersion === 'string' && chunk.modelVersion) {
          if (!sameGeminiModel(requestedModel, chunk.modelVersion)) {
            throw new ModelMismatchError(requestedModel, chunk.modelVersion);
          }
          if (!announced.done) {
            announced.done = true;
            yield { type: 'model', reported: chunk.modelVersion };
          }
        }

        if (chunk.usageMetadata && typeof chunk.usageMetadata === 'object') {
          usage = mapUsage(chunk.usageMetadata as Record<string, unknown>);
        }

        const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
        const cand = candidates[0] as Record<string, unknown> | undefined;
        if (!cand) continue;
        if (typeof cand.finishReason === 'string' && cand.finishReason) finishReason = cand.finishReason;

        const content = cand.content as Record<string, unknown> | undefined;
        const parts = Array.isArray(content?.parts) ? content.parts : [];
        for (const p of parts) {
          if (!p || typeof p !== 'object') continue;
          const part = p as Msg;
          modelParts.push(part);
          if (typeof part.text === 'string' && part.text) {
            if (part.thought === true) {
              yield { type: 'reasoning', delta: part.text };
            } else {
              state.text += part.text;
              yield { type: 'text', delta: part.text };
            }
          }
          if (part.functionCall && typeof part.functionCall === 'object') {
            const fc = part.functionCall as Record<string, unknown>;
            if (typeof fc.name === 'string' && fc.name) {
              const id = typeof fc.id === 'string' && fc.id ? fc.id : `gemini_call_${++callSeq}`;
              calls.push({ id, name: fc.name, args: fc.args ?? {} });
            }
          }
        }
      }
    } catch (e) {
      if (signal.aborted) throw new TurnAbort();
      if (e instanceof ModelMismatchError) throw new GeminiError('model_mismatch', e.message);
      throw e;
    }

    return { calls, modelParts, finishReason, usage };
  }

  async closeSession(): Promise<void> {}

  async shutdown(): Promise<void> {
    for (const ctl of this.active) ctl.abort();
    this.active.clear();
  }
}
