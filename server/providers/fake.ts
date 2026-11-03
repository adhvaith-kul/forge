// Deterministic, scriptable provider for tests and offline development. Never calls a network.
import type {
  ImageSupport, ModelCatalog, ProviderAdapter, ProviderId, ProviderStatus, TurnEvent, TurnRequest, ToolCall,
} from './types.ts';

export interface FakeReply {
  text?: string;
  /** Text is streamed in chunks of this many characters (default: whole words). */
  chunkDelayMs?: number;
  toolCalls?: { name: string; arguments: unknown }[];
  /** Reasoning streamed before the tool calls and text (each string is one delta). */
  reasoning?: string[];
  /** Pause after each reasoning delta (lets live views be exercised). */
  reasoningDelayMs?: number;
  error?: { code: string; message: string; retryable?: boolean };
  reportedModel?: string;
  /**
   * An explicit stream, in order: text deltas and tool calls interleaved, as real providers stream a reply that writes,
   * calls a tool, and writes again. When given, `text` and `toolCalls` are ignored; the final `done` carries every text
   * piece joined (as the adapters report it).
   */
  steps?: ({ text: string } | { tool: { name: string; arguments: unknown } })[];
}

export type FakeResponder = (req: TurnRequest, callIndex: number) => FakeReply | Promise<FakeReply>;

export interface FakeCall { req: TurnRequest; at: number }

export class FakeProvider implements ProviderAdapter {
  readonly id: ProviderId;
  calls: FakeCall[] = [];
  closed: string[] = [];
  responder: FakeResponder;
  /** Image support per model: fake-large takes images (input and tool results), fake-small none. Tests may replace it. */
  images: (model: string) => ImageSupport = model => {
    const on = model === 'fake-large';
    return { input: on, toolResults: on };
  };

  /** `id` lets tests stand in for a real provider (e.g. 'claude-cli' to exercise stateful sessions). */
  constructor(responder: FakeResponder = () => ({ text: 'ok' }), id: ProviderId = 'fake') {
    this.responder = responder;
    this.id = id;
  }

  async status(): Promise<ProviderStatus> { return { provider: this.id, ready: true, account: 'fake' }; }

  async listModels(): Promise<ModelCatalog> {
    return {
      provider: this.id,
      source: 'provider',
      fetchedAt: new Date().toISOString(),
      models: [
        { id: 'fake-large', displayName: 'Fake Large', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', imageInput: true },
        { id: 'fake-small', displayName: 'Fake Small', efforts: ['low', 'medium'], imageInput: false },
      ],
    };
  }

  async *runTurn(req: TurnRequest): AsyncIterable<TurnEvent> {
    const idx = this.calls.length;
    this.calls.push({ req, at: Date.now() });
    const reply = await this.responder(req, idx);
    yield { type: 'session', providerSessionId: `fake-${req.sessionKey}`, resumed: idx > 0 };
    yield { type: 'model', reported: reply.reportedModel ?? req.model };
    if (reply.reportedModel && reply.reportedModel !== req.model) {
      yield { type: 'error', code: 'model_mismatch', message: `reported ${reply.reportedModel}`, retryable: false };
      return;
    }
    if (reply.steps) {
      let all = '';
      for (const [i, st] of reply.steps.entries()) {
        if ('text' in st) { all += st.text; yield { type: 'text', delta: st.text }; continue; }
        const call: ToolCall = { id: `call_${idx}_s${i}`, name: st.tool.name, arguments: st.tool.arguments };
        yield { type: 'tool_call', call };
        if (req.executeTool) yield { type: 'tool_result', result: await req.executeTool(call) };
      }
      yield { type: 'done', text: all };
      return;
    }
    // Reasoning and tool calls come first, so an error can follow them (like a real tool-limit stop).
    for (const delta of reply.reasoning ?? []) {
      if (reply.reasoningDelayMs && await sleep(reply.reasoningDelayMs, req.signal)) { yield { type: 'cancelled', partialText: '' }; return; }
      yield { type: 'reasoning', delta };
    }
    for (const [i, tc] of (reply.toolCalls ?? []).entries()) {
      const call: ToolCall = { id: `call_${idx}_${i}`, name: tc.name, arguments: tc.arguments };
      yield { type: 'tool_call', call };
      if (req.executeTool) yield { type: 'tool_result', result: await req.executeTool(call) };
    }
    if (reply.error) {
      yield { type: 'error', code: reply.error.code, message: reply.error.message, retryable: !!reply.error.retryable };
      return;
    }
    const text = reply.text ?? '';
    let partial = '';
    const pieces = text.match(/\S+\s*|\s+/g) ?? [];
    for (const p of pieces) {
      if (req.signal?.aborted) { yield { type: 'cancelled', partialText: partial }; return; }
      if (reply.chunkDelayMs) {
        const aborted = await sleep(reply.chunkDelayMs, req.signal);
        if (aborted) { yield { type: 'cancelled', partialText: partial }; return; }
      }
      partial += p;
      yield { type: 'text', delta: p };
    }
    if (req.signal?.aborted) { yield { type: 'cancelled', partialText: partial }; return; }
    yield { type: 'usage', usage: { inputTokens: approxTokens(req), outputTokens: Math.ceil(text.length / 4) } };
    yield { type: 'done', text };
  }

  async imageSupport(model: string): Promise<ImageSupport> { return this.images(model); }

  async closeSession(sessionKey: string) { this.closed.push(sessionKey); }
  async shutdown() {}
}

function approxTokens(req: TurnRequest) {
  return Math.ceil((req.instructions.length + req.input.reduce((n, i) => n + i.text.length, 0)) / 4);
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(true);
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(false); }, ms);
    const onAbort = () => { clearTimeout(t); resolve(true); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
