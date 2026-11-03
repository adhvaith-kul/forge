// Local stand-in for auth.openai.com + api.openai.com used by the SIWC tests.
// Emulates: OIDC discovery, JWKS, authorize redirect (dynamic registration), token
// endpoint (code + rotating refresh), revocation, GET /v1/models, POST /v1/responses SSE.
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { SecretStore } from '../../server/secrets/store.ts';

export class MemoryStore implements SecretStore {
  readonly data = new Map<string, string>();
  sets: string[] = [];
  async get(key: string) { return this.data.get(key); }
  async set(key: string, value: string) { this.sets.push(key); this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
}

export const FAKE_REJECTED_FIELDS = [
  'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation',
  'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature',
  'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id',
];

export type Scenario =
  | { kind: 'text'; chunks: string[]; model?: string; createdModel?: string; usage?: Record<string, unknown>;
      /** Reasoning summary parts streamed before the text: each part is a list of deltas ('' part = done text only). */
      summary?: string[][]; summaryDoneOnly?: string }
  | { kind: 'tools'; calls: { name: string; args: unknown; namespace?: string }[]; text?: string; reasoning?: boolean; model?: string }
  | { kind: 'failed'; code: string; message?: string; param?: string; chunks?: string[] }
  | { kind: 'http'; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'hang'; chunks: string[] }
  | { kind: 'incomplete'; reason?: string }
  | { kind: 'truncated'; chunks: string[] };

export interface RecordedResponseRequest { body: Record<string, unknown>; authorization: string | undefined }

export interface FakeOptions {
  issuedClientId?: string;
  /** Scope string the token endpoint grants (and the callback echoes). */
  grantedScope?: string;
  accessTtlSeconds?: number;
  refreshDelayMs?: number;
  /** Delay (ms) before the token endpoint answers a code exchange. */
  models?: { slug: string; display_name?: string; visibility: string; input_modalities?: string[] }[];
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class FakeOpenAI {
  readonly server: http.Server;
  base = '';
  readonly kid = 'fake-key-1';
  private readonly priv: crypto.KeyObject;
  readonly pubJwk: crypto.webcrypto.JsonWebKey;

  issuedClientId: string;
  grantedScope: string;
  accessTtlSeconds: number;
  refreshDelayMs: number;
  models: { slug: string; display_name?: string; visibility: string; input_modalities?: string[] }[];
  /** Authorize callback behaviour. */
  authorizeError?: string;
  omitClientIdInCallback = false;
  callbackClientIdOverride?: string;
  /** Mutate ID-token claims before signing (for negative tests). */
  idTokenClaims?: (c: Record<string, unknown>) => Record<string, unknown>;
  sub = 'user-sub-123';
  email = 'owner@example.com';
  /** model -> supported efforts; 'reject-all' -> the `reasoning` param is unsupported. */
  effortSupport: Record<string, string[] | 'reject-all'> = {};
  /** Models that reject `reasoning.summary` (subscription_sharing_unsupported_capability, param reasoning.summary). */
  summaryRejected = new Set<string>();
  /** Responses scenarios, consumed in order (last one repeats). */
  script: Scenario[] = [];
  /** Respond to the next N /v1 calls with 401 regardless of token. */
  force401 = 0;
  responseHeaders: Record<string, string> = {};

  // recordings
  readonly authorizeRequests: URLSearchParams[] = [];
  readonly tokenRequests: URLSearchParams[] = [];
  readonly revocations: URLSearchParams[] = [];
  readonly responsesRequests: RecordedResponseRequest[] = [];
  modelsRequests = 0;
  refreshCount = 0;
  revokeStatus = 200;

  private readonly codes = new Map<string, { clientId: string; challenge: string; redirectUri: string; nonce: string; resource: string; used: boolean }>();
  private readonly refreshTokens = new Map<string, { clientId: string; valid: boolean }>();
  readonly accessTokens = new Set<string>();
  private readonly openSockets = new Set<import('node:net').Socket>();

  constructor(opts: FakeOptions = {}) {
    this.issuedClientId = opts.issuedClientId ?? 'oaiapp_fake123';
    this.grantedScope = opts.grantedScope ?? 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke';
    this.accessTtlSeconds = opts.accessTtlSeconds ?? 3600;
    this.refreshDelayMs = opts.refreshDelayMs ?? 0;
    this.models = opts.models ?? [
      { slug: 'gpt-test-1', display_name: 'GPT Test 1', visibility: 'list' },
      { slug: 'gpt-test-mini', display_name: 'GPT Test Mini', visibility: 'list' },
      { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide' },
    ];
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.priv = privateKey;
    this.pubJwk = { ...publicKey.export({ format: 'jwk' }), kid: this.kid, use: 'sig', alg: 'RS256' } as crypto.webcrypto.JsonWebKey;
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
    this.server.on('connection', (s) => { this.openSockets.add(s); s.on('close', () => this.openSockets.delete(s)); });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const s of this.openSockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  get discoveryUrl() { return `${this.base}/.well-known/openid-configuration`; }
  get apiBase() { return `${this.base}/v1`; }

  /** Issue an access token directly (adapter tests that skip sign-in). */
  mintAccessToken(): string {
    const t = `at_${crypto.randomBytes(16).toString('hex')}`;
    this.accessTokens.add(t);
    return t;
  }

  signJwt(claims: Record<string, unknown>, kid = this.kid): string {
    const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
    const payload = b64u(JSON.stringify(claims));
    const sig = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), this.priv);
    return `${header}.${payload}.${b64u(sig)}`;
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  private async readBody(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', this.base);
    try {
      if (url.pathname === '/.well-known/openid-configuration') {
        return this.json(res, 200, {
          issuer: this.base,
          authorization_endpoint: `${this.base}/api/accounts/authorize`,
          token_endpoint: `${this.base}/api/accounts/oauth/token`,
          revocation_endpoint: `${this.base}/api/accounts/oauth/revoke`,
          jwks_uri: `${this.base}/.well-known/jwks.json`,
        });
      }
      if (url.pathname === '/.well-known/jwks.json') return this.json(res, 200, { keys: [this.pubJwk] });
      if (url.pathname === '/api/accounts/authorize') return this.authorize(url, res);
      if (url.pathname === '/api/accounts/oauth/token' && req.method === 'POST') return await this.token(new URLSearchParams(await this.readBody(req)), res);
      if (url.pathname === '/api/accounts/oauth/revoke' && req.method === 'POST') {
        this.revocations.push(new URLSearchParams(await this.readBody(req)));
        const f = this.revocations.at(-1)!;
        const rt = this.refreshTokens.get(f.get('token') ?? '');
        if (rt && this.revokeStatus === 200) rt.valid = false;
        res.writeHead(this.revokeStatus); res.end(); return;
      }
      if (url.pathname.startsWith('/v1/')) {
        const auth = req.headers.authorization;
        const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
        if (this.force401 > 0 || !this.accessTokens.has(token)) {
          if (this.force401 > 0) this.force401--;
          await this.readBody(req);
          return this.json(res, 401, { detail: 'Unauthorized' });
        }
        if (url.pathname === '/v1/models' && req.method === 'GET') {
          this.modelsRequests++;
          return this.json(res, 200, { models: this.models });
        }
        if (url.pathname === '/v1/responses' && req.method === 'POST') {
          const body = JSON.parse(await this.readBody(req)) as Record<string, unknown>;
          this.responsesRequests.push({ body, authorization: auth });
          return this.responses(body, res);
        }
      }
      this.json(res, 404, { error: 'not_found' });
    } catch (e) {
      if (!res.headersSent) this.json(res, 500, { error: String(e) });
    }
  }

  private authorize(url: URL, res: http.ServerResponse) {
    const q = url.searchParams;
    this.authorizeRequests.push(q);
    const redirect = q.get('redirect_uri') ?? '';
    const bad = (msg: string) => this.json(res, 400, { error: 'invalid_request', error_description: msg });
    if (!/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(redirect)) return bad('redirect_uri');
    if (q.get('response_type') !== 'code') return bad('response_type');
    if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return bad('pkce');
    if (!q.get('state') || !q.get('nonce')) return bad('state/nonce');
    if (q.get('resource') !== 'https://api.openai.com/v1') return bad('resource');
    if (!q.get('ext_agent_host_id')) return bad('ext_agent_host_id');
    const clientId = q.get('client_id');
    const first = clientId === 'dynamic_agent_client';
    if (!first && clientId !== this.issuedClientId) return bad('client_id');
    if (first && !q.get('agent_name_hint')) return bad('agent_name_hint');
    const loc = new URL(redirect);
    loc.searchParams.set('state', q.get('state')!);
    if (this.authorizeError) {
      loc.searchParams.set('error', this.authorizeError);
    } else {
      const code = `code_${crypto.randomBytes(12).toString('hex')}`;
      this.codes.set(code, { clientId: this.issuedClientId, challenge: q.get('code_challenge')!, redirectUri: redirect, nonce: q.get('nonce')!, resource: q.get('resource')!, used: false });
      loc.searchParams.set('code', code);
      loc.searchParams.set('scope', this.grantedScope);
      if (this.callbackClientIdOverride) loc.searchParams.set('client_id', this.callbackClientIdOverride);
      else if (!this.omitClientIdInCallback) loc.searchParams.set('client_id', this.issuedClientId);
    }
    res.writeHead(302, { location: loc.toString() });
    res.end();
  }

  private issueTokens(clientId: string, nonce: string | undefined) {
    const access = this.mintAccessToken();
    const refresh = `rt_${crypto.randomBytes(16).toString('hex')}`;
    this.refreshTokens.set(refresh, { clientId, valid: true });
    const now = Math.floor(Date.now() / 1000);
    let claims: Record<string, unknown> = {
      iss: this.base, sub: this.sub, aud: [clientId], email: this.email, email_verified: true,
      iat: now, exp: now + 3600, auth_time: now,
      'https://api.openai.com/auth': { per_user_salt: 'salt', chatgpt_plan_type: 'plus' },
    };
    if (nonce !== undefined) claims.nonce = nonce;
    if (this.idTokenClaims) claims = this.idTokenClaims(claims);
    return {
      access_token: access, refresh_token: refresh, id_token: this.signJwt(claims),
      token_type: 'Bearer', expires_in: this.accessTtlSeconds, scope: this.grantedScope,
    };
  }

  private async token(f: URLSearchParams, res: http.ServerResponse) {
    this.tokenRequests.push(f);
    const err = (code: string, status = 400) => this.json(res, status, { error: code, error_description: `fake ${code}` });
    if (f.get('resource') !== 'https://api.openai.com/v1') return err('invalid_target');
    if (f.has('client_secret')) return err('invalid_client');
    if (f.get('grant_type') === 'authorization_code') {
      const c = this.codes.get(f.get('code') ?? '');
      if (!c || c.used) return err('invalid_grant');
      c.used = true;
      if (f.get('client_id') !== c.clientId) return err('invalid_client', 401);
      if (f.get('redirect_uri') !== c.redirectUri) return err('invalid_grant');
      const challenge = b64u(crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest());
      if (challenge !== c.challenge) return err('invalid_grant');
      return this.json(res, 200, this.issueTokens(c.clientId, c.nonce));
    }
    if (f.get('grant_type') === 'refresh_token') {
      this.refreshCount++;
      if (f.has('scope')) return err('invalid_scope');
      const rt = this.refreshTokens.get(f.get('refresh_token') ?? '');
      if (this.refreshDelayMs) await new Promise((r) => setTimeout(r, this.refreshDelayMs));
      if (!rt) return err('invalid_grant');
      if (!rt.valid) return err('refresh_token_reused');
      if (f.get('client_id') !== rt.clientId || f.get('client_id') === 'dynamic_agent_client') return err('invalid_client', 401);
      rt.valid = false; // rotation
      const t = this.issueTokens(rt.clientId, undefined);
      delete (t as Record<string, unknown>).id_token;
      return this.json(res, 200, t);
    }
    return err('unsupported_grant_type');
  }

  // ------------------------------------------------------------------ /v1/responses

  private nextScenario(): Scenario {
    if (this.script.length > 1) return this.script.shift()!;
    return this.script[0] ?? { kind: 'text', chunks: ['Hello', ', world!'] };
  }

  private responses(body: Record<string, unknown>, res: http.ServerResponse) {
    const apiErr = (status: number, code: string, message: string, param?: string) =>
      this.json(res, status, { error: { type: 'invalid_request_error', code, message, param: param ?? null } }, { 'x-request-id': 'req_fake' });
    // Route rules from preview-limitations.
    if (body.store !== false || body.stream !== true) return apiErr(400, 'invalid_request', 'store:false and stream:true are required');
    for (const f of FAKE_REJECTED_FIELDS) if (f in body) return apiErr(400, 'subscription_sharing_unsupported_capability', `Unsupported field ${f}`, f);
    const input = body.input as Record<string, unknown>[];
    if (input.some((i) => i.role === 'system')) return apiErr(400, 'subscription_sharing_unsupported_capability', 'system messages', 'input');
    if (Array.isArray(body.tools) && (body.tools as Record<string, unknown>[]).some((t) => t.type === 'function')) {
      return apiErr(400, 'subscription_sharing_unsupported_capability', 'function tools must be in a namespace', 'tools');
    }
    const model = String(body.model);
    if (body.reasoning) {
      const sup = this.effortSupport[model];
      const r = body.reasoning as { effort?: string; summary?: string };
      if (sup === 'reject-all') return apiErr(400, 'subscription_sharing_unsupported_capability', 'reasoning is not supported', 'reasoning');
      if (r.effort !== undefined && (!sup || !sup.includes(r.effort))) return apiErr(400, 'subscription_sharing_unsupported_capability', `effort ${r.effort} unsupported`, 'reasoning.effort');
      if (r.summary !== undefined && this.summaryRejected.has(model)) return apiErr(400, 'subscription_sharing_unsupported_capability', 'reasoning summaries are not supported', 'reasoning.summary');
    }

    const sc = this.nextScenario();
    if (sc.kind === 'http') return this.json(res, sc.status, sc.body, { 'x-request-id': 'req_fake', ...sc.headers });

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-request-id': 'req_fake', ...this.responseHeaders });
    let seq = 0;
    const send = (ev: Record<string, unknown>) => res.write(`event: ${String(ev.type)}\ndata: ${JSON.stringify({ ...ev, sequence_number: seq++ })}\n\n`);
    const reportedModel = ('model' in sc && sc.model) ? sc.model : model;
    const createdModel = sc.kind === 'text' && sc.createdModel ? sc.createdModel : reportedModel;
    const respObj = (extra: Record<string, unknown>) => ({ id: 'resp_fake', object: 'response', model: createdModel, ...extra });
    send({ type: 'response.created', response: respObj({ status: 'in_progress', output: [] }) });

    const textItem = (text: string) => ({ id: `msg_${seq}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
    const streamText = (chunks: string[]) => { for (const c of chunks) send({ type: 'response.output_text.delta', item_id: 'msg', output_index: 0, content_index: 0, delta: c }); };
    const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 120 };

    switch (sc.kind) {
      case 'text': {
        (sc.summary ?? []).forEach((part, i) => {
          send({ type: 'response.reasoning_summary_part.added', item_id: 'rs_1', output_index: 0, summary_index: i, part: { type: 'summary_text', text: '' } });
          for (const d of part) send({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: i, delta: d });
          send({ type: 'response.reasoning_summary_text.done', item_id: 'rs_1', output_index: 0, summary_index: i, text: part.join('') });
        });
        if (sc.summaryDoneOnly) send({ type: 'response.reasoning_summary_text.done', item_id: 'rs_2', output_index: 0, summary_index: 0, text: sc.summaryDoneOnly });
        streamText(sc.chunks);
        const item = textItem(sc.chunks.join(''));
        send({ type: 'response.output_item.done', output_index: 0, item });
        send({ type: 'response.completed', response: { ...respObj({ status: 'completed', output: [item], usage: sc.usage ?? usage }), model: reportedModel } });
        return res.end();
      }
      case 'tools': {
        const output: Record<string, unknown>[] = [];
        if (sc.reasoning) output.push({ id: `rs_${seq}`, type: 'reasoning', summary: [], encrypted_content: `enc_${seq}`, status: 'completed' });
        if (sc.text) { streamText([sc.text]); output.push(textItem(sc.text)); }
        sc.calls.forEach((c, i) => output.push({
          id: `fc_${seq}_${i}`, type: 'function_call', status: 'completed', call_id: `call_${seq}_${i}`,
          name: c.name, namespace: c.namespace ?? 'assembly_line', arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args),
        }));
        output.forEach((item, i) => send({ type: 'response.output_item.done', output_index: i, item }));
        send({ type: 'response.completed', response: respObj({ status: 'completed', output, usage }) });
        return res.end();
      }
      case 'failed':
        streamText(sc.chunks ?? []);
        send({ type: 'response.failed', response: respObj({ status: 'failed', error: { code: sc.code, message: sc.message ?? sc.code, param: sc.param ?? null } }) });
        return res.end();
      case 'incomplete':
        send({ type: 'response.incomplete', response: respObj({ status: 'incomplete', incomplete_details: { reason: sc.reason ?? 'max_output_tokens' } }) });
        return res.end();
      case 'truncated':
        streamText(sc.chunks);
        return res.end();
      case 'hang':
        streamText(sc.chunks);
        return; // keep the connection open until the client aborts
    }
  }
}
