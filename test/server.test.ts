import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry, type RuntimeTurnRequest, type RuntimeTurnResult } from '#runtime';
import { createApp } from '../apps/server/src/app.ts';

test('HTTP API: demo seed, /context prune & handoff, mockup CSP isolation, and API-key masking', async (t) => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  t.after(() => instance.dispose());
  const { app } = instance;

  // Health
  const health = await app.request('/api/health');
  assert.equal(health.status, 200);

  // Demo project seeded
  const projRes = await app.request('/api/projects');
  const { projects } = (await projRes.json()) as { projects: Array<{ id: string; name: string }> };
  assert.equal(projects.length, 1);
  const projectId = projects[0]!.id;

  // Sessions & /context grid
  const sesRes = await app.request(`/api/projects/${projectId}/sessions`);
  const { sessions } = (await sesRes.json()) as { sessions: Array<{ sessionId: string; agentRole: string; usedTokens: number; epoch: number }> };
  assert.ok(sessions.length >= 1);
  // The orchestrator session holds the superseded file read; Studio sessions sit alongside it.
  const sessionId = sessions.find((s) => s.agentRole === 'build:orchestrator')!.sessionId;

  // Epoch prune frees tokens from the superseded file read
  const pruneRes = await app.request(`/api/sessions/${sessionId}/context/epoch-prune`, { method: 'POST' });
  assert.equal(pruneRes.status, 200);
  const pruneData = (await pruneRes.json()) as { tokensSaved: number; prunedItemIds: string[] };
  assert.ok(pruneData.prunedItemIds.length >= 1);
  assert.ok(pruneData.tokensSaved > 0);

  // Compiled Handoff rotation
  const handoffRes = await app.request(`/api/sessions/${sessionId}/context/handoff`, { method: 'POST' });
  assert.equal(handoffRes.status, 200);
  const handoffData = (await handoffRes.json()) as { snapshot: { epoch: number; handoffCount: number } };
  assert.equal(handoffData.snapshot.epoch, 2);
  assert.equal(handoffData.snapshot.handoffCount, 1);

  // Sandboxed Mockup iframe carries strict zero-network CSP
  const bpRes = await app.request(`/api/projects/${projectId}/blueprint`);
  const { mockups } = (await bpRes.json()) as { mockups: Array<{ id: string }> };
  assert.ok(mockups.length >= 1);
  const frameRes = await app.request(`/api/mockups/${mockups[0]!.id}/frame`, { method: 'POST' });
  const { url } = (await frameRes.json()) as { url: string };
  const htmlRes = await app.request(url);
  assert.equal(htmlRes.status, 200);
  assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'none'"));

  // API keys never leak back to the browser
  const saveKeyRes = await app.request('/api/settings/api-keys', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ 'pi-anthropic': 'sk-ant-secret-12345' }),
  });
  const keyText = await saveKeyRes.text();
  assert.ok(!keyText.includes('sk-ant-secret-12345'));
  assert.ok(keyText.includes('"pi-anthropic":true'));

  // Local observability summary
  const obsRes = await app.request(`/api/projects/${projectId}/observability`);
  assert.equal(obsRes.status, 200);
  const { summary } = (await obsRes.json()) as { summary: { handoffCount: number; prunedTokensTotal: number } };
  assert.equal(summary.handoffCount, 1);
  assert.ok(summary.prunedTokensTotal > 0);
});

