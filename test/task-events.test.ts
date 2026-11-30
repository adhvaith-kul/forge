import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BuildOrchestrator } from '#build';
import { ContextEngine } from '#context';
import { execBin, initRepo } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import { TASK_EVENT_LIMITS, TaskEventSchema, clipText, safeCut, type TaskEvent } from '#shared';
import { openDatabase, Store } from '#store';
import { createApp } from '../apps/server/src/app.ts';

function setup() {
  const store = new Store(openDatabase(':memory:'));
  return { store, context: new ContextEngine(store) };
}

function runtimeWith(worker?: (req: RuntimeTurnRequest) => Promise<void>): RuntimeRegistry {
  const inner = new DefaultRuntimeRegistry();
  return {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: (p) => inner.tierOf(p),
    runTurn: async (req) => {
      if (req.permissionPolicy === 'workspace_write' && worker) await worker(req);
      return inner.runTurn(req);
    },
  };
}

const kinds = (events: TaskEvent[]) => events.map((e) => e.kind);

test('clipping never ends in half a surrogate pair', () => {
  assert.equal(clipText('abc', 3), 'abc');
  assert.equal(clipText('abcd', 3), 'ab…');
  assert.equal(clipText('a😀b', 3), 'a…');
  assert.equal(safeCut('a😀', 2), 1);
  assert.equal(safeCut('a😀', 3), 3);
});

test('event log: gapless seq per task, text bound, newest 5,000 kept, unreadable rows keep their place', () => {
  const { store } = setup();
  const project = store.createProject({ name: 'E', repoPath: '/tmp/al-events-nonexistent' });
  const a = store.createTask({ projectId: project.id, title: 'A' });
  const b = store.createTask({ projectId: project.id, title: 'B' });
  const log = (taskId: string, text: string, run = 1) => store.taskEvents.append(taskId, run, { kind: 'log', text, data: {} })!;

  assert.deepEqual(store.taskEvents.page(a.id), { events: [], hasMore: false, firstSeq: 0, lastSeq: 0 });
  assert.equal(store.taskEvents.latestRun(a.id), 0);
  assert.equal(log(a.id, 'one').seq, 1);
  assert.equal(log(b.id, 'other task').seq, 1);
  assert.equal(log(a.id, 'two', 2).seq, 2);
  assert.equal(store.taskEvents.latestRun(a.id), 2);
  assert.equal(store.taskEvents.latestRun(b.id), 1);

  const long = log(a.id, 'x'.repeat(TASK_EVENT_LIMITS.maxText + 1));
  assert.equal(long.text.length, TASK_EVENT_LIMITS.maxText);
  assert.ok(long.text.endsWith('…'));

  store.transaction(() => {
    for (let i = 0; i < TASK_EVENT_LIMITS.maxPerTask; i++) log(b.id, `line ${i}`);
  });
  const first = store.taskEvents.page(b.id, { limit: 2 });
  assert.deepEqual([first.firstSeq, first.lastSeq, first.hasMore], [2, TASK_EVENT_LIMITS.maxPerTask + 1, true]);
  assert.deepEqual(first.events.map((e) => e.seq), [2, 3]);
  const last = store.taskEvents.page(b.id, { after: TASK_EVENT_LIMITS.maxPerTask, limit: 1 });
  assert.deepEqual([last.events.map((e) => e.text), last.hasMore], [[`line ${TASK_EVENT_LIMITS.maxPerTask - 1}`], false]);
  assert.equal(store.taskEvents.page(a.id).events.length, 3, 'other tasks are not touched');

  store.db.prepare("UPDATE task_events SET kind = 'from_the_future', data_json = '{' WHERE task_id = ? AND seq = 1").run(a.id);
  const row = store.taskEvents.page(a.id).events[0]!;
  assert.deepEqual([row.seq, row.kind, row.text], [1, 'log', 'one']);

  // A deleted task takes its events with it, and a late writer changes nothing.
  assert.equal(store.deleteTask(a.id), true);
  assert.equal(store.taskEvents.append(a.id, 1, { kind: 'log', text: 'late', data: {} }), null);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?').get(a.id)!.n, 0);
});

