import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { FakeOpenAI, MemoryStore } from './fixtures/fake-openai.ts';
import { SiwcAuth, SECRET_KEYS, SiwcError, jwkThumbprintUri } from '../server/providers/siwc/oauth.ts';
import type { SignInResult } from '../server/providers/siwc/oauth.ts';

let fake: FakeOpenAI;
let store: MemoryStore;
let auth: SiwcAuth;

function makeAuth(extra: Partial<ConstructorParameters<typeof SiwcAuth>[0]> = {}) {
  return new SiwcAuth({
    secrets: store, issuer: fake.base, discoveryUrl: fake.discoveryUrl, oauthPort: 0,
    revokeRetryDelayMs: 1, appName: 'Founders Office', ...extra,
  });
}

/** Acts as the browser: follows the authorize URL to the loopback callback. */
async function browse(authorizeUrl: string): Promise<{ status: number; html: string }> {
  const r1 = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(r1.status, 302, 'authorize should redirect');
  const loc = r1.headers.get('location')!;
  const r2 = await fetch(loc);
  return { status: r2.status, html: await r2.text() };
}

async function signIn(a = auth): Promise<SignInResult> {
  const { authorizeUrl, completion } = await a.beginSignIn();
  await browse(authorizeUrl);
  return completion;
}

beforeEach(async () => {
  fake = await new FakeOpenAI().start();
  store = new MemoryStore();
  auth = makeAuth();
});
afterEach(async () => {
  await auth.shutdown();
  await fake.stop();
});

