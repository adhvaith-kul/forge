import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeDiffmap } from '#build/diffmap-normalize';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry, type RuntimeTurnRequest, type RuntimeTurnResult } from '#runtime';
import type { CommitDiff, ContextSnapshot, MessageAttachment } from '#shared';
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
  assert.deepEqual(projects.map((p) => p.name), ['PulseMetrics', 'RelayHooks'], 'the demo opens on PulseMetrics');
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
    for (const f of ['memory.md', 'map.md', 'spec/funnel-conversion.md', 'design/funnel-ui.md', 'tech/funnel-architecture.md']) {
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

test('Demo PulseMetrics: a reading tour true to its diff, a stored attachment, a setup command and a tech doc', async () => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  const attachmentsDir = instance.store.attachments.dir!;
  try {
    const { store, app } = instance;
    const project = store.listProjects()[0]!;
    const task = store.listTasks(project.id).find((x) => x.status === 'pr_open')!;

    // B5: every stop has attention, excerpts and questions; normalizing against the real diff keeps every excerpt.
    const map = task.diffmap!;
    assert.equal(map.headSha, task.headSha);
    for (const stop of map.nodes) {
      assert.ok(stop.attention?.note, `${stop.id} has attention`);
      assert.ok((stop.excerpts ?? []).length > 0 && (stop.excerpts ?? []).every((e) => e.caption), `${stop.id} has captioned excerpts`);
      assert.ok((stop.questions ?? []).length > 0, `${stop.id} has questions`);
    }
    assert.ok(map.nodes.some((n) => n.excerpts!.some((e) => e.side === 'old')), 'old-side excerpts too');
    const diff = (await (await app.request(`/api/tasks/${task.id}/diff`)).json()) as CommitDiff & { headSha: string };
    assert.equal(diff.headSha, map.headSha, 'the UI reads excerpts from this diff');
    assert.deepEqual(normalizeDiffmap(map, diff, task.headSha).nodes.map((n) => n.excerpts), map.nodes.map((n) => n.excerpts));

    // B11: the setup command passes in the task worktree.
    assert.equal(project.settings.setupCommand, 'node --check scripts/serve.js');
    execFileSync(process.execPath, ['--check', 'scripts/serve.js'], { cwd: task.worktreePath! });

    const tech = store.listApprovedBlueprintDocs(project.id, 'tech');
    assert.deepEqual(tech.map((d) => d.repoFilePath), ['.assembly-line/tech/funnel-architecture.md']);

    // The founder's first Funnel message carries a real attachment, served from the attachments folder.
    const funnel = store.listInitiatives(project.id).find((i) => i.title === 'Funnel Conversion Breakdown')!;
    const [attachment] = store.listStudioMessages(funnel.id)[0]!.attachments as MessageAttachment[];
    assert.equal(attachment?.name, 'funnel-events-sample.csv');
    assert.ok(fs.existsSync(store.attachments.pathOf(attachment!.id)));
    const served = await app.request(`/api/attachments/${attachment!.id}`);
    assert.equal(served.status, 200);
    assert.match(await served.text(), /^session,name,ts\n/);
  } finally {
    await instance.dispose();
  }
  assert.ok(!fs.existsSync(attachmentsDir), 'the in-memory demo leaves no attachments folder');
});

