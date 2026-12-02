// Gemini adapter, account, and HTTP route tests (in-process fake Gemini server).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from './fixtures/fake-openai.ts';
import { GeminiAccount } from '../server/providers/gemini/account.ts';
import { GeminiAdapter, sanitizeGeminiSchema } from '../server/providers/gemini/adapter.ts';
import { Router, startServer } from '../server/http/server.ts';
import { EventBus } from '../server/core/events.ts';
import { registerGeminiRoutes } from '../server/http/api-gemini.ts';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import type { TurnEvent } from '../server/providers/types.ts';
import { FakeGemini } from './fixtures/fake-gemini.ts';

async function collect(iter: AsyncIterable<TurnEvent>): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

const GOOD_KEY = 'AIzaSyTestGeminiKey123456';

function setup(fake: FakeGemini) {
  const secrets = new MemoryStore();
  const account = new GeminiAccount({ secrets, baseUrl: fake.apiBase });
  const adapter = new GeminiAdapter({ account });
  return { secrets, account, adapter };
}

test('status: not ready without a key; ready with a valid key', async (t) => {
  const fake = await new FakeGemini().start(); t.after(() => fake.stop());
  fake.keys.add(GOOD_KEY);
  const { account, adapter } = setup(fake);

  assert.deepEqual(await adapter.status(), { provider: 'gemini', ready: false, detail: 'No Gemini API key yet.' });

  await account.setKey(GOOD_KEY);
  const st = await adapter.status();
  assert.equal(st.ready, true);
  assert.equal(st.account, 'Google AI Studio API key');
});

