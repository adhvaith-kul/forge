import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeOpenAI, MemoryStore, FAKE_REJECTED_FIELDS } from './fixtures/fake-openai.ts';
import type { Scenario } from './fixtures/fake-openai.ts';
import { SiwcAuth, SECRET_KEYS } from '../server/providers/siwc/oauth.ts';
import { ChatGptAdapter, REJECTED_FIELDS, jsonFileCapabilities, sameModel } from '../server/providers/siwc/adapter.ts';
import type { CapabilityCache, CapabilityPersistence } from '../server/providers/siwc/adapter.ts';
import type { TurnEvent, TurnRequest, ToolCall } from '../server/providers/types.ts';
import { ReplySegments } from '../server/core/replyText.ts';

let fake: FakeOpenAI;
let store: MemoryStore;
let auth: SiwcAuth;
let caps: CapabilityCache;
let adapter: ChatGptAdapter;

const memCaps = (): CapabilityPersistence => ({ load: () => caps, save: (c) => { caps = JSON.parse(JSON.stringify(c)); } });

async function signedIn(): Promise<void> {
  const { authorizeUrl, completion } = await auth.beginSignIn();
  const r1 = await fetch(authorizeUrl, { redirect: 'manual' });
  await (await fetch(r1.headers.get('location')!)).text();
  assert.equal((await completion).status, 'signed_in');
}

function req(extra: Partial<TurnRequest> = {}): TurnRequest {
  return {
    sessionKey: 'd1:gpt', model: 'gpt-test-1', instructions: 'You are GPT in Assembly Line.',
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

beforeEach(async () => {
  fake = await new FakeOpenAI().start();
  store = new MemoryStore();
  caps = {};
  auth = new SiwcAuth({ secrets: store, issuer: fake.base, discoveryUrl: fake.discoveryUrl, oauthPort: 0 });
  adapter = new ChatGptAdapter({ auth, apiBase: fake.apiBase, capabilities: memCaps() });
  await signedIn();
});
afterEach(async () => {
  await adapter.shutdown();
  await auth.shutdown();
  await fake.stop();
});

test('status reports ready with account', async () => {
  const s = await adapter.status();
  assert.equal(s.provider, 'chatgpt');
  assert.equal(s.ready, true);
  assert.equal(s.account, 'owner@example.com · plus');
});

test('listModels filters visibility=list, keeps order, caches, refresh refetches', async () => {
  const cat = await adapter.listModels();
  assert.equal(cat.provider, 'chatgpt');
  assert.equal(cat.source, 'provider');
  assert.ok(!Number.isNaN(Date.parse(cat.fetchedAt)));
  assert.deepEqual(cat.models.map((m) => [m.id, m.displayName]), [['gpt-test-1', 'GPT Test 1'], ['gpt-test-mini', 'GPT Test Mini']]);
  assert.equal(cat.models[0].efforts, undefined, 'unknown effort support → undefined');
  await adapter.listModels();
  assert.equal(fake.modelsRequests, 1);
  await adapter.listModels({ refresh: true });
  assert.equal(fake.modelsRequests, 2);
});

test('request body: store:false, stream:true, instructions, no rejected fields, no system role', async () => {
  fake.script = [{ kind: 'text', chunks: ['ok'] }];
  const evs = await collect(adapter.runTurn(req({ tools: [{ name: 'search_history', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }], executeTool: async (c) => ({ callId: c.id, output: '' }) })));
  assert.equal(terminal(evs).type, 'done');
  const { body, authorization } = fake.responsesRequests[0];
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.equal(body.model, 'gpt-test-1');
  assert.equal(body.instructions, 'You are GPT in Assembly Line.');
  for (const f of [...REJECTED_FIELDS, ...FAKE_REJECTED_FIELDS]) assert.ok(!(f in body), `must not send ${f}`);
  assert.deepEqual(body.reasoning, { summary: 'auto' }, 'no effort chosen: only reasoning summaries are asked for');
  const input = body.input as Record<string, unknown>[];
  assert.deepEqual(input.map((i) => i.role), ['user', 'assistant', 'user']);
  assert.equal(input[0].content, '[Owner]: hi');
  const tools = body.tools as Record<string, unknown>[];
  assert.equal(tools.length, 1);
  assert.equal(tools[0].type, 'namespace');
  assert.equal(tools[0].name, 'assembly_line');
  assert.equal((tools[0].tools as Record<string, unknown>[])[0].type, 'function');
  assert.equal((tools[0].tools as Record<string, unknown>[])[0].name, 'search_history');
  assert.match(authorization!, /^Bearer at_/);
});

test('streams text deltas, reports model and measured usage, done with full text', async () => {
  fake.script = [{ kind: 'text', chunks: ['Hel', 'lo', ' world'] }];
  const evs = await collect(adapter.runTurn(req()));
  const deltas = evs.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta);
  assert.deepEqual(deltas, ['Hel', 'lo', ' world']);
  assert.deepEqual(evs.find((e) => e.type === 'model'), { type: 'model', reported: 'gpt-test-1' });
  assert.deepEqual(evs.find((e) => e.type === 'usage'), { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, reasoningTokens: 5 } });
  assert.deepEqual(terminal(evs), { type: 'done', text: 'Hello world' });
});

