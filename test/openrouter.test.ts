import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeOpenRouter, DEFAULT_KEY_DATA } from './fixtures/fake-openrouter.ts';
import { MemoryStore } from './fixtures/fake-openai.ts';
import { OpenRouterAccount, SECRET_API_KEY, SECRET_MANAGEMENT_KEY } from '../server/providers/openrouter/account.ts';
import { OpenRouterAdapter, FORBIDDEN_FIELDS, NO_KEY_DETAIL, perMillion } from '../server/providers/openrouter/adapter.ts';
import { registerOpenRouterRoutes } from '../server/http/api-openrouter.ts';
import { Router, startServer } from '../server/http/server.ts';
import { EventBus } from '../server/core/events.ts';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import type { TurnEvent, TurnRequest, ToolCall } from '../server/providers/types.ts';

const KEY = 'sk-or-v1-TESTKEYabcdef0123456789';
const MGMT = 'sk-or-v1-MGMTKEYzyxwvu9876543210';

let fake: FakeOpenRouter;
let secrets: MemoryStore;
let account: OpenRouterAccount;
let adapter: OpenRouterAdapter;
let clock: number;

function req(extra: Partial<TurnRequest> = {}): TurnRequest {
  return {
    sessionKey: 'd1:or', model: 'openai/gpt-test', instructions: 'You are GPT in Assembly Line.',
    input: [{ role: 'user', text: '[Owner]: hi' }, { role: 'assistant', text: '[GPT]: hello' }, { role: 'user', text: '[Owner]: go on' }],
    ...extra,
  };
}

async function collect(it: AsyncIterable<TurnEvent>, onEvent?: (e: TurnEvent) => void): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const e of it) { out.push(e); onEvent?.(e); }
  return out;
}

function terminal(evs: TurnEvent[]) {
  const t = evs.filter((e) => e.type === 'done' || e.type === 'error' || e.type === 'cancelled');
  assert.equal(t.length, 1, `exactly one terminal event, got ${JSON.stringify(evs.map((e) => e.type))}`);
  assert.equal(evs.at(-1), t[0], 'terminal event is last');
  return t[0];
}

const tool = { name: 'search_history', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } };

beforeEach(async () => {
  fake = await new FakeOpenRouter().start();
  fake.keys.set(KEY, { ...DEFAULT_KEY_DATA });
  secrets = new MemoryStore();
  account = new OpenRouterAccount({ secrets, baseUrl: fake.apiBase });
  clock = Date.parse('2026-10-29T12:00:00Z');
  adapter = new OpenRouterAdapter({ account, now: () => clock });
});
afterEach(async () => {
  await adapter.shutdown();
  await fake.stop();
});

async function withKey() { await account.setKey(KEY); }

// ---------------------------------------------------------------- status / models

test('status: not ready without a key; ready shows label and limit from GET /key', async () => {
  const s0 = await adapter.status();
  assert.deepEqual(s0, { provider: 'openrouter', ready: false, detail: NO_KEY_DETAIL });
  assert.equal(fake.keyRequests, 0);
  await withKey();
  const s = await adapter.status();
  assert.equal(s.ready, true);
  assert.equal(s.account, 'Key "Assembly Line test" · limit $10, $7.5 remaining (resets monthly)');
  assert.ok(!JSON.stringify(s).includes(KEY));
});

test('perMillion shifts the decimal exactly', () => {
  assert.equal(perMillion('0.00000125'), '1.25');
  assert.equal(perMillion('0.00001'), '10');
  assert.equal(perMillion('0.0000002'), '0.2');
  assert.equal(perMillion('0'), '0');
  assert.equal(perMillion('0.000000000123'), '0.000123');
  assert.equal(perMillion('15'), '15000000');
  assert.equal(perMillion(1e-7), '0.1');
  assert.equal(perMillion('-1'), '-1000000');
  assert.equal(perMillion('n/a'), undefined);
  assert.equal(perMillion(undefined), undefined);
});

