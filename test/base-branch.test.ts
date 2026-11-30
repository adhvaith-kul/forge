import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GitHubClient, createTaskWorktree, execBin, initRepo, inspectRepo } from '#git';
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
    projectId: project.id,
    project: () => instance.store.getProject(project.id)!,
    request: async (url: string, method: string, body: object) => {
      const res = await instance.app.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as { code?: string; project: { settings: { defaultBranch: string } } } };
    },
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

test('a project is given a base branch that the repo has, and none is taken for it when the repo does not say which', async () => {
  const f = await fixture('main');
  try {
    const create = async (settings?: object) => {
      const res = await f.request('/api/projects', 'POST', { name: 'Q', repoPath: f.repo, ...(settings ? { settings } : {}) });
      return [res.status, res.json.code ?? res.json.project.settings.defaultBranch];
    };
    assert.deepEqual(await create(), [400, 'BASE_BRANCH_REQUIRED']);
    assert.deepEqual(await create({ defaultBranch: 'trunk' }), [409, 'BASE_BRANCH_MISSING']);
    assert.deepEqual(await create({ defaultBranch: 'develop' }), [201, 'develop']);
    assert.equal((await inspectRepo(f.repo)).defaultBranch, null);
    // What the remote says, but only as a branch that is here.
    await git(f.repo, 'update-ref', 'refs/remotes/origin/gone', f.main);
    await git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone');
    assert.equal((await inspectRepo(f.repo)).defaultBranch, null);
    await git(f.repo, 'update-ref', 'refs/remotes/origin/main', f.main);
    await git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    const seen = await inspectRepo(f.repo);
    assert.deepEqual([seen.defaultBranch, seen.currentBranch, seen.branches], ['main', 'develop', ['develop', 'main']]);
    assert.deepEqual(await create(), [201, 'main']);
    await git(f.repo, 'symbolic-ref', '-d', 'refs/remotes/origin/HEAD');
    await git(f.repo, 'checkout', '-q', '--detach', 'main');
    await git(f.repo, 'branch', '-q', '-D', 'develop');
    const one = await inspectRepo(f.repo);
    assert.deepEqual([one.defaultBranch, one.currentBranch], ['main', null]);
    const empty = path.join(path.dirname(f.repo), 'empty');
    await initRepo(empty, 'first');
    assert.deepEqual([(await inspectRepo(empty)).defaultBranch, (await inspectRepo(empty)).branches], ['first', []]);
  } finally {
    await f.close();
  }
});

test('a project’s base branch can be changed only to a branch of its repo', async () => {
  const f = await fixture('main');
  try {
    const patch = (settings: object) => f.request(`/api/projects/${f.projectId}`, 'PATCH', { settings });
    const base = () => f.project().settings.defaultBranch;
    assert.deepEqual([(await patch({ defaultBranch: 'trunk' })).json.code, base()], ['BASE_BRANCH_MISSING', 'main']);
    assert.deepEqual([(await patch({ defaultBranch: '' })).json.code, base()], ['BASE_BRANCH_REQUIRED', 'main']);
    assert.deepEqual([(await patch({ defaultBranch: 'develop' })).status, base()], [200, 'develop']);
    // Other settings can be saved whatever became of the branch.
    await git(f.repo, 'checkout', '-q', 'main');
    await git(f.repo, 'branch', '-q', '-D', 'develop');
    assert.deepEqual([(await patch({ defaultBranch: 'develop', verifyUrl: 'http://localhost:1' })).status, base()], [200, 'develop']);
  } finally {
    await f.close();
  }
});

test('what was reviewed against one branch is not merged into another that lacks what it was reviewed against', async () => {
  const f = await fixture('develop');
  try {
    f.update({ status: 'ready' });
    const task = await f.run();
    assert.equal(task.baseSha, f.develop, task.blockedReason ?? '');
    f.update({ status: 'pr_open', blockedReason: null });
    await git(f.repo, 'checkout', '-q', 'main');
    await f.request(`/api/projects/${f.projectId}`, 'PATCH', { settings: { defaultBranch: 'main' } });
    const merge = () => f.request(`/api/tasks/${f.id}/merge`, 'POST', { headSha: task.headSha });
    const refused = await merge();
    assert.deepEqual([refused.status, refused.json.code], [409, 'BASE_CHANGED']);
    assert.deepEqual([await git(f.repo, 'rev-parse', 'main'), f.task().status, f.task().mergeIntent], [f.main, 'pr_open', null]);
    // Once it has that commit, only the reviewed change goes in.
    await git(f.repo, 'merge', '-q', '--ff-only', 'develop');
    assert.equal((await merge()).status, 200);
    assert.equal(f.task().status, 'merged');
  } finally {
    await f.close();
  }
});