test('listModels: filters generateContent, infers efforts, caches with TTL', async (t) => {
  const fake = await new FakeGemini().start(); t.after(() => fake.stop());
  fake.keys.add(GOOD_KEY);
  const { account, adapter } = setup(fake);

  const empty = await adapter.listModels();
  assert.equal(empty.source, 'static-fallback');
  assert.equal(empty.models.length, 0);

  await account.setKey(GOOD_KEY);
  fake.modelsRequests = 0;

  const cat = await adapter.listModels();
  assert.equal(cat.source, 'provider');
  assert.equal(fake.modelsRequests, 1);
  assert.deepEqual(cat.models.map(m => m.id), ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-pro', 'gemini-2.0-flash']);

  const flash = cat.models.find(m => m.id === 'gemini-2.5-flash')!;
  assert.deepEqual(flash.efforts, ['none', 'minimal', 'low', 'medium', 'high']);
  const pro25 = cat.models.find(m => m.id === 'gemini-2.5-pro')!;
  assert.deepEqual(pro25.efforts, ['minimal', 'low', 'medium', 'high']);
  const pro3 = cat.models.find(m => m.id === 'gemini-3-pro')!;
  assert.deepEqual(pro3.efforts, ['minimal', 'low', 'medium', 'high']);
  const flash20 = cat.models.find(m => m.id === 'gemini-2.0-flash')!;
  assert.deepEqual(flash20.efforts, []);

  await adapter.listModels();
  assert.equal(fake.modelsRequests, 1);
  await adapter.listModels({ refresh: true });
  assert.equal(fake.modelsRequests, 2);
});

test('streams text and thoughts; sends systemInstruction + contents; reports usage', async (t) => {
  const fake = await new FakeGemini().start(); t.after(() => fake.stop());
  fake.keys.add(GOOD_KEY);
  const { account, adapter } = setup(fake);
  await account.setKey(GOOD_KEY);

  fake.scenario = () => ({
    kind: 'text',
    thoughts: ['Thinking...'],
    chunks: ['Hello ', 'world!'],
    modelVersion: 'gemini-2.5-flash-001',
    usage: { promptTokenCount: 100, candidatesTokenCount: 25, cachedContentTokenCount: 10, thoughtsTokenCount: 8 },
  });

  const events = await collect(adapter.runTurn({
    sessionKey: 's1', model: 'gemini-2.5-flash', effort: 'low',
    instructions: 'Be concise.',
    input: [{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Hey' }, { role: 'user', text: 'Go' }],
  }));

  assert.equal(fake.chats.length, 1);
  assert.equal(fake.chats[0].apiKey, GOOD_KEY);
  assert.deepEqual(fake.chats[0].body.systemInstruction, { parts: [{ text: 'Be concise.' }] });
  assert.deepEqual(fake.chats[0].body.contents, [
    { role: 'user', parts: [{ text: 'Hi' }] },
    { role: 'model', parts: [{ text: 'Hey' }] },
    { role: 'user', parts: [{ text: 'Go' }] },
  ]);
  assert.deepEqual(fake.chats[0].body.generationConfig, { thinkingConfig: { thinkingBudget: 4096, includeThoughts: true } });

  assert.deepEqual(events.filter(e => e.type === 'reasoning'), [{ type: 'reasoning', delta: 'Thinking...' }]);
  assert.deepEqual(events.filter(e => e.type === 'text'), [{ type: 'text', delta: 'Hello ' }, { type: 'text', delta: 'world!' }]);
  assert.deepEqual(events.find(e => e.type === 'usage'), {
    type: 'usage',
    usage: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 10, reasoningTokens: 8 },
  });
  assert.deepEqual(events.at(-1), { type: 'done', text: 'Hello world!' });
});

test('tool loop preserves thoughtSignature and sends functionResponse, then finishes', async (t) => {
  const fake = await new FakeGemini().start(); t.after(() => fake.stop());
  fake.keys.add(GOOD_KEY);
  const { account, adapter } = setup(fake);
  await account.setKey(GOOD_KEY);

  fake.scenario = (_b, i) => i === 0
    ? { kind: 'tools', calls: [{ name: 'lookup', args: { q: 'test' }, thoughtSignature: 'sig_abc' }], usage: { promptTokenCount: 50, candidatesTokenCount: 10 } }
    : { kind: 'text', chunks: ['Done!'], usage: { promptTokenCount: 80, candidatesTokenCount: 15 } };

  const events = await collect(adapter.runTurn({
    sessionKey: 's2', model: 'gemini-3-pro', effort: 'high',
    instructions: 'Use tools.',
    input: [{ role: 'user', text: 'Check' }],
    tools: [{ name: 'lookup', description: 'Lookup', parameters: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false } }],
    executeTool: async (c) => ({ callId: c.id, output: `found:${(c.arguments as { q: string }).q}` }),
  }));

  assert.equal(fake.chats.length, 2);
  assert.deepEqual(fake.chats[0].body.generationConfig, { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } });
  const round2Contents = fake.chats[1].body.contents as Record<string, unknown>[];
  assert.equal(round2Contents.length, 3);
  assert.deepEqual(round2Contents[1], {
    role: 'model',
    parts: [{ functionCall: { name: 'lookup', args: { q: 'test' } }, thoughtSignature: 'sig_abc' }],
  });
  assert.deepEqual(round2Contents[2], {
    role: 'user',
    parts: [{ functionResponse: { name: 'lookup', response: { result: 'found:test' } } }],
  });
  assert.deepEqual(events.find(e => e.type === 'usage'), {
    type: 'usage',
    usage: { inputTokens: 130, outputTokens: 25 },
  });
  assert.deepEqual(events.at(-1), { type: 'done', text: 'Done!' });
});

test('sanitizeGeminiSchema strips $schema and additionalProperties recursively', () => {
  const cleaned = sanitizeGeminiSchema({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      nested: { type: 'object', additionalProperties: true, properties: { x: { type: 'string' } } },
    },
  });
  assert.deepEqual(cleaned, {
    type: 'object',
    properties: {
      nested: { type: 'object', properties: { x: { type: 'string' } } },
    },
  });
});