test('a database from before this version gains the tables and keeps its data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const old = new Store(openDatabase(file));
    const project = old.createProject({ name: 'Old', repoPath: '/tmp/al-old-nonexistent' });
    const task = old.createTask({ projectId: project.id, title: 'Kept', status: 'reviewing' });
    old.db.exec('DROP TABLE task_events; DROP TABLE review_comments; DROP TABLE diff_files; DROP TABLE diff_pairs;');
    const { preview: _none, ...settings } = project.settings;
    old.db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify(settings), project.id);
    old.db.exec(`
      ALTER TABLE tasks DROP COLUMN base_sha;
      CREATE TABLE review_comments (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, head_sha TEXT NOT NULL, file TEXT NOT NULL, side TEXT NOT NULL,
        line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, excerpt TEXT NOT NULL, body TEXT NOT NULL, author_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', sent_run INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );`);
    for (const [id, status, sentRun] of [['cmt_1', 'open', null], ['cmt_2', 'sent', 2]] as const) {
      old.db
        .prepare("INSERT INTO review_comments VALUES (?, ?, ?, 'h', 'f', 'additions', 1, 1, 'x', 'b', 'human:local', ?, ?, ?, 'now')")
        .run(id, project.id, task.id, status, sentRun, id);
    }
    old.db.close();

    for (let i = 0; i < 2; i++) {
      const again = new Store(openDatabase(file));
      assert.equal(again.getProject(project.id)!.settings.preview, null);
      assert.equal(again.getTask(task.id)!.title, 'Kept');
      assert.equal(again.getTask(task.id)!.baseSha, null);
      assert.deepEqual(again.comments.list(task.id).map((c) => [c.id, c.baseSha, c.sentRun, c.firstSentRun]), [['cmt_1', '', null, null], ['cmt_2', '', 2, 2]]);
      assert.equal(again.taskEvents.page(task.id).lastSeq, i);
      const pair = { baseSha: 'a', headSha: 'b' };
      assert.equal(again.diffs.get(project.id, pair) !== null, i > 0, 'the tables are there, and keep what is written');
      again.diffs.save(project.id, pair, { files: [], truncated: false });
      if (i === 0) {
        const build = new BuildOrchestrator({ store: again, runtime: runtimeWith(), context: new ContextEngine(again) });
        build.recoverInterruptedTasks();
        const [event] = again.taskEvents.page(task.id).events;
        assert.equal(event!.kind, 'failed');
        assert.equal(event!.run, 0, 'no run was recorded before events existed');
        assert.deepEqual(event!.data, { phase: 'reviewing' });
      }
      again.db.close();
    }
    const raw = new DatabaseSync(file);
    raw.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a run writes its whole history, in order, and the hook sees exactly what was stored', async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-run-events-')));
  try {
    await initRepo(repo, 'main');
    await execBin('git', ['config', 'user.name', 'T'], { cwd: repo });
    await execBin('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.js'), '1\n');
    await execBin('git', ['add', '-A'], { cwd: repo });
    await execBin('git', ['commit', '-m', 'init'], { cwd: repo });

    const { store, context } = setup();
    const seen: TaskEvent[] = [];
    const runtime = runtimeWith(async (req) => {
      req.onTextDelta!('Reading ');
      req.onTextDelta!('the code.');
      req.onToolEvent!({ phase: 'start', name: 'write_file', args: { path: 'b.js' } });
      fs.writeFileSync(path.join(req.cwd!, 'b.js'), '2\n');
      req.onToolEvent!({ phase: 'end', name: 'write_file', result: 'ok' });
      req.onTextDelta!('y'.repeat(TASK_EVENT_LIMITS.agentTextChars * 2 + 5));
    });
    const build = new BuildOrchestrator({ store, runtime, context, hooks: { onTaskEvent: (_p, _t, e) => seen.push(e) } });
    const project = store.createProject({ name: 'R', repoPath: repo, settings: { checkCommands: ['node -e "process.exit(0)"'] } });
    const task = store.createTask({ projectId: project.id, title: 'T' });

    const started = build.startTask(task.id);
    assert.equal(started.run, 1);
    assert.equal(started.task.status, 'building', 'accepted runs are visible at once');
    assert.equal((await started.done).status, 'pr_open');

    const { events } = store.taskEvents.page(task.id);
    assert.deepEqual(seen, events);
    for (const e of events) TaskEventSchema.parse(e);
    assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
    assert.ok(events.every((e) => e.run === 1));
    const story = kinds(events).filter((k) => k !== 'log');
    assert.deepEqual(story, [
      'run_started', 'agent_text', 'tool', 'tool',
      'agent_text', 'agent_text', 'agent_text', // 2,000 + 2,000 + the rest, before anything else is written
      'commit', 'verification', 'diffmap', 'review', 'signoff',
    ]);
    const text = events.filter((e) => e.kind === 'agent_text').map((e) => e.text);
    assert.equal(text[0], 'Reading the code.');
    assert.deepEqual(text.slice(1, 3).map((t) => t.length), [2_000, 2_000]);
    assert.ok(text[3]!.startsWith('yyyyy'));
    const signoff = store.listInbox(project.id)[0]!;
    assert.deepEqual(events.at(-1)!.data, { inboxId: signoff.id, itemKind: 'signoff' });
    const commit = events.find((e) => e.kind === 'commit')!;
    assert.deepEqual(commit.data, { sha: store.getTask(task.id)!.headSha, committed: true, files: 1 });
    assert.ok(events.some((e) => e.kind === 'log' && e.text.startsWith('Running worker')));

    await build.resolveInbox(signoff.id, { chosenOption: 'merge', headSha: store.getTask(task.id)!.headSha });
    const merged = store.taskEvents.page(task.id).events.at(-1)!;
    assert.equal(merged.kind, 'merged');
    assert.equal(merged.run, 1);
    assert.deepEqual(merged.data, { mode: 'local', headSha: store.getTask(task.id)!.headSha, override: false });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the worker\'s text is written at least once a second while it keeps talking, and nothing after its turn', async () => {
  const { store, context } = setup();
  let late!: () => void;
  const runtime = runtimeWith(async (req) => {
    req.onTextDelta!('first');
    await new Promise((r) => setTimeout(r, TASK_EVENT_LIMITS.agentTextMs + 250));
    req.onTextDelta!('second');
    late = () => {
      req.onTextDelta!('too late');
      req.onToolEvent!({ phase: 'start', name: 'late_tool' });
    };
  });
  const build = new BuildOrchestrator({ store, runtime, context });
  const project = store.createProject({ name: 'R', repoPath: '/tmp/al-coalesce-nonexistent' });
  const task = store.createTask({ projectId: project.id, title: 'T' });
  await build.runTask(task.id);
  late();
  await new Promise((r) => setTimeout(r, TASK_EVENT_LIMITS.agentTextMs + 100));
  const { events } = store.taskEvents.page(task.id);
  const texts = events.filter((e) => e.kind === 'agent_text').map((e) => e.text);
  assert.equal(texts[0], 'first');
  assert.ok(texts[1]!.startsWith('second'));
  assert.ok(!events.some((e) => e.text.includes('too late') || e.text === 'late_tool'));
});