test('listModels: price per 1M, context, tool support, efforts; cached with TTL; no key sent', async () => {
  await withKey();
  const cat = await adapter.listModels();
  assert.equal(cat.provider, 'openrouter');
  assert.equal(cat.source, 'provider');
  assert.deepEqual(cat.models.map((m) => [m.id, m.displayName]),
    [['openai/gpt-test', 'OpenAI: GPT Test'], ['meta/plain-model', 'Meta: Plain'], ['openrouter/auto', 'Auto Router']]);
  const [gpt, plain, auto] = cat.models;
  assert.deepEqual(gpt.notes, [
    '$1.25 / 1M input tokens · $10 / 1M output tokens (OpenRouter list price)', 'Context: 400000 tokens',
    'Tools: supported', 'Billed to your OpenRouter credits',
  ]);
  assert.deepEqual(gpt.efforts, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(plain.notes![0], '$0.2 / 1M input tokens · $0.6 / 1M output tokens (OpenRouter list price)');
  assert.equal(plain.notes![2], 'Tools: not supported');
  assert.deepEqual(plain.efforts, []);
  assert.match(auto.notes![0], /input price not fixed \(OpenRouter reports -1\)/);
  assert.equal(auto.notes![2], 'Tool support not reported');
  assert.equal(auto.efforts, undefined);
  assert.deepEqual(fake.modelsAuth, [undefined]);

  await adapter.listModels();
  assert.equal(fake.modelsRequests, 1, 'cached');
  clock += 11 * 60_000;
  await adapter.listModels();
  assert.equal(fake.modelsRequests, 2, 'TTL expired');
  await adapter.listModels({ refresh: true });
  assert.equal(fake.modelsRequests, 3, 'refresh refetches');
});

// ---------------------------------------------------------------- turns

test('streams text; body has system+input, usage include, no models/route/provider; usage+cost and limits', async () => {
  await withKey();
  const evs = await collect(adapter.runTurn(req()));
  const t = terminal(evs);
  assert.deepEqual(t, { type: 'done', text: 'Hello world' });
  assert.deepEqual(evs.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta), ['Hello', ' world']);
  assert.deepEqual(evs.find((e) => e.type === 'model'), { type: 'model', reported: 'openai/gpt-test' });
  assert.deepEqual(evs.find((e) => e.type === 'usage'), { type: 'usage', usage: {
    inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, reasoningTokens: 5, costUsd: 0.00042 } });
  const limits = evs.find((e) => e.type === 'limits') as Extract<TurnEvent, { type: 'limits' }>;
  assert.equal(limits.limits.status, 'allowed');
  assert.deepEqual(limits.limits.windows, [{ name: 'key_limit_monthly', utilization: 0.25 }]);
  assert.deepEqual(limits.limits.raw, { limit: 10, limit_remaining: 7.5, limit_reset: 'monthly', usage: 2.5,
    usage_daily: 0.25, usage_weekly: 1, usage_monthly: 2.5, is_free_tier: false });
  assert.ok(evs.findIndex((e) => e.type === 'limits') < evs.findIndex((e) => e.type === 'text'), 'limits checked before the request');

  assert.equal(fake.chats.length, 1);
  const { body, authorization } = fake.chats[0];
  assert.equal(authorization, `Bearer ${KEY}`);
  assert.equal(body.model, 'openai/gpt-test');
  assert.equal(body.stream, true);
  assert.deepEqual(body.usage, { include: true });
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'You are GPT in Assembly Line.' },
    { role: 'user', content: '[Owner]: hi' }, { role: 'assistant', content: '[GPT]: hello' }, { role: 'user', content: '[Owner]: go on' },
  ]);
  for (const f of [...FORBIDDEN_FIELDS, 'provider']) assert.ok(!(f in body), `${f} must not be sent`);
  assert.ok(!('reasoning' in body) && !('tools' in body));
});