test('model mismatch and effort_unsupported fail cleanly', async (t) => {
  const fake = await new FakeGemini().start(); t.after(() => fake.stop());
  fake.keys.add(GOOD_KEY);
  const { account, adapter } = setup(fake);
  await account.setKey(GOOD_KEY);

  const badEffort = await collect(adapter.runTurn({
    sessionKey: 's3', model: 'gemini-2.0-flash', effort: 'high', instructions: '', input: [{ role: 'user', text: 'Hi' }],
  }));
  assert.equal(badEffort[0].type, 'error');
  assert.equal((badEffort[0] as Extract<TurnEvent, { type: 'error' }>).code, 'effort_unsupported');
  assert.equal(fake.chats.length, 0);

  fake.scenario = () => ({ kind: 'text', chunks: ['hi'], modelVersion: 'gemini-2.5-pro' });
  const mismatch = await collect(adapter.runTurn({
    sessionKey: 's4', model: 'gemini-2.5-flash', instructions: '', input: [{ role: 'user', text: 'Hi' }],
  }));
  assert.equal(mismatch.at(-1)?.type, 'error');
  assert.equal((mismatch.at(-1) as Extract<TurnEvent, { type: 'error' }>).code, 'model_mismatch');
});

test('429 -> rate_limited (retryable); abort -> cancelled with partial text', async (t) => {
  const fake = await new FakeGemini().start(); t.after(() => fake.stop());
  fake.keys.add(GOOD_KEY);
  const { account, adapter } = setup(fake);
  await account.setKey(GOOD_KEY);

  fake.scenario = () => ({ kind: 'http', status: 429, body: { error: { code: 429, message: 'Quota exceeded' } } });
  const rate = await collect(adapter.runTurn({ sessionKey: 's5', model: 'gemini-2.5-flash', instructions: '', input: [{ role: 'user', text: 'Hi' }] }));
  const err = rate.at(-1) as Extract<TurnEvent, { type: 'error' }>;
  assert.equal(err.code, 'rate_limited');
  assert.equal(err.retryable, true);

  fake.scenario = () => ({ kind: 'hang', chunks: ['Partial'] });
  const ctl = new AbortController();
  const got: TurnEvent[] = [];
  for await (const ev of adapter.runTurn({ sessionKey: 's6', model: 'gemini-2.5-flash', instructions: '', input: [{ role: 'user', text: 'Hi' }], signal: ctl.signal })) {
    got.push(ev);
    if (ev.type === 'text') ctl.abort();
  }
  assert.deepEqual(got.at(-1), { type: 'cancelled', partialText: 'Partial' });
});

test('routes: save/validate/remove Gemini key without echoing it; createApp registers routes', async (t) => {
  const fake = await new FakeGemini().start(); t.after(() => fake.stop());
  fake.keys.add(GOOD_KEY);
  const account = new GeminiAccount({ secrets: new MemoryStore(), baseUrl: fake.apiBase });
  const r = new Router();
  let changed = 0;
  registerGeminiRoutes(r, { account, changed: () => { changed++; } });
  const srv = await startServer({ port: 0, bus: new EventBus(), router: r, token: 'tok' });
  t.after(() => srv.close());
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api${p}`, {
      method,
      headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };

  assert.deepEqual((await call('GET', '/providers/gemini/account')).body, { hasKey: false });
  const bad = await call('PUT', '/providers/gemini/key', { apiKey: 'bad-key' });
  assert.equal(bad.status, 409);

  const ok = await call('PUT', '/providers/gemini/key', { apiKey: GOOD_KEY });
  assert.equal(ok.status, 200);
  assert.equal(ok.text.includes(GOOD_KEY), false);
  assert.equal(changed, 1);

  assert.deepEqual((await call('GET', '/providers/gemini/account')).body, { hasKey: true });

  const del = await call('DELETE', '/providers/gemini/key');
  assert.equal(del.status, 200);
  assert.deepEqual((await call('GET', '/providers/gemini/account')).body, { hasKey: false });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-gem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = await createApp({ config: { dataDir: dir, port: 0 }, providers: [new FakeProvider()], token: 'tok', staticDir: dir, gemini: account });
  t.after(() => app.close());
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api/providers/gemini/account`, { headers: { 'x-al-token': 'tok' } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { hasKey: false });
});
