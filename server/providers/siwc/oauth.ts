// Sign in with ChatGPT (SIWC), "ChatGPT plan usage" for locally run apps.
//
// Implemented from the public docs only (clean room w.r.t. the SIWC DevKit):
//   https://developers.openai.com/siwc/token-sharing-open-source            (host id, overview)
//   https://developers.openai.com/siwc/token-sharing-open-source/sign-in    (authorize, callback, exchange)
//   https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions (refresh, revoke)
//   https://developers.openai.com/siwc/token-sharing-open-source/token-reference
//   https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
//   https://developers.openai.com/siwc/website (discovery, JWKS, ID-token checks)
//
// Security rules: tokens never leave this process except to OpenAI's token/revocation
// endpoints (and the API via the adapter); they are never logged and are scrubbed from
// every error message this module produces.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SecretStore } from '../../secrets/store.ts';

type Jwk = crypto.webcrypto.JsonWebKey & { kid?: string; alg?: string };

export const DEFAULT_ISSUER = 'https://auth.openai.com';
export const DEFAULT_RESOURCE = 'https://api.openai.com/v1';
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const REQUESTED_SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
export const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
export const CALLBACK_PATH = '/auth/callback';
export const USAGE_SETTINGS_HINT = 'ChatGPT Settings → Usage';

const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_MARGIN_MS = 60 * 1000;
const CLOCK_SKEW_S = 30;

/** Refresh error codes after which the refresh token is unusable (errors-and-recovery). */
const UNUSABLE_REFRESH_CODES = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused',
]);

/** SecretStore keys. Access tokens are kept in memory only. */
export const SECRET_KEYS = {
  hostKey: 'siwc.host_key',       // private JWK (EC P-256) the host id is derived from
  hostId: 'siwc.host_id',         // urn:ietf:params:oauth:jwk-thumbprint:sha-256:...
  clientId: 'siwc.client_id',     // issued oaiapp_... client id
  refreshToken: 'siwc.refresh_token',
  idToken: 'siwc.id_token',       // retained for an optional id_token_hint
  account: 'siwc.account',        // JSON AccountRecord (identity + granted scopes)
} as const;

export class SiwcError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;
  constructor(code: string, message: string, opts: { retryable?: boolean; status?: number } = {}) {
    super(message);
    this.name = 'SiwcError';
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.status = opts.status;
  }
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  revocation_endpoint?: string;
}

interface AccountRecord {
  sub: string;
  email?: string;
  plan?: string;
  issuer: string;
  scopes: string[];
  savedAt: string;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  earliest_refresh_at?: number | string;
}

export type SignInResult =
  | { status: 'signed_in'; email?: string; scopesOk: true; firstRegistration: boolean }
  | { status: 'plan_not_enabled'; email?: string; scopesOk: false; firstRegistration: boolean }
  | { status: 'declined' }
  | { status: 'cancelled' }
  | { status: 'timeout' }
  | { status: 'error'; code: string; message: string };

export interface SiwcStatus {
  signedIn: boolean;
  /** The granted scopes include chatgpt.tokens.use.direct (plan usage allowed). */
  scopesOk: boolean;
  email?: string;
  plan?: string;
  /** An issued client id is saved (later sign-ins reuse it). */
  registered: boolean;
  signInPending: boolean;
  /** Set when credentials were cleared after a terminal refresh error. */
  needsSignIn?: boolean;
}

export interface BeginSignInOptions {
  /** Re-request consent (OAuth prompt=consent), e.g. to enable plan usage after a decline. */
  forceConsent?: boolean;
  /**
   * Send the retained ID token as id_token_hint (skips the account selector). Off by
   * default because the authorize URL is handed to a browser; only enable when this
   * process opens the system browser itself and the URL is never logged or returned.
   */
  includeIdTokenHint?: boolean;
}

export interface SiwcAuthOptions {
  secrets: SecretStore;
  /** agent_name_hint for first registration. Use the real app name consistently. */
  appName?: string;
  /** Loopback port (config.oauthPort, default 1455). 0 = ephemeral. Falls back to an ephemeral port if busy. */
  oauthPort?: number;
  issuer?: string;
  /** Defaults to `${issuer}/.well-known/openid-configuration`. */
  discoveryUrl?: string;
  resource?: string;
  fetch?: typeof fetch;
  signInTimeoutMs?: number;
  now?: () => number;
  /** Base delay for revocation retries (ms). */
  revokeRetryDelayMs?: number;
}

