import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskWorktree, describeTaskWorktree, execBin, forceRemoveTaskWorktree, initRepo, removeTaskWorktree } from '#git';

// Cleaning up a worktree never deletes work: only git removes it, only unforced, and only where nothing would be lost.

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

async function fixture() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-wt-rm-')));
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await git(repo, 'config', k, v);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'init');
  const wt = await createTaskWorktree(repo, 'tsk_1', 'main');
  const dir = wt.worktreePath;
  const commit = async (text: string) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), text);
    await git(dir, 'commit', '-q', '-am', `work: ${text.trim()}`);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const merged = await commit('two\n');
  const put = (name: string, text = 'x\n') => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  return { repo, dir, branch: wt.branch, merged, commit, put, remove: (head = merged) => removeTaskWorktree(repo, dir, head), close: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const each = (name: string, fn: (f: Fixture) => Promise<void>) =>
  test(name, async () => {
    const f = await fixture();
    try {
      await fn(f);
    } finally {
      f.close();
    }
  });

each('a worktree with nothing to lose is removed, with the files the repo ignores; its branch stays', async (f) => {
  f.put('build/out.js');
  assert.deepEqual(await f.remove(), { removed: true });
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(await git(f.repo, 'rev-parse', f.branch), f.merged);
  assert.equal((await git(f.repo, 'worktree', 'list')).split('\n').length, 1);
});

each('one that is behind the merged head is removed too', async (f) => {
  await git(f.dir, 'checkout', '-q', '--detach', 'HEAD~1');
  assert.deepEqual(await f.remove(), { removed: true });
});

for (const [name, change, files] of [
  ['an untracked file', (f: Fixture) => f.put('notes.md'), 1],
  ['an untracked file in an untracked directory', (f: Fixture) => f.put('new/deep/notes.md'), 1],
  ['a changed file', (f: Fixture) => f.put('a.txt', 'changed\n'), 1],
  ['a deleted file', (f: Fixture) => fs.rmSync(path.join(f.dir, 'a.txt')), 1],
  ['a staged file', async (f: Fixture) => {
    f.put('staged.ts');
    await git(f.dir, 'add', 'staged.ts');
  }, 1],
  ['a changed and an untracked file', (f: Fixture) => {
    f.put('a.txt', 'changed\n');
    f.put('notes.md');
  }, 2],
  ['a repository of its own', async (f: Fixture) => {
    await initRepo(path.join(f.dir, 'inner'), 'main');
    f.put('inner/x');
  }, 1],
  ['an untracked file that the user’s git settings hide', async (f: Fixture) => {
    await git(f.repo, 'config', 'status.showUntrackedFiles', 'no');
    f.put('hidden.md');
  }, 1],
  ['a change git was told not to look at', async (f: Fixture) => {
    await git(f.dir, 'update-index', '--assume-unchanged', 'a.txt');
    f.put('a.txt', 'unseen\n');
  }, 1],
  ['a change in a file that is skipped', async (f: Fixture) => {
    await git(f.dir, 'update-index', '--skip-worktree', 'a.txt');
    f.put('a.txt', 'unseen\n');
  }, 1],
] as const) {
  each(`a worktree with ${name} stays, untouched`, async (f) => {
    await change(f);
    const before = fs.readdirSync(f.dir).sort();
    const result = await f.remove();
    assert.deepEqual(result, { removed: false, files, commits: 0, why: `${files} uncommitted file${files === 1 ? '' : 's'}` });
    assert.deepEqual(fs.readdirSync(f.dir).sort(), before);
    await git(f.dir, 'status');
  });
}

each('a worktree with commits that are not merged stays', async (f) => {
  await f.commit('three\n');
  await f.commit('four\n');
  assert.deepEqual(await f.remove(), { removed: false, files: 0, commits: 2, why: '2 commits that are not merged' });
  f.put('notes.md');
  assert.deepEqual(await f.remove(), { removed: false, files: 1, commits: 2, why: '1 uncommitted file, 2 commits that are not merged' });
  // Off its branch too: such commits are on no branch at all.
  await git(f.dir, 'checkout', '-q', '--detach');
  fs.rmSync(path.join(f.dir, 'notes.md'));
  assert.equal((await f.remove()).removed, false);
});

each('a worktree without a merged head stays', async (f) => {
  assert.deepEqual(await removeTaskWorktree(f.repo, f.dir, null), { removed: false, files: 0, commits: 0, why: 'no merged commit to compare it with' });
});

each('what git refuses, and what cannot be checked, stays and says why', async (f) => {
  await git(f.repo, 'worktree', 'lock', '--reason', 'in use', f.dir);
  const locked = await f.remove();
  assert.equal(locked.removed, false);
  assert.match((locked as { why: string }).why, /lock/);
  await git(f.repo, 'worktree', 'unlock', f.dir);

  const link = fs.readFileSync(path.join(f.dir, '.git'), 'utf8');
  fs.writeFileSync(path.join(f.dir, '.git'), 'gitdir: /nonexistent\n');
  const broken = await f.remove();
  assert.equal(broken.removed, false);
  assert.ok(fs.existsSync(path.join(f.dir, 'a.txt')));
  fs.writeFileSync(path.join(f.dir, '.git'), link);

  const unknown = await f.remove('f'.repeat(40));
  assert.equal(unknown.removed, false);
  assert.match((unknown as { why: string }).why, /could not be checked/);
  assert.deepEqual(await f.remove(), { removed: true });
});

each('a plain folder, or a link, where the worktree was is not touched', async (f) => {
  await git(f.repo, 'worktree', 'remove', f.dir);
  f.put('a.txt', 'someone else’s\n');
  const plain = await f.remove();
  assert.equal(plain.removed, false);
  assert.match((plain as { why: string }).why, /not this task/);
  fs.rmSync(f.dir, { recursive: true });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'al-wt-else-'));
  fs.writeFileSync(path.join(elsewhere, 'precious.txt'), 'keep');
  fs.symlinkSync(elsewhere, f.dir);
  assert.equal((await f.remove()).removed, false);
  assert.ok(fs.lstatSync(f.dir).isSymbolicLink() && fs.existsSync(path.join(elsewhere, 'precious.txt')));
  fs.rmSync(elsewhere, { recursive: true });
});

