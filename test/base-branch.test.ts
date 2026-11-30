import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GitHubClient, createTaskWorktree, execBin, initRepo } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry } from '#runtime';
import { createApp } from '../apps/server/src/app.ts';

// The project's base branch is the only one: what is checked out, or what the remote calls its default, is not asked.

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

class FakeGitHub extends GitHubClient {
  bases: string[] = [];
  override async isAuthenticated() {
    return { available: true };
  }
  override async createPullRequest(input: { base: string }) {
    this.bases.push(input.base);
    return { ok: true, number: 7, url: 'https://github.com/o/r/pull/7' };
  }
}

/** A repo whose `develop` is checked out and is ahead of `main`. */
async function fixture(defaultBranch: string, { github = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-base-')));
  const repo = path.join(dir, 'repo');
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await git(repo, 'config', k, v);
  const commit = async (text: string) => {
    fs.writeFileSync(path.join(repo, 'a.txt'), text);
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', text.trim());
    return git(repo, 'rev-parse', 'HEAD');
  };
  const main = await commit('one\n');
  await git(repo, 'checkout', '-q', '-b', 'develop');
  const develop = await commit('two\n');
  await git(repo, 'tag', 'trunk');
  if (github) {
    await git(dir, 'init', '-q', '--bare', 'remote.git');
    // GitHub by its name; what is pushed goes next door.
    await git(repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
    await git(repo, 'remote', 'set-url', '--push', 'origin', path.join(dir, 'remote.git'));
  }
  const inner = new DefaultRuntimeRegistry();
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: (p) => inner.tierOf(p),
    runTurn: async (req) => {
      if (req.permissionPolicy === 'workspace_write' && req.cwd) fs.writeFileSync(path.join(req.cwd, 'work.txt'), `${Math.random()}\n`);
      return inner.runTurn(req);
    },
  };
  const gh = new FakeGitHub();
  const instance = createApp({ dbPath: ':memory:', runtime, github: gh });
  const project = instance.store.createProject({ name: 'P', repoPath: repo, githubRepo: github ? 'o/r' : null, settings: { defaultBranch } });
  const { id } = instance.store.createTask({ projectId: project.id, title: 'T' });
  return {
    repo, main, develop, id, gh,
    task: () => instance.store.getTask(id)!,
    update: instance.store.updateTask.bind(instance.store, id),
    run: () => instance.build.runTask(id).catch(() => instance.store.getTask(id)!),
    branches: () => git(repo, 'branch', '--list', 'al/*'),
    close: async () => {
      await instance.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a run starts from the project’s base branch and is measured against it, whatever is checked out', async () => {
  const f = await fixture('main', { github: true });
  try {
    const first = await f.run();
    assert.equal(first.baseSha, f.main, first.blockedReason ?? '');
    assert.equal(await git(f.repo, 'merge-base', first.headSha!, 'develop'), f.main);
    // Continued: still measured against it.
    f.update({ status: 'blocked' });
    const again = await f.run();
    assert.equal(again.baseSha, f.main, again.blockedReason ?? '');
    assert.deepEqual(f.gh.bases, ['main'], 'and the PR goes into it');
  } finally {
    await f.close();
  }
});

test('a base branch that is not in the repo stops a run by name, before anything is made', async () => {
  const f = await fixture('trunk'); // only a tag is called that
  try {
    const task = await f.run();
    assert.equal(task.status, 'blocked');
    assert.match(task.blockedReason!, /BASE_BRANCH_MISSING.*"trunk"/);
    assert.deepEqual([task.branch, task.worktreePath, await f.branches()], [null, null, '']);
    assert.ok(!fs.existsSync(path.join(f.repo, '.assembly-line-worktrees', f.id)));
  } finally {
    await f.close();
  }
});

test('a worktree of an earlier run is not continued without the base branch either', async () => {
  const f = await fixture('main');
  try {
    const first = await f.run();
    await git(f.repo, 'branch', '-m', 'main', 'renamed');
    f.update({ status: 'blocked' });
    const again = await f.run();
    assert.match(again.blockedReason!, /BASE_BRANCH_MISSING.*"main"/);
    assert.equal(await git(f.repo, 'rev-parse', first.branch!), first.headSha);
    await assert.rejects(createTaskWorktree(f.repo, 'tsk_other', 'main'), /BASE_BRANCH_MISSING/);
  } finally {
    await f.close();
  }
});
