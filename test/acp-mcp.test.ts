import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { agent, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { BuildOrchestrator, parseLoopbackUrl, splitCommandSafe, verifyHttpEndpoint } from '#build';
import { ContextEngine } from '#context';
import {
  choosePermissionOption,
  chooseResumeMode,
  DefaultRuntimeRegistry,
  killChildReliably,
  runAcpClientTurn,
  type RuntimeRegistry,
  type RuntimeTurnRequest,
} from '#runtime';
import { openDatabase, Store } from '#store';
import { createApp } from '../apps/server/src/app.ts';

// ---------------------------------------------------------------------------
// ACP: in-process agent() <-> client() round trip (no external binaries)
// ---------------------------------------------------------------------------
function makeFakeAcpAgent(opts: { resume: boolean }) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const permissionOutcomes: unknown[] = [];
  const app = agent({ name: 'fake-acp-agent' })
    .onRequest('initialize', (ctx) => {
      calls.push({ method: 'initialize', params: ctx.params as never });
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: opts.resume ? { resume: {} } : {} },
      };
    })
    .onRequest('session/new', (ctx) => {
      calls.push({ method: 'session/new', params: ctx.params as never });
      return { sessionId: 'sess-1' };
    })
    .onRequest('session/resume', (ctx) => {
      calls.push({ method: 'session/resume', params: ctx.params as never });
      return {};
    })
    .onRequest('session/prompt', async (ctx) => {
      calls.push({ method: 'session/prompt', params: ctx.params as never });
      const { sessionId } = ctx.params;
      const update = (u: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update: u } as never);

      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Edit file', status: 'pending' });
      const perm = await ctx.client.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-1', title: 'Edit file' },
        options: [
          { optionId: 'rej', name: 'Reject', kind: 'reject_once' },
          { optionId: 'always', name: 'Always', kind: 'allow_always' },
          { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        ],
      });
      permissionOutcomes.push(perm.outcome);
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Edit file', status: 'completed' });
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } });
      return { stopReason: 'end_turn' };
    });
  return { app, calls, permissionOutcomes };
}

function turnRequest(over: Partial<RuntimeTurnRequest> = {}): RuntimeTurnRequest {
  return {
    provider: 'claude-code',
    model: 'x',
    systemPrompt: 'SYS',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
    ],
    ...over,
  } as RuntimeTurnRequest;
}

test('ACP: permission negotiation, streamed updates, and MCP server hand-off over an in-process transport', async () => {
  const fake = makeFakeAcpAgent({ resume: false });
  const deltas: string[] = [];
  const tools: string[] = [];
  const out = await runAcpClientTurn(
    fake.app,
    turnRequest({
      // Workers in their own worktree get workspace_write; every other turn defaults to read_only.
      permissionPolicy: 'workspace_write',
      mcpServerUrl: 'http://127.0.0.1:1/mcp/tok',
      mcpBearerToken: 'tok',
      onTextDelta: (d) => deltas.push(d),
      onToolEvent: (e) => tools.push(`${e.phase}:${e.name}`),
    }),
    '/tmp',
  );

  assert.equal(out.text, 'Hello world');
  assert.deepEqual(deltas, ['Hello ', 'world']);
  assert.deepEqual(tools, ['start:Edit file', 'end:Edit file']);
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.externalSessionId, 'sess-1');
  // The client picked allow_once even though reject_once and allow_always were offered first.
  assert.deepEqual(fake.permissionOutcomes, [{ outcome: 'selected', optionId: 'once' }]);

  const created = fake.calls.find((c) => c.method === 'session/new')!;
  assert.deepEqual(created.params.mcpServers, [
    { type: 'http', name: 'assembly-line', url: 'http://127.0.0.1:1/mcp/tok', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
  ]);
  const prompt = JSON.stringify(fake.calls.find((c) => c.method === 'session/prompt')!.params);
  assert.ok(prompt.includes('SYS') && prompt.includes('first') && prompt.includes('second'));
});

