// Local stand-in for https://generativelanguage.googleapis.com/v1beta used by Gemini tests.
// Emulates: GET /models, POST /models/:model:streamGenerateContent?alt=sse.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type GeminiScenario =
  | { kind: 'text'; chunks: string[]; thoughts?: string[]; modelVersion?: string; usage?: Record<string, unknown>; finishReason?: string }
  | { kind: 'tools'; calls: { name: string; args: unknown; thoughtSignature?: string }[]; text?: string; modelVersion?: string; usage?: Record<string, unknown> }
  | { kind: 'http'; status: number; body: unknown }
  | { kind: 'stream_error'; chunks: string[]; error: Record<string, unknown> }
  | { kind: 'hang'; chunks: string[] };

export interface RecordedGeminiChat { model: string; body: Record<string, unknown>; apiKey: string | undefined }

export const FAKE_GEMINI_MODELS = [
  {
    name: 'models/gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    inputTokenLimit: 1048576,
    outputTokenLimit: 65536,
    supportedGenerationMethods: ['generateContent', 'countTokens'],
    thinking: true,
  },
  {
    name: 'models/gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    inputTokenLimit: 1048576,
    outputTokenLimit: 65536,
    supportedGenerationMethods: ['generateContent', 'countTokens'],
    thinking: true,
  },
  {
    name: 'models/gemini-3-pro',
    displayName: 'Gemini 3 Pro',
    inputTokenLimit: 1048576,
    outputTokenLimit: 65536,
    supportedGenerationMethods: ['generateContent'],
    thinking: true,
  },
  {
    name: 'models/gemini-2.0-flash',
    displayName: 'Gemini 2.0 Flash',
    inputTokenLimit: 1048576,
    outputTokenLimit: 8192,
    supportedGenerationMethods: ['generateContent'],
  },
  {
    name: 'models/text-embedding-004',
    displayName: 'Text Embedding 004',
    supportedGenerationMethods: ['embedContent'],
  },
];

export class FakeGemini {
  readonly server: http.Server;
  base = '';
  readonly keys = new Set<string>();
  models: Record<string, unknown>[] = FAKE_GEMINI_MODELS;
  scenario: (body: Record<string, unknown>, index: number) => GeminiScenario = () => ({ kind: 'text', chunks: ['Hello', ' from Gemini'] });
  chats: RecordedGeminiChat[] = [];
  modelsRequests = 0;
  private readonly hanging = new Set<http.ServerResponse>();

  constructor() {
    this.server = http.createServer((req, res) => { this.handle(req, res).catch((e) => { res.statusCode = 500; res.end(String(e)); }); });
  }

  get apiBase() { return `${this.base}/v1beta`; }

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

  private json(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const bufs: Buffer[] = [];
    for await (const c of req) bufs.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(bufs).toString('utf8') || '{}') as Record<string, unknown>;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', this.base);
    const key = typeof req.headers['x-goog-api-key'] === 'string' ? req.headers['x-goog-api-key'] : undefined;

    if (req.method === 'GET' && url.pathname === '/v1beta/models') {
      this.modelsRequests++;
      if (!key || !this.keys.has(key)) return this.json(res, 403, { error: { code: 403, message: 'API key not valid.', status: 'PERMISSION_DENIED' } });
      return this.json(res, 200, { models: this.models });
    }

    const m = /^\/v1beta\/models\/([^:]+):streamGenerateContent$/.exec(url.pathname);
    if (req.method === 'POST' && m) {
      const model = decodeURIComponent(m[1]);
      const body = await this.readJson(req);
      this.chats.push({ model, body, apiKey: key });
      if (!key || !this.keys.has(key)) return this.json(res, 401, { error: { code: 401, message: 'Invalid API key', status: 'UNAUTHENTICATED' } });

      const sc = this.scenario(body, this.chats.length - 1);
      if (sc.kind === 'http') return this.json(res, sc.status, sc.body);

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const mv = ('modelVersion' in sc && sc.modelVersion) ? sc.modelVersion : model;

      if (sc.kind === 'text') {
        for (const t of sc.thoughts ?? []) {
          send({ candidates: [{ content: { role: 'model', parts: [{ text: t, thought: true }] } }], modelVersion: mv });
        }
        sc.chunks.forEach((c, i) => {
          const last = i === sc.chunks.length - 1;
          send({
            candidates: [{ content: { role: 'model', parts: [{ text: c }] }, ...(last ? { finishReason: sc.finishReason ?? 'STOP' } : {}) }],
            ...(last && sc.usage ? { usageMetadata: sc.usage } : {}),
            modelVersion: mv,
          });
        });
        return res.end();
      }

      if (sc.kind === 'tools') {
        const parts: Record<string, unknown>[] = [];
        if (sc.text) parts.push({ text: sc.text });
        for (const c of sc.calls) {
          parts.push({
            functionCall: { name: c.name, args: c.args },
            ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
          });
        }
        send({
          candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
          ...(sc.usage ? { usageMetadata: sc.usage } : {}),
          modelVersion: mv,
        });
        return res.end();
      }

      if (sc.kind === 'stream_error') {
        for (const c of sc.chunks) send({ candidates: [{ content: { role: 'model', parts: [{ text: c }] } }], modelVersion: mv });
        send({ error: sc.error });
        return res.end();
      }

      if (sc.kind === 'hang') {
        this.hanging.add(res);
        res.on('close', () => this.hanging.delete(res));
        for (const c of sc.chunks) send({ candidates: [{ content: { role: 'model', parts: [{ text: c }] } }], modelVersion: mv });
        return;
      }
    }

    this.json(res, 404, { error: { message: `Unknown route ${req.method} ${url.pathname}` } });
  }
}