test('dated snapshot of the requested model is accepted; another model is a mismatch error', async () => {
  assert.ok(sameModel('gpt-test-1', 'gpt-test-1-2026-08-01'));
  assert.ok(!sameModel('gpt-test-1', 'gpt-test-1-mini'));
  assert.ok(!sameModel('gpt-test-1', 'gpt-test-2'));
  fake.script = [{ kind: 'text', chunks: ['a'], model: 'gpt-test-1-2026-08-01' }];
  assert.equal(terminal(await collect(adapter.runTurn(req()))).type, 'done');

  fake.script = [{ kind: 'text', chunks: ['a'], model: 'gpt-other' }];
  const evs = await collect(adapter.runTurn(req()));
  const t = terminal(evs);
  assert.equal(t.type, 'error');
  assert.equal(t.type === 'error' && t.code, 'model_mismatch');
  assert.ok(!evs.some((e) => e.type === 'text'), 'no text from a substituted model');

  // Mismatch reported only at completion (created said the right model).
  fake.script = [{ kind: 'text', chunks: ['a'], createdModel: 'gpt-test-1', model: 'gpt-other' }];
  const t2 = terminal(await collect(adapter.runTurn(req())));
  assert.equal(t2.type === 'error' && t2.code, 'model_mismatch');
});

test('narration: text before a function call is streamed before its tool_call event, so the reply body is the text after the last call', async () => {
  fake.script = [
    { kind: 'tools', text: 'Let me check. ', calls: [{ name: 'search_history', args: { query: 'x' } }] },
    { kind: 'tools', text: 'Now the messages. ', calls: [{ name: 'search_history', args: { query: 'y' } }] },
    { kind: 'text', chunks: ['We rejected it ', 'in #142.'] },
  ];
  const evs = await collect(adapter.runTurn(req({
    tools: [{ name: 'search_history', description: 's', parameters: { type: 'object' } }], maxToolRounds: 5,
    executeTool: async (c) => ({ callId: c.id, output: 'r' }),
  })));
  // The engine's rule (core/replyText.ts) applied to this provider's stream: the same as for Claude Code.
  const seg = new ReplySegments();
  const narration: string[] = [];
  let body = '';
  for (const e of evs) {
    if (e.type === 'text') seg.text(e.delta);
    else if (e.type === 'tool_call') { const n = seg.toolCall(); if (n) narration.push(n); }
    else if (e.type === 'done') body = seg.body(e.text);
  }
  assert.deepEqual(narration, ['Let me check.', 'Now the messages.']);
  assert.equal(body, 'We rejected it in #142.');
  assert.equal((terminal(evs) as { text: string }).text, 'Let me check. Now the messages. We rejected it in #142.', 'the adapter itself still reports the whole text');
});