test('tool loop resends assistant tool_calls + tool messages, then finishes', async () => {
  await withKey();
  fake.scenario = (_b, i) => i === 0
    ? { kind: 'tools', text: 'Let me look.', calls: [{ name: 'search_history', args: { q: 'pricing' }, id: 'call_a' }] }
    : { kind: 'text', chunks: [' Found it.'] };
  const executed: ToolCall[] = [];
  const evs = await collect(adapter.runTurn(req({
    tools: [tool], executeTool: async (c) => { executed.push(c); return { callId: c.id, output: 'result: 42' }; },
  })));
  assert.deepEqual(terminal(evs), { type: 'done', text: 'Let me look. Found it.' });
  assert.deepEqual(executed, [{ id: 'call_a', name: 'search_history', arguments: { q: 'pricing' } }]);
  assert.ok(evs.some((e) => e.type === 'tool_result' && e.result.output === 'result: 42'));
  assert.equal(fake.chats.length, 2);
  assert.deepEqual(fake.chats[0].body.tools, [{ type: 'function', function: tool }]);
  const msgs = fake.chats[1].body.messages as Record<string, unknown>[];
  assert.deepEqual(msgs.slice(-2), [
    { role: 'assistant', content: 'Let me look.', tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'search_history', arguments: '{"q":"pricing"}' } }] },
    { role: 'tool', tool_call_id: 'call_a', content: 'result: 42' },
  ]);
  const usage = evs.find((e) => e.type === 'usage') as Extract<TurnEvent, { type: 'usage' }>;
  assert.equal(usage.usage.inputTokens, 200, 'usage summed across rounds');
  assert.equal(usage.usage.costUsd, 0.00084);
});

test('maxToolRounds stops a model that keeps calling tools', async () => {
  await withKey();
  fake.scenario = () => ({ kind: 'tools', calls: [{ name: 'search_history', args: { q: 'x' } }] });
  const evs = await collect(adapter.runTurn(req({ tools: [tool], maxToolRounds: 2, executeTool: async (c) => ({ callId: c.id, output: 'ok' }) })));
  const t = terminal(evs);
  assert.equal(t.type, 'error');
  assert.equal((t as { code: string }).code, 'tool_rounds_exceeded');
  assert.equal(fake.chats.length, 3);
});

test('tools are not sent to a model without tool support (warn notice)', async () => {
  await withKey();
  const evs = await collect(adapter.runTurn(req({ model: 'meta/plain-model', tools: [tool], executeTool: async (c) => ({ callId: c.id, output: '' }) })));
  assert.equal(terminal(evs).type, 'done');
  assert.ok(evs.some((e) => e.type === 'notice' && e.code === 'tools_unsupported'));
  assert.ok(!('tools' in fake.chats[0].body));
});

test('model mismatch is an error; the catalog canonical_slug echo is accepted', async () => {
  await withKey();
  fake.scenario = () => ({ kind: 'text', chunks: ['hi'], model: 'openai/gpt-other' });
  const evs = await collect(adapter.runTurn(req()));
  const t = terminal(evs) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(t.code, 'model_mismatch');
  assert.match(t.message, /openai\/gpt-other.*openai\/gpt-test/);
  assert.ok(!evs.some((e) => e.type === 'text'), 'no text from a substituted model');

  fake.scenario = () => ({ kind: 'text', chunks: ['hi'], model: 'openai/gpt-test-2026-01-01' });
  assert.deepEqual(terminal(await collect(adapter.runTurn(req()))), { type: 'done', text: 'hi' });
});

