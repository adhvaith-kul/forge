import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execBin, initRepo, renderCommitDiff } from '#git';
import type { TaskDiff } from '../apps/web/src/api.ts';
import { diffId, readDiff, type ShownFile } from '../apps/web/src/components/diff/readDiff.ts';
import { fileNote } from '../apps/web/src/pr/diff.ts';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}\n`).join('');

/** The diff the server makes of two commits, as the diff route answers it. */
async function diffOf(before: (dir: string) => void, after: (dir: string) => void): Promise<TaskDiff> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-read-'));
  try {
    await initRepo(dir, 'main');
    const commit = async () => {
      await git(dir, 'add', '-A');
      await git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x');
      return git(dir, 'rev-parse', 'HEAD');
    };
    before(dir);
    const baseSha = await commit();
    after(dir);
    const headSha = await commit();
    const diff = await renderCommitDiff(dir, { baseSha, headSha });
    return { ...diff, totalAdditions: 0, totalDeletions: 0, baseRef: baseSha, headRef: headSha, baseSha, headSha, commentable: true };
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
  const diff = await diffOf(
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
  );
  const files = new Map(readDiff(diff).map((f) => [f.file.path, f]));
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
  const diff: TaskDiff = { files: [file], truncated: false, totalAdditions: 1, totalDeletions: 1, baseRef: 'main', headRef: 'wt', baseSha: null, headSha: null, commentable: false };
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