test('tool loop resends input + prior output items (incl. reasoning) + outputs; respects namespace', async () => {
  fake.script = [
    { kind: 'tools', reasoning: true, text: 'Let me check. ', calls: [{ name: 'search_history', args: { query: 'graph storage' } }] },
    { kind: 'tools', reasoning: true, calls: [{ name: 'read_messages', args: { ids: [142] } }, { name: 'nope', args: {} }] },
    { kind: 'text', chunks: ['We rejected it in #142.'] },
  ];
  const calls: ToolCall[] = [];
  const evs = await collect(adapter.runTurn(req({
    tools: [
      { name: 'search_history', description: 's', parameters: { type: 'object' } },
      { name: 'read_messages', description: 'r', parameters: { type: 'object' } },
    ],
    maxToolRounds: 5,
    executeTool: async (c) => { calls.push(c); return { callId: c.id, output: `result for ${c.name}` }; },
  })));
  const t = terminal(evs);
  assert.deepEqual(t, { type: 'done', text: 'Let me check. We rejected it in #142.' });
  assert.deepEqual(calls.map((c) => [c.name, c.arguments]), [['search_history', { query: 'graph storage' }], ['read_messages', { ids: [142] }]]);
  const results = evs.filter((e) => e.type === 'tool_result').map((e) => (e as { result: { isError?: boolean } }).result);
  assert.equal(results.length, 3);
  assert.equal(results[2].isError, true, 'unknown tool answered with an error output');

  assert.equal(fake.responsesRequests.length, 3);
  const in2 = fake.responsesRequests[1].body.input as Record<string, unknown>[];
  assert.deepEqual(in2.slice(0, 3).map((i) => i.role), ['user', 'assistant', 'user']);
  const rest2 = in2.slice(3);
  assert.deepEqual(rest2.map((i) => i.type), ['reasoning', 'message', 'function_call', 'function_call_output']);
  assert.equal(rest2[0].encrypted_content, 'enc_1');
  assert.equal(rest2[2].namespace, 'assembly_line');
  assert.equal(rest2[2].name, 'search_history');
  assert.ok(!('status' in rest2[2]) && !('id' in rest2[2]));
  assert.equal(rest2[3].call_id, rest2[2].call_id);
  assert.equal(rest2[3].output, 'result for search_history');

  const in3 = fake.responsesRequests[2].body.input as Record<string, unknown>[];
  assert.deepEqual(in3.slice(3).map((i) => i.type), [
    'reasoning', 'message', 'function_call', 'function_call_output',
    'reasoning', 'function_call', 'function_call', 'function_call_output', 'function_call_output',
  ]);
  for (const r of fake.responsesRequests) {
    assert.equal(r.body.store, false);
    assert.ok(!('previous_response_id' in r.body));
  }
  const usage = evs.filter((e) => e.type === 'usage');
  assert.equal(usage.length, 1, 'one aggregated usage event');
  assert.deepEqual((usage[0] as { usage: unknown }).usage, { inputTokens: 300, outputTokens: 60, cachedInputTokens: 120, reasoningTokens: 15 });
});

test('maxToolRounds is enforced', async () => {
  fake.script = [{ kind: 'tools', calls: [{ name: 'search_history', args: { query: 'x' } }] }]; // repeats forever
  let executed = 0;
  const evs = await collect(adapter.runTurn(req({
    tools: [{ name: 'search_history', description: 's', parameters: { type: 'object' } }],
    maxToolRounds: 2,
    executeTool: async (c) => { executed++; return { callId: c.id, output: 'r' }; },
  })));
  const t = terminal(evs);
  assert.equal(t.type === 'error' && t.code, 'tool_rounds_exceeded');
  assert.equal(executed, 2);
  assert.equal(fake.responsesRequests.length, 3);
});

test('tool call without executor → tool_unavailable', async () => {
  fake.script = [{ kind: 'tools', calls: [{ name: 'search_history', args: {} }] }];
  const t = terminal(await collect(adapter.runTurn(req())));
  assert.equal(t.type === 'error' && t.code, 'tool_unavailable');
});

test('abort mid-stream → cancelled with partial text, fetch is aborted', async () => {
  fake.script = [{ kind: 'hang', chunks: ['partial ', 'answer'] }];
  const ctl = new AbortController();
  let seen = 0;
  const evs = await collect(adapter.runTurn(req({ signal: ctl.signal })), (e) => {
    if (e.type === 'text' && ++seen === 2) ctl.abort();
  });
  assert.deepEqual(terminal(evs), { type: 'cancelled', partialText: 'partial answer' });
});

test('abort during a tool execution → cancelled', async () => {
  fake.script = [{ kind: 'tools', text: 'thinking ', calls: [{ name: 'search_history', args: {} }] }, { kind: 'text', chunks: ['never'] }];
  const ctl = new AbortController();
  const evs = await collect(adapter.runTurn(req({
    signal: ctl.signal,
    tools: [{ name: 'search_history', description: 's', parameters: { type: 'object' } }],
    executeTool: async (c) => { ctl.abort(); return { callId: c.id, output: 'r' }; },
  })));
  assert.deepEqual(terminal(evs), { type: 'cancelled', partialText: 'thinking ' });
  assert.equal(fake.responsesRequests.length, 1);
});