test('Demo: seeds a real git repo whose reviewed branch merges into main for real, and cleans up', async () => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  const repoPath = instance.demoRepoPath;
  try {
    assert.ok(repoPath && fs.existsSync(path.join(repoPath, '.git')), 'demo repo is a real git repository');
    const gitOut = (...args: string[]) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
    assert.equal(gitOut('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    for (const f of ['package.json', 'README.md', 'src/ingest/session-hash.js', 'src/db/funnel-query.js', 'test/funnel.test.js']) {
      assert.ok(fs.existsSync(path.join(repoPath, f)), `${f} is on main`);
    }
    for (const f of ['memory.md', 'map.md', 'spec/funnel-conversion.md', 'design/funnel-ui.md']) {
      assert.ok(gitOut('ls-files', `.assembly-line/${f}`), `.assembly-line/${f} is committed on main`);
    }

    const projectId = instance.store.listProjects()[0]!.id;
    const task = instance.store.listTasks(projectId).find((x) => x.status === 'pr_open')!;
    assert.equal(task.prNumber, null);
    assert.equal(task.headSha, gitOut('rev-parse', 'al/funnel-query-engine'));
    assert.deepEqual(gitOut('diff', '--name-only', 'main', task.headSha!).split('\n').sort(), [...task.changedFiles].sort());

    // Approve & Merge from the Sacred Inbox performs a local git merge of the reviewed commit.
    const signoff = instance.store.listInbox(projectId).find((i) => i.kind === 'signoff' && i.entityId === task.id)!;
    const res = await instance.app.request(`/api/inbox/${signoff.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chosenOption: 'merge', headSha: task.headSha }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(instance.store.getTask(task.id)!.status, 'merged');
    execFileSync('git', ['merge-base', '--is-ancestor', task.headSha!, 'main'], { cwd: repoPath });
    assert.match(fs.readFileSync(path.join(repoPath, 'src/db/funnel-query.js'), 'utf8'), /MAX_STEPS = 5/);
  } finally {
    instance.dispose();
  }
  assert.ok(!fs.existsSync(path.dirname(repoPath!)), 'temp demo repo removed on dispose');
});

test('GET /api/tasks/:id/diff returns the real per-file unified diff of the demo branch', async () => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  try {
    const projectId = instance.store.listProjects()[0]!.id;
    const task = instance.store.listTasks(projectId).find((x) => x.status === 'pr_open')!;

    const res = await instance.app.request(`/api/tasks/${task.id}/diff`);
    assert.equal(res.status, 200);
    const diff = (await res.json()) as {
      files: Array<{ path: string; additions: number; deletions: number; patch: string }>;
      totalAdditions: number;
      totalDeletions: number;
      baseRef: string;
      headRef: string;
    };
    assert.equal(diff.baseRef, 'main');
    assert.equal(diff.headRef, task.headSha);
    assert.deepEqual(diff.files.map((f) => f.path).sort(), ['src/db/funnel-query.js', 'src/ingest/session-hash.js', 'test/funnel.test.js']);
    for (const f of diff.files) {
      assert.ok(f.additions > 0, `${f.path} has additions`);
      assert.ok(f.patch.startsWith(`diff --git a/${f.path} b/${f.path}`), `${f.path} patch is its own unified diff`);
      assert.ok(f.patch.includes('\n@@ '), `${f.path} patch has hunks`);
    }
    assert.equal(diff.totalAdditions, diff.files.reduce((n, f) => n + f.additions, 0));
    assert.equal(diff.totalDeletions, diff.files.reduce((n, f) => n + f.deletions, 0));
    assert.ok(diff.files.find((f) => f.path === 'src/db/funnel-query.js')!.patch.includes('MAX_STEPS = 5'));

    // A task with no branch yet yields an empty diff, and an unknown task is a 404.
    const ready = instance.store.listTasks(projectId).find((x) => x.status === 'ready')!;
    const empty = (await (await instance.app.request(`/api/tasks/${ready.id}/diff`)).json()) as { files: unknown[]; totalAdditions: number };
    assert.deepEqual(empty.files, []);
    assert.equal(empty.totalAdditions, 0);
    assert.equal((await instance.app.request('/api/tasks/nope/diff')).status, 404);
  } finally {
    instance.dispose();
  }
});

test('HTTP API: approving a Blueprint doc is bound to the version the approver saw', async (t) => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  t.after(() => instance.dispose());
  const { app } = instance;
  const { projects } = (await (await app.request('/api/projects')).json()) as { projects: Array<{ id: string }> };
  const projectId = projects[0]!.id;
  const { docs } = (await (await app.request(`/api/projects/${projectId}/blueprint`)).json()) as {
    docs: Array<{ id: string; kind: string; slug: string; title: string; content: string; version: number }>;
  };
  const doc = docs[0]!;
  const seen = doc.version;

  // Someone saves a newer draft after the approver loaded `seen`.
  const saved = await app.request(`/api/projects/${projectId}/blueprint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: doc.kind, slug: doc.slug, title: doc.title, content: `${doc.content}\n\nNewer draft.`, summary: 'newer', baseVersion: seen }),
  });
  assert.equal(saved.status, 201);

  const stale = await app.request(`/api/blueprint/${doc.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: seen }),
  });
  assert.equal(stale.status, 409);
  const after = (await (await app.request(`/api/projects/${projectId}/blueprint`)).json()) as {
    docs: Array<{ id: string; version: number; approvedVersion: number | null }>;
  };
  const current = after.docs.find((d) => d.id === doc.id)!;
  assert.equal(current.version, seen + 1);
  assert.notEqual(current.approvedVersion, current.version);

  const bad = await app.request(`/api/blueprint/${doc.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 'latest' }),
  });
  assert.equal(bad.status, 400);

  // Anything that is not `{ version? }` is refused and approves nothing.
  for (const body of ['{"version":', '[]', 'null', '"2"', '{"version":0}', '{"version":1.5}', '{"v":1}', ' \n ']) {
    const res = await app.request(`/api/blueprint/${doc.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 400, body);
  }
  const unchanged = instance.store.getBlueprintDoc(doc.id)!;
  assert.notEqual(unchanged.approvedVersion, unchanged.version);
  assert.equal((await app.request('/api/blueprint/nope/approve', { method: 'POST' })).status, 404);

  const ok = await app.request(`/api/blueprint/${doc.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: current.version }),
  });
  assert.equal(ok.status, 200);
  const { doc: approved } = (await ok.json()) as { doc: { version: number; approvedVersion: number } };
  assert.equal(approved.approvedVersion, approved.version);
});

