import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BuildOrchestrator } from '#build';
import { ContextEngine } from '#context';
import { createTaskWorktree, excerptOf, execBin, initRepo, parseUnifiedDiff, patchLines, renderCommitDiff } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import { REVIEW_COMMENT_LIMITS, TaskEventSchema, reviewCommentLine, type ReviewComment, type Task, type TaskEvent } from '#shared';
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
  store.updateTask(created.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, headSha, baseSha: wt.baseSha });
  const taskId = created.id;

  const send = (method: string, url: string, body?: unknown) =>
    app.request(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  /** The pair a client on screen would name. */
  const shown = () => {
    const { baseSha, headSha: head } = store.getTask(taskId)!;
    return { baseSha, headSha: head };
  };
  const comment = async (over: Record<string, unknown> = {}, expected = 201): Promise<ReviewComment> => {
    const res = await send('POST', `/api/tasks/${taskId}/comments`, { ...shown(), file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'fix', ...over });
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
    repo, wt, headSha, instance, runtime, store, app, build, project, taskId, send, shown, comment, signoff, idle, workerCalls, feedbackOf, events, state,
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
    const { files } = await renderCommitDiff(f.repo, { baseSha: f.wt.baseSha, headSha: f.headSha });
    assert.deepEqual(files.map((x) => x.path), ['a.txt', 'my file.txt']);

    const c = await f.comment({ lineStart: 19, lineEnd: 21 });
    assert.equal(c.excerpt, 'line 19\n    indented: new 20\nline 21');
    assert.deepEqual([c.baseSha, c.headSha, c.status, c.sentRun, c.firstSentRun, c.authorId], [f.wt.baseSha, f.headSha, 'open', null, null, 'human:local']);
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
      ['short head', { headSha: f.headSha.slice(0, 12) }],
      ['branch as base', { baseSha: 'main' }],
      ['no base', { baseSha: undefined }],
    ] as const) {
      const res = await f.send('POST', `/api/tasks/${f.taskId}/comments`, { ...f.shown(), file: 'a.txt', side: 'additions', body: 'x', ...{ lineStart: 20, lineEnd: 20 }, ...over });
      assert.equal(res.status, 400, label);
    }

    // Uncommitted changes in the worktree are not the commit's diff.
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'rewritten\n');
    assert.equal((await f.comment({ lineStart: 21, lineEnd: 21 })).excerpt, 'line 21');
    await git(f.wt.worktreePath, 'checkout', '--', 'a.txt');

    // No commit yet, and commits that are gone → 409; unknown task → 404.
    const fresh = f.store.createTask({ projectId: f.project.id, title: 'New' });
    const on = (id: string, pair: object) => f.send('POST', `/api/tasks/${id}/comments`, { ...pair, file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'x' });
    const none = await on(fresh.id, f.shown());
    assert.deepEqual([none.status, await codeOf(none)], [409, 'TASK_NO_HEAD']);
    const lost = { baseSha: f.wt.baseSha, headSha: 'b'.repeat(40) };
    f.store.updateTask(fresh.id, lost);
    const gone = await on(fresh.id, lost);
    assert.deepEqual([gone.status, await codeOf(gone)], [409, 'COMMITS_MISSING']);
    assert.equal((await f.send('GET', '/api/tasks/nope/comments')).status, 404);

    // A new commit leaves existing comments where they were; new ones belong to the new commit.
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), `${['inserted above', ...BASE_LINES].join('\n')}\n`);
    await git(f.wt.worktreePath, 'commit', '-am', 'more');
    const next = await git(f.wt.worktreePath, 'rev-parse', 'HEAD');
    f.store.updateTask(f.taskId, { headSha: next, baseSha: f.wt.baseSha });
    const kept = f.store.comments.get(c.id)!;
    assert.deepEqual([kept.headSha, kept.lineStart, kept.lineEnd, kept.excerpt], [f.headSha, 19, 21, c.excerpt]);
    const placed = await f.comment({ lineStart: 1, lineEnd: 1 });
    assert.deepEqual([placed.headSha, placed.excerpt], [next, 'inserted above']);
  } finally {
    await f.close();
  }
});