test('full PKCE sign-in with dynamic registration', async () => {
  const { authorizeUrl, redirectUri, completion } = await auth.beginSignIn();
  const u = new URL(authorizeUrl);
  assert.equal(u.origin + u.pathname, `${fake.base}/api/accounts/authorize`);
  const q = u.searchParams;
  assert.equal(q.get('client_id'), 'dynamic_agent_client');
  assert.equal(q.get('agent_name_hint'), 'Founders Office');
  assert.match(q.get('ext_agent_host_id')!, /^urn:ietf:params:oauth:jwk-thumbprint:sha-256:[A-Za-z0-9_-]{43}$/);
  assert.equal(q.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
  assert.equal(q.get('resource'), 'https://api.openai.com/v1');
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.equal(q.get('redirect_uri'), redirectUri);
  assert.ok(!q.has('id_token_hint'));

  const page = await browse(authorizeUrl);
  assert.equal(page.status, 200);
  assert.match(page.html, /close this tab/);
  const result = await completion;
  assert.equal(result.status, 'signed_in');
  assert.ok(result.status === 'signed_in' && result.firstRegistration);

  // Code exchange used the issued client id, verifier and same redirect_uri.
  const ex = fake.tokenRequests[0];
  assert.equal(ex.get('grant_type'), 'authorization_code');
  assert.equal(ex.get('client_id'), 'oaiapp_fake123');
  assert.equal(ex.get('redirect_uri'), redirectUri);
  assert.equal(ex.get('resource'), 'https://api.openai.com/v1');
  assert.ok(!ex.has('client_secret'));

  assert.equal(store.data.get(SECRET_KEYS.clientId), 'oaiapp_fake123');
  assert.ok(store.data.get(SECRET_KEYS.refreshToken)?.startsWith('rt_'));
  assert.ok(store.data.get(SECRET_KEYS.hostKey));
  // Access token is not persisted anywhere.
  const token = await auth.getAccessToken();
  for (const v of store.data.values()) assert.ok(!v.includes(token));

  const st = await auth.status();
  assert.deepEqual({ ...st }, { signedIn: true, scopesOk: true, email: 'owner@example.com', plan: 'plus', registered: true, signInPending: false });

  // Listener is closed after the one-shot callback.
  await assert.rejects(fetch(redirectUri));
});

test('host id is a stable RFC 9278 JWK thumbprint URI of the persisted key', async () => {
  const id1 = await auth.hostId();
  const id2 = await makeAuth().hostId();
  assert.equal(id1, id2);
  const priv = JSON.parse(store.data.get(SECRET_KEYS.hostKey)!);
  const pub = crypto.createPublicKey({ key: priv, format: 'jwk' }).export({ format: 'jwk' });
  assert.equal(jwkThumbprintUri(pub), id1);
  // RFC 7638 §3.1 example
  const rfc = { kty: 'RSA', e: 'AQAB', n: '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw' };
  assert.equal(jwkThumbprintUri(rfc), 'urn:ietf:params:oauth:jwk-thumbprint:sha-256:NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs');
});

test('returning sign-in reuses issued client id, omits agent_name_hint, keeps host id', async () => {
  await signIn();
  const hostId = fake.authorizeRequests[0].get('ext_agent_host_id');
  fake.omitClientIdInCallback = true; // reauth callbacks may omit client_id
  const a2 = makeAuth();
  const r = await signIn(a2);
  assert.equal(r.status, 'signed_in');
  const q = fake.authorizeRequests[1];
  assert.equal(q.get('client_id'), 'oaiapp_fake123');
  assert.ok(!q.has('agent_name_hint'));
  assert.equal(q.get('ext_agent_host_id'), hostId);
  assert.equal(q.get('login_hint'), 'owner@example.com');
  assert.ok(!q.has('id_token_hint'), 'id_token_hint is opt-in');
  await a2.shutdown();
});

test('state mismatch is rejected and does not complete the sign-in', async () => {
  const { authorizeUrl, redirectUri, completion } = await auth.beginSignIn();
  const r = await fetch(`${redirectUri}?code=abc&state=forged&client_id=oaiapp_evil`);
  assert.equal(r.status, 400);
  await r.text();
  assert.equal(fake.tokenRequests.length, 0);
  assert.equal((await auth.status()).signedIn, false);
  // The genuine callback still works afterwards.
  await browse(authorizeUrl);
  assert.equal((await completion).status, 'signed_in');
});

test('callback with different client id on reauth is rejected', async () => {
  await signIn();
  fake.callbackClientIdOverride = 'oaiapp_other';
  const r = await signIn();
  assert.equal(r.status, 'error');
  assert.equal(r.status === 'error' && r.code, 'client_mismatch');
});

test('first registration without issued client id is incomplete', async () => {
  fake.omitClientIdInCallback = true;
  const r = await signIn();
  assert.equal(r.status === 'error' && r.code, 'registration_incomplete');
  assert.equal(fake.tokenRequests.length, 0);
});

test('access_denied → declined, no exchange', async () => {
  fake.authorizeError = 'access_denied';
  const r = await signIn();
  assert.equal(r.status, 'declined');
  assert.equal(fake.tokenRequests.length, 0);
});

test('missing chatgpt.tokens.use.direct scope: plan usage disabled, no access token handed out', async () => {
  fake.grantedScope = 'email offline_access openid profile resource.invoke';
  const r = await signIn();
  assert.equal(r.status, 'plan_not_enabled');
  const st = await auth.status();
  assert.equal(st.signedIn, true);
  assert.equal(st.scopesOk, false);
  await assert.rejects(auth.getAccessToken(), (e: unknown) => e instanceof SiwcError && e.code === 'plan_not_enabled');
});

test('forceConsent adds prompt=consent', async () => {
  const { authorizeUrl } = await auth.beginSignIn({ forceConsent: true });
  assert.equal(new URL(authorizeUrl).searchParams.get('prompt'), 'consent');
  auth.cancelSignIn();
});

test('ID token with wrong nonce / audience / signature is rejected', async () => {
  for (const mutate of [
    (c: Record<string, unknown>) => ({ ...c, nonce: 'wrong' }),
    (c: Record<string, unknown>) => ({ ...c, aud: ['oaiapp_someone_else'] }),
    (c: Record<string, unknown>) => ({ ...c, iss: 'https://evil.example' }),
    (c: Record<string, unknown>) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 3600 }),
  ]) {
    fake.idTokenClaims = mutate;
    const a = makeAuth();
    const r = await signIn(a);
    assert.equal(r.status === 'error' && r.code, 'id_token_invalid', JSON.stringify(r));
    assert.equal((await a.status()).signedIn, false);
    await a.shutdown();
  }
  // Tampered signature: re-sign with a different key by swapping the JWKS.
  fake.idTokenClaims = undefined;
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
  Object.assign(fake.pubJwk, other);
  const a = makeAuth();
  const r = await signIn(a);
  assert.equal(r.status === 'error' && r.code, 'id_token_invalid');
  await a.shutdown();
});

test('sign-in times out and closes the listener', async () => {
  const a = makeAuth({ signInTimeoutMs: 50 });
  const { redirectUri, completion } = await a.beginSignIn();
  assert.equal((await completion).status, 'timeout');
  await assert.rejects(fetch(redirectUri));
});