test('Demo RelayHooks: a blocked task with an open blocker and a Tier 2 session handed off by a compiled brief', async () => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  const repoPath = instance.store.listProjects()[1]!.repoPath;
  try {
    const { store, app } = instance;
    const [pulse, relay] = store.listProjects();
    assert.equal(relay!.name, 'RelayHooks');
    assert.equal(path.dirname(repoPath), path.dirname(instance.demoRepoPath!), 'both demo repos share one folder');

    // All three Sacred Inbox kinds are open across the demo.
    const open = [...store.listInbox(pulse!.id, false), ...store.listInbox(relay!.id, false)];
    assert.deepEqual([...new Set(open.map((i) => i.kind))].sort(), ['blocker', 'decision', 'signoff']);

    const [task, ...more] = store.listTasks(relay!.id);
    assert.equal(more.length, 0);
    assert.equal(task!.status, 'blocked');
    assert.equal(task!.verifications[0]!.passed, false);
    const blocker = store.listInbox(relay!.id, false).find((i) => i.kind === 'blocker')!;
    assert.equal(blocker.entityId, task!.id);
    const gitOut = (...args: string[]) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
    assert.equal(gitOut('rev-parse', task!.branch!), task!.headSha);
    assert.deepEqual(gitOut('diff', '--name-only', 'main', task!.headSha!).split('\n'), task!.changedFiles);
    assert.deepEqual(gitOut('ls-files', '.assembly-line').split('\n'), ['.assembly-line/memory.md', '.assembly-line/tech/delivery-retries.md']);
    assert.equal(store.listInitiatives(relay!.id).length, 1);

    // Tier 2: no surgical pruning; one handoff, whose next epoch starts from the compiled brief.
    const { sessions } = (await (await app.request(`/api/projects/${relay!.id}/sessions`)).json()) as { sessions: Array<{ sessionId: string }> };
    assert.equal(sessions.length, 1);
    const { snapshot } = (await (await app.request(`/api/sessions/${sessions[0]!.sessionId}/context`)).json()) as { snapshot: ContextSnapshot };
    assert.equal(snapshot.tier, 'managed_cli');
    assert.equal(snapshot.canSurgicalPrune, false);
    assert.deepEqual([snapshot.epoch, snapshot.handoffCount], [2, 1]);
    const brief = store.listContextItems(sessions[0]!.sessionId, 2).find((i) => i.label.startsWith('Compiled Handoff Brief'))!;
    assert.match(brief.content, /BLOCKED: Verification failed \(npm test\)/);
    assert.match(brief.content, /\[blocker\] \*\*Verification failed/);

    const { summary } = (await (await app.request(`/api/projects/${relay!.id}/observability`)).json()) as {
      summary: { handoffCount: number; byProvider: Array<{ provider: string }> };
    };
    assert.equal(summary.handoffCount, 1);
    assert.deepEqual(summary.byProvider.map((p) => p.provider).sort(), ['antigravity-acp', 'codex-acp']);
  } finally {
    await instance.dispose();
  }
  assert.ok(!fs.existsSync(repoPath), 'temp RelayHooks repo removed on dispose');
});

test('Demo on a database file: repos beside it, the attachment survives a restart, and a reseed reuses the repos', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-demo-disk-')));
  const dbPath = path.join(dir, 'state.sqlite');
  try {
    const first = createApp({ dbPath, demo: true });
    const repos = first.store.listProjects().map((p) => p.repoPath);
    const attachmentOf = (inst: typeof first) => {
      const funnel = inst.store.listInitiatives(inst.store.listProjects()[0]!.id).find((i) => i.title === 'Funnel Conversion Breakdown')!;
      return inst.store.listStudioMessages(funnel.id)[0]!.attachments![0]!;
    };
    const { id } = attachmentOf(first);
    const mains = () => repos.map((cwd) => execFileSync('git', ['rev-parse', 'main'], { cwd, encoding: 'utf8' }).trim());
    const builtMains = mains();
    await first.dispose();
    assert.deepEqual(repos, ['pulsemetrics', 'relayhooks'].map((name) => path.join(dir, 'demo-repos', name)));

    const restarted = createApp({ dbPath, demo: true });
    assert.equal(restarted.store.listProjects().length, 2, 'a seeded database is not seeded again');
    assert.equal((await restarted.app.request(`/api/attachments/${id}`)).status, 200);
    await restarted.dispose();

    // A fresh database over the same repos reseeds into them.
    for (const f of fs.readdirSync(dir)) if (f.startsWith('state.sqlite')) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    const reseeded = createApp({ dbPath, demo: true });
    assert.deepEqual(reseeded.store.listProjects().map((p) => p.repoPath), repos);
    assert.deepEqual(mains(), builtMains, 'neither repo was rebuilt');
    assert.equal(attachmentOf(reseeded).name, 'funnel-events-sample.csv');
    await reseeded.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