test('run numbers: 1, 2, 3…; a refused run takes none; a failed run keeps its own', async () => {
  const { store, context } = setup();
  let mode: 'ok' | 'throw' = 'throw';
  const build = new BuildOrchestrator({
    store,
    context,
    runtime: runtimeWith(async () => {
      if (mode === 'throw') throw new Error('model offline');
    }),
  });
  const project = store.createProject({ name: 'N', repoPath: '/tmp/al-runs-nonexistent' });
  const dep = store.createTask({ projectId: project.id, title: 'Dep' });
  const waiting = store.createTask({ projectId: project.id, title: 'Waiting', dependsOn: [dep.id] });
  const task = store.createTask({ projectId: project.id, title: 'T' });

  assert.throws(() => build.startTask(waiting.id), /TASK_DEPS_UNMET/);
  assert.throws(() => build.startTask('tsk_nope'), /TASK_NOT_FOUND/);
  assert.equal(store.taskEvents.latestRun(waiting.id), 0);
  assert.equal(store.getTask(waiting.id)!.status, 'ready');

  const first = build.startTask(task.id);
  assert.throws(() => build.startTask(task.id), /TASK_ALREADY_RUNNING/);
  assert.equal(first.run, 1);
  await assert.rejects(first.done, /model offline/);
  assert.equal(store.getTask(task.id)!.status, 'blocked');
  const failed = store.taskEvents.page(task.id).events.at(-1)!;
  assert.deepEqual([failed.kind, failed.run, failed.level, failed.data], ['failed', 1, 'error', { phase: 'worker turn' }]);
  assert.match(failed.text, /worker turn: model offline/);

  mode = 'ok';
  const second = build.startTask(task.id);
  assert.equal(second.run, 2);
  await second.done;
  const signoff = store.listInbox(project.id).find((i) => i.entityId === task.id)!;
  const { started } = await build.startInboxResolution(signoff.id, { chosenOption: 'request_changes', note: 'again' });
  assert.equal(started!.run, 3);
  await started!.done;
  const runs = store.taskEvents.page(task.id).events.filter((e) => e.kind === 'run_started');
  assert.deepEqual(runs.map((e) => [e.run, e.data.reason, e.data.inboxId]), [[1, 'run', null], [2, 'run', null], [3, 'changes', signoff.id]]);
  const asked = store.taskEvents.page(task.id).events.find((e) => e.kind === 'changes_requested')!;
  assert.deepEqual([asked.run, asked.data], [3, { inboxId: signoff.id, note: 'again' }]);
  assert.equal(asked.seq + 1, runs[2]!.seq);
});

