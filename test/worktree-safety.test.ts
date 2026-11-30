import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskWorktree, execBin, initRepo, pushBranch } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry } from '#runtime';
import type { Task } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

async function repoWithTask() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-wt-')));
  await initRepo(repo, 'main');
  await git(repo, 'config', 'user.name', 'T');
  await git(repo, 'config', 'user.email', 't@example.com');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-m', 'init');
  const inner = new DefaultRuntimeRegistry();
  const runtime: RuntimeRegistry = { detectProviders: (k) => inner.detectProviders(k), familyOf: (p) => inner.familyOf(p), tierOf: (p) => inner.tierOf(p), runTurn: (r) => inner.runTurn(r) };
  const instance = createApp({ dbPath: ':memory:', runtime });
  const project = instance.store.createProject({ name: 'P', repoPath: repo });
  const { id } = instance.store.createTask({ projectId: project.id, title: 'T' });
  const wt = await createTaskWorktree(repo, id, 'main');
  fs.writeFileSync(path.join(wt.worktreePath, 'a.txt'), 'two\n');
  await git(wt.worktreePath, 'commit', '-am', 'first attempt');
  const work = await git(wt.worktreePath, 'rev-parse', 'HEAD');
  instance.store.updateTask(id, { status: 'blocked', branch: wt.branch, worktreePath: wt.worktreePath });
  return {
    repo, wt, work, id, instance,
    task: () => instance.store.getTask(id) as Task,
    run: async () => {
      instance.store.updateTask(id, { status: 'blocked' });
      await instance.build.runTask(id).catch(() => undefined);
      return instance.store.getTask(id) as Task;
    },
    close: async () => {
      await instance.dispose();
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

test('a rerun never replaces a worktree or branch that may hold the only copy of the work', async () => {
  const f = await repoWithTask();
  try {
    // Off its branch: the run stops and says what to do; the branch keeps its commit.
    await git(f.wt.worktreePath, 'checkout', '--detach', 'HEAD~1');
    let task = await f.run();
    assert.equal(task.status, 'blocked');
    assert.match(task.blockedReason!, /not on al\//);
    assert.equal(await git(f.repo, 'rev-parse', f.wt.branch), f.work);
    await git(f.wt.worktreePath, 'checkout', f.wt.branch);

    // The default branch shares no history (a failing merge-base): the same.
    await git(f.repo, 'checkout', '--orphan', 'other');
    await git(f.repo, 'commit', '-m', 'unrelated');
    await git(f.repo, 'branch', '-M', 'main');
    task = await f.run();
    assert.match(task.blockedReason!, /no commit in common|WORKTREE_NO_BASE/);
    assert.equal(await git(f.repo, 'rev-parse', f.wt.branch), f.work);
  } finally {
    await f.close();
  }
});

test('a worktree directory that was deleted comes back from its branch', async () => {
  const f = await repoWithTask();
  try {
    fs.rmSync(f.wt.worktreePath, { recursive: true });
    const task = await f.run();
    assert.notEqual(task.status, 'blocked', task.blockedReason ?? '');
    assert.equal(fs.readFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'utf8'), 'two\n');
    assert.equal(await git(f.repo, 'merge-base', '--is-ancestor', f.work, f.wt.branch), '');
  } finally {
    await f.close();
  }
});

test('creating a worktree refuses to drop commits or uncommitted changes left over from an earlier one', async () => {
  const f = await repoWithTask();
  try {
    await assert.rejects(createTaskWorktree(f.repo, f.id, 'main'), /WORKTREE_HAS_WORK/);
    assert.equal(await git(f.repo, 'rev-parse', f.wt.branch), f.work);
    await git(f.wt.worktreePath, 'reset', '--hard', 'main');
    fs.writeFileSync(path.join(f.wt.worktreePath, 'new.txt'), 'unsaved\n');
    await assert.rejects(createTaskWorktree(f.repo, f.id, 'main'), /uncommitted changes/);
    assert.ok(fs.existsSync(path.join(f.wt.worktreePath, 'new.txt')));
    fs.rmSync(path.join(f.wt.worktreePath, 'new.txt'));
    const again = await createTaskWorktree(f.repo, f.id, 'main');
    assert.equal(again.branch, f.wt.branch, 'nothing to lose: replaced');
  } finally {
    await f.close();
  }
});

test('a push carries exactly the reviewed commit', async () => {
  const f = await repoWithTask();
  const remote = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-remote-')));
  try {
    await git(remote, 'init', '--bare');
    await git(f.repo, 'remote', 'add', 'origin', remote);
    fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'made by a check command\n');
    await git(f.wt.worktreePath, 'commit', '-am', 'not reviewed');
    assert.deepEqual(await pushBranch(f.wt.worktreePath, f.wt.branch, f.work), { ok: true });
    assert.equal(await git(remote, 'rev-parse', `refs/heads/${f.wt.branch}`), f.work);
  } finally {
    await f.close();
    fs.rmSync(remote, { recursive: true, force: true });
  }
});
