import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execBin, initRepo, patchLines, renderCommitDiff } from '#git';
import { createApp } from '../apps/server/src/app.ts';
import type { TaskDiff } from '../apps/web/src/api.ts';
import { diffId, readDiff, readPatch, type ShownFile } from '../apps/web/src/components/diff/readDiff.ts';
import { fileNote } from '../apps/web/src/pr/diff.ts';
import { commentLines, hunksIn, parseFilePatch } from '../apps/web/src/pr/patch.ts';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}\n`).join('');

async function commitAll(dir: string): Promise<string> {
  await git(dir, 'add', '-A');
  await git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x');
  return git(dir, 'rev-parse', 'HEAD');
}

type Step = (dir: string) => void | Promise<unknown>;

/** A repo with two commits. */
async function withPair(before: Step, after: Step, use: (dir: string, pair: { baseSha: string; headSha: string }) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-read-')));
  try {
    await initRepo(dir, 'main');
    await before(dir);
    const baseSha = await commitAll(dir);
    await after(dir);
    await use(dir, { baseSha, headSha: await commitAll(dir) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Every line number and text the viewer shows on a side. */
function shownLines({ lines: meta }: ShownFile, side: 'additions' | 'deletions'): Map<number, string> {
  const out = new Map<number, string>();
  for (const h of meta.hunks) {
    const [start, count, index] = side === 'additions' ? [h.additionStart, h.additionCount, h.additionLineIndex] : [h.deletionStart, h.deletionCount, h.deletionLineIndex];
    const from = side === 'additions' ? meta.additionLines : meta.deletionLines;
    for (let i = 0; i < count; i++) out.set(start + i, from[index + i]!.replace(/\n$/, ''));
  }
  return out;
}

test('the viewer shows every file with the lines the patch has, at the same numbers, whatever happened to it', async () => {
  let files = new Map<string, ShownFile>();
  await withPair(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'edited.ts'), lines(40));
      fs.writeFileSync(path.join(dir, 'gone.ts'), lines(3));
      fs.writeFileSync(path.join(dir, 'old name.ts'), lines(30));
      fs.writeFileSync(path.join(dir, 'moved.ts'), `moved\n${lines(30)}`);
      fs.writeFileSync(path.join(dir, 'typed'), 'one\ntwo\n');
      fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0, 1, 2]));
      fs.writeFileSync(path.join(dir, 'script'), 'x\n');
    },
    (dir) => {
      fs.writeFileSync(path.join(dir, 'edited.ts'), lines(40).replace('l3\n', 'three\n').replace('l35\n', '').replace(/l40\n$/, 'l40'));
      fs.rmSync(path.join(dir, 'gone.ts'));
      fs.renameSync(path.join(dir, 'old name.ts'), path.join(dir, 'new\tname.ts'));
      fs.appendFileSync(path.join(dir, 'new\tname.ts'), 'more\n');
      fs.mkdirSync(path.join(dir, 'lib'));
      fs.renameSync(path.join(dir, 'moved.ts'), path.join(dir, 'lib/moved.ts'));
      fs.rmSync(path.join(dir, 'typed'));
      fs.symlinkSync('edited.ts', path.join(dir, 'typed'));
      fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0, 3]));
      fs.chmodSync(path.join(dir, 'script'), 0o755);
      fs.writeFileSync(path.join(dir, 'added.ts'), 'a\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n');
      fs.writeFileSync(path.join(dir, 'huge.txt'), 'x'.repeat(1_100_000));
    },
    async (dir, pair) => {
      const diff = await renderCommitDiff(dir, pair);
      const answer: TaskDiff = { ...diff, ...pair, totalAdditions: 0, totalDeletions: 0, baseRef: 'main', headRef: 'work', commentable: true, patchesOmitted: false };
      files = new Map(readDiff(answer).map((f) => [f.file.path, f]));
    },
  );
  assert.deepEqual([...files.keys()].sort(), ['added.ts', 'bin', 'edited.ts', 'gone.ts', 'huge.txt', 'lib/moved.ts', 'new\tname.ts', 'script', 'typed']);
  const read = (p: string) => files.get(p)!;

  for (const f of files.values()) {
    assert.equal(f.lines.name, f.file.path);
    for (const side of ['additions', 'deletions'] as const) {
      const rows = f.patch.hunks.flatMap((h) => h.rows);
      const expected = rows.flatMap((r) => (side === 'additions' ? (r.new === null ? [] : [[r.new, r.text] as const]) : r.old === null ? [] : [[r.old, r.text] as const]));
      assert.deepEqual([...shownLines(f, side)], expected, `${f.file.path} ${side}`);
    }
  }
  assert.deepEqual(
    ['added.ts', 'gone.ts', 'edited.ts', 'new\tname.ts', 'typed'].map((p) => [read(p).lines.type, read(p).lines.hunks.length]),
    [['new', 1], ['deleted', 1], ['change', 2], ['rename-changed', 1], ['change', 2]],
  );
  assert.deepEqual([...shownLines(read('typed'), 'deletions').values(), ...shownLines(read('typed'), 'additions').values()], ['one', 'two', 'edited.ts']);

  // No lines: the note is all there is.
  assert.deepEqual(
    ['bin', 'huge.txt', 'lib/moved.ts', 'script'].map((p) => [fileNote(read(p).file), read(p).lines.hunks.length]),
    [['Binary file', 0], ['Too large to show', 0], ['No lines changed', 0], ['No lines changed', 0]],
  );
  assert.equal(read('lib/moved.ts').file.oldPath, 'moved.ts');
  assert.equal(read('huge.txt').patch.hunks.length, 0);
});

test('a changed file type is two sections of one patch: the viewer shows exactly the lines the server takes comments on', async () => {
  const link = (dir: string, name: string, to: string) => {
    fs.rmSync(path.join(dir, name), { force: true });
    fs.symlinkSync(to, path.join(dir, name));
  };
  await withPair(
    (dir) => {
      // Lines that read like the headers of the section that follows them.
      fs.writeFileSync(path.join(dir, 'to-link'), '-- a/x\n++ b/x\n@@ -1 +1 @@\ndiff --git a/x b/x\nlast, without a newline');
      link(dir, 'to-file', 'old/target');
      fs.writeFileSync(path.join(dir, 'empty-to-link'), '');
      link(dir, 'to-empty', 'old/target');
      fs.writeFileSync(path.join(dir, 'to-module'), 'one\ntwo\n');
      fs.writeFileSync(path.join(dir, 'zz-after.ts'), 'a\n');
    },
    async (dir) => {
      link(dir, 'to-link', 'new/target');
      fs.rmSync(path.join(dir, 'to-file'));
      fs.writeFileSync(path.join(dir, 'to-file'), '-- a/x\n++ b/x\n@@ -1 +1 @@\ndiff --git a/x b/x\nlast\n');
      link(dir, 'empty-to-link', 'new/target');
      fs.rmSync(path.join(dir, 'to-empty'));
      fs.writeFileSync(path.join(dir, 'to-empty'), '');
      fs.rmSync(path.join(dir, 'to-module'));
      fs.mkdirSync(path.join(dir, 'to-module'));
      await initRepo(path.join(dir, 'to-module'), 'main');
      fs.writeFileSync(path.join(dir, 'to-module/in'), 'x\n');
      await commitAll(path.join(dir, 'to-module'));
      fs.writeFileSync(path.join(dir, 'zz-after.ts'), 'b\n');
    },
    async (dir, pair) => {
      const { store, app, dispose } = createApp({ dbPath: ':memory:' });
      try {
        const project = store.createProject({ name: 'P', repoPath: dir });
        const task = store.createTask({ projectId: project.id, title: 'T' });
        store.updateTask(task.id, { status: 'pr_open', branch: 'main', ...pair });
        const res = await app.request(`/api/tasks/${task.id}/diff`);
        assert.equal(res.status, 200, await res.clone().text());
        const diff = (await res.json()) as TaskDiff;
        const files = readDiff(diff);
        const changed = files.filter((f) => f.file.status === 'type_changed');
        assert.deepEqual(changed.map((f) => f.file.path), ['empty-to-link', 'to-empty', 'to-file', 'to-link', 'to-module']);
        assert.deepEqual(files.map((f) => f.file.path), [...changed.map((f) => f.file.path), 'zz-after.ts']);

        const comment = (file: string, side: string, line: number) =>
          app.request(`/api/tasks/${task.id}/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...pair, file, side, lineStart: line, lineEnd: line, body: 'why' }),
          });
        for (const f of files) {
          const server = patchLines(f.file.patch);
          for (const side of ['additions', 'deletions'] as const) {
            const shown = shownLines(f, side);
            assert.deepEqual([...shown], [...server[side]], `${f.file.path} ${side}`);
            for (const line of shown.keys()) {
              // The editor opens on that line, and the server takes it.
              assert.deepEqual(commentLines(f.file.path, f.patch, { line, side }, { line, side }), { file: f.file.path, side, lineStart: line, lineEnd: line });
              assert.equal((await comment(f.file.path, side, line)).status, 201, `${f.file.path} ${side} ${line}`);
            }
            const past = shown.size + 1;
            assert.equal(commentLines(f.file.path, f.patch, { line: past, side }, { line: past, side }), null);
            assert.equal((await comment(f.file.path, side, past)).status, 400, `${f.file.path} ${side} ${past}`);
          }
        }

        const read = (name: string) => files.find((f) => f.file.path === name)!;
        const texts = (name: string) => (['deletions', 'additions'] as const).map((side) => [...shownLines(read(name), side).values()]);
        const tricky = ['-- a/x', '++ b/x', '@@ -1 +1 @@', 'diff --git a/x b/x'];
        assert.deepEqual(texts('to-link'), [[...tricky, 'last, without a newline'], ['new/target']]);
        assert.deepEqual(texts('to-file'), [['old/target'], [...tricky, 'last']]);
        assert.deepEqual(texts('empty-to-link'), [[], ['new/target']]);
        assert.deepEqual(texts('to-empty'), [['old/target'], []]);
        assert.deepEqual(texts('to-module').map((side) => side.length), [2, 1]);
        for (const f of changed) assert.equal(f.lines.type, 'change', f.file.path);

        // A range does not go from one section into the other.
        assert.deepEqual(commentLines('to-link', read('to-link').patch, { line: 2, side: 'deletions' }, { line: 1, side: 'additions' }), {
          file: 'to-link', side: 'deletions', lineStart: 2, lineEnd: 5,
        });
        // The Diffmap's part of it.
        const { file } = read('to-link');
        const part = readPatch(file, hunksIn(parseFilePatch(file.patch), 1, 1)!, 'part');
        assert.deepEqual([part.hunks.length, part.additionLines, part.deletionLines], [1, ['new/target'], []]);
      } finally {
        await dispose();
      }
    },
  );
});

test('a file is read once, and only when its lines are asked for', () => {
  let reads = 0;
  const file = {
    path: 'a.ts',
    oldPath: null,
    status: 'modified' as const,
    additions: 1,
    deletions: 1,
    binary: false,
    tooLarge: false,
    get patch() {
      reads += 1;
      return 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n';
    },
  };
  const diff: TaskDiff = { files: [file], truncated: false, totalAdditions: 1, totalDeletions: 1, baseRef: 'main', headRef: 'wt', baseSha: null, headSha: null, commentable: false, patchesOmitted: false };
  const [shown] = readDiff(diff);
  assert.equal(shown!.folded.hunks.length, 0);
  assert.equal(reads, 0);
  assert.equal(shown!.lines, shown!.lines);
  assert.equal(shown!.patch, shown!.patch);
  assert.equal(reads, 2);
  // Two readings of a working tree are two diffs.
  assert.equal(diffId(diff), diffId(diff));
  assert.notEqual(diffId(diff), diffId({ ...diff }));
});
