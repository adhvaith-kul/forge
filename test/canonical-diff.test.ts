import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commitDiff, readPair } from '#build';
import { DiffReader, createTaskWorktree, excerptOf, execBin, initRepo, parseUnifiedDiff } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import { DIFF_LIMITS, type CommitDiff, type DiffFile, type ReviewComment, type TaskEvent } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

interface Diff extends CommitDiff {
  totalAdditions: number;
  totalDeletions: number;
  baseSha: string | null;
  headSha: string | null;
  commentable: boolean;
}

/** A repo with `base` committed on main, and a task whose worktree is checked out from it. */
async function fixture(base: (dir: string) => void) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-diff-')));
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com'], ['gc.auto', '0']] as const) await git(repo, 'config', k, v);
  base(repo);
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'init');

  const inner = new DefaultRuntimeRegistry();
  const calls: RuntimeTurnRequest[] = [];
  const state: { worker?: (req: RuntimeTurnRequest) => Promise<void> | void } = {};
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: (p) => inner.tierOf(p),
    runTurn: async (req) => {
      calls.push(req);
      if (req.permissionPolicy === 'workspace_write') await state.worker?.(req);
      return inner.runTurn(req);
    },
  };
  const instance = createApp({ dbPath: ':memory:', runtime });
  const { store, app, build } = instance;
  const project = store.createProject({ name: 'P', repoPath: repo });
  const task = store.createTask({ projectId: project.id, title: 'T' });
  const wt = await createTaskWorktree(repo, task.id, 'main');
  store.updateTask(task.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath });

  const get = (id = task.id) => app.request(`/api/tasks/${id}/diff`);
  const diff = async (id = task.id): Promise<Diff> => {
    const res = await get(id);
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as Diff;
  };
  /** Commits what is in the worktree and records it as the task's pair. */
  const record = async () => {
    await git(wt.worktreePath, 'add', '-A');
    await git(wt.worktreePath, 'commit', '-q', '-m', 'work');
    const headSha = await git(wt.worktreePath, 'rev-parse', 'HEAD');
    store.updateTask(task.id, { headSha, baseSha: wt.baseSha });
    return headSha;
  };
  const comment = (over: Record<string, unknown> = {}) => {
    const { baseSha, headSha } = store.getTask(task.id)!;
    return app.request(`/api/tasks/${task.id}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseSha, headSha, file: 'a.txt', side: 'additions', lineStart: 1, lineEnd: 1, body: 'fix', ...over }),
    });
  };
  const events = (kind: TaskEvent['kind']) => store.taskEvents.page(task.id).events.filter((e) => e.kind === kind);
  const run = async () => {
    store.updateTask(task.id, { status: 'ready' });
    const from = calls.length;
    await build.runTask(task.id);
    const [, diffmap, review] = calls.slice(from).map((c) => c.messages.at(-1)!.content);
    return { diffmap: diffmap!, review: review! };
  };
  return {
    repo, wt, dir: wt.worktreePath, instance, store, app, build, project, taskId: task.id, calls, state, get, diff, record, comment, events, run,
    task: () => store.getTask(task.id)!,
    close: async () => {
      await instance.dispose();
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

const byPath = (diff: Diff) => Object.fromEntries(diff.files.map((f) => [f.path, f])) as Record<string, DiffFile>;
const codeOf = async (res: Response) => ((await res.json()) as { code?: string }).code;
const lines = (n: number, width: number, seed: string) => `${Array.from({ length: n }, (_, i) => `${seed}${i}`.padEnd(width, '.')).join('\n')}\n`;

// ---------------------------------------------------------------------------
// What a pair's diff holds
// ---------------------------------------------------------------------------
test('a diff lists every file; a patch that is binary, too large, or past the total is not stored, and says so', async () => {
  const f = await fixture((dir) => {
    fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0, 1, 2]));
    fs.writeFileSync(path.join(dir, 'gone.txt'), 'x\n');
  });
  try {
    const put = (name: string, content: string | Buffer) => fs.writeFileSync(path.join(f.dir, name), content);
    put('a.txt', 'first\nsecond\n');
    put('bin', Buffer.from([0, 3]));
    put('huge.txt', lines(120_000, 200, 'h')); // 24 MB: more than any buffer used to hold
    put('one-line.txt', `${'y'.repeat(3 * 1024 * 1024)}\n`);
    for (let i = 0; i < 20; i++) put(`part-${String(i).padStart(2, '0')}.txt`, lines(4_500, 200, `p${i}-`)); // 0.9 MB each, 18 MB together
    put('z.txt', 'last\n');
    fs.rmSync(path.join(f.dir, 'gone.txt'));
    await f.record();

    const diff = await f.diff();
    assert.equal(diff.truncated, false);
    const files = byPath(diff);
    assert.equal(diff.files.length, 26);
    const brief = (name: string) => {
      const { status, additions, deletions, binary, tooLarge, patch } = files[name]!;
      return [status, additions, deletions, binary, tooLarge, patch.length > 0];
    };
    assert.deepEqual(brief('a.txt'), ['added', 2, 0, false, false, true]);
    assert.deepEqual(brief('bin'), ['modified', 0, 0, true, false, false]);
    assert.deepEqual(brief('gone.txt'), ['deleted', 0, 1, false, false, true]);
    assert.deepEqual(brief('huge.txt'), ['added', 120_000, 0, false, true, false], 'counted, though not stored');
    assert.deepEqual(brief('one-line.txt'), ['added', 1, 0, false, true, false]);
    const parts = diff.files.filter((x) => x.path.startsWith('part-'));
    assert.ok(parts.every((x) => x.additions === 4_500 && !x.binary));
    const stored = parts.filter((x) => !x.tooLarge);
    assert.ok(stored.length >= 15 && stored.length < 20, `${stored.length} of 20 fit`);
    assert.deepEqual(stored, parts.slice(0, stored.length), 'in order');
    assert.ok(diff.files.reduce((n, x) => n + Buffer.byteLength(x.patch), 0) <= DIFF_LIMITS.maxTotalBytes);
    assert.deepEqual(brief('z.txt'), ['added', 1, 0, false, false, true], 'one that fits in what is left is stored');
    assert.equal(diff.totalAdditions, diff.files.reduce((n, x) => n + x.additions, 0));

    // Lines that are not stored cannot be commented on; all others can.
    for (const file of ['huge.txt', 'one-line.txt', 'bin', parts.at(-1)!.path]) {
      const res = await f.comment({ file });
      assert.deepEqual([res.status, await codeOf(res)], [400, 'COMMENT_LINES'], file);
    }
    for (const file of ['a.txt', 'z.txt', 'part-00.txt']) {
      const res = await f.comment({ file });
      assert.equal(res.status, 201, file);
      assert.equal(((await res.json()) as { comment: ReviewComment }).comment.excerpt, excerptOf(files[file]!.patch, 'additions', 1, 1));
    }
  } finally {
    await f.close();
  }
});

test('a diff lists at most 2,000 files and says when there are more', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n'));
  try {
    const put = (n: number) => fs.writeFileSync(path.join(f.dir, `f${String(n).padStart(4, '0')}`), `${n}\n`);
    for (let n = 0; n < DIFF_LIMITS.maxFiles; n++) put(n);
    await f.record();
    const full = await f.diff();
    assert.deepEqual([full.files.length, full.truncated], [2_000, false]);
    put(2_000);
    await f.record();
    const more = await f.diff();
    assert.deepEqual([more.files.length, more.truncated], [2_000, true]);
    assert.deepEqual(more.files.map((x) => x.path), full.files.map((x) => x.path));
    assert.equal(more.totalAdditions, 2_000);
  } finally {
    await f.close();
  }
});

test('a diff can be asked for without its patches: everything else is the same', async () => {
  const f = await fixture((dir) => {
    fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0, 1]));
    fs.writeFileSync(path.join(dir, 'old.txt'), lines(30, 20, 'l'));
  });
  try {
    const get = async (query: string) => {
      const res = await f.app.request(`/api/tasks/${f.taskId}/diff${query}`);
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as Diff & { patchesOmitted: boolean };
    };
    const without = (d: Diff) => ({ ...d, patchesOmitted: true, files: d.files.map((x) => ({ ...x, patch: '' })) });

    // The branch as it is now: nothing is recorded yet.
    fs.writeFileSync(path.join(f.dir, 'a.txt'), 'first\n');
    await git(f.dir, 'add', '-A');
    await git(f.dir, 'commit', '-q', '-m', 'unrecorded');
    const branch = await get('');
    assert.deepEqual([branch.commentable, branch.patchesOmitted, branch.files[0]!.patch.length > 0], [false, false, true]);
    assert.deepEqual(await get('?patches=0'), without(branch));

    // A recorded pair, first read without patches: that it is stored then, and whole, is what later reads show.
    fs.writeFileSync(path.join(f.dir, 'bin'), Buffer.from([0, 3]));
    fs.writeFileSync(path.join(f.dir, 'huge.txt'), 'x'.repeat(DIFF_LIMITS.maxPatchBytes + 1));
    await git(f.dir, 'mv', 'old.txt', 'new.txt');
    await f.record();
    const counts = await get('?patches=0');
    const full = await get('?patches=1');
    assert.deepEqual([full.commentable, full.patchesOmitted, full.files.length], [true, false, 4]);
    assert.ok(full.files.some((x) => x.patch.includes('+first')));
    assert.deepEqual(counts, without(full));
    assert.deepEqual(await get(''), full);

    for (const bad of ['?patches=2', '?patches=', '?patches=no']) assert.equal((await f.app.request(`/api/tasks/${f.taskId}/diff${bad}`)).status, 400, bad);
  } finally {
    await f.close();
  }
});

test('a file says how it changed: added, deleted, renamed (from where), another type, another mode', async () => {
  const f = await fixture((dir) => {
    fs.writeFileSync(path.join(dir, 'old name.txt'), lines(30, 20, 'l'));
    fs.writeFileSync(path.join(dir, 'typed'), 'one\ntwo\n');
    fs.writeFileSync(path.join(dir, 'script'), 'x\n');
    fs.writeFileSync(path.join(dir, 'typed-bin'), Buffer.from([0, 1]));
    fs.writeFileSync(path.join(dir, 'edited'), '1\n2\n3\n');
  });
  try {
    await git(f.dir, 'mv', 'old name.txt', 'new\tname.txt');
    fs.appendFileSync(path.join(f.dir, 'new\tname.txt'), 'one more\n');
    for (const name of ['typed', 'typed-bin']) {
      fs.rmSync(path.join(f.dir, name));
      fs.symlinkSync('edited', path.join(f.dir, name));
    }
    fs.chmodSync(path.join(f.dir, 'script'), 0o755);
    fs.writeFileSync(path.join(f.dir, 'edited'), '1\n2\nthree\n');
    fs.writeFileSync(path.join(f.dir, 'empty'), '');
    await f.record();
    const diff = await f.diff();
    assert.deepEqual(
      diff.files.map((x) => [x.path, x.oldPath, x.status, x.additions, x.deletions, x.binary]).sort(),
      [
        ['edited', null, 'modified', 1, 1, false],
        ['empty', null, 'added', 0, 0, false],
        ['new\tname.txt', 'old name.txt', 'renamed', 1, 0, false],
        ['script', null, 'modified', 0, 0, false],
        ['typed', null, 'type_changed', 1, 2, false],
        ['typed-bin', null, 'type_changed', 1, 0, true],
      ],
    );
    const typed = byPath(diff)['typed']!.patch;
    assert.equal(excerptOf(typed, 'deletions', 1, 2), 'one\ntwo');
    assert.equal(excerptOf(typed, 'additions', 1, 1), 'edited');
    assert.equal(byPath(diff)['typed-bin']!.patch, '');
  } finally {
    await f.close();
  }
});

test('reading does not depend on how the output arrives', async () => {
  const diff = [
    'diff --git a/one b/one\nindex 1..2 100644\n--- a/one\n+++ b/one\n@@ -1 +1,2 @@\n-a\n+\u00fc😀\r+diff --git a/fake b/fake\n+@@ not a hunk\n\\ No newline at end of file\n',
    `diff --git a/wide b/wide\nnew file mode 100644\n--- /dev/null\n+++ b/wide\n@@ -0,0 +1,2 @@\n+${'w'.repeat(200_000)}\n+end\n`,
    'diff --git a/bin b/bin\nindex 1..2 100644\nBinary files a/bin and b/bin differ\n',
    'diff --git "a/q\\tx" "b/r\\tx"\nsimilarity index 100%\nrename from "q\\tx"\nrename to "r\\tx"\n',
  ].join('');
  const whole = parseUnifiedDiff(diff);
  assert.deepEqual(
    whole.files.map((x) => [x.path, x.oldPath, x.status, x.additions, x.deletions, x.binary, x.patch.length]),
    [
      ['one', null, 'modified', 2, 1, false, diff.indexOf('diff --git a/wide')],
      ['wide', null, 'added', 2, 0, false, diff.indexOf('diff --git a/bin') - diff.indexOf('diff --git a/wide')],
      ['bin', null, 'modified', 0, 0, true, 0],
      ['r\tx', 'q\tx', 'renamed', 0, 0, false, diff.length - diff.indexOf('diff --git "a/q')],
    ],
  );
  const bytes = Buffer.from(diff);
  for (const size of [1, 7, 4096, 65_536]) {
    const reader = new DiffReader();
    for (let at = 0; at < bytes.length; at += size) reader.push(bytes.subarray(at, at + size));
    assert.deepEqual(reader.end(), whole, `${size} bytes at a time`);
  }
  assert.throws(() => parseUnifiedDiff(`diff --git a/x b/x\n${'old mode 100644\n'.repeat(20_000)}`), /GIT_DIFF_PARSE/, 'a header has a bound');
});

// ---------------------------------------------------------------------------
// Stored once
// ---------------------------------------------------------------------------
test('a pair is rendered once: neither git\'s settings, attributes, the worktree nor garbage collection change it afterwards', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), lines(40, 10, 'l')));
  try {
    fs.writeFileSync(path.join(f.dir, 'a.txt'), `new first\n${lines(40, 10, 'l')}`);
    fs.writeFileSync(path.join(f.dir, 'b.md'), 'b\n');
    await f.record();
    const first = await f.diff();
    assert.deepEqual(first.files.map((x) => x.path), ['a.txt', 'b.md']);

    // Attributes and settings that change what git prints.
    const settings: Array<() => Promise<unknown> | void> = [
      () => fs.writeFileSync(path.join(f.repo, '.gitattributes'), '*.txt binary\n*.md diff=x\n'),
      () => fs.writeFileSync(path.join(f.dir, '.gitattributes'), '*.txt -diff\n'),
      () => (fs.mkdirSync(path.join(f.repo, '.git', 'info'), { recursive: true }), fs.writeFileSync(path.join(f.repo, '.git', 'info', 'attributes'), '* -diff\n')),
      () => git(f.repo, 'config', 'diff.x.textconv', 'echo converted'),
      () => git(f.repo, 'config', 'diff.external', 'echo'),
      () => git(f.repo, 'config', 'diff.renames', 'false'),
    ];
    for (const set of settings) {
      await set();
      assert.deepEqual(await f.diff(), first);
    }
    const before = await f.comment();
    assert.equal(before.status, 201);

    // The worktree, the branch and then the commits themselves are gone.
    await git(f.repo, 'worktree', 'remove', '--force', f.dir);
    await git(f.repo, 'branch', '-D', f.wt.branch);
    await git(f.repo, 'reflog', 'expire', '--expire=now', '--all');
    await git(f.repo, 'gc', '-q', '--prune=now');
    assert.notEqual((await execBin('git', ['cat-file', '-e', first.headSha!], { cwd: f.repo })).code, 0, 'the commit is gone');
    assert.deepEqual(await f.diff(), first);
    const after = await f.comment({ body: 'still possible' });
    assert.equal(after.status, 201, await after.clone().text());
    assert.equal(((await after.json()) as { comment: ReviewComment }).comment.excerpt, 'new first');
    fs.renameSync(f.repo, `${f.repo}-moved`);
    try {
      assert.deepEqual(await f.diff(), first, 'nothing is read from the repository any more');
    } finally {
      fs.renameSync(`${f.repo}-moved`, f.repo);
    }
  } finally {
    await f.close();
  }
});

test('rendering does not depend on settings or attributes outside the commits either, as far as git allows', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'l1\n\nl3\n'));
  try {
    fs.writeFileSync(path.join(f.dir, 'a.txt'), 'l1\n\nl3\nl4\n');
    await f.record();
    for (const [k, v] of [
      ['diff.suppressBlankEmpty', 'true'], ['diff.context', '0'], ['diff.interHunkContext', '9'], ['diff.noprefix', 'true'], ['color.ui', 'always'], ['diff.algorithm', 'patience'],
      ['core.bigFileThreshold', '1'], ['diff.orderFile', '/nonexistent'], ['diff.renames', 'copies'], ['diff.external', 'false'], ['core.abbrev', '40'],
    ] as const) await git(f.repo, 'config', k, v);
    // The working trees disagree with the commit about what is text. Before git 2.41 they decide, until it is stored.
    const { code } = await execBin('git', ['--attr-source=HEAD', 'version']);
    if (code === 0) for (const dir of [f.repo, f.dir]) fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt binary\n');
    const [file] = (await f.diff()).files;
    assert.deepEqual([file!.path, file!.binary, file!.additions], ['a.txt', false, 1]);
    assert.match(file!.patch, /^diff --git a\/a\.txt b\/a\.txt\nindex \w+\.\.\w+ 100644\n--- a\/a\.txt\n\+\+\+ b\/a\.txt\n@@ -1,3 \+1,4 @@\n l1\n \n l3\n\+l4\n$/);
  } finally {
    await f.close();
  }
});

test('stored pairs: written once, deleted with their project, and kept while a task, comment or event refers to them', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n'));
  try {
    const { diffs } = f.store;
    const count = () => Number((f.store.db.prepare('SELECT COUNT(*) AS n FROM diff_pairs').get() as { n: number }).n);
    const fileCount = () => Number((f.store.db.prepare('SELECT COUNT(*) AS n FROM diff_files').get() as { n: number }).n);
    const edit = async (text: string) => {
      fs.writeFileSync(path.join(f.dir, 'a.txt'), text);
      return f.record();
    };

    // First one wins, whatever is offered later; content comes back byte for byte.
    const pair = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };
    const entry: DiffFile = { path: 'nül', oldPath: 'o', status: 'renamed', additions: 1, deletions: 2, binary: false, tooLarge: false, patch: 'x\u0000y\r\n😀\n' };
    const kept: CommitDiff = { files: [entry, { ...entry, path: 'b', oldPath: null, status: 'added', patch: '', tooLarge: true }], truncated: true };
    assert.deepEqual(diffs.save(f.project.id, pair, kept), kept);
    assert.deepEqual(diffs.save(f.project.id, pair, { files: [], truncated: false }), kept);
    assert.deepEqual(diffs.get(f.project.id, pair), kept);
    assert.equal(diffs.get(f.project.id, { ...pair, baseSha: 'c'.repeat(40) }), null);
    assert.equal(diffs.get('other', pair), null);
    // All or nothing.
    const broken = { ...kept, files: [entry, { ...entry, patch: null as unknown as string }] };
    assert.throws(() => diffs.save(f.project.id, { ...pair, headSha: 'd'.repeat(40) }, broken));
    assert.equal(diffs.get(f.project.id, { ...pair, headSha: 'd'.repeat(40) }), null);
    assert.deepEqual([count(), fileCount()], [1, 2]);

    // Nothing refers to that one.
    diffs.prune(f.project.id);
    assert.deepEqual([count(), fileCount()], [0, 0]);

    const one = await edit('one\n');
    await f.diff();
    assert.equal((await f.comment()).status, 201);
    const two = await edit('two\n');
    await f.diff();
    f.store.taskEvents.append(f.taskId, 1, { kind: 'commit', text: 'c', data: { sha: two, committed: true, files: 1 } });
    const three = await edit('three\n');
    await f.diff();
    const four = await edit('four\n');
    await f.diff();
    assert.equal(count(), 4);
    diffs.prune(f.project.id);
    const has = (headSha: string) => diffs.get(f.project.id, { baseSha: f.wt.baseSha, headSha }) !== null;
    assert.deepEqual([one, two, three, four].map(has), [true, true, false, true], 'comment, event, nothing, the task itself');

    // Deleting the task lets go of what only it referred to; deleting the project of everything.
    const other = f.store.createTask({ projectId: f.project.id, title: 'Other' });
    f.store.updateTask(other.id, { headSha: two, baseSha: f.wt.baseSha });
    assert.equal((await f.app.request(`/api/tasks/${f.taskId}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual([one, two, three, four].map(has), [false, true, false, false]);
    assert.equal((await f.app.request(`/api/projects/${f.project.id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual([count(), fileCount()], [0, 0]);
  } finally {
    await f.close();
  }
});

test('a project deleted while its diff is being rendered: nothing is stored and nothing breaks', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n'));
  try {
    fs.writeFileSync(path.join(f.dir, 'a.txt'), 'y\n');
    await f.record();
    const pending = f.get();
    f.store.deleteProject(f.project.id);
    assert.ok([200, 404].includes((await pending).status));
    assert.equal(Number((f.store.db.prepare('SELECT COUNT(*) AS n FROM diff_pairs').get() as { n: number }).n), 0);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// One diff everywhere in a run
// ---------------------------------------------------------------------------
test('a run: changed files, Diffmap, review and API all show the recorded pair, not the working tree or git\'s settings', async () => {
  const f = await fixture((dir) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
    fs.writeFileSync(path.join(dir, 'other.txt'), 'x\n');
  });
  try {
    // Something changes the worktree (and the branch) right after the commit, and while the checks run.
    const hook = path.join(f.repo, '.git', 'hooks', 'post-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho dirty >> other.txt\necho new > untracked.txt\n', { mode: 0o755 });
    await git(f.repo, 'config', 'diff.noprefix', 'true');
    f.store.updateProject(f.project.id, { settings: { checkCommands: ['git commit -q --no-verify --allow-empty -m sneaked-in', 'git add -A'] } });
    f.state.worker = (req) => fs.writeFileSync(path.join(req.cwd!, 'a.txt'), 'changed by the worker\n');
    const prompts = await f.run();

    const task = f.task();
    assert.equal(task.status, 'pr_open');
    assert.deepEqual(task.changedFiles, ['a.txt']);
    assert.equal(task.baseSha, f.wt.baseSha);
    assert.equal(task.headSha, await git(f.dir, 'rev-parse', 'HEAD~1'), 'the commit right after the worker, not what came later');
    const diff = await f.diff();
    assert.deepEqual([diff.baseSha, diff.headSha, diff.files.map((x) => x.path)], [task.baseSha, task.headSha, ['a.txt']]);
    for (const prompt of [prompts.diffmap, prompts.review]) {
      assert.ok(prompt.includes(diff.files[0]!.patch), prompt);
      assert.ok(!prompt.includes('other.txt') && !prompt.includes('dirty'), prompt);
    }
    assert.ok(prompts.diffmap.includes('Changed files: a.txt\n'));
    assert.deepEqual(f.store.diffs.get(f.project.id, { baseSha: task.baseSha!, headSha: task.headSha! }), { files: diff.files, truncated: false }, 'stored by the run');
    assert.deepEqual(f.events('commit').map((e) => e.data), [{ sha: task.headSha, committed: true, files: 1 }]);
  } finally {
    await f.close();
  }
});

test('a run: what is not stored of the diff is named in the prompts', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0])));
  try {
    f.state.worker = (req) => {
      fs.writeFileSync(path.join(req.cwd!, 'bin'), Buffer.from([0, 1]));
      fs.writeFileSync(path.join(req.cwd!, 'huge.txt'), lines(10_000, 200, 'h'));
      fs.writeFileSync(path.join(req.cwd!, 'z.txt'), 'z\n');
    };
    const prompts = await f.run();
    assert.deepEqual(f.task().changedFiles, ['bin', 'huge.txt', 'z.txt']);
    for (const prompt of [prompts.diffmap, prompts.review]) {
      assert.match(prompt, /^bin \(modified\): binary, not shown$/m);
      assert.match(prompt, /^huge\.txt \(added, \+10000 -0\): too large, not shown$/m);
      assert.match(prompt, /^\+z$/m);
    }
  } finally {
    await f.close();
  }
});

test('a run whose diff cannot be read fails in its commit phase; nothing is reviewed and the last pair stays', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n'));
  try {
    f.state.worker = (req) => fs.writeFileSync(path.join(req.cwd!, 'a.txt'), 'one\n');
    await f.run();
    const before = f.task();
    const diff = await f.diff();

    // The old version of the file is lost, so git cannot show the change; committing still works.
    const blob = await git(f.repo, 'rev-parse', `${f.wt.baseSha}:a.txt`);
    const object = path.join(f.repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    const reviewed = f.calls.length;
    f.state.worker = (req) => {
      fs.writeFileSync(path.join(req.cwd!, 'a.txt'), 'two\n');
      fs.renameSync(object, `${object}.away`);
    };
    f.store.updateTask(f.taskId, { status: 'ready' });
    await assert.rejects(f.build.runTask(f.taskId), /GIT_DIFF_FAILED/);
    fs.renameSync(`${object}.away`, object);
    assert.equal(f.task().status, 'blocked');
    assert.match(f.task().blockedReason!, /^Build failed during commit: .*GIT_DIFF_FAILED/);
    assert.equal(f.calls.length, reviewed + 1, 'only the worker ran');
    assert.deepEqual([f.task().baseSha, f.task().headSha, f.task().changedFiles], [before.baseSha, before.headSha, before.changedFiles]);
    assert.deepEqual(await f.diff(), diff);

    // The next run, whose worker has nothing left to do, records the commit that is there.
    f.state.worker = undefined;
    await f.run();
    assert.equal(f.task().status, 'pr_open');
    assert.notEqual(f.task().headSha, before.headSha);
    assert.ok((await f.diff()).files[0]!.patch.includes('+two'));
  } finally {
    await f.close();
  }
});

test('a run whose changes cannot be added or looked at fails in its commit phase', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n'));
  try {
    const gitDir = await git(f.dir, 'rev-parse', '--absolute-git-dir');
    f.state.worker = (req) => {
      fs.writeFileSync(path.join(req.cwd!, 'a.txt'), 'one\n');
      fs.writeFileSync(path.join(gitDir, 'index'), 'not an index');
    };
    f.store.updateTask(f.taskId, { status: 'ready' });
    await assert.rejects(f.build.runTask(f.taskId), /GIT_COMMIT_FAILED/);
    assert.match(f.task().blockedReason!, /^Build failed during commit: .*GIT_COMMIT_FAILED.*index/s);
    assert.equal(f.task().headSha, null);
  } finally {
    await f.close();
  }
});

test('a run whose worker changed nothing still has a pair, and says that nothing changed', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n'));
  try {
    // First run: nothing at all. The pair is the base with itself.
    const first = await f.run();
    assert.deepEqual([f.task().baseSha, f.task().headSha, f.task().changedFiles], [f.wt.baseSha, f.wt.baseSha, []]);
    const empty = await f.diff();
    assert.deepEqual([empty.files, empty.truncated, empty.commentable], [[], false, true]);
    // Nothing between the pair: the run stops there, with nothing reviewed.
    assert.equal(first.review, undefined);
    assert.deepEqual([f.task().status, f.task().blockedReason], ['blocked', 'Worker completed without making any file changes']);

    f.state.worker = (req) => fs.writeFileSync(path.join(req.cwd!, 'a.txt'), 'one\n');
    await f.run();
    const { headSha } = f.task();
    const diff = await f.diff();
    f.state.worker = undefined;
    const third = await f.run();
    assert.equal(f.task().headSha, headSha);
    assert.deepEqual(await f.diff(), diff);
    for (const prompt of [third.diffmap, third.review]) {
      assert.match(prompt, /The worker changed nothing in this run/);
      assert.ok(prompt.includes(diff.files[0]!.patch));
    }
    // A worker that commits by itself did change something.
    f.state.worker = async (req) => {
      fs.writeFileSync(path.join(req.cwd!, 'a.txt'), 'two\n');
      await git(req.cwd!, 'commit', '-q', '-am', 'by the worker');
    };
    const fourth = await f.run();
    assert.ok(!/changed nothing/.test(fourth.review));
    const commits = f.events('commit');
    assert.deepEqual(commits.map((e) => [e.data, e.text]), [
      [{ sha: f.wt.baseSha, committed: false, files: 0 }, `No changes · still ${f.wt.baseSha.slice(0, 7)}`],
      [{ sha: headSha, committed: true, files: 1 }, `Commit ${headSha!.slice(0, 7)} · 1 file(s)`],
      [{ sha: headSha, committed: false, files: 1 }, `No changes · still ${headSha!.slice(0, 7)}`],
      [{ sha: f.task().headSha, committed: true, files: 1 }, `Commit ${f.task().headSha!.slice(0, 7)} · 1 file(s)`],
    ]);
  } finally {
    await f.close();
  }
});

test('concurrent first reads render once, and a pair nobody refers to is not stored', async () => {
  const f = await fixture((dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n'));
  try {
    fs.writeFileSync(path.join(f.dir, 'a.txt'), 'two\n');
    const pair = { baseSha: f.wt.baseSha, headSha: await f.record() };
    const [a, b] = [readPair(f.store, f.project, pair), readPair(f.store, f.project, pair)];
    assert.equal(a, b, 'one git process');
    assert.deepEqual((await a).files.map((x) => x.path), ['a.txt']);
    assert.equal(f.store.diffs.get(f.project.id, pair), null, 'rendered, not stored yet');

    // Its task was deleted while git was running: nothing refers to the pair any more.
    f.store.updateTask(f.taskId, { headSha: null });
    assert.equal((await commitDiff(f.store, f.project, pair)).files.length, 1);
    assert.equal(f.store.diffs.get(f.project.id, pair), null);
    f.store.updateTask(f.taskId, { headSha: pair.headSha, baseSha: pair.baseSha });
    await commitDiff(f.store, f.project, pair);
    assert.ok(f.store.diffs.get(f.project.id, pair));
  } finally {
    await f.close();
  }
});