test('a comment names the diff it was made on: any other pair is refused and nothing is written', async () => {
  const f = await fixture();
  try {
    const at = (over: object) => f.send('POST', `/api/tasks/${f.taskId}/comments`, { ...f.shown(), file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'x', ...over });
    const seen = f.shown();
    for (const over of [{ headSha: 'a'.repeat(40) }, { baseSha: 'a'.repeat(40) }, { baseSha: f.headSha, headSha: f.wt.baseSha }]) {
      const res = await at(over);
      assert.deepEqual([res.status, await codeOf(res)], [409, 'DIFF_CHANGED'], JSON.stringify(over));
    }

    // A run commits while the reviewer looks at the old diff: the same line number means another line now.
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), `${['inserted above', ...BASE_LINES].join('\n')}\n`);
    await git(f.wt.worktreePath, 'commit', '-am', 'run 2');
    const next = await git(f.wt.worktreePath, 'rev-parse', 'HEAD');
    f.store.updateTask(f.taskId, { headSha: next, baseSha: f.wt.baseSha });
    const stale = await at(seen);
    assert.deepEqual([stale.status, await codeOf(stale)], [409, 'DIFF_CHANGED']);
    // Only the base differs (the next run measured against a newer one).
    f.store.updateTask(f.taskId, { baseSha: f.headSha });
    assert.equal((await at({ baseSha: f.wt.baseSha, headSha: next })).status, 409);
    assert.deepEqual(f.store.comments.list(f.taskId), []);

    // The pair changes while the server is reading the diff.
    const pair = f.shown();
    const pending = f.instance.app.request(`/api/tasks/${f.taskId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...pair, file: 'a.txt', side: 'additions', lineStart: 1, lineEnd: 1, body: 'x' }),
    });
    await new Promise((r) => setImmediate(r));
    f.store.updateTask(f.taskId, { headSha: f.headSha, baseSha: f.wt.baseSha });
    const raced = await pending;
    assert.deepEqual([raced.status, await codeOf(raced)], [409, 'DIFF_CHANGED']);
    assert.deepEqual(f.store.comments.list(f.taskId), []);
  } finally {
    await f.close();
  }
});

interface Diff {
  files: Array<{ path: string; additions: number; deletions: number; patch: string }>;
  baseSha: string | null;
  headSha: string | null;
  commentable: boolean;
}

test('a task\'s diff is its recorded pair of commits: whatever the base, the branch and the worktree do afterwards', async () => {
  const f = await fixture();
  try {
    const diff = async (id = f.taskId) => {
      const res = await f.app.request(`/api/tasks/${id}/diff`);
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as Diff;
    };
    const first = await diff();
    assert.deepEqual([first.baseSha, first.headSha, first.commentable], [f.wt.baseSha, f.headSha, true]);
    assert.deepEqual(first.files.map((x) => x.path), ['a.txt', 'my file.txt']);

    // main gets the task's own change, so a merge base looked up now would be another one.
    const other = path.join(f.repo, 'other.txt');
    fs.writeFileSync(other, 'other\n');
    await git(f.repo, 'add', '-A');
    await git(f.repo, 'commit', '-m', 'main moves');
    assert.deepEqual(await diff(), first);
    // Uncommitted changes, a moved branch.
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'rewritten\n');
    await git(f.wt.worktreePath, 'commit', '-am', 'not reviewed');
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'and dirty\n');
    assert.deepEqual(await diff(), first);
    await git(f.wt.worktreePath, 'reset', '--hard', f.headSha);

    // Every displayed line can be commented on with exactly the displayed text.
    const c = await f.comment({ lineStart: 19, lineEnd: 21 });
    assert.equal(c.excerpt, excerptOf(first.files[0]!.patch, 'additions', 19, 21));

    // Merged, worktree gone: still the same, still commentable.
    const merged = await f.send('POST', `/api/tasks/${f.taskId}/merge`, { headSha: f.headSha });
    assert.equal(merged.status, 200, await merged.clone().text());
    assert.equal(fs.existsSync(f.wt.worktreePath), false);
    assert.deepEqual(await diff(), first);
    await f.comment({ body: 'after the merge' });

    // A commit that is gone is an error, not another diff.
    f.store.updateTask(f.taskId, { headSha: 'b'.repeat(40), baseSha: f.wt.baseSha });
    const gone = await f.app.request(`/api/tasks/${f.taskId}/diff`);
    assert.deepEqual([gone.status, await codeOf(gone)], [409, 'COMMITS_MISSING']);
  } finally {
    await f.close();
  }
});

test('heads from before bases were recorded: the base is computed once, unless the default branch contains the head', async () => {
  const f = await fixture();
  try {
    const diff = async () => (await (await f.app.request(`/api/tasks/${f.taskId}/diff`)).json()) as Diff;
    const forget = () => f.store.db.prepare('UPDATE tasks SET base_sha = NULL WHERE id = ?').run(f.taskId);
    forget();
    assert.equal(f.task().baseSha, null);
    const first = await diff();
    assert.deepEqual([first.baseSha, first.headSha, first.commentable], [f.wt.baseSha, f.headSha, true]);
    assert.equal(f.task().baseSha, f.wt.baseSha, 'and saved');
    await f.comment();

    // Already merged: what it was measured against cannot be told any more.
    await git(f.repo, 'merge', '--no-ff', '-m', 'merge', f.headSha);
    assert.deepEqual(await diff(), first, 'a saved base stays');
    forget();
    const unknown = await diff();
    assert.deepEqual([unknown.baseSha, unknown.headSha, unknown.commentable], [null, f.headSha, false]);
    assert.equal(f.task().baseSha, null);
    const refused = await f.send('POST', `/api/tasks/${f.taskId}/comments`, { baseSha: f.wt.baseSha, headSha: f.headSha, file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'x' });
    assert.deepEqual([refused.status, await codeOf(refused)], [409, 'DIFF_CHANGED']);

    f.store.updateTask(f.taskId, { headSha: 'b'.repeat(40) });
    assert.equal(f.task().baseSha, null, 'a base never outlives its head');
    assert.equal((await f.app.request(`/api/tasks/${f.taskId}/diff`)).status, 409);
    // No head at all: the branch as it is, not commentable.
    f.store.updateTask(f.taskId, { headSha: null });
    const branch = await diff();
    assert.deepEqual([branch.baseSha, branch.headSha, branch.commentable], [null, null, false]);
  } finally {
    await f.close();
  }
});

test('a run records the pair it verified and reviewed; a rerun after main moved records the new one', async () => {
  let n = 0;
  const f = await fixture((req) => fs.writeFileSync(path.join(req.cwd!, `run${++n}.txt`), 'x\n'));
  try {
    f.store.updateTask(f.taskId, { status: 'ready' });
    await f.build.runTask(f.taskId);
    const one = f.task();
    assert.deepEqual([one.baseSha, one.headSha === f.headSha], [f.wt.baseSha, false]);
    fs.writeFileSync(path.join(f.repo, 'main.txt'), 'x\n');
    await git(f.repo, 'add', '-A');
    await git(f.repo, 'commit', '-m', 'main moves');
    const main = await git(f.repo, 'rev-parse', 'main');
    await git(f.wt.worktreePath, 'merge', '--no-edit', 'main');
    f.store.updateTask(f.taskId, { status: 'ready' });
    await f.build.runTask(f.taskId);
    const two = f.task();
    assert.equal(two.baseSha, main);
    const { files } = (await (await f.app.request(`/api/tasks/${f.taskId}/diff`)).json()) as Diff;
    assert.deepEqual(files.map((x) => x.path).sort(), [...two.changedFiles].sort());
    assert.ok(!two.changedFiles.includes('main.txt'));
    // A run that fails before its commit keeps the pair that was reviewed last.
    f.state.worker = () => {
      throw new Error('offline');
    };
    f.store.updateTask(f.taskId, { status: 'ready' });
    await assert.rejects(f.build.runTask(f.taskId));
    assert.deepEqual([f.task().baseSha, f.task().headSha], [two.baseSha, two.headSha]);
  } finally {
    await f.close();
  }
});

test('file names appear as they are, in the diff, in the changed files, and in comments', async () => {
  const f = await fixture();
  try {
    const { worktreePath } = f.wt;
    // Real names that git quotes, plus content that looks like a header after another kind of line break.
    const names = ['tab\there', 'quote"d', 'back\\slash', 'new\nline', 'bell\u0007', 'ünï cødé 😀.txt', ' padded ', 'x b/x', 'trailing\\'];
    fs.mkdirSync(path.join(worktreePath, 'x b'));
    for (const name of names) fs.writeFileSync(path.join(worktreePath, name), `in ${JSON.stringify(name)}\rdiff --git a/fake b/fake\n`);
    fs.writeFileSync(path.join(worktreePath, 'em"pty\n'), '');
    fs.writeFileSync(path.join(worktreePath, 'bin\té'), Buffer.from([0, 1, 2, 0]));
    await git(worktreePath, 'mv', 'my file.txt', 'mo\tved é.txt');
    await git(worktreePath, 'rm', '-q', 'a.txt');
    fs.writeFileSync(path.join(worktreePath, '+++ b'), '++ b/other\n');
    await git(worktreePath, 'add', '-A');
    await git(worktreePath, 'commit', '-m', 'names');
    const headSha = await git(worktreePath, 'rev-parse', 'HEAD');
    const baseSha = f.headSha; // so that the move is a rename
    f.store.updateTask(f.taskId, { headSha, baseSha });
    const expected = [...names, 'em"pty\n', 'bin\té', 'mo\tved é.txt', 'a.txt', '+++ b'].sort();
    const { files } = (await (await f.app.request(`/api/tasks/${f.taskId}/diff`)).json()) as Diff;
    assert.deepEqual(files.map((x) => x.path).sort(), expected);
    // The user's own quoting preference changes nothing.
    for (const quote of ['true', 'false']) {
      await git(f.repo, 'config', 'core.quotePath', quote);
      assert.deepEqual((await renderCommitDiff(f.repo, { baseSha, headSha })).files.map((x) => x.path).sort(), expected, `core.quotePath=${quote}`);
    }
    for (const name of names) {
      const c = await f.comment({ file: name, lineStart: 1, lineEnd: 1, body: name });
      assert.deepEqual([c.file, c.excerpt], [name, `in ${JSON.stringify(name)}\rdiff --git a/fake b/fake`]);
    }
    assert.equal((await f.comment({ file: 'a.txt', side: 'deletions', lineStart: 1, lineEnd: 1 })).excerpt, 'line 1');
    // The changed files of a run have their real names too.
    f.state.worker = (req) => fs.writeFileSync(path.join(req.cwd!, 'un\ttracked é'), '');
    f.store.updateTask(f.taskId, { status: 'ready' });
    await f.build.runTask(f.taskId);
    assert.ok(f.task().changedFiles.includes('un\ttracked é') && f.task().changedFiles.includes('new\nline'));
  } finally {
    await f.close();
  }
});

test('git\'s quoting is decoded byte by byte', () => {
  const pathOf = (header: string) => parseUnifiedDiff(`${header}\n`).files.map((x) => x.path);
  assert.deepEqual(pathOf('diff --git "a/\\303\\274\\t\\"\\\\.txt" "b/\\303\\274\\t\\"\\\\.txt"\nnew file mode 100644'), ['ü\t"\\.txt']);
  assert.deepEqual(pathOf('diff --git a/a b/b "b/z\\n"\nsimilarity index 100%\nrename from a b/b\nrename to "z\\n\\360\\237\\230\\200"'), ['z\n😀']);
  assert.deepEqual(pathOf('diff --git "a/q\\a\\b\\f\\v\\r\\177" "b/q\\a\\b\\f\\v\\r\\177"\n--- "a/q\\a\\b\\f\\v\\r\\177"\n+++ /dev/null\n@@ -1 +0,0 @@\n-x'), ['q\u0007\b\f\v\r\u007f']);
  assert.deepEqual(pathOf('diff --git a/x b/x b/x b/x\nold mode 100644\nnew mode 100755'), ['x b/x']);
  assert.deepEqual(pathOf('diff --git a/sp ace b/sp ace\n--- a/sp ace\t\n+++ b/sp ace\t\n@@ -1 +1 @@\n-a\n+++ b/other'), ['sp ace']);
  for (const bad of ['diff --git "a/\\q" "b/\\q"', 'diff --git "a/open', 'diff --git a/x b/y', 'diff --git "a/\\777" "b/\\777"']) {
    assert.throws(() => pathOf(bad), /GIT_DIFF_PARSE/, bad);
  }
});

test('comments: a retried create writes nothing twice; at most 200 per task', async () => {
  const f = await fixture();
  try {
    const [a, b] = await Promise.all([1, 2].map(() =>
      f.send('POST', `/api/tasks/${f.taskId}/comments`, { ...f.shown(), file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'same' }),
    ));
    assert.deepEqual([a!.status, b!.status].sort(), [200, 201]);
    assert.equal(f.store.comments.list(f.taskId).length, 1);
    await f.comment({ body: 'same', lineStart: 21, lineEnd: 21 });
    await f.comment({ body: 'other' });
    assert.equal(f.store.comments.list(f.taskId).length, 3);
    const [first] = f.store.comments.list(f.taskId);
    for (let i = 3; i < REVIEW_COMMENT_LIMITS.maxPerTask; i++) f.store.comments.create({ ...first!, body: `n${i}` });
    const res = await f.send('POST', `/api/tasks/${f.taskId}/comments`, { ...f.shown(), file: 'a.txt', side: 'additions', lineStart: 20, lineEnd: 20, body: 'one too many' });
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
    assert.deepEqual([status().status, status().sentRun, status().firstSentRun], ['sent', 3, null], 'not confirmed yet');
    f.store.comments.confirmSent([c.id], 3);
    assert.equal(status().firstSentRun, 3);
    assert.equal((await patch({ body: 'x' })).status, 409);
    assert.equal((await patch({ status: 'open' })).status, 409);
    assert.equal((await f.send('DELETE', `/api/comments/${c.id}`)).status, 409);
    assert.throws(() => f.store.comments.markSent([c.id], 4), /COMMENT_NOT_OPEN/);
    assert.equal((await patch({ status: 'resolved' })).status, 200);
    assert.deepEqual([status().status, status().sentRun], ['resolved', 3]);
    assert.equal((await patch({ status: 'open' })).status, 200);
    assert.deepEqual([status().status, status().sentRun, status().firstSentRun], ['open', null, 3]);

    // It was sent once: reopened, it can be resolved and reopened, but what the worker read stays.
    for (const res of [await patch({ body: 'rewritten' }), await f.send('DELETE', `/api/comments/${c.id}`)]) {
      assert.deepEqual([res.status, await codeOf(res)], [409, 'COMMENT_NOT_OPEN']);
    }
    assert.equal((await patch({ status: 'resolved' })).status, 200);
    assert.equal((await patch({ status: 'open' })).status, 200);
    const before = f.store.comments.markSent([c.id], 7);
    assert.deepEqual([status().status, status().body, status().sentRun, status().firstSentRun], ['sent', 'edited', 7, 3]);
    f.store.comments.returnSent(before);
    assert.deepEqual([status().status, status().sentRun, status().firstSentRun], ['open', null, 3], 'what run 3 sent stays sent');
    f.store.comments.markSent([c.id], 8);
    f.store.comments.confirmSent([c.id], 8);
    assert.equal(status().firstSentRun, 3, 'the first run stays the first');
    f.store.comments.update(c.id, { status: 'resolved' });

    // One that was never sent can be deleted.
    const unsent = await f.comment({ body: 'unsent' });
    assert.equal((await f.send('DELETE', `/api/comments/${unsent.id}`)).status, 200);
    assert.equal((await f.send('DELETE', `/api/comments/${unsent.id}`)).status, 404);
    assert.equal((await patch({ body: 'x' }, unsent.id)).status, 404);

    // Returning a send gives every comment exactly the status and run it had; one resolved meanwhile stays resolved.
    const [x, y, z] = [await f.comment({ body: 'x' }), await f.comment({ body: 'y' }), await f.comment({ body: 'z' })];
    const bodies = () => f.store.comments.list(f.taskId).slice(1).map((k) => [k.body, k.status, k.sentRun, k.firstSentRun]);
    f.store.comments.markSent([x.id, y.id], 5);
    f.store.comments.confirmSent([x.id, y.id], 5);
    const sent = f.store.comments.markSent([x.id, y.id, z.id], 6, 5);
    assert.deepEqual(sent, [{ id: x.id, status: 'sent', sentRun: 5 }, { id: y.id, status: 'sent', sentRun: 5 }, { id: z.id, status: 'open', sentRun: null }]);
    f.store.comments.update(y.id, { status: 'resolved' });
    f.store.comments.returnSent(sent);
    assert.deepEqual(bodies(), [['x', 'sent', 5, 5], ['y', 'resolved', 5, 5], ['z', 'open', null, null]]);
    assert.equal((await patch({ body: 'z, edited' }, z.id)).status, 200, 'what never reached a worker can be edited');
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
    // No check failed: the blocker it was retried from says what went wrong.
    assert.ok(f.feedbackOf(0)!.includes('The previous attempt was blocked: Checks failed') && !f.feedbackOf(0)!.includes('a.txt'));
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
    assert.deepEqual(f.store.comments.list(f.taskId).map((x) => [x.status, x.sentRun]), [['sent', 1], ['open', null]], 'that worker never started: as before');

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

test('feedback history: what was sent, for which request, and what came back is on the log and stays', async () => {
  const f = await fixture();
  try {
    const item = f.signoff();
    const a = await f.comment({ body: 'one' });
    const history = () =>
      f.store.taskEvents.page(f.taskId).events
        .filter((e) => e.kind === 'changes_requested' || e.kind === 'feedback_sent' || e.kind === 'feedback_returned')
        .map((e) => [e.run, e.kind, e.data]);
    const asked = { inboxId: item.id, note: 'and a note' };
    const sent = (commentIds: string[]) => ({ requestRun: 1, inboxId: item.id, hasNote: true, commentIds });

    // Run 1: the worker never starts.
    f.state.worker = () => {
      throw new Error('CLI not found');
    };
    await f.requestChanges({ note: 'and a note' });
    await f.idle();
    const runOne = [[1, 'changes_requested', asked], [1, 'feedback_sent', sent([a.id])], [1, 'feedback_returned', { requestRun: 1 }]];
    assert.deepEqual(history(), runOne);
    assert.equal(f.store.comments.get(a.id)!.firstSentRun, null);
    assert.equal((await f.send('PATCH', `/api/comments/${a.id}`, { body: 'one, edited' })).status, 200, 'nobody has read it');

    // Run 2, a plain run: it starts, then breaks. The feedback still belongs to the request of run 1.
    const b = await f.comment({ body: 'two', lineStart: 21, lineEnd: 21 });
    f.state.worker = (req) => {
      req.onTextDelta!('Looking');
      throw new Error('lost connection');
    };
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await f.idle();
    const runTwo = [...runOne, [2, 'feedback_sent', sent([a.id, b.id])]];
    assert.deepEqual(history(), runTwo);

    // Run 3 never starts: what run 2 sent stays sent for good.
    f.state.worker = () => {
      throw new Error('CLI not found');
    };
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await f.idle();
    const runThree = [...runTwo, [3, 'feedback_sent', sent([a.id, b.id])], [3, 'feedback_returned', { requestRun: 1 }]];
    assert.deepEqual(history(), runThree);
    for (const id of [a.id, b.id]) {
      const { status, sentRun, firstSentRun } = f.store.comments.get(id)!;
      assert.deepEqual([status, sentRun, firstSentRun], ['sent', 2, 2]);
      assert.equal((await f.send('PATCH', `/api/comments/${id}`, { body: 'rewritten' })).status, 409);
      assert.equal((await f.send('DELETE', `/api/comments/${id}`)).status, 409);
    }

    // Run 4 delivers it, run 5 has nothing to send.
    f.state.worker = undefined;
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await f.idle();
    const runFour = [...runThree, [4, 'feedback_sent', sent([a.id, b.id])]];
    assert.deepEqual(history(), runFour);
    f.store.updateTask(f.taskId, { status: 'blocked' });
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await f.idle();
    assert.deepEqual(history(), runFour);

    // A second request is its own, without comments. A retry is recorded as well, under its own run.
    f.store.updateTask(f.taskId, { status: 'pr_open' });
    const again = f.store.listInbox(f.project.id).find((i) => i.kind === 'signoff') ?? f.signoff();
    await f.requestChanges({ note: 'second' });
    await f.idle();
    assert.deepEqual(history().at(-1), [6, 'feedback_sent', { requestRun: 6, inboxId: again.id, hasNote: true, commentIds: [] }]);
    f.store.updateTask(f.taskId, { status: 'blocked' });
    const blocker = f.store.createInboxItem({
      projectId: f.project.id, kind: 'blocker', title: 'Checks failed', body: '', entityType: 'task', entityId: f.taskId,
      options: [{ id: 'retry', label: 'Retry', consequence: '' }], requestedBy: 'system',
    });
    await f.send('POST', `/api/inbox/${blocker.id}/resolve`, { chosenOption: 'retry' });
    await f.idle();
    assert.deepEqual(history().at(-1), [7, 'feedback_sent', { requestRun: 7, inboxId: blocker.id, hasNote: false, commentIds: [] }]);
    for (const e of f.store.taskEvents.page(f.taskId).events) TaskEventSchema.parse(e);
  } finally {
    await f.close();
  }
});

/** A worker that waits inside its turn: `entered` when it has its feedback, `end` lets the turn go on (or fail). */
function heldWorker() {
  let enter!: (req: RuntimeTurnRequest) => void;
  let end!: (err?: Error) => void;
  const entered = new Promise<RuntimeTurnRequest>((r) => (enter = r));
  const gate = new Promise<void>((resolve, reject) => (end = (err) => (err ? reject(err) : resolve())));
  gate.catch(() => {});
  return { entered, end, worker: (req: RuntimeTurnRequest) => (enter(req), gate) };
}

for (const [what, act] of [
  ['text', (req: RuntimeTurnRequest) => req.onTextDelta!('Looking')],
  ['a tool event', (req: RuntimeTurnRequest) => req.onToolEvent!({ phase: 'start', name: 'read_file' })],
] as const) {
  test(`a send is pending until the worker shows activity (${what}); pending comments cannot be edited or deleted`, async () => {
    const f = await fixture();
    const held = heldWorker();
    try {
      f.signoff();
      const c = await f.comment();
      f.state.worker = held.worker;
      await f.requestChanges({ note: 'n' });
      const req = await held.entered;
      const now = () => f.store.comments.get(c.id)!;
      const refused = async (when: string) => {
        for (const res of [await f.send('PATCH', `/api/comments/${c.id}`, { body: 'changed' }), await f.send('DELETE', `/api/comments/${c.id}`)]) {
          assert.deepEqual([res.status, await codeOf(res)], [409, 'COMMENT_NOT_OPEN'], when);
        }
        assert.equal(now().body, 'fix');
      };
      assert.deepEqual([now().status, now().sentRun, now().firstSentRun], ['sent', 1, null]);
      await refused('pending');
      // Not by way of resolving and reopening it either.
      for (const status of ['resolved', 'open']) assert.equal((await f.send('PATCH', `/api/comments/${c.id}`, { status })).status, 200);
      assert.equal(now().status, 'open');
      await refused('pending and reopened');
      req.onTextDelta!('');
      assert.equal(now().firstSentRun, null, 'an empty text is no activity');

      act(req);
      assert.equal(now().firstSentRun, 1);
      assert.equal(f.store.getOwedFeedback(f.taskId)!.pending, null);
      await refused('sent');
      held.end(new Error('lost connection'));
      await f.idle();
      assert.equal(now().firstSentRun, 1);
      assert.deepEqual(f.events('feedback_returned'), []);
      assert.equal(f.store.getOwedFeedback(f.taskId)!.run, 1, 'still owed: the worker did not finish');
    } finally {
      held.end();
      await f.close();
    }
  });
}

test('a turn that completes without showing any activity has delivered its feedback', async () => {
  const f = await fixture((req) => {
    req.onTextDelta = undefined;
    req.onToolEvent = undefined;
  });
  try {
    f.signoff();
    const c = await f.comment();
    await f.requestChanges({ note: 'n' });
    await f.idle();
    assert.deepEqual([f.store.comments.get(c.id)!.status, f.store.comments.get(c.id)!.firstSentRun], ['sent', 1]);
    assert.equal(f.store.getOwedFeedback(f.taskId), null);
    assert.deepEqual(f.events('feedback_returned'), []);
  } finally {
    await f.close();
  }
});

/** Run 1 delivered comment `a` and broke; run 2 has `a`, `a2` (sent again) and `b` (new) pending when `fn` is called. */
async function withPendingResend(fn: (f: Awaited<ReturnType<typeof fixture>>, held: ReturnType<typeof heldWorker>, c: Record<'a' | 'a2' | 'b', ReviewComment>) => Promise<void>) {
  const f = await fixture();
  const held = heldWorker();
  try {
    f.signoff();
    const a = await f.comment({ body: 'a' });
    const a2 = await f.comment({ body: 'a2' });
    f.state.worker = (req) => {
      req.onTextDelta!('Looking');
      throw new Error('lost connection');
    };
    await f.requestChanges({ note: 'n' });
    await f.idle();
    const b = await f.comment({ body: 'b' });
    f.state.worker = held.worker;
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await held.entered;
    const pending = f.store.comments.list(f.taskId).map((x) => [x.status, x.sentRun, x.firstSentRun]);
    assert.deepEqual(pending, [['sent', 2, 1], ['sent', 2, 1], ['sent', 2, null]]);
    await f.send('PATCH', `/api/comments/${a2.id}`, { status: 'resolved' });
    await fn(f, held, { a, a2, b });
  } finally {
    held.end();
    await f.close();
  }
}
const AS_BEFORE_RUN_2 = [['a', 'sent', 1, 1], ['a2', 'resolved', 1, 1], ['b', 'open', null, null]];

test('a turn that fails without activity returns its feedback: every comment exactly as before that send', async () => {
  await withPendingResend(async (f, held, { b }) => {
    const states = () => f.store.comments.list(f.taskId).map((x) => [x.body, x.status, x.sentRun, x.firstSentRun]);
    const req = await held.entered;
    held.end(new Error('CLI not found'));
    await f.idle();
    assert.deepEqual(states(), AS_BEFORE_RUN_2);
    assert.deepEqual(f.events('feedback_returned').map((e) => [e.run, e.data]), [[2, { requestRun: 1 }]]);
    const { pending, run } = f.store.getOwedFeedback(f.taskId)!;
    assert.deepEqual([pending, run], [null, 1]);
    // Nobody has read it, so it can be edited now.
    assert.equal((await f.send('PATCH', `/api/comments/${b.id}`, { body: 'b, edited' })).status, 200);

    // What still arrives from that turn confirms nothing, not even for the next run.
    const next = heldWorker();
    f.state.worker = next.worker;
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await next.entered;
    req.onTextDelta!('late');
    req.onToolEvent!({ phase: 'end', name: 'late' });
    assert.equal(f.store.comments.get(b.id)!.firstSentRun, null);
    assert.ok(f.store.getOwedFeedback(f.taskId)!.pending);
    next.end();
    await f.idle();
    assert.deepEqual(states(), [['a', 'sent', 3, 1], ['a2', 'resolved', 1, 1], ['b, edited', 'sent', 3, 3]]);
    assert.ok(f.feedbackOf(2)!.includes('b, edited') && !f.feedbackOf(2)!.includes(': a2'));
    assert.equal(f.store.getOwedFeedback(f.taskId), null);
  });
});

test('a restart returns what was pending, and only that', async () => {
  for (const active of [false, true]) {
    await withPendingResend(async (f, held, { b }) => {
      const req = await held.entered;
      if (active) req.onTextDelta!('Looking again');
      // The next server process, on the same data.
      const { store } = f;
      const updated: string[] = [];
      const build = new BuildOrchestrator({ store, runtime: f.runtime, context: new ContextEngine(store), hooks: { onTaskUpdated: (_p, id) => updated.push(id) } });
      assert.deepEqual(build.recoverInterruptedTasks(), [f.taskId]);
      assert.deepEqual(build.recoverInterruptedTasks(), [], 'once');
      assert.equal(f.task().status, 'blocked');
      assert.ok(updated.includes(f.taskId));
      const states = store.comments.list(f.taskId).map((x) => [x.body, x.status, x.sentRun, x.firstSentRun]);
      assert.deepEqual(states, active ? [['a', 'sent', 2, 1], ['a2', 'resolved', 2, 1], ['b', 'sent', 2, 2]] : AS_BEFORE_RUN_2);
      const tail = store.taskEvents.page(f.taskId).events.filter((e) => e.run === 2 && (e.kind === 'feedback_returned' || e.kind === 'failed'));
      assert.deepEqual(tail.map((e) => e.kind), active ? ['failed'] : ['feedback_returned', 'failed']);
      assert.equal(store.getOwedFeedback(f.taskId)!.run, active ? 2 : 1, 'owed either way: no worker finished with it');
      assert.equal((await f.send('PATCH', `/api/comments/${b.id}`, { body: 'b, edited' })).status, active ? 409 : 200);
    });
  }
});

test('a restart also returns what is pending on a task that is not being built any more', async () => {
  await withPendingResend(async (f) => {
    const { store } = f;
    store.updateTask(f.taskId, { status: 'blocked' });
    const build = new BuildOrchestrator({ store, runtime: f.runtime, context: new ContextEngine(store) });
    assert.deepEqual(build.recoverInterruptedTasks(), []);
    assert.deepEqual(store.comments.list(f.taskId).map((x) => [x.body, x.status, x.sentRun, x.firstSentRun]), AS_BEFORE_RUN_2);
    assert.equal(store.getOwedFeedback(f.taskId)!.pending, null);
  });
});

test('a send that could not be taken back when its turn failed is taken back by the next run', async () => {
  const f = await fixture();
  try {
    f.signoff();
    const c = await f.comment();
    f.state.worker = () => {
      f.store.db.exec("CREATE TEMP TRIGGER full BEFORE UPDATE ON review_comments BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      throw new Error('CLI not found');
    };
    await f.requestChanges({ note: 'n' });
    await f.idle();
    f.store.db.exec('DROP TRIGGER full');
    assert.deepEqual([f.task().status, f.store.comments.get(c.id)!.status], ['blocked', 'sent']);
    f.state.worker = undefined;
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await f.idle();
    assert.deepEqual([f.store.comments.get(c.id)!.sentRun, f.store.comments.get(c.id)!.firstSentRun], [2, 2]);
    const history = f.store.taskEvents.page(f.taskId).events.flatMap((e) => (e.kind === 'feedback_sent' || e.kind === 'feedback_returned' ? [[e.run, e.kind]] : []));
    assert.deepEqual(history, [[1, 'feedback_sent'], [1, 'feedback_returned'], [2, 'feedback_sent']]);
  } finally {
    await f.close();
  }
});

test('feedback owed by an older build (without its request) is still sent', async () => {
  const f = await fixture();
  try {
    f.store.updateTask(f.taskId, { status: 'blocked' });
    f.store.taskEvents.append(f.taskId, 4, { kind: 'log', text: 'earlier', data: {} });
    f.store.db.prepare('UPDATE tasks SET owed_feedback_json = ? WHERE id = ?').run(JSON.stringify({ run: 4, reason: 'changes', inboxId: null, note: 'old note' }), f.taskId);
    await f.send('POST', `/api/tasks/${f.taskId}/run`);
    await f.idle();
    assert.ok(f.feedbackOf(0)!.includes('old note'));
    assert.deepEqual(f.events('feedback_sent').map((e) => e.data), [{ requestRun: 4, inboxId: null, hasNote: true, commentIds: [] }]);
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