const b64url = (buf: Buffer) => buf.toString('base64url');
const randomToken = (bytes = 32) => b64url(crypto.randomBytes(bytes));

function parseScopes(raw: string | null | undefined): string[] {
  return (raw ?? '').split(/[\s+]+/).filter(Boolean);
}

function toMillis(v: number | string | undefined): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const n = Number(v);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

/** RFC 7638 thumbprint of an EC/RSA/OKP public JWK, as an RFC 9278 URI. */
export function jwkThumbprintUri(jwk: Jwk): string {
  let members: Record<string, unknown>;
  if (jwk.kty === 'EC') members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
  else if (jwk.kty === 'RSA') members = { e: jwk.e, kty: jwk.kty, n: jwk.n };
  else if (jwk.kty === 'OKP') members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  else throw new Error(`unsupported JWK kty ${String(jwk.kty)}`);
  const tp = b64url(crypto.createHash('sha256').update(JSON.stringify(members)).digest());
  return `urn:ietf:params:oauth:jwk-thumbprint:sha-256:${tp}`;
}

function callbackPage(message: string): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Founders Office</title>'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    + '<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0">'
    + `<p>${message}</p></body></html>`;
}

interface PendingAttempt {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  /** The client id sent in the authorize request (dynamic_agent_client for first registration). */
  requestClientId: string;
  savedClientId?: string;
  server: http.Server;
  timer: NodeJS.Timeout;
  finish: (r: SignInResult) => void;
  done: boolean;
  /** A callback with the right state arrived; later callbacks are refused. */
  consumed: boolean;
}

export class SiwcAuth extends EventEmitter {
  private readonly secrets: SecretStore;
  private readonly appName: string;
  private readonly oauthPort: number;
  private readonly issuer: string;
  private readonly discoveryUrl: string;
  private readonly resource: string;
  private readonly fetchImpl: typeof fetch;
  private readonly signInTimeoutMs: number;
  private readonly now: () => number;
  private readonly revokeRetryDelayMs: number;

  private discovery?: Promise<Discovery>;
  private jwks?: { keys: Jwk[] };
  private loaded?: Promise<void>;
  private account?: AccountRecord;
  private refreshToken?: string;
  private clientId?: string;
  private needsSignIn = false;
  private access?: { token: string; expiresAt: number; earliestRefreshAt?: number };
  private refreshing?: Promise<string>;
  private pending?: PendingAttempt;
  /** Every secret value this instance has seen; scrubbed from error messages. */
  private readonly sensitive = new Set<string>();

  constructor(opts: SiwcAuthOptions) {
    super();
    this.secrets = opts.secrets;
    this.appName = opts.appName ?? 'Founders Office';
    this.oauthPort = opts.oauthPort ?? 1455;
    this.issuer = (opts.issuer ?? DEFAULT_ISSUER).replace(/\/+$/, '');
    this.discoveryUrl = opts.discoveryUrl ?? `${this.issuer}/.well-known/openid-configuration`;
    this.resource = opts.resource ?? DEFAULT_RESOURCE;
    this.fetchImpl = opts.fetch ?? fetch;
    this.signInTimeoutMs = opts.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
    this.revokeRetryDelayMs = opts.revokeRetryDelayMs ?? 500;
  }

  // ---------------------------------------------------------------- redaction

  private remember(...values: (string | undefined)[]) {
    for (const v of values) if (v && v.length >= 8) this.sensitive.add(v);
  }

  /** Removes any token this instance knows about from a string. */
  redact(text: string): string {
    let out = text;
    for (const s of this.sensitive) if (out.includes(s)) out = out.split(s).join('[redacted]');
    return out;
  }

  private err(code: string, message: string, opts: { retryable?: boolean; status?: number } = {}) {
    return new SiwcError(code, this.redact(message), opts);
  }

  // ---------------------------------------------------------------- persistence