test('already-aborted signal → cancelled without a request', async () => {
  const ctl = new AbortController();
  ctl.abort();
  const evs = await collect(adapter.runTurn(req({ signal: ctl.signal })));
  assert.deepEqual(evs, [{ type: 'cancelled', partialText: '' }]);
  assert.equal(fake.responsesRequests.length, 0);
});

test('error mapping for subscription_sharing_* codes, admission detail bodies and stream failures', async () => {
  const cases: [Scenario, string, boolean][] = [
    [{ kind: 'http', status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } }, 'usage_limit', false],
    [{ kind: 'http', status: 403, body: { error: { code: 'subscription_sharing_user_not_eligible', message: 'no' } } }, 'not_eligible', false],
    [{ kind: 'http', status: 400, body: { error: { code: 'subscription_sharing_unsupported_capability', message: 'x', param: 'tools[0]' } } }, 'unsupported_capability', false],
    [{ kind: 'http', status: 503, body: { error: { code: 'subscription_sharing_usage_unavailable', message: 'x' } } }, 'usage_unavailable', true],
    [{ kind: 'http', status: 403, body: { detail: 'Region not permitted' } }, 'forbidden', false],
    [{ kind: 'http', status: 503, body: { detail: 'Direct routing unavailable' } }, 'unavailable', true],
    [{ kind: 'failed', code: 'subscription_sharing_usage_limit_exceeded', chunks: ['some text'] }, 'usage_limit', false],
    [{ kind: 'failed', code: 'subscription_sharing_usage_unavailable' }, 'usage_unavailable', true],
    [{ kind: 'failed', code: 'server_error' }, 'server_error', false],
    [{ kind: 'incomplete' }, 'incomplete', false],
    [{ kind: 'truncated', chunks: ['half'] }, 'stream_interrupted', true],
  ];
  for (const [sc, code, retryable] of cases) {
    fake.script = [sc];
    const evs = await collect(adapter.runTurn(req()));
    const t = terminal(evs);
    assert.equal(t.type, 'error', JSON.stringify(sc));
    assert.equal(t.type === 'error' && t.code, code, JSON.stringify([sc, t]));
    assert.equal(t.type === 'error' && t.retryable, retryable, JSON.stringify([sc, t]));
    if (code === 'usage_limit') {
      assert.match((t as { message: string }).message, /ChatGPT Settings → Usage/);
      assert.ok(evs.some((e) => e.type === 'limits' && e.limits.status === 'rejected'));
    }
  }
  fake.script = [{ kind: 'http', status: 403, body: { detail: 'Region not permitted' } }];
  const t = terminal(await collect(adapter.runTurn(req())));
  assert.match((t as { message: string }).message, /Region not permitted/);
  assert.match((t as { message: string }).message, /req_fake/);
});

test('rate-limit headers surface as provider-reported limits', async () => {
  fake.responseHeaders = { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '75', 'x-ratelimit-reset-requests': '1s' };
  fake.script = [{ kind: 'text', chunks: ['a'] }];
  const evs = await collect(adapter.runTurn(req()));
  const l = evs.find((e) => e.type === 'limits');
  assert.ok(l && l.type === 'limits');
  assert.deepEqual(l.limits.windows, [{ name: 'requests', utilization: 0.25, resetsAt: '1s' }]);
});

test('401 triggers exactly one refresh and retry; second 401 → auth error', async () => {
  fake.script = [{ kind: 'text', chunks: ['ok'] }];
  fake.force401 = 1;
  const before = fake.refreshCount;
  const t = terminal(await collect(adapter.runTurn(req())));
  assert.equal(t.type, 'done');
  assert.equal(fake.refreshCount, before + 1);

  fake.force401 = 2;
  const t2 = terminal(await collect(adapter.runTurn(req())));
  assert.equal(t2.type === 'error' && t2.code, 'auth');
  assert.equal(fake.refreshCount, before + 2);
});

