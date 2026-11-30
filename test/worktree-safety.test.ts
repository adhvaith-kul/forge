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
  let worker: ((cwd: string) => Promise<void>) | null = null;
  const runtime: RuntimeRegistry = { detectProviders: (k) => inner.detectProviders(k), familyOf: (p) => inner.familyOf(p), tierOf: (p) => inner.tierOf(p), runTurn: async (r) => {
    if (r.permissionPolicy === 'workspace_write' && r.cwd) await worker?.(r.cwd);
    return inner.runTurn(r);
  } };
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
    onWorker: (fn: (cwd: string) => Promise<void>) => (worker = fn),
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
    // Off its branch, also at the same commit: the run stops and says what to do; the branch keeps its commit.
    let task = f.task();
    for (const at of ['HEAD~1', f.wt.branch]) {
      await git(f.wt.worktreePath, 'checkout', '--detach', at);
      task = await f.run();
      assert.equal(task.status, 'blocked');
      assert.match(task.blockedReason!, /not on al\//, at);
      assert.equal(await git(f.repo, 'rev-parse', f.wt.branch), f.work);
      await git(f.wt.worktreePath, 'checkout', f.wt.branch);
    }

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

test('creating a worktree continues what an earlier attempt left and never removes anything', async () => {
  const f = await repoWithTask();
  try {
    fs.appendFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'uncommitted\n');
    fs.writeFileSync(path.join(f.repo, '.git', 'info', 'exclude'), 'scratch.txt\n');
    fs.writeFileSync(path.join(f.wt.worktreePath, 'scratch.txt'), 'ignored\n');
    const again = await createTaskWorktree(f.repo, f.id, 'main');
    assert.deepEqual([again.worktreePath, again.branch, again.baseSha, again.headSha], [f.wt.worktreePath, f.wt.branch, f.wt.baseSha, f.work]);
    assert.ok(fs.existsSync(path.join(again.worktreePath, 'scratch.txt')));
    assert.match(fs.readFileSync(path.join(again.worktreePath, 'a.txt'), 'utf8'), /uncommitted/);

    // A commit that only a detached HEAD has.
    await git(f.wt.worktreePath, 'checkout', '--detach');
    await git(f.wt.worktreePath, 'commit', '-am', 'only here');
    const only = await git(f.wt.worktreePath, 'rev-parse', 'HEAD');
    await assert.rejects(createTaskWorktree(f.repo, f.id, 'main'), /WORKTREE_OFF_BRANCH/);
    assert.equal(await git(f.wt.worktreePath, 'rev-parse', 'HEAD'), only);

    // A folder that is not a worktree, at the expected place.
    const other = f.instance.store.createTask({ projectId: f.task().projectId, title: 'Other' }).id;
    const place = path.join(path.dirname(f.wt.worktreePath), other);
    fs.mkdirSync(place, { recursive: true });
    fs.writeFileSync(path.join(place, 'note.txt'), 'mine\n');
    await assert.rejects(createTaskWorktree(f.repo, other, 'main'), /WORKTREE_IN_THE_WAY/);
    assert.equal(fs.readFileSync(path.join(place, 'note.txt'), 'utf8'), 'mine\n');
  } finally {
    await f.close();
  }
});

test('a worker that leaves its branch is stopped before anything is recorded', async () => {
  const f = await repoWithTask();
  try {
    f.onWorker(async (cwd) => {
      await git(cwd, 'checkout', '--detach');
      fs.writeFileSync(path.join(cwd, 'b.txt'), 'made off the branch\n');
    });
    const task = await f.run();
    assert.equal(task.status, 'blocked');
    assert.match(task.blockedReason!, /not on al\//);
    assert.equal(await git(f.repo, 'rev-parse', f.wt.branch), f.work);
    assert.ok(fs.existsSync(path.join(f.wt.worktreePath, 'b.txt')), 'what it made stays there');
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
    // A branch that is named like the commit must not be taken for it.
    await git(f.repo, 'branch', f.work, f.wt.branch);
    assert.deepEqual(await pushBranch(f.wt.worktreePath, f.wt.branch, f.work), { ok: true });
    assert.equal(await git(remote, 'rev-parse', `refs/heads/${f.wt.branch}`), f.work);
  } finally {
    await f.close();
    fs.rmSync(remote, { recursive: true, force: true });
  }
});