test('effort: sent when the model supports reasoning; unsupported → effort_unsupported without a request', async () => {
  await withKey();
  assert.equal(terminal(await collect(adapter.runTurn(req({ effort: 'high' })))).type, 'done');
  assert.deepEqual(fake.chats[0].body.reasoning, { effort: 'high' });

  const e1 = terminal(await collect(adapter.runTurn(req({ model: 'meta/plain-model', effort: 'low' })))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(e1.code, 'effort_unsupported');
  assert.match(e1.message, /meta\/plain-model/);
  const e2 = terminal(await collect(adapter.runTurn(req({ effort: 'max' })))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(e2.code, 'effort_unsupported');
  assert.equal(fake.chats.length, 1, 'no request for unsupported efforts');
});

test('unknown model id is refused before sending', async () => {
  await withKey();
  const t = terminal(await collect(adapter.runTurn(req({ model: 'nobody/nothing' })))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(t.code, 'model_unavailable');
  assert.equal(fake.chats.length, 0);
});

test('402 → usage_limit naming limit_source and the dashboard', async () => {
  await withKey();
  fake.scenario = () => ({ kind: 'http', status: 402, body: { error: { code: 402, message: 'Insufficient credits', metadata: { limit_source: 'openrouter_credits' } } } });
  const t = terminal(await collect(adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(t.code, 'usage_limit');
  assert.equal(t.retryable, false);
  assert.match(t.message, /credit balance is exhausted \(limit_source: openrouter_credits\)/);
  assert.match(t.message, /https:\/\/openrouter\.ai\/settings\/credits/);
  assert.match(t.message, /never tops up/);

  fake.scenario = () => ({ kind: 'http', status: 402, body: { error: { code: 402, message: 'Key limit exceeded', metadata: { limit_source: 'openrouter_key_limit' } } } });
  const t2 = terminal(await collect(adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
  assert.match(t2.message, /limit_source: openrouter_key_limit/);
  assert.match(t2.message, /settings\/keys/);
  assert.equal(fake.chats.length, 2, 'no retry after 402');
});

test('limit_remaining <= 0 refuses with usage_limit without calling chat/completions', async () => {
  await withKey();
  fake.keys.set(KEY, { ...DEFAULT_KEY_DATA, limit_remaining: 0 });
  const evs = await collect(adapter.runTurn(req()));
  const t = terminal(evs) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(t.code, 'usage_limit');
  assert.match(t.message, /spending limit is used up/);
  const limits = evs.find((e) => e.type === 'limits') as Extract<TurnEvent, { type: 'limits' }>;
  assert.equal(limits.limits.status, 'rejected');
  assert.equal(fake.chats.length, 0);
  assert.equal((await adapter.status()).ready, false);

  fake.keys.set(KEY, { ...DEFAULT_KEY_DATA, limit: null, limit_remaining: null });
  assert.equal(terminal(await collect(adapter.runTurn(req()))).type, 'done', 'null limit = no key cap');
});

test('401 → auth; 429 → rate_limited (retryable); mid-stream error chunk → error', async () => {
  await withKey();
  fake.scenario = () => ({ kind: 'http', status: 401, body: { error: { code: 401, message: `bad key ${KEY}` } } });
  const a = terminal(await collect(adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(a.code, 'auth');
  assert.ok(!a.message.includes(KEY), 'key redacted from errors');

  fake.scenario = () => ({ kind: 'http', status: 429, body: { error: { code: 429, message: 'slow down' } } });
  const b = terminal(await collect(adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(b.code, 'rate_limited');
  assert.equal(b.retryable, true);

  fake.scenario = () => ({ kind: 'stream_error', chunks: ['partial'], error: { code: 502, message: 'Upstream died' } });
  const evs = await collect(adapter.runTurn(req()));
  const c = terminal(evs) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(c.code, 'server_error');
  assert.match(c.message, /Upstream died/);
  assert.ok(evs.some((e) => e.type === 'text'));
});

test('stored key rejected by GET /key → auth before any chat request', async () => {
  await withKey();
  fake.keys.delete(KEY);
  const t = terminal(await collect(adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(t.code, 'auth');
  assert.ok(!t.message.includes(KEY));
  assert.equal(fake.chats.length, 0);
  const s = await adapter.status();
  assert.equal(s.ready, false);
  assert.ok(!JSON.stringify(s).includes(KEY));
});

test('no key → auth error without any request', async () => {
  const t = terminal(await collect(adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(t.code, 'auth');
  assert.equal(t.message, NO_KEY_DETAIL);
  assert.equal(fake.keyRequests + fake.chats.length, 0);
});

test('abort mid-stream → cancelled with partial text', async () => {
  await withKey();
  fake.scenario = () => ({ kind: 'hang', chunks: ['Partial ', 'reply'] });
  const ctl = new AbortController();
  let seen = '';
  const evs = await collect(adapter.runTurn(req({ signal: ctl.signal })), (e) => {
    if (e.type === 'text') { seen += e.delta; if (seen === 'Partial reply') ctl.abort(); }
  });
  assert.deepEqual(terminal(evs), { type: 'cancelled', partialText: 'Partial reply' });
});

// ---------------------------------------------------------------- account

test('setKey validates with GET /key; invalid keys are rejected and not stored', async () => {
  await assert.rejects(account.setKey('sk-or-v1-WRONGKEY000000000000'), (e: Error & { code?: string }) => {
    assert.equal(e.code, 'invalid_key');
    assert.match(e.message, /OpenRouter rejected this API key/);
    assert.ok(!e.message.includes('WRONGKEY'), 'echoed key redacted');
    return true;
  });
  assert.equal(await secrets.get(SECRET_API_KEY), undefined);
  const ks = await account.setKey(`  ${KEY}  `);
  assert.equal(await secrets.get(SECRET_API_KEY), KEY);
  assert.deepEqual(ks, { label: 'Assembly Line test', limit: 10, limitRemaining: 7.5, limitReset: 'monthly', usage: 2.5,
    usageDaily: 0.25, usageWeekly: 1, usageMonthly: 2.5, isFreeTier: false });
  await account.clearKey();
  assert.equal(await secrets.get(SECRET_API_KEY), undefined);
  assert.equal(await account.keyStatus(), null);
});

test('credits: null without a management key; GET /credits with it; invalid management key rejected', async () => {
  assert.equal(await account.credits(), null);
  assert.equal(fake.creditsRequests, 0);
  fake.managementKeys.add(MGMT);
  await assert.rejects(account.setManagementKey('sk-or-v1-NOTMGMT0000000000'), /rejected this management key/);
  assert.equal(await secrets.get(SECRET_MANAGEMENT_KEY), undefined);
  assert.deepEqual(await account.setManagementKey(MGMT), { totalCredits: 20, totalUsage: 12.5 });
  assert.deepEqual(await account.credits(), { totalCredits: 20, totalUsage: 12.5 });
  await account.clearManagementKey();
  assert.equal(await account.credits(), null);
});

// ---------------------------------------------------------------- HTTP routes

async function routes() {
  const router = new Router();
  let changed = 0;
  registerOpenRouterRoutes(router, { account, changed: () => { changed++; } });
  const srv = await startServer({ port: 0, bus: new EventBus(), router, token: 'tok' });
  const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api${p}`, {
      method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as any };
  };
  return { api, srv, changes: () => changed };
}

test('routes: save/validate/remove keys and read account; keys never echoed', async () => {
  const { api, srv, changes } = await routes();
  try {
    const empty = await api('/providers/openrouter/account');
    assert.deepEqual(empty.body, { hasKey: false, hasManagementKey: false, keyStatus: null, keyError: null, credits: null, creditsError: null });

    const bad = await api('/providers/openrouter/key', { method: 'PUT', body: { apiKey: 'sk-or-v1-BADBADBAD0000000000' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /OpenRouter rejected this API key/);
    assert.ok(!bad.text.includes('BADBADBAD'));
    assert.equal((await api('/providers/openrouter/key', { method: 'PUT', body: {} })).status, 400);

    const ok = await api('/providers/openrouter/key', { method: 'PUT', body: { apiKey: KEY } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.keyStatus.label, 'Assembly Line test');
    fake.managementKeys.add(MGMT);
    const m = await api('/providers/openrouter/management-key', { method: 'PUT', body: { key: MGMT } });
    assert.deepEqual(m.body, { ok: true, credits: { totalCredits: 20, totalUsage: 12.5 } });

    const acct = await api('/providers/openrouter/account');
    assert.equal(acct.body.hasKey, true);
    assert.equal(acct.body.keyStatus.limitRemaining, 7.5);
    assert.deepEqual(acct.body.credits, { totalCredits: 20, totalUsage: 12.5 });
    for (const r of [ok, m, acct]) { assert.ok(!r.text.includes(KEY)); assert.ok(!r.text.includes(MGMT)); }

    // A management key revoked upstream doesn't hide the key status.
    fake.managementKeys.delete(MGMT);
    const partial = await api('/providers/openrouter/account');
    assert.equal(partial.body.keyStatus.label, 'Assembly Line test');
    assert.match(partial.body.creditsError, /rejected the stored management key/);
    assert.ok(!partial.text.includes(MGMT));

    assert.equal((await api('/providers/openrouter/management-key', { method: 'DELETE' })).status, 200);
    assert.equal((await api('/providers/openrouter/key', { method: 'DELETE' })).status, 200);
    assert.equal((await api('/providers/openrouter/account')).body.hasKey, false);
    assert.equal(changes(), 4);
  } finally {
    await srv.close();
  }
});

test('createApp registers the OpenRouter routes when given an account', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-or-'));
  const app = await createApp({ config: { dataDir, port: 0 }, providers: [new FakeProvider()], token: 'tok', staticDir: dataDir, openrouter: account });
  try {
    const res = await fetch(`http://127.0.0.1:${app.http.port}/api/providers/openrouter/account`, { headers: { 'x-al-token': 'tok' } });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { hasKey: boolean }).hasKey, false);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