test('refresh rotates and persists the new refresh token before returning the access token', async () => {
  fake.accessTtlSeconds = 30; // inside the refresh margin → every get refreshes
  await signIn();
  const rt1 = store.data.get(SECRET_KEYS.refreshToken)!;
  const at1 = await auth.getAccessToken();
  assert.equal(fake.refreshCount, 1);
  const refreshReq = fake.tokenRequests.at(-1)!;
  assert.equal(refreshReq.get('grant_type'), 'refresh_token');
  assert.equal(refreshReq.get('client_id'), 'oaiapp_fake123');
  assert.equal(refreshReq.get('refresh_token'), rt1);
  assert.equal(refreshReq.get('resource'), 'https://api.openai.com/v1');
  assert.ok(!refreshReq.has('scope'));
  const rt2 = store.data.get(SECRET_KEYS.refreshToken)!;
  assert.notEqual(rt2, rt1);
  assert.ok(fake.accessTokens.has(at1));

  // A fresh process (new SiwcAuth on the same store) refreshes using the rotated token.
  const a2 = makeAuth();
  await a2.getAccessToken();
  assert.equal(fake.tokenRequests.at(-1)!.get('refresh_token'), rt2);
  assert.notEqual(store.data.get(SECRET_KEYS.refreshToken), rt2);
});

test('concurrent refreshes are serialized into one token request', async () => {
  await signIn();
  fake.refreshDelayMs = 50;
  const a2 = makeAuth(); // no access token in memory → must refresh
  const tokens = await Promise.all([a2.getAccessToken(), a2.getAccessToken(), a2.getAccessToken(), a2.refreshAfterReject('stale')]);
  assert.equal(fake.refreshCount, 1);
  assert.equal(new Set(tokens).size, 1);
  // A 401 on the current token forces exactly one more refresh, shared by concurrent callers.
  const [t1, t2] = await Promise.all([a2.refreshAfterReject(tokens[0]), a2.refreshAfterReject(tokens[0])]);
  assert.equal(t1, t2);
  assert.equal(fake.refreshCount, 2);
});

test('reused/invalid refresh token clears tokens and requires sign-in; keeps client id', async () => {
  await signIn();
  const a2 = makeAuth();
  await a2.getAccessToken(); // rotates; store now has rt2
  // Simulate another process still holding the old token: put rt1 back.
  const rt1 = fake.tokenRequests.at(-1)!.get('refresh_token')!;
  await store.set(SECRET_KEYS.refreshToken, rt1);
  const a4 = makeAuth();
  await assert.rejects(a4.getAccessToken(), (e: unknown) => e instanceof SiwcError && e.code === 'auth');
  assert.equal(store.data.get(SECRET_KEYS.refreshToken), undefined);
  assert.equal(store.data.get(SECRET_KEYS.clientId), 'oaiapp_fake123');
  const st = await a4.status();
  assert.equal(st.signedIn, false);
  assert.equal(st.needsSignIn, true);
});

test('sign-out revokes the refresh token and deletes token secrets but keeps registration', async () => {
  await signIn();
  const rt = store.data.get(SECRET_KEYS.refreshToken)!;
  const r = await auth.signOut();
  assert.equal(r.revoked, true);
  const rev = fake.revocations[0];
  assert.equal(rev.get('token'), rt);
  assert.equal(rev.get('token_type_hint'), 'refresh_token');
  assert.equal(rev.get('client_id'), 'oaiapp_fake123');
  for (const k of [SECRET_KEYS.refreshToken, SECRET_KEYS.idToken, SECRET_KEYS.account]) assert.equal(store.data.get(k), undefined);
  assert.equal(store.data.get(SECRET_KEYS.clientId), 'oaiapp_fake123');
  assert.ok(store.data.get(SECRET_KEYS.hostId));
  assert.equal((await auth.status()).signedIn, false);
  await assert.rejects(auth.getAccessToken(), (e: unknown) => e instanceof SiwcError && e.code === 'signed_out');
});

test('sign-out with revocation failing (5xx) still clears locally and reports unconfirmed', async () => {
  await signIn();
  fake.revokeStatus = 503;
  const r = await auth.signOut();
  assert.equal(r.revoked, false);
  assert.equal(fake.revocations.length, 3);
  assert.equal(store.data.get(SECRET_KEYS.refreshToken), undefined);
});

test('token values never appear in SiwcAuth error messages', async () => {
  await signIn();
  const rt = store.data.get(SECRET_KEYS.refreshToken)!;
  // Make the token endpoint echo the refresh token in its error description.
  const origFetch = globalThis.fetch;
  const a2 = makeAuth({
    fetch: async (input, init) => {
      if (String(input).includes('/oauth/token')) {
        return new Response(JSON.stringify({ error: 'server_error', error_description: `bad token ${rt}` }), { status: 500 });
      }
      return origFetch(input, init);
    },
  });
  const e = await a2.getAccessToken().then(() => undefined, (x: unknown) => x as SiwcError);
  assert.ok(e instanceof SiwcError);
  assert.ok(!e.message.includes(rt), e.message);
  assert.match(e.message, /\[redacted\]/);
  assert.equal(e.retryable, true);
  // Credentials kept on a transient failure.
  assert.equal(store.data.get(SECRET_KEYS.refreshToken), rt);
});