  private ensureLoaded(): Promise<void> {
    this.loaded ??= (async () => {
      const [acct, rt, cid] = await Promise.all([
        this.secrets.get(SECRET_KEYS.account),
        this.secrets.get(SECRET_KEYS.refreshToken),
        this.secrets.get(SECRET_KEYS.clientId),
      ]);
      if (acct) { try { this.account = JSON.parse(acct) as AccountRecord; } catch { /* corrupt: treat as signed out */ } }
      this.refreshToken = rt;
      this.clientId = cid;
      this.remember(rt);
    })();
    return this.loaded;
  }

  /** Stable per-host id, created once before the first sign-in and persisted. */
  async hostId(): Promise<string> {
    const existing = await this.secrets.get(SECRET_KEYS.hostId);
    if (existing) return existing;
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const id = jwkThumbprintUri(publicKey.export({ format: 'jwk' }));
    await this.secrets.set(SECRET_KEYS.hostKey, JSON.stringify(privateKey.export({ format: 'jwk' })));
    await this.secrets.set(SECRET_KEYS.hostId, id);
    return id;
  }

  // ---------------------------------------------------------------- discovery / JWKS

  private getDiscovery(): Promise<Discovery> {
    this.discovery ??= (async () => {
      let res: Response;
      try {
        res = await this.fetchImpl(this.discoveryUrl, { headers: { accept: 'application/json' } });
      } catch (e) {
        throw this.err('network', `Could not reach the OpenAI sign-in service: ${(e as Error).message}`, { retryable: true });
      }
      if (!res.ok) throw this.err('discovery_failed', `OpenAI sign-in discovery returned HTTP ${res.status}`, { retryable: true, status: res.status });
      const doc = await res.json() as Discovery;
      if (doc.issuer !== this.issuer) throw this.err('discovery_failed', 'OpenAI discovery document names an unexpected issuer');
      for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
        if (typeof doc[k] !== 'string') throw this.err('discovery_failed', `OpenAI discovery document lacks ${k}`);
      }
      return doc;
    })();
    this.discovery.catch(() => { this.discovery = undefined; });
    return this.discovery;
  }

  private async loadJwks(doc: Discovery, force: boolean): Promise<Jwk[]> {
    if (this.jwks && !force) return this.jwks.keys;
    const res = await this.fetchImpl(doc.jwks_uri, { headers: { accept: 'application/json' } });
    if (!res.ok) throw this.err('id_token_invalid', `Could not load OpenAI signing keys (HTTP ${res.status})`, { retryable: true });
    const body = await res.json() as { keys?: Jwk[] };
    if (!Array.isArray(body.keys)) throw this.err('id_token_invalid', 'OpenAI JWKS has no keys');
    this.jwks = { keys: body.keys };
    return body.keys;
  }

  /** Verifies signature (JWKS), iss, aud, exp, nonce; returns the claims. */
  private async verifyIdToken(doc: Discovery, idToken: string, clientId: string, nonce: string): Promise<Record<string, unknown>> {
    const parts = idToken.split('.');
    if (parts.length !== 3) throw this.err('id_token_invalid', 'ID token is malformed');
    let header: { alg?: string; kid?: string };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch { throw this.err('id_token_invalid', 'ID token is malformed'); }
    if (header.alg !== 'RS256' && header.alg !== 'ES256') throw this.err('id_token_invalid', `ID token uses unsupported alg ${String(header.alg)}`);

    const pick = (keys: Jwk[]) => keys.filter((k) =>
      (header.kid === undefined || (k as { kid?: string }).kid === header.kid)
      && (k.use === undefined || k.use === 'sig')
      && ((k as { alg?: string }).alg === undefined || (k as { alg?: string }).alg === header.alg)
      && (header.alg === 'RS256' ? k.kty === 'RSA' : k.kty === 'EC'));
    let candidates = pick(await this.loadJwks(doc, false));
    if (candidates.length === 0) candidates = pick(await this.loadJwks(doc, true)); // key rotation
    if (candidates.length === 0) throw this.err('id_token_invalid', 'No OpenAI signing key matches the ID token');

    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const sig = Buffer.from(parts[2], 'base64url');
    const ok = candidates.some((jwk) => {
      try {
        const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        return header.alg === 'ES256'
          ? crypto.verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig)
          : crypto.verify('sha256', data, key, sig);
      } catch { return false; }
    });
    if (!ok) throw this.err('id_token_invalid', 'ID token signature is invalid');

    const nowS = Math.floor(this.now() / 1000);
    if (claims.iss !== doc.issuer) throw this.err('id_token_invalid', 'ID token issuer mismatch');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(clientId)) throw this.err('id_token_invalid', 'ID token audience mismatch');
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < nowS) throw this.err('id_token_invalid', 'ID token is expired');
    if (typeof claims.iat !== 'number') throw this.err('id_token_invalid', 'ID token lacks iat');
    if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > nowS) throw this.err('id_token_invalid', 'ID token is not yet valid');
    if (claims.nonce !== nonce) throw this.err('id_token_invalid', 'ID token nonce mismatch');
    if (typeof claims.sub !== 'string' || !claims.sub) throw this.err('id_token_invalid', 'ID token has no subject');
    return claims;
  }

  // ---------------------------------------------------------------- token endpoint

  private async tokenRequest(doc: Discovery, form: Record<string, string>): Promise<TokenResponse> {
    this.remember(form.refresh_token, form.code, form.code_verifier);
    let res: Response;
    try {
      res = await this.fetchImpl(doc.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
      });
    } catch (e) {
      throw this.err('network', `Could not reach the OpenAI token endpoint: ${(e as Error).message}`, { retryable: true });
    }
    const text = await res.text().catch(() => '');
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON */ }
    if (!res.ok || typeof json.access_token !== 'string') {
      const code = typeof json.error === 'string' ? json.error
        : (json.error && typeof json.error === 'object' && typeof (json.error as { code?: unknown }).code === 'string')
          ? (json.error as { code: string }).code : `http_${res.status}`;
      const desc = typeof json.error_description === 'string' ? json.error_description
        : typeof json.detail === 'string' ? json.detail : '';
      throw this.err(code, `OpenAI token endpoint error (${code})${desc ? `: ${desc.slice(0, 200)}` : ''}`,
        { status: res.status, retryable: res.status >= 500 });
    }
    const t = json as TokenResponse;
    this.remember(t.access_token, t.refresh_token, t.id_token);
    return t;
  }

  // ---------------------------------------------------------------- sign-in

  /**
   * Starts a sign-in attempt: starts the one-shot loopback listener on 127.0.0.1, then
   * returns the authorize URL for the system browser. `completion` resolves (never
   * rejects) when the attempt ends; a 'signin' event with the same result is emitted.
   */
  async beginSignIn(opts: BeginSignInOptions = {}): Promise<{ authorizeUrl: string; redirectUri: string; completion: Promise<SignInResult> }> {
    await this.ensureLoaded();
    this.cancelSignIn();
    const doc = await this.getDiscovery();
    const hostId = await this.hostId();
    const savedClientId = this.clientId;

    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken(48); // 64 chars, within RFC 7636's 43..128
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());

    let finish!: (r: SignInResult) => void;
    const completion = new Promise<SignInResult>((resolve) => { finish = resolve; });

    const server = http.createServer((req, res) => { void this.onCallback(req, res); });
    const port = await listenLoopback(server, this.oauthPort);
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

    const attempt: PendingAttempt = {
      state, nonce, verifier, redirectUri,
      requestClientId: savedClientId ?? DYNAMIC_CLIENT_ID,
      savedClientId,
      server,
      timer: setTimeout(() => this.endAttempt(attempt, { status: 'timeout' }), this.signInTimeoutMs),
      finish, done: false, consumed: false,
    };
    this.pending = attempt;

    const params = new URLSearchParams({
      client_id: attempt.requestClientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: REQUESTED_SCOPES,
      resource: this.resource,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      ext_agent_host_id: hostId,
    });
    if (!savedClientId) {
      params.set('agent_name_hint', this.appName);
    } else {
      if (this.account?.email) params.set('login_hint', this.account.email);
      if (opts.includeIdTokenHint) {
        const idt = await this.secrets.get(SECRET_KEYS.idToken);
        if (idt) { this.remember(idt); params.set('id_token_hint', idt); }
      }
    }
    if (opts.forceConsent) params.set('prompt', 'consent');
    return { authorizeUrl: `${doc.authorization_endpoint}?${params.toString()}`, redirectUri, completion };
  }

  /** Cancels a pending sign-in attempt (closes the listener). */
  cancelSignIn(): void {
    if (this.pending) this.endAttempt(this.pending, { status: 'cancelled' });
  }

  private endAttempt(attempt: PendingAttempt, result: SignInResult) {
    if (attempt.done) return;
    attempt.done = true;
    clearTimeout(attempt.timer);
    attempt.server.close();
    attempt.server.closeAllConnections();
    if (this.pending === attempt) this.pending = undefined;
    attempt.finish(result);
    this.emit('signin', result);
  }

  private async onCallback(req: http.IncomingMessage, res: http.ServerResponse) {
    const attempt = this.pending;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status: number, msg: string) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      res.end(callbackPage(msg));
    };
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH || !attempt || attempt.done || attempt.consumed) {
      res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Not found');
      return;
    }
    const q = url.searchParams;
    if (!q.get('state') || !timingSafeEqualStr(q.get('state')!, attempt.state)) {
      // Stale or forged callback: reject it, keep waiting for the real one.
      send(400, 'This sign-in link is not valid any more. Return to Founders Office and try again.');
      return;
    }
    // From here on the attempt is consumed; the listener is one-shot.
    attempt.consumed = true;
    const error = q.get('error');
    if (error) {
      send(200, 'Sign-in was not completed. You can close this tab.');
      this.endAttempt(attempt, error === 'access_denied'
        ? { status: 'declined' }
        : { status: 'error', code: 'oauth_error', message: `ChatGPT sign-in failed (${error.slice(0, 64)})` });
      return;
    }
    const code = q.get('code');
    if (!code) {
      send(400, 'Sign-in did not return an authorization code. You can close this tab.');
      this.endAttempt(attempt, { status: 'error', code: 'oauth_error', message: 'Callback had no authorization code' });
      return;
    }
    this.remember(code);
    let result: SignInResult;
    try {
      result = await this.completeSignIn(attempt, code, q.get('client_id') ?? undefined, q.get('scope') ?? undefined);
    } catch (e) {
      const se = e instanceof SiwcError ? e : this.err('error', (e as Error).message);
      result = { status: 'error', code: se.code, message: this.redact(se.message) };
    }
    send(200, result.status === 'signed_in'
      ? 'You are signed in. You can close this tab and return to Founders Office.'
      : result.status === 'plan_not_enabled'
        ? 'Signed in, but ChatGPT plan usage was not granted. You can close this tab.'
        : 'Sign-in did not complete. You can close this tab and return to Founders Office.');
    this.endAttempt(attempt, result);
  }

  private async completeSignIn(attempt: PendingAttempt, code: string, returnedClientId: string | undefined, callbackScope: string | undefined): Promise<SignInResult> {
    let clientId: string;
    const firstRegistration = !attempt.savedClientId;
    if (firstRegistration) {
      if (!returnedClientId || returnedClientId === DYNAMIC_CLIENT_ID) {
        return { status: 'error', code: 'registration_incomplete', message: 'ChatGPT did not return an issued client id; registration is incomplete. Try again.' };
      }
      clientId = returnedClientId;
      // Retain the issued id before exchanging the code so a failed exchange can retry with it.
      await this.secrets.set(SECRET_KEYS.clientId, clientId);
      this.clientId = clientId;
    } else {
      clientId = attempt.savedClientId!;
      if (returnedClientId && returnedClientId !== clientId) {
        return { status: 'error', code: 'client_mismatch', message: 'ChatGPT returned a different app registration than expected; sign-in rejected.' };
      }
    }

    const doc = await this.getDiscovery();
    const tokens = await this.tokenRequest(doc, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: attempt.verifier,
      redirect_uri: attempt.redirectUri,
      resource: this.resource,
    });
    if (!tokens.id_token) throw this.err('id_token_invalid', 'OpenAI did not return an ID token');
    const claims = await this.verifyIdToken(doc, tokens.id_token, clientId, attempt.nonce);
    const sub = claims.sub as string;
    if (this.account && !firstRegistration && this.account.sub !== sub) {
      return { status: 'error', code: 'account_mismatch', message: 'You signed in with a different ChatGPT account than the saved one; credentials were not replaced.' };
    }

    // Use the token response's granted scopes; fall back to the callback's scope value.
    const scopes = parseScopes(tokens.scope ?? callbackScope);
    const scopesOk = scopes.includes(PLAN_SCOPE);
    const authNs = claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
    const plan = typeof authNs?.chatgpt_plan_type === 'string' ? authNs.chatgpt_plan_type : undefined;
    const account: AccountRecord = {
      sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      plan,
      issuer: doc.issuer,
      scopes,
      savedAt: new Date(this.now()).toISOString(),
    };

    // Persist the refresh token and identity before the access token is usable.
    if (tokens.refresh_token) await this.secrets.set(SECRET_KEYS.refreshToken, tokens.refresh_token);
    else await this.secrets.delete(SECRET_KEYS.refreshToken);
    await this.secrets.set(SECRET_KEYS.idToken, tokens.id_token);
    await this.secrets.set(SECRET_KEYS.account, JSON.stringify(account));
    this.account = account;
    this.refreshToken = tokens.refresh_token;
    this.needsSignIn = false;
    this.setAccess(tokens);

    return scopesOk
      ? { status: 'signed_in', email: account.email, scopesOk: true, firstRegistration }
      : { status: 'plan_not_enabled', email: account.email, scopesOk: false, firstRegistration };
  }

  private setAccess(t: TokenResponse) {
    this.access = {
      token: t.access_token!,
      expiresAt: this.now() + (typeof t.expires_in === 'number' ? t.expires_in : 3600) * 1000,
      earliestRefreshAt: toMillis(t.earliest_refresh_at),
    };
  }

  // ---------------------------------------------------------------- access tokens

  /** A valid access token for plan usage; refreshes (serialized) when near expiry. */
  async getAccessToken(): Promise<string> {
    await this.ensureLoaded();
    this.assertUsable();
    const a = this.access;
    const now = this.now();
    if (a && now < a.expiresAt - REFRESH_MARGIN_MS) return a.token;
    if (a && a.earliestRefreshAt && now < a.earliestRefreshAt && now < a.expiresAt) return a.token;
    return this.refreshSerialized(a?.token);
  }

  /**
   * Called after the API rejected `rejected` with 401. Refreshes once unless another
   * caller already replaced that token, in which case the newer token is returned.
   */
  async refreshAfterReject(rejected: string): Promise<string> {
    await this.ensureLoaded();
    this.assertUsable();
    if (this.access && this.access.token !== rejected && this.now() < this.access.expiresAt) return this.access.token;
    return this.refreshSerialized(rejected);
  }

  private assertUsable() {
    if (!this.account || !this.refreshToken) {
      throw new SiwcError('signed_out', this.needsSignIn
        ? 'Your ChatGPT sign-in has expired. Sign in with ChatGPT again.'
        : 'Not signed in with ChatGPT.');
    }
    if (!this.account.scopes.includes(PLAN_SCOPE)) {
      throw new SiwcError('plan_not_enabled', `ChatGPT plan usage was not granted (missing ${PLAN_SCOPE}). Sign in again and allow plan usage.`);
    }
  }

  private refreshSerialized(staleToken: string | undefined): Promise<string> {
    if (this.refreshing) return this.refreshing;
    // Another refresh may have completed between the caller's check and now.
    if (this.access && this.access.token !== staleToken && this.now() < this.access.expiresAt - REFRESH_MARGIN_MS) {
      return Promise.resolve(this.access.token);
    }
    const p = this.doRefresh().finally(() => { if (this.refreshing === p) this.refreshing = undefined; });
    this.refreshing = p;
    return p;
  }

  private async doRefresh(): Promise<string> {
    const clientId = this.clientId;
    const refreshToken = this.refreshToken;
    if (!clientId || !refreshToken) throw new SiwcError('signed_out', 'Not signed in with ChatGPT.');
    const doc = await this.getDiscovery();
    let tokens: TokenResponse;
    try {
      // Omit `scope` to retain the grant (profiles-and-sessions).
      tokens = await this.tokenRequest(doc, {
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
        resource: this.resource,
      });
    } catch (e) {
      if (e instanceof SiwcError && (UNUSABLE_REFRESH_CODES.has(e.code))) {
        await this.clearTokens();
        this.needsSignIn = true;
        throw new SiwcError('auth', 'Your ChatGPT sign-in is no longer valid. Sign in with ChatGPT again.', { status: e.status });
      }
      if (e instanceof SiwcError && e.code === 'invalid_client') {
        throw new SiwcError('invalid_client', 'OpenAI no longer recognizes this app registration. Sign out and sign in again.', { status: e.status });
      }
      // Network or server trouble: keep credentials.
      throw e;
    }
    // Persist the rotated refresh token BEFORE the new access token is used.
    if (tokens.refresh_token && tokens.refresh_token !== refreshToken) {
      this.refreshToken = tokens.refresh_token; // keep in memory even if persisting fails
      try {
        await this.secrets.set(SECRET_KEYS.refreshToken, tokens.refresh_token);
      } catch (e) {
        throw this.err('storage', `Could not save the renewed ChatGPT credentials: ${(e as Error).message}`, { retryable: true });
      }
    }
    if (tokens.scope && this.account) {
      this.account = { ...this.account, scopes: parseScopes(tokens.scope), savedAt: new Date(this.now()).toISOString() };
      await this.secrets.set(SECRET_KEYS.account, JSON.stringify(this.account));
    }
    this.setAccess(tokens);
    this.assertUsable();
    return this.access!.token;
  }

  private async clearTokens() {
    this.access = undefined;
    this.refreshToken = undefined;
    this.account = undefined;
    await this.secrets.delete(SECRET_KEYS.refreshToken);
    await this.secrets.delete(SECRET_KEYS.idToken);
    await this.secrets.delete(SECRET_KEYS.account);
  }

  // ---------------------------------------------------------------- sign-out / status

  /**
   * Revokes the renewable session (best effort, bounded retries on network/5xx) and
   * deletes the tokens. The issued client id and host id are retained, as the docs
   * require, so a later sign-in reuses the same registration.
   */
  async signOut(): Promise<{ revoked: boolean }> {
    await this.ensureLoaded();
    this.cancelSignIn();
    if (this.refreshing) await this.refreshing.catch(() => undefined);
    const rt = this.refreshToken;
    const cid = this.clientId;
    let revoked = !rt;
    if (rt && cid) {
      try {
        const doc = await this.getDiscovery();
        if (doc.revocation_endpoint) {
          for (let i = 0; i < 3 && !revoked; i++) {
            try {
              const res = await this.fetchImpl(doc.revocation_endpoint, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ token: rt, token_type_hint: 'refresh_token', client_id: cid }).toString(),
              });
              await res.arrayBuffer().catch(() => undefined);
              if (res.ok) revoked = true;
              else if (res.status < 500) break;
            } catch { /* network: retry */ }
            if (!revoked && i < 2) await new Promise((r) => setTimeout(r, this.revokeRetryDelayMs * 2 ** i));
          }
        }
      } catch { /* discovery failed: sign out locally anyway */ }
    }
    await this.clearTokens();
    this.needsSignIn = false;
    return { revoked };
  }

  async status(): Promise<SiwcStatus> {
    await this.ensureLoaded();
    const signedIn = !!this.account && !!this.refreshToken;
    return {
      signedIn,
      scopesOk: signedIn && this.account!.scopes.includes(PLAN_SCOPE),
      email: signedIn ? this.account!.email : undefined,
      plan: signedIn ? this.account!.plan : undefined,
      registered: !!this.clientId,
      signInPending: !!this.pending,
      ...(this.needsSignIn ? { needsSignIn: true } : {}),
    };
  }

  /** Closes any pending listener. */
  async shutdown(): Promise<void> {
    this.cancelSignIn();
  }
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Listens on 127.0.0.1:<port>; if the preferred port is busy, uses an ephemeral one (docs allow only the port to vary). */
function listenLoopback(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = (p: number) => {
      const onError = (e: NodeJS.ErrnoException) => {
        if (e.code === 'EADDRINUSE' && p !== 0) attempt(0);
        else reject(e);
      };
      server.once('error', onError);
      server.listen(p, '127.0.0.1', () => {
        server.off('error', onError);
        resolve((server.address() as AddressInfo).port);
      });
    };
    attempt(port);
  });
}