test('effort: unknown is sent and learned; unsupported → effort_unsupported with no request; supported → sent', async () => {
  // Unknown and accepted: sent, then recorded as supported.
  fake.effortSupport['gpt-test-1'] = ['high'];
  fake.script = [{ kind: 'text', chunks: ['ok'] }];
  let t = terminal(await collect(adapter.runTurn(req({ effort: 'high' }))));
  assert.equal(t.type, 'done');
  assert.deepEqual(fake.responsesRequests.at(-1)!.body.reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(caps['gpt-test-1'].efforts?.high, 'supported');
  // Unknown and rejected: surfaced as effort_unsupported (never silently dropped) and recorded.
  t = terminal(await collect(adapter.runTurn(req({ effort: 'xhigh' }))));
  assert.equal(t.type === 'error' && t.code, 'effort_unsupported');
  assert.equal(caps['gpt-test-1'].efforts?.xhigh, 'unsupported');
  delete caps['gpt-test-1'];
  (adapter as unknown as { capabilities: Record<string, unknown> }).capabilities = {};
  delete fake.effortSupport['gpt-test-1'];

  // Probe against the fake: low+medium supported, others rejected.
  fake.effortSupport['gpt-test-1'] = ['low', 'medium'];
  fake.script = [{ kind: 'text', chunks: ['ok'] }];
  const cap = await adapter.probeEffort('gpt-test-1', ['low', 'medium', 'high']);
  assert.deepEqual(cap.efforts, { low: 'supported', medium: 'supported', high: 'unsupported' });
  assert.deepEqual(caps['gpt-test-1'].efforts, cap.efforts, 'persisted');
  const cat = await adapter.listModels();
  assert.deepEqual(cat.models.find((m) => m.id === 'gpt-test-1')!.efforts, ['low', 'medium']);

  const n = fake.responsesRequests.length;
  t = terminal(await collect(adapter.runTurn(req({ effort: 'high' }))));
  assert.equal(t.type === 'error' && t.code, 'effort_unsupported');
  assert.equal(fake.responsesRequests.length, n);

  t = terminal(await collect(adapter.runTurn(req({ effort: 'medium' }))));
  assert.equal(t.type, 'done');
  assert.deepEqual(fake.responsesRequests.at(-1)!.body.reasoning, { effort: 'medium', summary: 'auto' });

  // Provider later rejects a cached-supported effort → recorded and surfaced, not dropped.
  fake.effortSupport['gpt-test-1'] = ['low'];
  t = terminal(await collect(adapter.runTurn(req({ effort: 'medium' }))));
  assert.equal(t.type === 'error' && t.code, 'effort_unsupported');
  assert.equal(caps['gpt-test-1'].efforts?.medium, 'unsupported');
});

test('probe: reasoning rejected as a whole marks the model unsupported (efforts = [])', async () => {
  fake.effortSupport['gpt-test-mini'] = 'reject-all';
  const cap = await adapter.probeEffort('gpt-test-mini');
  assert.equal(cap.reasoning, 'unsupported');
  assert.equal(fake.responsesRequests.length, 1, 'stops after first rejection');
  const cat = await adapter.listModels();
  assert.deepEqual(cat.models.find((m) => m.id === 'gpt-test-mini')!.efforts, []);
});

test('capability cache persists to a JSON file in dataDir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-siwc-'));
  try {
    const p = jsonFileCapabilities(dir);
    const a1 = new ChatGptAdapter({ auth, apiBase: fake.apiBase, capabilities: p });
    fake.effortSupport['gpt-test-1'] = ['low'];
    await a1.probeEffort('gpt-test-1', ['low']);
    const a2 = new ChatGptAdapter({ auth, apiBase: fake.apiBase, capabilities: jsonFileCapabilities(dir) });
    assert.equal(a2.getCapabilities('gpt-test-1')?.efforts?.low, 'supported');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('not signed in / plan scope missing → status not ready and runTurn errors without a request', async () => {
  await auth.signOut();
  const s = await adapter.status();
  assert.equal(s.ready, false);
  const t = terminal(await collect(adapter.runTurn(req())));
  assert.equal(t.type === 'error' && t.code, 'auth');
  assert.equal(fake.responsesRequests.length, 0);

  fake.grantedScope = 'openid profile email offline_access resource.invoke';
  await signedIn().catch(() => undefined);
  const s2 = await adapter.status();
  assert.equal(s2.ready, false);
  assert.match(s2.detail!, /chatgpt\.tokens\.use\.direct/);
  const t2 = terminal(await collect(adapter.runTurn(req())));
  assert.equal(t2.type === 'error' && t2.code, 'plan_not_enabled');
});

test('tokens never appear in error messages or events', async () => {
  const access = await auth.getAccessToken();
  const refresh = store.data.get(SECRET_KEYS.refreshToken)!;
  // Server echoes the bearer token back in its error message.
  fake.script = [{ kind: 'http', status: 400, body: { error: { code: 'bad', message: `token ${access} refresh ${refresh}` } } }];
  const evs = await collect(adapter.runTurn(req()));
  const all = JSON.stringify(evs);
  assert.ok(!all.includes(access), all);
  assert.ok(!all.includes(refresh), all);
  fake.script = [{ kind: 'failed', code: 'server_error', message: `oops ${access}` }];
  const all2 = JSON.stringify(await collect(adapter.runTurn(req())));
  assert.ok(!all2.includes(access), all2);
  // listModels error path
  fake.force401 = 2;
  const e = await adapter.listModels({ refresh: true }).then(() => undefined, (x: unknown) => x as Error);
  assert.ok(e);
  for (const v of [access, refresh, store.data.get(SECRET_KEYS.refreshToken)!]) assert.ok(!e.message.includes(v));
});

test('refresh token persistence failure blocks use of the new access token', async () => {
  const failing = new MemoryStore();
  for (const [k, v] of store.data) failing.data.set(k, v);
  const a2 = new SiwcAuth({ secrets: failing, issuer: fake.base, discoveryUrl: fake.discoveryUrl, oauthPort: 0 });
  failing.set = async (k: string) => { if (k === SECRET_KEYS.refreshToken) throw new Error('keychain locked'); };
  const ad = new ChatGptAdapter({ auth: a2, apiBase: fake.apiBase });
  const t = terminal(await collect(ad.runTurn(req())));
  assert.equal(t.type === 'error' && t.code, 'storage');
  assert.equal(fake.responsesRequests.length, 0);
});

test('reasoning summaries stream as reasoning activity; parts are separated; done-only text is shown once', async () => {
  fake.script = [{ kind: 'text', chunks: ['Answer.'], summary: [['Checking ', 'the spec.'], ['Then the roadmap.']] }];
  const evs = await collect(adapter.runTurn(req()));
  assert.equal(terminal(evs).type, 'done');
  const reasoning = evs.filter((e) => e.type === 'reasoning').map((e) => (e as { delta: string }).delta).join('');
  assert.equal(reasoning, 'Checking the spec.\n\nThen the roadmap.', 'deltas only (the .done text is not repeated)');
  assert.equal(caps['gpt-test-1'].summary, 'supported', 'learned from the accepted request');
  assert.ok(!evs.some((e) => e.type === 'text' && (e as { delta: string }).delta.includes('Checking')), 'reasoning never mixes into the reply text');

  fake.script = [{ kind: 'text', chunks: ['ok'], summaryDoneOnly: 'Only a done event.' }];
  const evs2 = await collect(adapter.runTurn(req()));
  assert.deepEqual(evs2.filter((e) => e.type === 'reasoning').map((e) => (e as { delta: string }).delta), ['Only a done event.']);
});

test('an explicit rejection of reasoning.summary is learned: notice, the round is resent once without it, never asked again', async () => {
  fake.summaryRejected.add('gpt-test-1');
  fake.script = [{ kind: 'text', chunks: ['Fine.'] }];
  const evs = await collect(adapter.runTurn(req()));
  assert.equal(terminal(evs).type, 'done');
  const notice = evs.find((e) => e.type === 'notice') as { code: string; message: string } | undefined;
  assert.equal(notice?.code, 'reasoning_summary_unavailable');
  assert.equal(notice?.message, "GPT reasoning summaries aren't available for this model.");
  assert.equal(caps['gpt-test-1'].summary, 'unsupported');
  assert.equal(fake.responsesRequests.length, 2, 'one rejected request, one resend');
  assert.ok(!('reasoning' in fake.responsesRequests[1].body), 'resent without the summary');
  const n = fake.responsesRequests.length;
  const evs2 = await collect(adapter.runTurn(req()));
  assert.equal(terminal(evs2).type, 'done');
  assert.equal(fake.responsesRequests.length, n + 1, 'no rejected attempt the second time');
  assert.ok(!evs2.some((e) => e.type === 'notice'));
  assert.match((await adapter.listModels()).models.find((m) => m.id === 'gpt-test-1')!.notes!.join(' '), /Reasoning summaries are not available/);
});
