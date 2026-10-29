import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMcpRegistry, newMcpToken, type McpRegistry } from '../server/mcp/registry.ts';
import type { ToolCall } from '../server/providers/types.ts';

let registry: McpRegistry;
let server: http.Server;
let base: string;
const token = newMcpToken();
const calls: ToolCall[] = [];

before(async () => {
  registry = createMcpRegistry({ serverName: 'fo-test', serverVersion: '9.9.9' });
  registry.register(token, {
    tools: [{ name: 'search_history', description: 'Search messages', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
    execute: async (c) => {
      calls.push(c);
      if ((c.arguments as { query?: string }).query === 'throw') throw new Error('kaboom');
      return { callId: c.id, output: `found: ${(c.arguments as { query: string }).query}` };
    },
  });
  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/mcp')) void registry.handle(req, res);
    else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.close(); });

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown> = {}, o: { headers?: Record<string, string>; path?: string; notify?: boolean; auth?: string | null } = {}) {
  const body: Record<string, unknown> = { jsonrpc: '2.0', method, params };
  if (!o.notify) body.id = nextId++;
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...o.headers };
  if (o.auth !== null) headers.authorization = `Bearer ${o.auth ?? token}`;
  const r = await fetch(base + (o.path ?? '/mcp'), { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, headers: r.headers, json: text ? JSON.parse(text) : undefined };
}

const modernMeta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
const modernHeaders = (method: string, name?: string) => ({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) });

describe('MCP endpoint (legacy initialize era)', () => {
  test('initialize negotiates a supported version, no session id minted', async () => {
    const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.308' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type')!, /application\/json/);
    assert.equal(r.headers.get('mcp-session-id'), null);
    assert.equal(r.json.result.protocolVersion, '2025-06-18');
    assert.deepEqual(r.json.result.serverInfo, { name: 'fo-test', version: '9.9.9' });
    assert.ok(r.json.result.capabilities.tools);
    const r2 = await rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    assert.equal(r2.json.result.protocolVersion, '2025-11-25');
  });

  test('notifications/initialized → 202, ping → {}', async () => {
    const n = await rpc('notifications/initialized', {}, { notify: true });
    assert.equal(n.status, 202);
    assert.equal(n.json, undefined);
    const p = await rpc('ping');
    assert.deepEqual(p.json.result, {});
  });

  test('tools/list and tools/call', async () => {
    const l = await rpc('tools/list', {}, { headers: { 'mcp-protocol-version': '2025-11-25' } });
    assert.deepEqual(l.json.result.tools, [{ name: 'search_history', description: 'Search messages',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }]);
    const c = await rpc('tools/call', { name: 'search_history', arguments: { query: 'graph storage' } });
    assert.deepEqual(c.json.result, { content: [{ type: 'text', text: 'found: graph storage' }], isError: false });
    assert.equal(calls.at(-1)!.name, 'search_history');
    const bad = await rpc('tools/call', { name: 'rm_rf', arguments: {} });
    assert.equal(bad.json.error.code, -32602);
    const thrown = await rpc('tools/call', { name: 'search_history', arguments: { query: 'throw' } });
    assert.equal(thrown.json.result.isError, true);
    assert.match(thrown.json.result.content[0].text, /kaboom/);
    const unknown = await rpc('resources/list');
    assert.equal(unknown.json.error.code, -32601);
  });
});

