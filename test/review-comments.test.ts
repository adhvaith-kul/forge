import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskWorktree, excerptOf, execBin, getCommitDiffFiles, initRepo, patchLines } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import { REVIEW_COMMENT_LIMITS, reviewCommentLine, type ReviewComment, type Task, type TaskEvent } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

const BASE_LINES = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);

/** A repo whose task branch changes line 20, deletes line 30, and adds `my file.txt`. */
async function fixture(worker?: (req: RuntimeTurnRequest) => Promise<void> | void) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-comments-')));
  await initRepo(repo, 'main');
  await git(repo, 'config', 'user.name', 'T');
  await git(repo, 'config', 'user.email', 't@example.com');
  // A user's own diff preferences must not change what a line number means.
  await git(repo, 'config', 'diff.mnemonicPrefix', 'true');
  await git(repo, 'config', 'diff.noprefix', 'true');
  await git(repo, 'config', 'color.ui', 'always');
  fs.writeFileSync(path.join(repo, 'a.txt'), `${BASE_LINES.join('\n')}\n`);
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-m', 'init');
  const wt = await createTaskWorktree(repo, 'tsk_fix', 'main');
  const changed = [...BASE_LINES];
  changed[19] = '    indented: new 20';
  changed.splice(29, 1);
  fs.writeFileSync(path.join(wt.worktreePath, 'a.txt'), `${changed.join('\n')}\n`);
  fs.writeFileSync(path.join(wt.worktreePath, 'my file.txt'), 'spaced\n');
  await git(wt.worktreePath, 'add', '-A');
  await git(wt.worktreePath, 'commit', '-m', 'work');
  const headSha = await git(wt.worktreePath, 'rev-parse', 'HEAD');

  const inner = new DefaultRuntimeRegistry();
  const workerCalls: RuntimeTurnRequest[] = [];
  const state = { worker };
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: (p) => inner.tierOf(p),
    runTurn: async (req) => {
      if (req.permissionPolicy === 'workspace_write') {
        workerCalls.push(req);
        await state.worker?.(req);
      }
      return inner.runTurn(req);
    },
  };
  const instance = createApp({ dbPath: ':memory:', runtime });
  const { store, app, build } = instance;
  const project = store.createProject({ name: 'P', repoPath: repo });
  const created = store.createTask({ projectId: project.id, title: 'T' });
  store.updateTask(created.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, headSha });
  const taskId = created.id;

  const send = (method: string, url: string, body?: unknown) =>
    app.request(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const comment = async (over: Record<string, unknown> = {}, expected = 201): Promise<ReviewComment> => {
    const res = await send('POST', `/api/tasks/${taskId}/comments`, { file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'fix', ...over });
    assert.equal(res.status, expected, await res.clone().text());
    return ((await res.json()) as { comment: ReviewComment }).comment;
  };
  const signoff = () =>
    store.createInboxItem({
      projectId: project.id,
      kind: 'signoff',
      title: 'Ready',
      body: '',
      entityType: 'task',
      entityId: taskId,
      options: [{ id: 'merge', label: 'Merge', consequence: '' }, { id: 'request_changes', label: 'Changes', consequence: '' }],
      requestedBy: 'agent:reviewer:x',
    });
  const idle = async () => {
    for (let i = 0; i < 1_000 && build.isTaskRunning(taskId); i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(build.isTaskRunning(taskId), false);
  };
  const feedbackOf = (i: number) => workerCalls[i]!.messages.at(-1)!.content.split('## Feedback From The Previous Attempt (address every point)\n')[1];
  const events = (kind: TaskEvent['kind']) => store.taskEvents.page(taskId).events.filter((e) => e.kind === kind);
  return {
    repo, wt, headSha, instance, store, app, build, project, taskId, send, comment, signoff, idle, workerCalls, feedbackOf, events, state,
    task: () => store.getTask(taskId) as Task,
    requestChanges: (body?: unknown) => send('POST', `/api/tasks/${taskId}/request-changes`, body),
    close: async () => {
      await instance.dispose();
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

const codeOf = async (res: Response) => ((await res.json()) as { code?: string }).code;

// ---------------------------------------------------------------------------
// Diff lines
// ---------------------------------------------------------------------------
test('patch lines: numbered by the hunk headers, content that looks like headers is content', () => {
  const patch = [
    'diff --git a/x b/x',
    '--- a/x',
    '+++ b/x',
    '@@ -2,4 +2,6 @@ some context 1,2',
    ' ctx',
    '--- a/removed',
    '+++ b/added',
    '+@@ -1,1 +1,1 @@',
    '+',
    ' ',
    ' last',
    '\\ No newline at end of file',
    '@@ -30 +31 @@',
    '-old\r',
    '+new\r',
    'trailing junk that is in no hunk',
    '',
  ].join('\n');
  const lines = patchLines(patch);
  assert.deepEqual([...lines.additions], [[2, 'ctx'], [3, '++ b/added'], [4, '@@ -1,1 +1,1 @@'], [5, ''], [6, ''], [7, 'last'], [31, 'new\r']]);
  assert.deepEqual([...lines.deletions], [[2, 'ctx'], [3, '-- a/removed'], [4, ''], [5, 'last'], [30, 'old\r']]);
});

test('patch lines: a hunk ends where its header says', () => {
  const patch = '@@ -1,2 +1,2 @@\n a\n-b\n+c\n@@ -9,0 +10,2 @@\n+x\n+y\n@@ -20,1 +22,0 @@\n-z\n';
  assert.deepEqual([...patchLines(patch).additions], [[1, 'a'], [2, 'c'], [10, 'x'], [11, 'y']]);
  assert.deepEqual([...patchLines(patch).deletions], [[1, 'a'], [2, 'b'], [20, 'z']]);
  assert.equal(excerptOf(patch, 'additions', 10, 11), 'x\ny');
  assert.equal(excerptOf(patch, 'additions', 2, 10), null, 'a range with a gap is not in the diff');
  assert.equal(excerptOf(patch, 'additions', 12, 12), null);
  assert.equal(excerptOf(patch, 'deletions', 10, 10), null);
});

// ---------------------------------------------------------------------------
// Comments: anchoring
// ---------------------------------------------------------------------------
test('comments: lines are proved against the task commit\'s diff and their exact text is kept', async () => {
  const f = await fixture();
  try {
    const files = await getCommitDiffFiles(f.repo, 'main', f.headSha);
    assert.deepEqual(files.map((x) => x.path), ['a.txt', 'my file.txt']);

    const c = await f.comment({ lineStart: 19, lineEnd: 21 });
    assert.equal(c.excerpt, 'line 19\n    indented: new 20\nline 21');
    assert.deepEqual([c.headSha, c.status, c.sentRun, c.authorId], [f.headSha, 'open', null, 'human:local']);
    assert.equal((await f.comment({ side: 'deletions', lineStart: 30, lineEnd: 30 })).excerpt, 'line 30');
    assert.equal((await f.comment({ side: 'deletions' })).excerpt, 'line 20', 'same number, other side');
    assert.equal((await f.comment({ lineStart: 30, lineEnd: 30 })).excerpt, 'line 31', 'numbers are per side');
    assert.equal((await f.comment({ file: 'my file.txt', lineStart: 1, lineEnd: 1 })).excerpt, 'spaced');

    for (const [label, over] of [
      ['outside every hunk', { lineStart: 5, lineEnd: 5 }],
      ['partly outside', { lineStart: 23, lineEnd: 24 }],
      ['past the end', { lineStart: 400, lineEnd: 400 }],
      ['not a changed file', { file: 'b.txt' }],
      ['path tricks', { file: '../a.txt' }],
      ['deleted side of a new file', { file: 'my file.txt', side: 'deletions', lineStart: 1, lineEnd: 1 }],
      ['reversed', { lineStart: 21, lineEnd: 20 }],
      ['zero', { lineStart: 0, lineEnd: 1 }],
      ['fraction', { lineStart: 20.5, lineEnd: 21 }],
      ['too many lines', { lineStart: 17, lineEnd: 37 }],
      ['empty body', { body: '  ' }],
      ['long body', { body: 'x'.repeat(REVIEW_COMMENT_LIMITS.maxBody + 1) }],
      ['bad side', { side: 'both' }],
      ['forged field', { status: 'sent' }],
      ['forged head', { headSha: 'a'.repeat(40) }],
    ] as const) {
      const res = await f.send('POST', `/api/tasks/${f.taskId}/comments`, { file: 'a.txt', side: 'additions', body: 'x', ...{ lineStart: 20, lineEnd: 20 }, ...over });
      assert.equal(res.status, 400, label);
    }

    // Uncommitted changes in the worktree are not the commit's diff.
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'rewritten\n');
    assert.equal((await f.comment({ lineStart: 21, lineEnd: 21 })).excerpt, 'line 21');
    await git(f.wt.worktreePath, 'checkout', '--', 'a.txt');

    // No commit yet → 409; unknown task → 404; a commit whose diff cannot be read → 400.
    const fresh = f.store.createTask({ projectId: f.project.id, title: 'New' });
    const none = await f.send('POST', `/api/tasks/${fresh.id}/comments`, { file: 'a.txt', side: 'additions', lineStart: 1, lineEnd: 1, body: 'x' });
    assert.deepEqual([none.status, await codeOf(none)], [409, 'TASK_NO_HEAD']);
    f.store.updateTask(fresh.id, { headSha: 'b'.repeat(40) });
    const gone = await f.send('POST', `/api/tasks/${fresh.id}/comments`, { file: 'a.txt', side: 'additions', lineStart: 1, lineEnd: 1, body: 'x' });
    assert.deepEqual([gone.status, await codeOf(gone)], [400, 'GIT_DIFF_FAILED']);
    assert.equal((await f.send('GET', '/api/tasks/nope/comments')).status, 404);

    // A new commit leaves existing comments where they were; new ones belong to the new commit.
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), `${['inserted above', ...BASE_LINES].join('\n')}\n`);
    await git(f.wt.worktreePath, 'commit', '-am', 'more');
    const next = await git(f.wt.worktreePath, 'rev-parse', 'HEAD');
    f.store.updateTask(f.taskId, { headSha: next });
    const kept = f.store.comments.get(c.id)!;
    assert.deepEqual([kept.headSha, kept.lineStart, kept.lineEnd, kept.excerpt], [f.headSha, 19, 21, c.excerpt]);
    const placed = await f.comment({ lineStart: 1, lineEnd: 1 });
    assert.deepEqual([placed.headSha, placed.excerpt], [next, 'inserted above']);
  } finally {
    await f.close();
  }
});

test('comments: a retried create writes nothing twice; at most 200 per task', async () => {
  const f = await fixture();
  try {
    const [a, b] = await Promise.all([1, 2].map(() =>
      f.send('POST', `/api/tasks/${f.taskId}/comments`, { file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'same' }),
    ));
    assert.deepEqual([a!.status, b!.status].sort(), [200, 201]);
    assert.equal(f.store.comments.list(f.taskId).length, 1);
    await f.comment({ body: 'same', lineStart: 21, lineEnd: 21 });
    await f.comment({ body: 'other' });
    assert.equal(f.store.comments.list(f.taskId).length, 3);
    const [first] = f.store.comments.list(f.taskId);
    for (let i = 3; i < REVIEW_COMMENT_LIMITS.maxPerTask; i++) f.store.comments.create({ ...first!, body: `n${i}` });
    const res = await f.send('POST', `/api/tasks/${f.taskId}/comments`, { file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'one too many' });
    assert.deepEqual([res.status, await codeOf(res)], [409, 'COMMENT_LIMIT']);
    assert.equal(f.store.comments.list(f.taskId).length, REVIEW_COMMENT_LIMITS.maxPerTask);
  } finally {
    await f.close();
  }
});

test('comments: edit, resolve, reopen and delete follow the status rules', async () => {
  const f = await fixture();
  try {
    const c = await f.comment();
    const patch = (body: unknown, id = c.id) => f.send('PATCH', `/api/comments/${id}`, body);
    const status = () => f.store.comments.get(c.id)!;

    assert.equal((await patch({ body: ' edited ' })).status, 200);
    assert.equal(status().body, 'edited');
    for (const bad of [{}, { body: '' }, { status: 'sent' }, { status: 'x' }, { sentRun: 1 }, { file: 'b' }]) assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await patch({ status: 'resolved' })).status, 200);
    assert.equal((await patch({ status: 'resolved' })).status, 200, 'repeating it changes nothing');
    assert.equal((await patch({ body: 'late edit' })).status, 409);
    assert.equal((await patch({ status: 'open', body: 'half' })).status, 409, 'all or nothing');
    assert.equal(status().status, 'resolved');
    assert.equal((await f.send('DELETE', `/api/comments/${c.id}`)).status, 409);
    assert.equal((await patch({ status: 'open' })).status, 200);

    f.store.comments.markSent([c.id], 3);
    assert.deepEqual([status().status, status().sentRun], ['sent', 3]);
    assert.equal((await patch({ body: 'x' })).status, 409);
    assert.equal((await patch({ status: 'open' })).status, 409);
    assert.equal((await f.send('DELETE', `/api/comments/${c.id}`)).status, 409);
    assert.throws(() => f.store.comments.markSent([c.id], 4), /COMMENT_NOT_OPEN/);
    assert.equal((await patch({ status: 'resolved' })).status, 200);
    assert.deepEqual([status().status, status().sentRun], ['resolved', 3]);
    assert.equal((await patch({ status: 'open' })).status, 200);
    assert.deepEqual([status().status, status().sentRun], ['open', null]);

    assert.equal((await f.send('DELETE', `/api/comments/${c.id}`)).status, 200);
    assert.equal((await f.send('DELETE', `/api/comments/${c.id}`)).status, 404);
    assert.equal((await patch({ body: 'x' })).status, 404);

    // Rolling back a send touches only what that run sent and is still sent.
    const [x, y, z] = [await f.comment({ body: 'x' }), await f.comment({ body: 'y' }), await f.comment({ body: 'z' })];
    f.store.comments.markSent([x.id, y.id], 5);
    f.store.comments.markSent([z.id], 6);
    f.store.comments.update(y.id, { status: 'resolved' });
    f.store.comments.unmarkSent([x.id, y.id, z.id], 5);
    assert.deepEqual(f.store.comments.list(f.taskId).map((k) => [k.body, k.status, k.sentRun]), [['x', 'open', null], ['y', 'resolved', 5], ['z', 'sent', 6]]);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// Request changes
// ---------------------------------------------------------------------------
test('feedback line format', () => {
  const c = { file: 'a b.txt', side: 'deletions' as const, lineStart: 3, lineEnd: 5, excerpt: '  first\r\nsecond', body: 'why\nthis' };
  assert.equal(reviewCommentLine(c), '- a b.txt:3-5 (deletions)   first: why\nthis');
  assert.equal(reviewCommentLine({ ...c, lineEnd: 3, excerpt: 'x: y' }), '- a b.txt:3 (deletions) x: y: why\nthis');
});

test('request-changes: needs a note or an open comment, and a task that can be sent back', async () => {
  const f = await fixture();
  try {
    f.signoff();
    const empty = await f.requestChanges();
    assert.deepEqual([empty.status, await codeOf(empty)], [400, 'CHANGES_EMPTY']);
    assert.equal((await f.requestChanges({ note: '   ' })).status, 400);
    assert.equal((await f.requestChanges({ note: 5 })).status, 400);
    assert.equal((await f.requestChanges({ note: 'x'.repeat(4_001) })).status, 400);
    assert.equal((await f.requestChanges({ nope: 1 })).status, 400);
    assert.equal((await f.send('POST', '/api/tasks/nope/request-changes', { note: 'x' })).status, 404);
    for (const status of ['backlog', 'ready', 'merged'] as const) {
      f.store.updateTask(f.taskId, { status });
      const res = await f.requestChanges({ note: 'x' });
      assert.deepEqual([res.status, await codeOf(res)], [409, 'CHANGES_NOT_ALLOWED'], status);
    }
    // Blocked, but by nothing that offers rework.
    f.store.updateTask(f.taskId, { status: 'blocked' });
    f.store.createInboxItem({
      projectId: f.project.id, kind: 'blocker', title: 'Checks failed', body: '', entityType: 'task', entityId: f.taskId,
      options: [{ id: 'retry', label: 'Retry', consequence: '' }], requestedBy: 'system',
    });
    const res = await f.requestChanges({ note: 'x' });
    assert.deepEqual([res.status, await codeOf(res)], [409, 'CHANGES_NOT_ALLOWED']);
    assert.equal(f.workerCalls.length, 0);
    assert.equal(f.store.taskEvents.latestRun(f.taskId), 0);
  } finally {
    await f.close();
  }
});

test('the Inbox, request-changes, and request-changes after a dismissal send identical feedback', async () => {
  const seen: Array<{ feedback: string | undefined; comments: unknown; note: unknown }> = [];
  for (const via of ['inbox', 'route', 'dismissed'] as const) {
    const f = await fixture();
    try {
      const item = f.signoff();
      await f.comment({ lineStart: 20, lineEnd: 21, body: 'Rename this' });
      const resolved = await f.comment({ body: 'never mind' });
      await f.send('PATCH', `/api/comments/${resolved.id}`, { status: 'resolved' });
      await f.comment({ side: 'deletions', lineStart: 30, lineEnd: 30, body: 'Why gone?\nIt was used.' });
      if (via === 'dismissed') await f.send('POST', `/api/inbox/${item.id}/resolve`, { dismiss: true });
      const res = via === 'inbox'
        ? await f.send('POST', `/api/inbox/${item.id}/resolve`, { chosenOption: 'request_changes', note: ' Two things ' })
        : await f.requestChanges({ note: 'Two things' });
      assert.equal(res.status, via === 'inbox' ? 200 : 202, await res.clone().text());
      await f.idle();
      assert.equal(f.task().status, 'pr_open');
      assert.equal(f.workerCalls.length, 1);
      assert.equal(f.store.getInboxItem(item.id)!.status, via === 'dismissed' ? 'dismissed' : 'resolved');
      const [asked] = f.events('changes_requested');
      assert.deepEqual([asked!.run, f.events('run_started')[0]!.run], [1, 1]);
      seen.push({
        feedback: f.feedbackOf(0),
        comments: f.store.comments.list(f.taskId).map((c) => [c.body, c.status, c.sentRun]),
        note: (asked!.data as { note: string }).note,
      });
    } finally {
      await f.close();
    }
  }
  assert.equal(
    seen[0]!.feedback,
    [
      'The founder requested changes before merging.',
      'Founder note: Two things',
      '- a.txt:20-21 (additions)     indented: new 20: Rename this',
      '- a.txt:30 (deletions) line 30: Why gone?',
      'It was used.',
    ].join('\n'),
  );
  assert.deepEqual(seen[0]!.comments, [['Rename this', 'sent', 1], ['never mind', 'resolved', null], ['Why gone?\nIt was used.', 'sent', 1]]);
  assert.deepEqual(seen[1], seen[0]);
  assert.deepEqual(seen[2], seen[0]);
});

test('rework of a review blocker sends the findings and the comments, from both paths', async () => {
  const seen: Array<string | undefined> = [];
  for (const via of ['inbox', 'route'] as const) {
    const f = await fixture();
    try {
      f.store.updateTask(f.taskId, {
        status: 'blocked',
        reviews: [{
          id: 'rev_1', taskId: f.taskId, reviewerProvider: 'codex-acp', reviewerModel: 'm', reviewerFamily: 'openai', verdict: 'request_changes',
          intentScore: 2, simplicityScore: 2, summary: 'Too much', findings: [{ severity: 'blocker', category: 'simplicity', file: 'a.txt', line: 20, message: 'Cut it' }], createdAt: 'now',
        }],
      });
      const item = f.store.createInboxItem({
        projectId: f.project.id, kind: 'blocker', title: 'Reviewer requested changes', body: '', entityType: 'pr', entityId: f.taskId,
        options: [{ id: 'rework', label: 'Rework', consequence: '' }, { id: 'override_merge', label: 'Override', consequence: '' }], requestedBy: 'agent:reviewer:openai',
      });
      await f.comment({ body: 'Also this' });
      const res = via === 'inbox' ? await f.send('POST', `/api/inbox/${item.id}/resolve`, { chosenOption: 'rework' }) : await f.requestChanges();
      assert.ok(res.ok, await res.clone().text());
      await f.idle();
      assert.equal(f.store.getInboxItem(item.id)!.chosenOption, 'rework');
      seen.push(f.feedbackOf(0));
    } finally {
      await f.close();
    }
  }
  assert.equal(seen[0], [
    'Cross-model reviewer (openai · m) requested changes: Too much',
    '- [blocker/simplicity] a.txt:20 Cut it',
    '- a.txt:20 (additions)     indented: new 20: Also this',
  ].join('\n'));
  assert.equal(seen[1], seen[0]);
});

test('a plain run and a retry leave open comments open', async () => {
  const f = await fixture();
  try {
    await f.comment();
    f.store.updateTask(f.taskId, { status: 'blocked' });
    const blocker = f.store.createInboxItem({
      projectId: f.project.id, kind: 'blocker', title: 'Checks failed', body: '', entityType: 'task', entityId: f.taskId,
      options: [{ id: 'retry', label: 'Retry', consequence: '' }], requestedBy: 'system',
    });
    await f.send('POST', `/api/inbox/${blocker.id}/resolve`, { chosenOption: 'retry', note: 'again' });
    await f.idle();
    f.store.updateTask(f.taskId, { status: 'blocked' });
    assert.equal((await f.send('POST', `/api/tasks/${f.taskId}/run`)).status, 202);
    await f.idle();
    assert.equal(f.workerCalls.length, 2);
    assert.ok(f.feedbackOf(0)!.includes('failed verification') && !f.feedbackOf(0)!.includes('a.txt'));
    assert.equal(f.feedbackOf(1), undefined);
    assert.deepEqual(f.store.comments.list(f.taskId).map((c) => c.status), ['open']);
    assert.deepEqual(f.events('changes_requested'), []);
  } finally {
    await f.close();
  }
});

test('the same request-changes call sent twice starts one run and sends every comment once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const f = await fixture(() => gate);
  try {
    const item = f.signoff();
    await f.comment();
    const [a, b] = await Promise.all([f.requestChanges({ note: 'n' }), f.requestChanges({ note: ' n ' })]);
    assert.deepEqual([a.status, b.status], [202, 202]);
    const bodies = (await Promise.all([a.json(), b.json()])) as Array<{ run: number; started: boolean; task: Task }>;
    assert.deepEqual(bodies.map((x) => x.run), [1, 1]);
    assert.deepEqual(bodies.map((x) => x.started).sort(), [false, true]);
    assert.ok(bodies.every((x) => x.task.status === 'building'));

    while (f.workerCalls.length === 0) await new Promise((r) => setTimeout(r, 5));
    // Retried again after the worker has the comments: still the same run.
    const again = await f.requestChanges({ note: 'n' });
    assert.deepEqual([again.status, ((await again.json()) as { started: boolean }).started], [202, false]);
    // A different request while it runs is refused, and so is one with a comment the run does not have.
    const other = await f.requestChanges({ note: 'something else' });
    assert.deepEqual([other.status, await codeOf(other)], [409, 'TASK_BUSY']);
    await f.comment({ body: 'new while running' });
    assert.equal((await f.requestChanges({ note: 'n' })).status, 409);
    // The Inbox item is resolved once.
    assert.equal((await f.send('POST', `/api/inbox/${item.id}/resolve`, { chosenOption: 'request_changes', note: 'n' })).status, 400);
    release();
    await f.idle();

    assert.equal(f.workerCalls.length, 1);
    assert.equal(f.events('changes_requested').length, 1);
    assert.equal(f.events('run_started').length, 1);
    assert.deepEqual(f.store.comments.list(f.taskId).map((c) => [c.body, c.status, c.sentRun]), [['fix', 'sent', 1], ['new while running', 'open', null]]);
  } finally {
    release();
    await f.close();
  }
});

test('a comment edited, added or removed while the run is starting: the worker gets exactly what is marked sent', async () => {
  const f = await fixture();
  try {
    f.signoff();
    const edited = await f.comment({ body: 'before' });
    const removed = await f.comment({ body: 'removed', lineStart: 21, lineEnd: 21 });
    const dropped = await f.comment({ body: 'resolved', lineStart: 22, lineEnd: 22 });
    const [first] = f.store.comments.list(f.taskId);

    // Accepted, but the worker has not started: the worktree is still being looked at.
    const accepted = f.build.requestChanges(f.taskId, { note: null });
    assert.equal(f.build.isTaskRunning(f.taskId), true);
    f.store.comments.update(edited.id, { body: 'after' });
    f.store.comments.delete(removed.id);
    f.store.comments.update(dropped.id, { status: 'resolved' });
    f.store.comments.create({ ...first!, body: 'added' });
    assert.equal((await accepted).run, 1);
    await f.idle();

    assert.equal(f.feedbackOf(0), [
      'The founder requested changes before merging.',
      '- a.txt:20 (additions)     indented: new 20: after',
      '- a.txt:20 (additions)     indented: new 20: added',
    ].join('\n'));
    assert.deepEqual(f.store.comments.list(f.taskId).map((c) => [c.body, c.status, c.sentRun]), [
      ['after', 'sent', 1],
      ['resolved', 'resolved', null],
      ['added', 'sent', 1],
    ]);

    // Once the worker has them, an edit is refused: what was sent stays what it was.
    const res = await f.send('PATCH', `/api/comments/${edited.id}`, { body: 'too late' });
    assert.equal(res.status, 409);
  } finally {
    await f.close();
  }
});

test('a run that fails before the worker starts leaves its comments open, and the next one sends them', async () => {
  const f = await fixture();
  try {
    // 1. The worktree cannot be set up.
    f.signoff();
    const c = await f.comment();
    const realPath = f.wt.worktreePath;
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-outside-')));
    f.store.updateTask(f.taskId, { worktreePath: outside });
    assert.equal((await f.requestChanges({ note: 'n' })).status, 202);
    await f.idle();
    assert.equal(f.workerCalls.length, 0);
    assert.equal(f.task().status, 'blocked');
    assert.match(f.task().blockedReason!, /worktree setup/);
    assert.deepEqual([f.store.comments.get(c.id)!.status, f.store.comments.get(c.id)!.sentRun], ['open', null]);
    assert.deepEqual(f.events('failed').map((e) => [e.run, e.data]), [[1, { phase: 'worktree setup' }]]);
    assert.ok(fs.existsSync(outside), 'a path that fails the proof is not touched');
    fs.rmSync(outside, { recursive: true });

    // 2. The worker's turn ends before it wrote or called anything (e.g. its CLI is missing).
    f.store.updateTask(f.taskId, { status: 'pr_open', worktreePath: realPath, blockedReason: null });
    f.state.worker = () => {
      throw new Error('CLI not found');
    };
    const during: string[] = [];
    f.signoff();
    assert.equal((await f.requestChanges({ note: 'n' })).status, 202);
    await f.idle();
    assert.equal(f.task().status, 'blocked');
    assert.deepEqual([f.store.comments.get(c.id)!.status, f.store.comments.get(c.id)!.sentRun], ['open', null]);

    // 3. Started and then failed: the worker has seen them, so they stay sent.
    f.store.updateTask(f.taskId, { status: 'pr_open', blockedReason: null });
    f.state.worker = (req) => {
      during.push(f.store.comments.get(c.id)!.status);
      req.onTextDelta!('Looking at it');
      throw new Error('lost connection');
    };
    f.signoff();
    assert.equal((await f.requestChanges({ note: 'n' })).status, 202);
    await f.idle();
    assert.deepEqual(during, ['sent'], 'marked before the worker runs');
    assert.deepEqual([f.store.comments.get(c.id)!.status, f.store.comments.get(c.id)!.sentRun], ['sent', 3]);
    assert.equal(f.store.taskEvents.latestRun(f.taskId), 3);
  } finally {
    await f.close();
  }
});

test('feedback is owed until a worker finishes a turn with it: a plain run sends it again, exactly once more', async () => {
  const f = await fixture();
  try {
    f.signoff();
    const c = await f.comment({ body: 'rename this' });

    // The worker starts, then loses its connection. Nothing but a plain run is offered now.
    f.state.worker = (req) => {
      req.onTextDelta!('Looking');
      throw new Error('lost connection');
    };
    assert.equal((await f.requestChanges({ note: 'and add a test' })).status, 202);
    await f.idle();
    assert.equal(f.task().status, 'blocked');
    const first = f.feedbackOf(0)!;
    assert.ok(first.includes('and add a test') && first.includes('rename this'));
    assert.equal(await codeOf(await f.requestChanges({ note: 'x' })), 'CHANGES_NOT_ALLOWED');

    // A comment written since goes along; a resolved one would not.
    await f.comment({ lineStart: 21, lineEnd: 21, body: 'written later' });
    f.state.worker = () => {
      throw new Error('CLI not found');
    };
    assert.equal((await f.send('POST', `/api/tasks/${f.taskId}/run`)).status, 202);
    await f.idle();
    assert.ok(f.feedbackOf(1)!.startsWith(first) && f.feedbackOf(1)!.includes('written later'));
    assert.deepEqual(f.store.comments.list(f.taskId).map((x) => x.status), ['open', 'open'], 'that worker never started');

    f.state.worker = undefined;
    assert.equal((await f.send('POST', `/api/tasks/${f.taskId}/run`)).status, 202);
    await f.idle();
    assert.equal(f.feedbackOf(2), f.feedbackOf(1));
    assert.deepEqual(f.store.comments.list(f.taskId).map((x) => [x.status, x.sentRun]), [['sent', 3], ['sent', 3]]);
    assert.equal(f.store.getOwedFeedback(f.taskId), null);

    // Delivered: the next plain run has nothing to send.
    f.store.updateTask(f.taskId, { status: 'blocked' });
    assert.equal((await f.send('POST', `/api/tasks/${f.taskId}/run`)).status, 202);
    await f.idle();
    assert.equal(f.feedbackOf(3), undefined);
    assert.equal(f.store.comments.get(c.id)!.sentRun, 3);
  } finally {
    await f.close();
  }
});

test('an owed comment that was resolved meanwhile is not sent again', async () => {
  const f = await fixture();
  try {
    f.signoff();
    const c = await f.comment({ body: 'never mind' });
    f.state.worker = (req) => {
      req.onTextDelta!('Looking');
      throw new Error('lost connection');
    };
    await f.requestChanges({ note: 'the note stays' });
    await f.idle();
    await f.send('PATCH', `/api/comments/${c.id}`, { status: 'resolved' });
    f.state.worker = undefined;
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await f.idle();
    assert.ok(f.feedbackOf(1)!.includes('the note stays') && !f.feedbackOf(1)!.includes('never mind'));
    assert.equal(f.store.comments.get(c.id)!.status, 'resolved');
  } finally {
    await f.close();
  }
});

test('a run that cannot be accepted leaves the sign-off open', async () => {
  const f = await fixture();
  try {
    const item = f.signoff();
    const dep = f.store.createTask({ projectId: f.project.id, title: 'Dep' });
    f.store.updateTask(f.taskId, { dependsOn: [dep.id] });
    const res = await f.requestChanges({ note: 'n' });
    assert.deepEqual([res.status, await codeOf(res)], [400, 'TASK_DEPS_UNMET']);
    assert.equal(f.store.getInboxItem(item.id)!.status, 'open');
    assert.equal(f.task().status, 'pr_open');
    assert.equal(f.store.taskEvents.page(f.taskId).lastSeq, 0);
  } finally {
    await f.close();
  }
});

test('comment changes are announced as task updates', async () => {
  const f = await fixture();
  const running = f.instance.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    const port = (running.server.address() as { port: number }).port;
    const seen: string[] = [];
    const { default: WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => {
      const ev = JSON.parse(String(raw)) as { type: string; taskId?: string };
      if (ev.taskId === f.taskId) seen.push(ev.type);
    });
    const next = async (n: number) => {
      for (let i = 0; i < 200 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual(seen, Array(n).fill('task.updated'));
    };
    const c = await f.comment();
    await next(1);
    await f.send('PATCH', `/api/comments/${c.id}`, { body: 'b' });
    await next(2);
    await f.send('DELETE', `/api/comments/${c.id}`);
    await next(3);
    ws.close();
  } finally {
    await running.close();
    await f.close();
  }
});
