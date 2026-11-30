import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskWorktree, execBin, initRepo } from '#git';
import { createApp } from '../apps/server/src/app.ts';

// A merge names the revision that was reviewed: what is recorded now may be another one.

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

async function fixture() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-merge-head-')));
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await git(repo, 'config', k, v);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'init');

  const instance = createApp({ dbPath: ':memory:' });
  const { store, app, build } = instance;
  const project = store.createProject({ name: 'P', repoPath: repo });
  const created = store.createTask({ projectId: project.id, title: 'Add a line' });
  const wt = await createTaskWorktree(repo, created.id, 'main');
  const commit = async (text: string) => {
    fs.writeFileSync(path.join(wt.worktreePath, 'a.txt'), text);
    await git(wt.worktreePath, 'commit', '-q', '-am', 'work');
    const headSha = await git(wt.worktreePath, 'rev-parse', 'HEAD');
    store.updateTask(created.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, headSha, baseSha: wt.baseSha });
    return headSha;
  };
  const send = (url: string, body?: unknown) =>
    app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const item = (kind: 'signoff' | 'blocker', options: string[]) =>
    store.createInboxItem({
      projectId: project.id,
      kind,
      title: 'Ready',
      body: '',
      entityType: 'task',
      entityId: created.id,
      options: options.map((id) => ({ id, label: id, consequence: '' })),
      requestedBy: 'agent:reviewer:x',
    });
  return {
    repo, wt, store, app, build, project, taskId: created.id, commit, send, item,
    task: () => store.getTask(created.id)!,
    merged: () => store.taskEvents.page(created.id).events.filter((e) => e.kind === 'merged').length,
    main: () => fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'),
    close: async () => {
      await instance.dispose();
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

const answer = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code] as const;

test('merging requires the reviewed commit, and refuses another one without doing anything', async () => {
  const f = await fixture();
  try {
    const first = await f.commit('one\ntwo\n');
    const url = `/api/tasks/${f.taskId}/merge`;
    for (const body of [undefined, {}, { headSha: 5 }, { headSha: '' }, { headSha: first, other: 1 }]) {
      assert.equal((await f.send(url, body)).status, 400, JSON.stringify(body));
    }
    const second = await f.commit('one\ntwo\nthree\n');
    const refused = await f.send(url, { headSha: first });
    assert.deepEqual(await answer(refused), [409, 'HEAD_CHANGED']);
    assert.deepEqual(await answer(await f.send(url, { headSha: null })), [409, 'HEAD_CHANGED']);
    assert.deepEqual([f.task().status, f.merged(), f.main(), fs.existsSync(f.wt.worktreePath)], ['pr_open', 0, 'one\n', true]);

    const ok = await f.send(url, { headSha: second });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual([f.task().status, f.merged(), f.main()], ['merged', 1, 'one\ntwo\nthree\n']);
  } finally {
    await f.close();
  }
});

test('the refusal says what happened in words a person can act on', async () => {
  const f = await fixture();
  try {
    await f.commit('one\ntwo\n');
    const res = await f.send(`/api/tasks/${f.taskId}/merge`, { headSha: 'f'.repeat(40) });
    assert.match(((await res.json()) as { error: string }).error, /This change has a new commit\. Review it before merging\./);
  } finally {
    await f.close();
  }
});

for (const [option, kind, status] of [['merge', 'signoff', 'pr_open'], ['override_merge', 'blocker', 'blocked']] as const) {
  test(`resolving with ${option} requires the reviewed commit too, and leaves the item open otherwise`, async () => {
    const f = await fixture();
    try {
      const first = await f.commit('one\ntwo\n');
      f.store.updateTask(f.taskId, { status });
      const item = f.item(kind, [option, 'request_changes', 'rework']);
      const url = `/api/inbox/${item.id}/resolve`;
      assert.deepEqual(await answer(await f.send(url, { chosenOption: option })), [400, 'HEAD_REQUIRED']);
      const second = await f.commit('one\ntwo\nthree\n');
      f.store.updateTask(f.taskId, { status });
      assert.deepEqual(await answer(await f.send(url, { chosenOption: option, headSha: first })), [409, 'HEAD_CHANGED']);
      assert.deepEqual([f.store.getInboxItem(item.id)!.status, f.task().status, f.merged(), f.main()], ['open', status, 0, 'one\n']);
      const ok = await f.send(url, { chosenOption: option, headSha: second });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.deepEqual([f.store.getInboxItem(item.id)!.status, f.task().status, f.merged()], ['resolved', 'merged', 1]);
    } finally {
      await f.close();
    }
  });
}

test('only merging is bound to a commit: dismissing, and sending the task back, are not', async () => {
  const f = await fixture();
  try {
    await f.commit('one\ntwo\n');
    const dismissed = f.item('signoff', ['merge', 'request_changes']);
    assert.equal((await f.send(`/api/inbox/${dismissed.id}/resolve`, { chosenOption: 'merge', dismiss: true })).status, 200);
    assert.equal(f.merged(), 0);
    const changes = f.item('signoff', ['merge', 'request_changes']);
    const res = await f.send(`/api/inbox/${changes.id}/resolve`, { chosenOption: 'request_changes', note: 'n', headSha: 'f'.repeat(40) });
    assert.equal(res.status, 200, await res.clone().text());
  } finally {
    await f.close();
  }
});

test('the commit is checked in the step that takes the merge lock', async () => {
  const f = await fixture();
  try {
    const first = await f.commit('one\ntwo\n');
    // Accepted for `first`; a head recorded right after cannot be what gets merged.
    const merging = f.build.mergeTask(f.taskId, { headSha: first });
    f.store.updateTask(f.taskId, { headSha: 'e'.repeat(40) });
    await assert.rejects(f.build.mergeTask(f.taskId, { headSha: 'e'.repeat(40) }), /TASK_MERGE_IN_PROGRESS/);
    assert.equal((await merging).status, 'merged');
    assert.equal(f.main(), 'one\ntwo\n');

    // Refused synchronously: the lock was never taken.
    const g = await fixture();
    try {
      const head = await g.commit('one\ntwo\n');
      const refused = g.build.mergeTask(g.taskId, { headSha: 'f'.repeat(40) });
      const accepted = g.build.mergeTask(g.taskId, { headSha: head });
      await assert.rejects(refused, /HEAD_CHANGED/);
      assert.equal((await accepted).status, 'merged');
    } finally {
      await g.close();
    }
  } finally {
    await f.close();
  }
});

test('a task without a recorded commit is merged only as that', async () => {
  const instance = createApp({ dbPath: ':memory:' });
  try {
    const { store, app } = instance;
    const project = store.createProject({ name: 'No repo', repoPath: '/tmp/al-merge-nonexistent' });
    const task = store.createTask({ projectId: project.id, title: 'T' });
    store.updateTask(task.id, { status: 'pr_open' });
    const merge = (headSha: string | null) =>
      app.request(`/api/tasks/${task.id}/merge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ headSha }) });
    assert.deepEqual(await answer(await merge('a'.repeat(40))), [409, 'HEAD_CHANGED']);
    assert.equal((await merge(null)).status, 200);
    assert.equal(store.getTask(task.id)!.status, 'merged');
  } finally {
    await instance.dispose();
  }
});
