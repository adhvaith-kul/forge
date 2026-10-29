import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setup } from './helpers.ts';
import { buildApi } from '../server/http/api.ts';
import { startServer } from '../server/http/server.ts';

async function boot() {
  const t = setup({ mode: 'manual' });
  const router = buildApi({ store: t.store, engine: t.engine, providers: [t.gptP, t.claudeP] });
  const srv = await startServer({ port: 0, bus: t.bus, router, token: 'test-token-123' });
  const base = `http://127.0.0.1:${srv.port}`;
  const api = (path: string, init: RequestInit = {}) => fetch(base + '/api' + path, {
    ...init, headers: { 'content-type': 'application/json', 'x-al-token': 'test-token-123', ...(init.headers ?? {}) },
  });
  return { t, srv, base, api };
}

/** Raw request so we can set a forged Host header (fetch forbids it). */
function raw(port: number, opts: { path: string; host: string; method?: string; headers?: Record<string, string> }) {
  return new Promise<number>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: opts.path, method: opts.method ?? 'GET',
      headers: { host: opts.host, ...(opts.headers ?? {}) } }, res => { res.resume(); resolve(res.statusCode!); });
    req.on('error', reject);
    req.end();
  });
}

test('server binds to 127.0.0.1 only', async () => {
  const { srv } = await boot();
  assert.equal((srv.server.address() as { address: string }).address, '127.0.0.1');
  await srv.close();
});

test('API requires the per-launch token', async () => {
  const { srv, base, api } = await boot();
  assert.equal((await fetch(base + '/api/projects')).status, 401);
  assert.equal((await fetch(base + '/api/projects', { headers: { 'x-al-token': 'wrong' } })).status, 401);
  assert.equal((await api('/projects')).status, 200);
  assert.equal((await fetch(base + '/api/events')).status, 401);
  await srv.close();
});

test('DNS-rebinding Host headers and foreign Origins are rejected', async () => {
  const { srv, api } = await boot();
  assert.equal(await raw(srv.port, { path: '/api/projects', host: 'evil.example:80', headers: { 'x-al-token': 'test-token-123' } }), 421);
  assert.equal((await api('/projects', { method: 'POST', body: JSON.stringify({ name: 'x' }), headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await api('/projects', { method: 'POST', body: JSON.stringify({ name: 'x' }), headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  await srv.close();
});

test('JSON bodies must be application/json (blocks form-based CSRF)', async () => {
  const { srv, api } = await boot();
  const res = await api('/projects', { method: 'POST', body: 'name=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.status, 415);
  await srv.close();
});

test('index.html carries the token and a strict CSP', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-static-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head><body></body></html>');
  const t = setup();
  const router = buildApi({ store: t.store, engine: t.engine, providers: [t.gptP] });
  const srv = await startServer({ port: 0, bus: t.bus, router, token: 'tok', staticDir: dir });
  const res = await fetch(`http://127.0.0.1:${srv.port}/`);
  assert.match(await res.text(), /<meta name="al-token" content="tok">/);
  assert.match(res.headers.get('content-security-policy')!, /script-src 'self'/);
  assert.match(res.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal((await fetch(`http://127.0.0.1:${srv.port}/../../etc/passwd`)).status, 200); // falls back to index, never escapes dir
  await srv.close();
});

test('end-to-end over HTTP: post a message, receive SSE events, idempotent clientId', async () => {
  const { t, srv, base, api } = await boot();
  const events: string[] = [];
  const ctrl = new AbortController();
  const sse = await fetch(`${base}/api/events?token=test-token-123`, { signal: ctrl.signal });
  const reader = sse.body!.getReader();
  const pump = (async () => {
    const dec = new TextDecoder();
    try { for (;;) { const { value, done } = await reader.read(); if (done) break; events.push(dec.decode(value)); } } catch { /* aborted */ }
  })();
  const body = JSON.stringify({ text: '@GPT hello', clientId: 'abc' });
  const r1 = await (await api(`/discussions/${t.discussion.id}/messages`, { method: 'POST', body })).json();
  const r2 = await (await api(`/discussions/${t.discussion.id}/messages`, { method: 'POST', body })).json();
  assert.equal(r1.message.id, r2.message.id);
  await t.engine.waitIdle(t.discussion.id);
  await new Promise(r => setTimeout(r, 50));
  ctrl.abort();
  await pump;
  const all = events.join('');
  assert.match(all, /event: message.created/);
  assert.match(all, /event: run.delta/);
  assert.match(all, /^id: \d+/m);
  const view = await (await api(`/discussions/${t.discussion.id}`)).json();
  assert.equal(view.messages.length, 2);
  await srv.close();
});

test('validation errors return 400, unknown ids 404', async () => {
  const { t, srv, api } = await boot();
  assert.equal((await api(`/discussions/${t.discussion.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'chaos' }) })).status, 400);
  assert.equal((await api('/discussions/nope')).status, 404);
  assert.equal((await api(`/discussions/${t.discussion.id}`, { method: 'PATCH', body: JSON.stringify({ autoLimit: 999 }) })).status, 400);
  await srv.close();
});

test('partial PATCHes keep the fields they omit', async () => {
  const { t, srv, api } = await boot();
  const r1 = await api(`/discussions/${t.discussion.id}`, { method: 'PATCH', body: JSON.stringify({ mode: 'auto' }) });
  assert.equal(r1.status, 200);
  const r2 = await api(`/discussions/${t.discussion.id}`, { method: 'PATCH', body: JSON.stringify({ topic: 'New topic' }) });
  assert.equal(r2.status, 200);
  const d = t.store.discussion(t.discussion.id)!;
  assert.equal(d.mode, 'auto');
  assert.equal(d.topic, 'New topic');
  assert.equal(d.settleCeiling, 12);
  const r3 = await api(`/participants/${t.gpt.id}`, { method: 'PATCH', body: JSON.stringify({ effort: 'low' }) });
  assert.equal(r3.status, 200);
  assert.equal(t.store.participant(t.gpt.id)!.provider, t.gpt.provider);
  await srv.close();
});

test('GET /messages/:id returns the message with its discussion', async () => {
  const { t, srv, api } = await boot();
  const { message } = t.engine.postOwnerMessage({ discussionId: t.discussion.id, text: '@GPT hi' });
  await t.engine.waitIdle(t.discussion.id);
  const body = await (await api(`/messages/${message.id}`)).json();
  assert.equal(body.discussion.id, t.discussion.id);
  assert.equal(body.groupId, t.group.id);
  await srv.close();
});