test('HTTP API: approving a plan twice creates one task set, and a bad body approves nothing', async (t) => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  t.after(() => instance.dispose());
  const { app, store } = instance;
  const project = store.listProjects()[0]!;
  const initiative = store.listInitiatives(project.id).find((i) => i.architectureDraft !== null && i.phase !== 'build')!;
  const before = store.listTasks(project.id).length;
  const approve = (body?: string) =>
    app.request(`/api/initiatives/${initiative.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body }),
    });

  const { planRevision } = initiative;
  const seen = (rest: object = {}) => JSON.stringify({ planRevision, ...rest });
  for (const body of [undefined, '{', '[]', 'null', '{}', seen({ tasks: [{}] }), seen({ task: [] }), '  ']) assert.equal((await approve(body)).status, 400, body);
  assert.equal(store.getInitiative(initiative.id)!.phase, initiative.phase);
  assert.equal(store.listTasks(project.id).length, before);

  const [first, second] = await Promise.all([approve(seen()), approve(seen())]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const ids = async (r: Response) => ((await r.json()) as { tasks: Array<{ id: string }> }).tasks.map((x) => x.id).sort();
  // Whichever ran second answers with the initiative's tasks (the demo's had some before) and creates none.
  const [created, all] = [await ids(first), await ids(second)].sort((a, b) => a.length - b.length) as [string[], string[]];
  assert.ok(created.length > 0);
  assert.deepEqual(all, store.listTasks(project.id).filter((x) => x.initiativeId === initiative.id).map((x) => x.id).sort());
  assert.ok(created.every((id) => all.includes(id)));
  assert.equal(store.listTasks(project.id).length, before + created.length);
  // New tasks for an approved plan are refused rather than silently dropped.
  assert.equal((await approve(seen({ tasks: [{ title: 'Extra' }] }))).status, 400);
});

test('Store transactions: nested failure rolls back on its own, outer failure rolls back everything', () => {
  const { store } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'T', repoPath: '/tmp/al-tx-nonexistent' });
  const titles = () => store.listTasks(project.id).map((x) => x.title).sort();
  store.transaction(() => {
    store.createTask({ projectId: project.id, title: 'kept' });
    assert.throws(
      () =>
        store.transaction(() => {
          store.createTask({ projectId: project.id, title: 'inner' });
          throw new Error('inner failed');
        }),
      /inner failed/,
    );
  });
  assert.deepEqual(titles(), ['kept']);
  assert.throws(
    () =>
      store.transaction(() => {
        store.transaction(() => store.createTask({ projectId: project.id, title: 'lost' }));
        throw new Error('outer failed');
      }),
    /outer failed/,
  );
  assert.deepEqual(titles(), ['kept']);
});

test('HTTP API: cancelling an initiative or side chat with nothing running says so; unknown ones are 404', async (t) => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  t.after(() => instance.dispose());
  const { app, store } = instance;
  const initiative = store.listInitiatives(store.listProjects()[0]!.id)[0]!;
  const post = (url: string) => app.request(url, { method: 'POST', headers: { host: 'localhost' } });
  const idle = await post(`/api/initiatives/${initiative.id}/cancel`);
  assert.equal(idle.status, 200);
  assert.deepEqual(await idle.json(), { cancelled: false });
  assert.equal((await post('/api/initiatives/nope/cancel')).status, 404);
  assert.equal((await post('/api/side-chats/nope/cancel')).status, 404);
});

test('a project is not deleted while an agent works in it, in its Studio threads or its side chats', async () => {
  const held: Array<() => void> = [];
  const fake = new FakeRuntime();
  const real = new DefaultRuntimeRegistry();
  const runtime: RuntimeRegistry = {
    detectProviders: () => real.detectProviders(),
    tierOf: () => 'owned',
    familyOf: (provider) => real.familyOf(provider),
    async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
      await new Promise<void>((resolve) => held.push(resolve));
      return fake.runTurn(req);
    },
  };
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-del-'));
  const instance = createApp({ dbPath: ':memory:', runtime });
  const { app, store, studio } = instance;
  const tick = () => new Promise((r) => setImmediate(r));
  const post = (url: string, body: unknown) =>
    app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', host: 'localhost' }, body: JSON.stringify(body) });
  const remove = (id: string) => app.request(`/api/projects/${id}`, { method: 'DELETE', headers: { host: 'localhost' } });
  try {
    const project = store.createProject({ name: 'Busy', repoPath: repo, settings: {} });
    const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });

    // A Studio turn at work.
    const sent = studio.sendMessage({ initiativeId: initiative.id, text: 'hi', targets: ['pm'] });
    await tick();
    assert.equal(studio.hasActiveWork(project.id), true);
    const refused = await remove(project.id);
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { code: string }).code, 'STUDIO_BUSY');
    assert.ok(store.getProject(project.id), 'nothing was deleted');
    studio.cancelInitiativeTurn(initiative.id);
    held.shift()!();
    await sent;
    assert.equal(studio.hasActiveWork(project.id), false);

    // A side chat at work.
    const chat = studio.createSideChat(initiative.id);
    const side = post(`/api/side-chats/${chat.id}/messages`, { text: 'q' });
    for (let i = 0; i < 50 && held.length === 0; i++) await tick();
    assert.equal((await remove(project.id)).status, 409);
    held.shift()!();
    await side;

    // Everything is quiet: the project goes.
    assert.equal((await remove(project.id)).status, 200);
    assert.equal(store.getProject(project.id), undefined);
  } finally {
    await instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