test('HTTP: run and Inbox rework return when accepted; a later failure lands on the task and rejects nowhere', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  let gate: Promise<void> = Promise.resolve();
  let fail = false;
  const instance = createApp({
    dbPath: ':memory:',
    runtime: runtimeWith(async () => {
      await gate;
      if (fail) throw new Error('exploded later');
    }),
  });
  const { app, store } = instance;
  try {
    const project = store.createProject({ name: 'H', repoPath: '/tmp/al-http-run-nonexistent' });
    const task = store.createTask({ projectId: project.id, title: 'T' });
    const until = async (status: string) => {
      for (let i = 0; i < 200 && store.getTask(task.id)!.status !== status; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(store.getTask(task.id)!.status, status);
      while (instance.build.isTaskRunning(task.id)) await new Promise((r) => setTimeout(r, 5));
    };
    const post = (url: string, body?: unknown) =>
      app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

    let release!: () => void;
    gate = new Promise((r) => (release = r));
    const res = await post(`/api/tasks/${task.id}/run`);
    assert.equal(res.status, 202);
    const accepted = (await res.json()) as { run: number; task: { status: string } };
    assert.deepEqual([accepted.run, accepted.task.status], [1, 'building']);
    assert.equal(instance.build.isTaskRunning(task.id), true, 'the route did not wait for the run');
    const twice = await post(`/api/tasks/${task.id}/run`);
    assert.equal(twice.status, 400);
    assert.equal(((await twice.json()) as { code: string }).code, 'TASK_ALREADY_RUNNING');
    release();
    await until('pr_open');

    // The Inbox path: accepted at once, fails later.
    fail = true;
    gate = new Promise((r) => (release = r));
    const signoff = store.listInbox(project.id).find((i) => i.entityId === task.id)!;
    const resolved = await post(`/api/inbox/${signoff.id}/resolve`, { chosenOption: 'request_changes', note: 'x' });
    assert.equal(resolved.status, 200);
    assert.equal(((await resolved.json()) as { item: { status: string } }).item.status, 'resolved');
    assert.equal(instance.build.isTaskRunning(task.id), true);
    release();
    await until('blocked');
    assert.match(store.getTask(task.id)!.blockedReason!, /exploded later/);
    const page = (await (await app.request(`/api/tasks/${task.id}/events?after=0&limit=1000`)).json()) as { events: TaskEvent[]; hasMore: boolean };
    assert.equal(page.events.at(-1)!.kind, 'failed');
    assert.equal(page.hasMore, false);

    // While it builds, neither the task nor its project can be deleted. One that is gone all the same ends quietly.
    fail = false;
    gate = new Promise((r) => (release = r));
    assert.equal((await post(`/api/tasks/${task.id}/run`)).status, 202);
    for (const url of [`/api/tasks/${task.id}`, `/api/projects/${project.id}`]) {
      const refused = await app.request(url, { method: 'DELETE' });
      assert.deepEqual([refused.status, ((await refused.json()) as { code: string }).code], [409, 'TASK_BUSY'], url);
    }
    assert.ok(store.getProject(project.id) && store.getTask(task.id));
    store.deleteTask(task.id);
    release();
    while (instance.build.isTaskRunning(task.id)) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);

    // Paging and its errors.
    const other = store.createTask({ projectId: project.id, title: 'Paged' });
    for (let i = 0; i < 3; i++) store.taskEvents.append(other.id, 1, { kind: 'log', text: `l${i}`, data: {} });
    const p1 = (await (await app.request(`/api/tasks/${other.id}/events?limit=2`)).json()) as { events: TaskEvent[]; hasMore: boolean; lastSeq: number };
    assert.deepEqual([p1.events.map((e) => e.text), p1.hasMore, p1.lastSeq], [['l0', 'l1'], true, 3]);
    const p2 = (await (await app.request(`/api/tasks/${other.id}/events?after=2&limit=2`)).json()) as { events: TaskEvent[]; hasMore: boolean };
    assert.deepEqual([p2.events.map((e) => e.text), p2.hasMore], [['l2'], false]);
    for (const q of ['limit=0', 'limit=1001', 'limit=x', 'after=-1', 'after=1.5']) {
      assert.equal((await app.request(`/api/tasks/${other.id}/events?${q}`)).status, 400, q);
    }
    assert.equal((await app.request('/api/tasks/nope/events')).status, 404);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await instance.dispose();
  }
});

