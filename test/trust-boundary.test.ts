import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { createApp, MAX_MOCKUP_TICKETS } from '../apps/server/src/app.ts';
import { createTrustPolicy, isAllowedHostHeader, isAllowedOrigin } from '../apps/server/src/trust.ts';

// ---------------------------------------------------------------------------
// Host / Origin / Content-Type trust boundary
// ---------------------------------------------------------------------------
test('Trust boundary: pure Host/Origin rules', () => {
  const policy = createTrustPolicy(['studio.lan']);
  for (const ok of ['127.0.0.1:4317', 'localhost', 'localhost:5173', '[::1]:4317', 'STUDIO.lan:80']) {
    assert.equal(isAllowedHostHeader(ok, policy), true, ok);
  }
  for (const bad of [undefined, '', 'evil.com', 'evil.com:4317', '127.0.0.1.evil.com', 'localhost@evil.com', '10.0.0.5:4317', 'localhost/x']) {
    assert.equal(isAllowedHostHeader(bad, policy), false, String(bad));
  }
  assert.equal(isAllowedOrigin(undefined, policy), true);
  assert.equal(isAllowedOrigin('http://localhost:5173', policy), true);
  assert.equal(isAllowedOrigin('http://studio.lan:4317', policy), true);
  for (const bad of ['null', 'http://evil.com', 'https://localhost.evil.com', 'file:///etc/passwd', 'not a url']) {
    assert.equal(isAllowedOrigin(bad, policy), false, bad);
  }
});

