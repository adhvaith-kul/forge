// Local stand-in for https://openrouter.ai/api/v1 used by the OpenRouter tests.
// Emulates: GET /key, GET /credits (management key), GET /models, POST /chat/completions (SSE).
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type OrScenario =
  | { kind: 'text'; chunks: string[]; model?: string; usage?: Record<string, unknown> | null; finish?: string }
  | { kind: 'tools'; calls: { name: string; args: unknown; id?: string }[]; text?: string; model?: string; usage?: Record<string, unknown> }
  | { kind: 'http'; status: number; body: unknown }
  | { kind: 'stream_error'; chunks: string[]; error: Record<string, unknown> }
  | { kind: 'hang'; chunks: string[] };

export interface RecordedChat { body: Record<string, unknown>; authorization: string | undefined }

export const DEFAULT_KEY_DATA = {
  label: 'Assembly Line test', limit: 10, limit_remaining: 7.5, limit_reset: 'monthly', usage: 2.5,
  usage_daily: 0.25, usage_weekly: 1, usage_monthly: 2.5, is_free_tier: false,
};

export const FAKE_MODELS = [
  {
    id: 'openai/gpt-test', canonical_slug: 'openai/gpt-test-2026-01-01', name: 'OpenAI: GPT Test', context_length: 400000,
    pricing: { prompt: '0.00000125', completion: '0.00001', request: '0' },
    supported_parameters: ['tools', 'tool_choice', 'reasoning', 'include_reasoning', 'max_tokens'],
  },
  {
    id: 'meta/plain-model', name: 'Meta: Plain', context_length: 8192,
    pricing: { prompt: '0.0000002', completion: '0.0000006' },
    supported_parameters: ['max_tokens', 'temperature'],
  },
  { id: 'openrouter/auto', name: 'Auto Router', context_length: 2000000, pricing: { prompt: '-1', completion: '-1' } },
];

export class FakeOpenRouter {
  readonly server: http.Server;
  base = '';
  /** Inference keys OpenRouter accepts → /key data. */
  readonly keys = new Map<string, Record<string, unknown>>();
  /** Management keys accepted by /credits. */
  readonly managementKeys = new Set<string>();
  credits = { total_credits: 20, total_usage: 12.5 };
  models: Record<string, unknown>[] = FAKE_MODELS;
  /** Decides each chat completion's behaviour (index counts chat requests). */
  scenario: (body: Record<string, unknown>, index: number) => OrScenario = () => ({ kind: 'text', chunks: ['Hello', ' world'] });
  chats: RecordedChat[] = [];
  keyRequests = 0;
  creditsRequests = 0;
  modelsRequests = 0;
  /** Authorization headers seen on /models (should be none). */
  modelsAuth: (string | undefined)[] = [];
  private readonly hanging = new Set<http.ServerResponse>();

  constructor() {
    this.server = http.createServer((req, res) => { this.handle(req, res).catch((e) => { res.statusCode = 500; res.end(String(e)); }); });
  }

  get apiBase() { return `${this.base}/api/v1`; }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop() {
    for (const r of this.hanging) r.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private bearer(req: http.IncomingMessage): string | undefined {
    const h = req.headers.authorization;
    return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
  }

  private json(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', this.base);
    const p = url.pathname.replace(/^\/api\/v1/, '');
    const key = this.bearer(req);
    if (req.method === 'GET' && p === '/key') {
      this.keyRequests++;
      const data = key ? this.keys.get(key) : undefined;
      // Real 401 bodies don't echo the key; this one does, to prove we redact anything that might.
      if (!data) return this.json(res, 401, { error: { code: 401, message: `Invalid key ${key ?? ''}`.trim() } });
      return this.json(res, 200, { data });
    }
    if (req.method === 'GET' && p === '/credits') {
      this.creditsRequests++;
      if (!key || !this.managementKeys.has(key)) return this.json(res, 401, { error: { code: 401, message: 'Management key required' } });
      return this.json(res, 200, { data: this.credits });
    }
    if (req.method === 'GET' && p === '/models') {
      this.modelsRequests++;
      this.modelsAuth.push(req.headers.authorization);
      return this.json(res, 200, { data: this.models });
    }
    if (req.method === 'POST' && p === '/chat/completions') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const index = this.chats.length;
      this.chats.push({ body, authorization: req.headers.authorization });
      if (!key || !this.keys.has(key)) return this.json(res, 401, { error: { code: 401, message: 'User not found.' } });
      return this.stream(res, body, this.scenario(body, index));
    }
    this.json(res, 404, { error: { code: 404, message: 'not found' } });
  }

  private async stream(res: http.ServerResponse, body: Record<string, unknown>, s: OrScenario) {
    if (s.kind === 'http') return this.json(res, s.status, s.body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const model = ('model' in s && s.model) || String(body.model);
    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      send({ id: 'gen-1', object: 'chat.completion.chunk', model, provider: 'FakeHost', choices: [{ index: 0, delta, finish_reason: finish }] });
    res.write(': OPENROUTER PROCESSING\n\n');
    const defaultUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.00042,
      prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 5 } };
    switch (s.kind) {
      case 'text': {
        chunk({ role: 'assistant', content: '' });
        for (const c of s.chunks) chunk({ content: c });
        chunk({}, s.finish ?? 'stop');
        if (s.usage !== null) send({ id: 'gen-1', object: 'chat.completion.chunk', model, choices: [], usage: s.usage ?? defaultUsage });
        break;
      }
      case 'tools': {
        if (s.text) chunk({ role: 'assistant', content: s.text });
        s.calls.forEach((c, i) => {
          const args = JSON.stringify(c.args);
          const half = Math.floor(args.length / 2);
          chunk({ tool_calls: [{ index: i, id: c.id ?? `call_${i}`, type: 'function', function: { name: c.name, arguments: args.slice(0, half) } }] });
          chunk({ tool_calls: [{ index: i, function: { arguments: args.slice(half) } }] });
        });
        chunk({}, 'tool_calls');
        send({ id: 'gen-1', object: 'chat.completion.chunk', model, choices: [], usage: s.usage ?? defaultUsage });
        break;
      }
      case 'stream_error': {
        for (const c of s.chunks) chunk({ content: c });
        send({ id: 'gen-1', object: 'chat.completion.chunk', model, error: s.error, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] });
        break;
      }
      case 'hang': {
        for (const c of s.chunks) chunk({ content: c });
        this.hanging.add(res);
        res.on('close', () => this.hanging.delete(res));
        return; // never ends
      }
    }
    res.write('data: [DONE]\n\n');
    res.end();
  }
}