test('ACP: a tool call keeps its name when later updates leave out the title, and a failed one ends too', async () => {
  const app = agent({ name: 'untitled-updates' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: 'sess-1' }))
    .onRequest('session/prompt', async (ctx) => {
      const { sessionId } = ctx.params;
      const update = (u: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update: u } as never);
      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read file', status: 'pending' });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', title: 'Search', status: 'pending' });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress' });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', status: 'failed' });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-3', title: 'List', status: 'completed' });
      return { stopReason: 'end_turn' };
    });
  const tools: string[] = [];
  const out = await runAcpClientTurn(app, turnRequest({ onToolEvent: (e) => tools.push(`${e.phase}:${e.name}`) }), '/tmp');
  assert.deepEqual(tools, ['start:Read file', 'start:Search', 'end:Read file', 'end:Search', 'start:List', 'end:List']);
  assert.deepEqual(out.toolCalls.map((t) => [t.name, t.result]), [['Read file', 'completed'], ['Search', 'failed'], ['List', 'completed']]);
});

test('ACP: externalSessionId resumes the session and sends only what it has not seen', async () => {
  const fake = makeFakeAcpAgent({ resume: true });
  const request = turnRequest({ externalSessionId: 'sess-prev', resumeMessages: [{ role: 'user', content: 'second' }] });
  const out = await runAcpClientTurn(fake.app, request, '/tmp');

  const methods = fake.calls.map((c) => c.method);
  assert.ok(methods.includes('session/resume'));
  assert.ok(!methods.includes('session/new'));
  assert.equal(out.externalSessionId, 'sess-prev');
  assert.equal(out.text, 'Hello world');
  const prompt = JSON.stringify(fake.calls.find((c) => c.method === 'session/prompt')!.params);
  assert.ok(prompt.includes('second') && !prompt.includes('first') && !prompt.includes('SYS'));

  // An agent without resume/load support gets a fresh session instead.
  const noResume = makeFakeAcpAgent({ resume: false });
  const fresh = await runAcpClientTurn(noResume.app, turnRequest({ externalSessionId: 'sess-prev' }), '/tmp');
  assert.ok(noResume.calls.some((c) => c.method === 'session/new'));
  assert.equal(fresh.externalSessionId, 'sess-1');
});

test('ACP: explicit permission and resume rules', () => {
  const opt = (optionId: string, kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always') => ({ optionId, name: optionId, kind });
  assert.equal(choosePermissionOption([opt('a', 'allow_always'), opt('b', 'allow_once')])?.optionId, 'b');
  assert.equal(choosePermissionOption([opt('r', 'reject_always'), opt('a', 'allow_always')])?.optionId, 'a');
  assert.equal(choosePermissionOption([opt('r', 'reject_once')])?.optionId, 'r');
  assert.equal(choosePermissionOption([]), null);

  const init = (caps: object) => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: caps }) as never;
  assert.equal(chooseResumeMode(undefined, init({ loadSession: true })), 'new');
  assert.equal(chooseResumeMode('s', init({ sessionCapabilities: { resume: {} }, loadSession: true })), 'resume');
  assert.equal(chooseResumeMode('s', init({ loadSession: true })), 'load');
  assert.equal(chooseResumeMode('s', init({})), 'new');
});

test('ACP: killChildReliably escalates to SIGKILL when a child ignores SIGTERM', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
  const exited = new Promise<string | null>((resolve) => child.once('exit', (_c, sig) => resolve(sig)));
  killChildReliably(child, 100);
  killChildReliably(child, 100); // idempotent
  assert.equal(await exited, 'SIGKILL');
});