each('a worktree that is gone counts as removed, and its branch is free again', async (f) => {
  fs.rmSync(f.dir, { recursive: true });
  assert.deepEqual(await f.remove(), { removed: true });
  await git(f.repo, 'worktree', 'add', '-q', f.dir, f.branch);
});

each('removing one leaves the registration of other worktrees alone, also of one that is not there now', async (f) => {
  const other = path.join(f.repo, '..', `${path.basename(f.repo)}-other`);
  await git(f.repo, 'worktree', 'add', '-q', '--detach', other);
  fs.renameSync(other, `${other}-unplugged`);
  assert.deepEqual(await f.remove(), { removed: true });
  assert.match(await git(f.repo, 'worktree', 'list'), /-other/);
  fs.renameSync(`${other}-unplugged`, other);
  await git(other, 'status');
  fs.rmSync(other, { recursive: true });
});

each('what would be lost is listed, and has a fingerprint that changes with it', async (f) => {
  const clean = await describeTaskWorktree(f.repo, f.dir, f.merged);
  assert.deepEqual([clean.files, clean.fileCount, clean.commits, clean.commitCount, clean.missing, clean.problem], [[], 0, [], 0, false, null]);
  f.put('a.txt', 'changed\n');
  f.put('new/notes.md');
  const dirty = await describeTaskWorktree(f.repo, f.dir, f.merged);
  assert.deepEqual(dirty.files, [{ path: 'a.txt', state: 'changed' }, { path: 'new/notes.md', state: 'untracked' }]);
  assert.notEqual(dirty.fingerprint, clean.fingerprint);
  assert.equal((await describeTaskWorktree(f.repo, f.dir, f.merged)).fingerprint, dirty.fingerprint);
  await git(f.dir, 'add', '-A');
  await git(f.dir, 'commit', '-q', '-m', 'More: work');
  const ahead = await describeTaskWorktree(f.repo, f.dir, f.merged);
  assert.deepEqual([ahead.fileCount, ahead.commitCount, ahead.commits.map((c) => c.subject)], [0, 1, ['More: work']]);
  assert.notEqual(ahead.fingerprint, dirty.fingerprint);
  for (let i = 0; i < 520; i++) f.put(`many/${String(i).padStart(3, '0')}`);
  const many = await describeTaskWorktree(f.repo, f.dir, f.merged);
  assert.deepEqual([many.files.length, many.fileCount], [500, 520]);
  fs.rmSync(f.dir, { recursive: true });
  assert.equal((await describeTaskWorktree(f.repo, f.dir, f.merged)).missing, true);
});

each('forced, git removes it with everything in it, and nothing else does', async (f) => {
  f.put('a.txt', 'changed\n');
  f.put('notes.md');
  await forceRemoveTaskWorktree(f.repo, f.dir);
  assert.equal(fs.existsSync(f.dir), false);
  // Not a worktree: never deleted by hand.
  f.put('a.txt', 'someone else’s\n');
  await assert.rejects(forceRemoveTaskWorktree(f.repo, f.dir), /WORKTREE_/);
  assert.ok(fs.existsSync(path.join(f.dir, 'a.txt')));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'al-wt-out-'));
  await assert.rejects(forceRemoveTaskWorktree(f.repo, outside), /WORKTREE_SAFETY/);
  await assert.rejects(removeTaskWorktree(f.repo, outside, f.merged), /WORKTREE_SAFETY/);
  fs.rmSync(outside, { recursive: true });
});