describe('MCP endpoint (modern 2026-07-28 era)', () => {
  test('server/discover, tools/list, tools/call with required headers', async () => {
    const d = await rpc('server/discover', { _meta: modernMeta }, { headers: modernHeaders('server/discover') });
    assert.equal(d.status, 200);
    assert.equal(d.json.result.resultType, 'complete');
    assert.ok(d.json.result.supportedVersions.includes('2026-07-28'));
    assert.deepEqual(d.json.result._meta['io.modelcontextprotocol/serverInfo'], { name: 'fo-test', version: '9.9.9' });
    const l = await rpc('tools/list', { _meta: modernMeta }, { headers: modernHeaders('tools/list') });
    assert.equal(l.json.result.tools[0].name, 'search_history');
    assert.equal(l.json.result.cacheScope, 'private');
    const c = await rpc('tools/call', { name: 'search_history', arguments: { query: 'q' }, _meta: modernMeta }, { headers: modernHeaders('tools/call', 'search_history') });
    assert.equal(c.json.result.content[0].text, 'found: q');
    assert.equal(c.json.result.resultType, 'complete');
    // base64 sentinel form of Mcp-Name is decoded
    const enc = `=?base64?${Buffer.from('search_history').toString('base64')}?=`;
    const c2 = await rpc('tools/call', { name: 'search_history', arguments: { query: 'b' }, _meta: modernMeta }, { headers: modernHeaders('tools/call', enc) });
    assert.equal(c2.json.result.content[0].text, 'found: b');
  });

  test('header mismatch → 400 -32020; unsupported version → 400 -32022; unknown method → 404 -32601', async () => {
    const mm = await rpc('tools/call', { name: 'search_history', arguments: { query: 'q' }, _meta: modernMeta }, { headers: modernHeaders('tools/call', 'other') });
    assert.equal(mm.status, 400);
    assert.equal(mm.json.error.code, -32020);
    const noHdr = await rpc('tools/list', { _meta: modernMeta });
    assert.equal(noHdr.status, 400);
    assert.equal(noHdr.json.error.code, -32020);
    const future = { ...modernMeta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' };
    const uv = await rpc('tools/list', { _meta: future }, { headers: { ...modernHeaders('tools/list'), 'mcp-protocol-version': '2099-01-01' } });
    assert.equal(uv.status, 400);
    assert.equal(uv.json.error.code, -32022);
    assert.ok(uv.json.error.data.supported.includes('2025-11-25'));
    const nf = await rpc('prompts/list', { _meta: modernMeta }, { headers: modernHeaders('prompts/list') });
    assert.equal(nf.status, 404);
    assert.equal(nf.json.error.code, -32601);
  });
});

describe('MCP endpoint auth and transport guards', () => {
  test('bad or missing token → 401', async () => {
    assert.equal((await rpc('tools/list', {}, { auth: 'not-a-real-token-xxxxxxxxxxxx' })).status, 401);
    assert.equal((await rpc('tools/list', {}, { auth: null })).status, 401);
    assert.equal((await rpc('tools/call', { name: 'search_history', arguments: { query: 'x' } }, { auth: null, path: '/mcp/wrongwrongwrongwrongwrong' })).status, 401);
    const before = calls.length;
    await rpc('tools/call', { name: 'search_history', arguments: { query: 'x' } }, { auth: 'nope-nope-nope-nope-nope' });
    assert.equal(calls.length, before, 'executor never invoked without auth');
  });

  test('token in path works; path and bearer must agree', async () => {
    const r = await rpc('tools/list', {}, { auth: null, path: `/mcp/${token}` });
    assert.equal(r.status, 200);
    const conflict = await rpc('tools/list', {}, { path: `/mcp/${newMcpToken()}` });
    assert.equal(conflict.status, 401);
  });

  test('unregister revokes; update swaps tools', async () => {
    const t2 = newMcpToken();
    registry.register(t2, { tools: [], execute: async (c) => ({ callId: c.id, output: '' }) });
    assert.deepEqual((await rpc('tools/list', {}, { auth: t2 })).json.result.tools, []);
    registry.update(t2, { tools: [{ name: 'read_messages', description: 'r', parameters: { type: 'object' } }] });
    assert.equal((await rpc('tools/list', {}, { auth: t2 })).json.result.tools[0].name, 'read_messages');
    registry.unregister(t2);
    assert.equal((await rpc('tools/list', {}, { auth: t2 })).status, 401);
  });

  test('GET → 405, Origin → 403, bad Host → 403, non-JSON → 415, junk → 400, batch → 400', async () => {
    const g = await fetch(base + '/mcp', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(g.status, 405);
    assert.equal((await rpc('tools/list', {}, { headers: { origin: 'https://evil.example' } })).status, 403);
    const host = await new Promise<number>((resolve) => {
      const rq = http.request(base + '/mcp', { method: 'POST', headers: { host: 'evil.example:80', 'content-type': 'application/json', authorization: `Bearer ${token}` } },
        (rs) => { rs.resume(); resolve(rs.statusCode!); });
      rq.end('{}');
    });
    assert.equal(host, 403);
    const ct = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(ct.status, 415);
    const junk = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{not json' });
    assert.equal(junk.status, 400);
    assert.equal((await junk.json()).error.code, -32700);
    const batch = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '[]' });
    assert.equal(batch.status, 400);
  });
});