test('Trust boundary: HTTP rejects foreign Host and cross-origin requests, and non-JSON API bodies', async () => {
  const { app, store } = createApp({ dbPath: ':memory:', allowedHosts: ['studio.lan'] });
  const project = store.createProject({ name: 'T', repoPath: '/tmp/al-trust-nonexistent' });

  assert.equal((await app.request('/api/health', { headers: { Host: '127.0.0.1:4317' } })).status, 200);
  assert.equal((await app.request('/api/health', { headers: { Host: 'studio.lan:4317' } })).status, 200);
  // DNS-rebinding: attacker domain resolving to 127.0.0.1 still carries its own Host.
  const rebound = await app.request('/api/projects', { headers: { Host: 'attacker.example:4317' } });
  assert.equal(rebound.status, 403);
  assert.equal(((await rebound.json()) as { code: string }).code, 'FORBIDDEN_HOST');

  // Cross-origin browser requests (simple text/plain POSTs need no preflight) are refused.
  const csrf = await app.request(`/api/projects/${project.id}/tasks`, {
    method: 'POST',
    headers: { Host: 'localhost:4317', Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'pwned' }),
  });
  assert.equal(csrf.status, 403);
  assert.equal(((await csrf.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');
  assert.equal((await app.request('/api/health', { headers: { Origin: 'null' } })).status, 403);
  assert.equal(store.listTasks(project.id).length, 0);

  // Same-origin (and Vite dev-proxy) requests work.
  const ok = await app.request(`/api/projects/${project.id}/tasks`, {
    method: 'POST',
    headers: { Host: 'localhost:5173', Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Legit' }),
  });
  assert.equal(ok.status, 201);

  // Non-JSON bodies on state-changing /api/* calls are 415 (blocks form/text CSRF payloads).
  const textBody = await app.request(`/api/projects/${project.id}/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ title: 'text' }),
  });
  assert.equal(textBody.status, 415);
  const formBody = await app.request('/api/settings/api-keys', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'pi-anthropic=sk-stolen',
  });
  assert.equal(formBody.status, 415);
  assert.equal(store.listTasks(project.id).length, 1);

  // Bodiless POSTs (e.g. "run", "approve") don't need a Content-Type.
  const bodiless = await app.request('/api/projects/nope/blueprint/import', { method: 'POST' });
  assert.notEqual(bodiless.status, 415);
});

test('Trust boundary: WebSocket upgrades require /ws, an allowed Host and a same-trust Origin', async () => {
  const instance = createApp({ dbPath: ':memory:' });
  const running = instance.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    const port = (running.server.address() as { port: number }).port;
    const connect = (path: string, headers: Record<string, string>) =>
      new Promise<'open' | number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        ws.once('open', () => {
          ws.close();
          resolve('open');
        });
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('error', () => resolve(-1));
      });

    assert.equal(await connect('/ws', { Origin: `http://127.0.0.1:${port}` }), 'open');
    assert.equal(await connect('/ws', {}), 'open'); // non-browser client, no Origin
    assert.equal(await connect('/ws', { Origin: 'https://evil.example' }), 403);
    assert.equal(await connect('/ws', { Origin: 'null' }), 403);
    assert.equal(await connect('/ws', { Host: 'attacker.example' }), 403);
    assert.equal(await connect('/wsx', {}), 403);
  } finally {
    await running.close();
  }
});

// ---------------------------------------------------------------------------
// Task PATCH allowlist
// ---------------------------------------------------------------------------
test('PATCH /api/tasks/:id allowlists user-editable fields and only backlog ↔ ready transitions', async () => {
  const { app, store } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'P', repoPath: '/tmp/al-patch-nonexistent' });
  const dep = store.createTask({ projectId: project.id, title: 'Dep' });
  const task = store.createTask({ projectId: project.id, title: 'Task' });
  const patch = (id: string, body: unknown) =>
    app.request(`/api/tasks/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const ok = await patch(task.id, { title: 'Renamed', status: 'backlog', dependsOn: [dep.id], acceptanceCriteria: ['a'] });
  assert.equal(ok.status, 200);
  const updated = store.getTask(task.id)!;
  assert.equal(updated.title, 'Renamed');
  assert.equal(updated.status, 'backlog');
  assert.deepEqual(updated.dependsOn, [dep.id]);

  // Build-owned fields can never be forged.
  for (const forged of [
    { prNumber: 1 },
    { prUrl: 'https://github.com/x/y/pull/1' },
    { worktreePath: '/' },
    { branch: 'main' },
    { ciStatus: 'passed' },
    { reviews: [] },
    { diffmap: null },
    { verifications: [] },
    { headSha: 'a'.repeat(40) },
    { status: 'merged' },
    { status: 'pr_open' },
  ]) {
    assert.equal((await patch(task.id, forged)).status, 400, JSON.stringify(forged));
  }
  assert.equal(store.getTask(task.id)!.prNumber, null);
  assert.equal(store.getTask(task.id)!.status, 'backlog');

  assert.equal((await patch(task.id, { dependsOn: [task.id] })).status, 400);
  assert.equal((await patch(task.id, { dependsOn: ['tsk_missing'] })).status, 400);

  // Status is locked once the build owns the task.
  store.updateTask(task.id, { status: 'pr_open' });
  assert.equal((await patch(task.id, { status: 'ready' })).status, 400);
  assert.equal(store.getTask(task.id)!.status, 'pr_open');
  assert.equal((await patch(task.id, { title: 'Still editable' })).status, 200);
});

// ---------------------------------------------------------------------------
// MCP auth & body bounds
// ---------------------------------------------------------------------------
test('MCP: malformed Authorization is 401 and oversized bodies are 413 (byte-counted)', async () => {
  const { app, store, mcpRegistry } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'M', repoPath: '/tmp/al-mcp-bounds' });
  const task = store.createTask({ projectId: project.id, title: 'T' });
  const { token } = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: 'agent:x' });
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const post = (headers: Record<string, string>, body = ping) =>
    app.request(`/mcp/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

  assert.equal((await post({})).status, 200);
  assert.equal((await post({ Authorization: `Bearer ${token}` })).status, 200);
  for (const bad of ['Basic abc', 'Bearer', 'Bearer ', `Token ${token}`, `Bearer ${token} extra`, `Bearer ${token.slice(0, -1)}`, 'garbage']) {
    assert.equal((await post({ Authorization: bad })).status, 401, bad);
  }

  // 100k three-byte characters = 300KB > 256KB, though only 100k JS chars.
  const multiByte = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: { pad: '€'.repeat(100_000) } });
  assert.ok(multiByte.length < 256 * 1024 && Buffer.byteLength(multiByte) > 256 * 1024);
  assert.equal((await post({}, multiByte)).status, 413);

  // Scope is exactly one of task / initiative.
  assert.throws(() => mcpRegistry.create({ projectId: project.id, actor: 'agent:x' }), /MCP_BAD_SCOPE/);
  assert.throws(() => mcpRegistry.create({ projectId: project.id, taskId: 't', initiativeId: 'i', actor: 'agent:x' }), /MCP_BAD_SCOPE/);
});

// ---------------------------------------------------------------------------
// Mockup tickets
// ---------------------------------------------------------------------------
test('Mockup frame tickets are capped and the oldest are evicted', async () => {
  const { app, store } = createApp({ dbPath: ':memory:', demo: true });
  const projectId = store.listProjects()[0]!.id;
  const mockupId = store.listMockups(projectId)[0]!.id;
  const issue = async () => ((await (await app.request(`/api/mockups/${mockupId}/frame`, { method: 'POST' })).json()) as { url: string }).url;

  const first = await issue();
  assert.equal((await app.request(first)).status, 200);
  const later: string[] = [];
  for (let i = 0; i < MAX_MOCKUP_TICKETS; i++) later.push(await issue());
  assert.equal((await app.request(first)).status, 404, 'oldest ticket evicted once the cap is reached');
  assert.equal((await app.request(later.at(-1)!)).status, 200);
});