test('demo: the seeded history is consistent with its task, comments and Inbox', async (t) => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  t.after(() => instance.dispose());
  const { store } = instance;
  const project = store.listProjects()[0]!;
  const task = store.listTasks(project.id).find((x) => x.status === 'pr_open')!;
  const { events } = store.taskEvents.page(task.id);
  assert.equal(store.taskEvents.latestRun(task.id), 2);
  assert.ok(events.every((e, i) => i === 0 || e.at >= events[i - 1]!.at), 'in time order');
  const commits = events.filter((e) => e.kind === 'commit').map((e) => e.data.sha);
  assert.equal(commits[1], task.headSha);
  assert.match(task.baseSha!, /^[0-9a-f]{40}$/);
  for (const e of events) {
    if (e.kind === 'signoff') assert.ok(store.getInboxItem(e.data.inboxId), 'a real Inbox item');
    if (e.kind === 'review') assert.ok(task.reviews.some((r) => r.id === e.data.reviewId), 'a real review');
  }
  const comments = store.comments.list(task.id);
  assert.deepEqual(
    comments.map((c) => [c.status, c.sentRun, c.firstSentRun, c.baseSha === task.baseSha, c.headSha === task.headSha]),
    [['sent', 2, 2, true, false], ['open', null, null, true, true]],
  );
  const feedback = events.flatMap((e) => (e.kind === 'feedback_sent' ? [[e.run, e.data]] : []));
  const asked = events.find((e) => e.kind === 'changes_requested')!;
  assert.deepEqual(feedback, [[2, { requestRun: asked.run, inboxId: asked.data.inboxId, hasNote: true, commentIds: [comments[0]!.id] }]]);
  assert.equal(comments[0]!.headSha, commits[0]);
  // Both comments are on lines that really are in their commit's diff.
  const { renderCommitDiff, excerptOf } = await import('#git');
  for (const c of comments) {
    const file = (await renderCommitDiff(project.repoPath, c)).files.find((f) => f.path === c.file)!;
    assert.equal(excerptOf(file.patch, c.side, c.lineStart, c.lineEnd), c.excerpt);
  }
});