// ---------------------------------------------------------------------------
// MCP: live HTTP JSON-RPC endpoint /mcp/:token
// ---------------------------------------------------------------------------
test('MCP: initialize, tools/list, tools/call and token rejection over the live /mcp/:token endpoint', async () => {
  const { app, store, context, mcpRegistry } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'MCP', repoPath: '/tmp/al-mcp-test' });
  const task = store.createTask({ projectId: project.id, title: 'Build thing' });

  store.upsertBlueprintDoc({ projectId: project.id, kind: 'spec', slug: 'checkout', title: 'Checkout Spec', content: 'Payments use idempotency keys everywhere.', authorId: 'human:t', approve: true });
  store.upsertBlueprintDoc({ projectId: project.id, kind: 'spec', slug: 'draft', title: 'Draft Spec', content: 'Secret unapproved idempotency plan.', authorId: 'human:t' });
  store.upsertBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'Memory', content: '# Memory\n- Always use idempotency keys.', authorId: 'human:t', approve: true });
  const hugeLog = Array.from({ length: 200 }, (_, i) => `line ${i + 1}: ${i === 150 ? 'NEEDLE_FAILURE' : 'ok'}`).join('\n');
  const vaulted = context.vault.captureIfLarge({ projectId: project.id, sourceTool: 't', label: 'log', rawContent: hugeLog, inlineLimit: 100 });
  assert.ok(vaulted.handle);

  const session = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: `agent:worker:${task.id}` });
  const rpc = (token: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`/mcp/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await rpc(session.token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { id: number; result: { content: Array<{ text: string }>; isError: boolean } };
    assert.equal(json.id, 7);
    return json.result;
  };

  // initialize negotiates a supported protocol version
  const init = (await (await rpc(session.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).json()) as {
    result: { protocolVersion: string; capabilities: { tools: object }; serverInfo: { name: string } };
  };
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.ok(init.result.capabilities.tools);
  assert.equal(init.result.serverInfo.name, 'assembly-line');

  // initialized notification: 202, no body
  const note = await rpc(session.token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);

  const list = (await (await rpc(session.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()) as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['blueprint_read', 'blueprint_search', 'context_query', 'memory_propose', 'request_decision']);

  // context_query hits the vault
  const q = await call('context_query', { handle: vaulted.handle, query: 'NEEDLE_FAILURE' });
  assert.equal(q.isError, false);
  assert.ok(q.content[0]!.text.includes('151: line 151: NEEDLE_FAILURE'));

  // blueprint_search sees approved docs + memory, never the unapproved draft
  const search = await call('blueprint_search', { query: 'idempotency' });
  assert.ok(search.content[0]!.text.includes('spec/checkout'));
  assert.ok(search.content[0]!.text.includes('memory/memory'));
  assert.ok(!search.content[0]!.text.includes('draft'));

  // blueprint_read: list, read, and refusal for unapproved
  assert.ok((await call('blueprint_read', {})).content[0]!.text.includes('spec/checkout'));
  assert.ok((await call('blueprint_read', { kind: 'memory', slug: 'memory' })).content[0]!.text.includes('Always use idempotency keys'));
  assert.ok((await call('blueprint_read', { kind: 'spec', slug: 'draft' })).content[0]!.text.includes('No readable'));

  // request_decision creates a Sacred Inbox decision attributed to the agent
  const dec = await call('request_decision', {
    title: 'Which payment provider?',
    body: 'Spec is silent.',
    options: [{ id: 'stripe', label: 'Stripe', consequence: 'Fast', recommended: true }],
  });
  assert.equal(dec.isError, false);
  const decisions = store.listInbox(project.id).filter((i) => i.kind === 'decision' && i.title === 'Which payment provider?');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.requestedBy, `agent:worker:${task.id}`);
  assert.equal(decisions[0]!.entityId, task.id);
  assert.equal(decisions[0]!.options[0]!.id, 'stripe');

  // Invalid tool args are a tool error, not a transport error
  assert.equal((await call('request_decision', { title: '' })).isError, true);

  // memory_propose is staged in the Inbox with a structured payload; memory.md is untouched until accepted
  const memBefore = store.getBlueprintDocBySlug(project.id, 'memory', 'memory')!.content;
  const prop = await call('memory_propose', { convention: 'Use idempotency keys', rationale: 'Retries double-charged once' });
  assert.equal(prop.isError, false);
  const proposal = store.listInbox(project.id).find((i) => i.title.startsWith('Memory proposal:'));
  assert.deepEqual(proposal?.payload, { type: 'memory_proposal', convention: 'Use idempotency keys', rationale: 'Retries double-charged once' });
  assert.deepEqual(proposal?.options.map((o) => o.id), ['add_memory', 'reject']);
  assert.equal(store.getBlueprintDocBySlug(project.id, 'memory', 'memory')!.content, memBefore);

  // JSON-RPC protocol errors
  const unknownMethod = (await (await rpc(session.token, { jsonrpc: '2.0', id: 3, method: 'nope' })).json()) as { error: { code: number } };
  assert.equal(unknownMethod.error.code, -32601);
  const unknownTool = (await (await rpc(session.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'rm_rf' } })).json()) as { error: { code: number } };
  assert.equal(unknownTool.error.code, -32602);
  assert.equal((await app.request(`/mcp/${session.token}`, { method: 'POST', body: '{not json' })).status, 400);
  assert.equal((await app.request(`/mcp/${session.token}`)).status, 405);

  // Auth: unknown token, mismatched bearer, matching bearer, revoked, expired
  const ping = { jsonrpc: '2.0', id: 9, method: 'ping' };
  assert.equal((await rpc('deadbeef', ping)).status, 401);
  assert.equal((await rpc(session.token, ping, { Authorization: 'Bearer other' })).status, 401);
  assert.equal((await rpc(session.token, ping, { Authorization: `Bearer ${session.token}` })).status, 200);

  const shortLived = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: 'agent:x' }, 5);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await rpc(shortLived.token, ping)).status, 401);

  session.revoke();
  assert.equal((await rpc(session.token, ping)).status, 401);
});

test('MCP: a real listening server hands out a working per-turn URL and revokes it on close()', async () => {
  const instance = createApp({ dbPath: ':memory:' });
  const project = instance.store.createProject({ name: 'Live', repoPath: '/tmp/al-mcp-live' });
  const task = instance.store.createTask({ projectId: project.id, title: 'T' });
  const running = instance.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    // Same factory the BuildOrchestrator receives (via the app's createMcpSession wiring).
    const handle = instance.createMcpSession({ projectId: project.id, taskId: task.id, actor: 'agent:worker:t' });
    assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{48}$/);

    const post = (url: string) =>
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const live = await post(handle.url);
    assert.equal(live.status, 200);
    assert.equal(((await live.json()) as { result: { tools: unknown[] } }).result.tools.length, 5);

    handle.close();
    handle.close(); // idempotent
    assert.equal((await post(handle.url)).status, 401);
    assert.equal(instance.mcpRegistry.size, 0);
  } finally {
    await running.close();
  }
});

// ---------------------------------------------------------------------------
// Verifier: bounded, loopback-only live-URL check with vaulted output
// ---------------------------------------------------------------------------
async function withServer<T>(handler: http.RequestListener, fn: (base: string) => Promise<T>): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Verifier: splitCommandSafe groups quoted args and rejects shell syntax', () => {
  assert.deepEqual(splitCommandSafe('npm run  test'), ['npm', 'run', 'test']);
  assert.deepEqual(splitCommandSafe('node -e "process.exit(0)"'), ['node', '-e', 'process.exit(0)']);
  assert.deepEqual(splitCommandSafe("echo 'a b' \"\""), ['echo', 'a b', '']);
  for (const bad of ['a; b', 'a && b', 'a | b', 'a > f', 'a $(b)', 'a `b`', 'a "$HOME"', 'a\\b', 'a\nb', '(a)', 'a "b', '   ']) {
    assert.throws(() => splitCommandSafe(bad), Error, bad);
  }
});

test('Verifier: loopback-only HTTP check vaults full output; failures, redirects and non-loopback are rejected', async () => {
  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const project = store.createProject({ name: 'V', repoPath: '/tmp/al-verify-test' });
  const base = { projectId: project.id, sessionId: null, context, retryDelayMs: 5 };

  const bigBody = `<html>${'x'.repeat(5_000)}\nMARKER_IN_BODY</html>`;
  await withServer(
    (req, res) => {
      if (req.url === '/redirect') return void res.writeHead(302, { location: 'http://example.com/' }).end();
      if (req.url === '/boom') return void res.writeHead(500).end('kaboom');
      res.writeHead(200, { 'content-type': 'text/html' }).end(bigBody);
    },
    async (origin) => {
      // Passing check: large body is vaulted, summary stays small
      const ok = await verifyHttpEndpoint({ ...base, url: `${origin}/`, attempts: 1 });
      assert.equal(ok.length, 1);
      assert.equal(ok[0]!.passed, true);
      assert.ok(ok[0]!.summary.includes('HTTP 200'));
      assert.ok(ok[0]!.vaultHandle);
      assert.ok(context.vault.query(project.id, { handle: ok[0]!.vaultHandle, query: 'MARKER_IN_BODY' }).includes('MARKER_IN_BODY'));

      // 500 fails after bounded retries
      const bad = await verifyHttpEndpoint({ ...base, url: `${origin}/boom`, attempts: 2 });
      assert.equal(bad[0]!.passed, false);
      assert.ok(bad[0]!.summary.includes('HTTP 500'));

      // Redirects are never followed (no hop off loopback); a 302 is not a pass
      const redirect = await verifyHttpEndpoint({ ...base, url: `${origin}/redirect`, attempts: 1 });
      assert.equal(redirect[0]!.passed, false);
      assert.ok(redirect[0]!.summary.includes('HTTP 302'));

      // Browser hook runs only after the HTTP check passes, and its log is vaulted
      let seen = '';
      const withBrowser = await verifyHttpEndpoint({
        ...base,
        url: `${origin}/`,
        attempts: 1,
        browserCheck: async (u) => {
          seen = u;
          return { passed: false, output: `console.error: boom\n${'y'.repeat(4_000)}` };
        },
      });
      assert.equal(seen, `${origin}/`);
      assert.equal(withBrowser.length, 2);
      assert.equal(withBrowser[1]!.kind, 'playwright');
      assert.equal(withBrowser[1]!.passed, false);
      assert.ok(withBrowser[1]!.vaultHandle);

      let hookRan = false;
      await verifyHttpEndpoint({ ...base, url: `${origin}/boom`, attempts: 1, browserCheck: async () => ((hookRan = true), { passed: true, output: '' }) });
      assert.equal(hookRan, false);

      // A skipped browser check is a visible pass, not a failure
      const skipped = await verifyHttpEndpoint({ ...base, url: `${origin}/`, attempts: 1, browserCheck: async () => ({ passed: true, skipped: true, output: 'not installed' }) });
      assert.ok(skipped[1]!.summary.startsWith('Skipped'));
    },
  );

  // Non-loopback / bad URLs fail closed without any network request
  for (const url of ['http://example.com/', 'ftp://127.0.0.1/', 'http://user:pw@127.0.0.1/', 'not a url']) {
    const res = await verifyHttpEndpoint({ ...base, url });
    assert.equal(res[0]!.passed, false, url);
  }
  assert.equal(parseLoopbackUrl('http://localhost:3000/health').hostname, 'localhost');
  assert.equal(parseLoopbackUrl('http://[::1]:3000/').hostname, '[::1]');

  // Connection refused is a failure, not a throw
  const refused = await verifyHttpEndpoint({ ...base, url: 'http://127.0.0.1:1/', attempts: 1 });
  assert.equal(refused[0]!.passed, false);
});

// ---------------------------------------------------------------------------
// Orchestrator wiring: per-turn MCP session lifecycle + verifyUrl in the pipeline
// ---------------------------------------------------------------------------
test('Orchestrator: Tier 2 worker turns get a per-turn MCP session closed in finally; verifyUrl joins the verification suite', async () => {
  const inner = new DefaultRuntimeRegistry();
  const workerCalls: Array<{ url?: string; token?: string }> = [];
  let failWorker = false;
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: () => 'managed_cli',
    runTurn: async (req) => {
      if (req.tools) {
        workerCalls.push({ url: req.mcpServerUrl, token: req.mcpBearerToken });
        if (failWorker) throw new Error('worker crashed');
      }
      return inner.runTurn(req);
    },
  };

  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const opened: string[] = [];
  const closed: string[] = [];
  await withServer(
    (_req, res) => void res.writeHead(200).end('ok'),
    async (origin) => {
      const project = store.createProject({
        name: 'Wired',
        repoPath: '/tmp/al-orchestrator-wiring-nonexistent',
        settings: { verifyUrl: `${origin}/health`, playwrightEnabled: true },
      });
      const build = new BuildOrchestrator({
        store,
        runtime,
        context,
        createMcpSession: (req) => {
          const token = `tok-${opened.length}`;
          opened.push(`${req.projectId}:${req.taskId}:${req.actor}`);
          return { url: `http://127.0.0.1:9/mcp/${token}`, token, close: () => void closed.push(token) };
        },
        browserCheck: async () => ({ passed: true, output: 'fine' }),
      });

      const ok = store.createTask({ projectId: project.id, title: 'Happy path' });
      const done = await build.runTask(ok.id);
      assert.equal(workerCalls[0]!.url, 'http://127.0.0.1:9/mcp/tok-0');
      assert.equal(workerCalls[0]!.token, 'tok-0');
      assert.deepEqual(closed, ['tok-0']);
      assert.deepEqual(
        done.verifications.map((v) => [v.kind, v.passed]),
        [['http', true], ['playwright', true]],
      );

      // A crashing worker still revokes its token
      failWorker = true;
      const bad = store.createTask({ projectId: project.id, title: 'Crash path' });
      await assert.rejects(build.runTask(bad.id), /worker crashed/);
      assert.deepEqual(closed, ['tok-0', 'tok-1']);
      // …and the task is never stranded mid-build: it is blocked with the reason recorded.
      const crashed = store.getTask(bad.id)!;
      assert.equal(crashed.status, 'blocked');
      assert.match(crashed.blockedReason ?? '', /worker turn: worker crashed/);
    },
  );
});
