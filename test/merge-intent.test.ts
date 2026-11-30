import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MergeLimits } from '#build';
import { createTaskWorktree, execBin, initRepo } from '#git';
import type { Task, TaskEvent } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

// Merged means git merged it, and every step of a merge survives the process ending right after it.

const ROOT = path.resolve(import.meta.dirname, '..');

async function until(what: string, met: () => boolean): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (met()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`${what} did not happen`);
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

/** A `gh` whose GitHub is a file next to it: the PR, whether it answers, and what a merge does. */
const GH = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const file = path.join(__dirname, 'github.json');
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
s.calls.push(args.join(' '));
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const fail = (why) => { save(); process.stderr.write(why + '\\n'); process.exit(1); };
if (!s.reachable) fail('error connecting to api.github.com');
if (args[0] === 'auth') { save(); process.exit(0); }
if (args[0] === 'api') {
  if (s.pending === 'broken') fail('GraphQL: Something went wrong');
  save();
  const pullRequest = { isInMergeQueue: s.pending === 'queued', autoMergeRequest: s.pending === 'auto' ? { enabledAt: '2026-11-30T00:00:00Z' } : null };
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }));
  process.exit(0);
}
if (args[1] === 'view') { save(); process.stdout.write(JSON.stringify({ state: s.state, headRefOid: s.head, baseRefName: s.base, mergedAt: s.state === 'MERGED' ? '2026-11-30T00:00:00Z' : null })); process.exit(0); }
if (args[1] === 'merge') {
  if (s.onMerge === 'refuse') fail('Pull request is not mergeable');
  if (s.onMerge.startsWith('queue')) {
    s.pending = 'queued';
    if (s.onMerge === 'queue_then_fail') fail('unexpected EOF');
    save();
    if (s.onMerge === 'queue') process.exit(0);
    setInterval(() => {}, 1000);
    return;
  }
  s.state = 'MERGED';
  if (s.onMerge === 'merge_then_unreachable') s.reachable = false;
  if (s.onMerge !== 'ok') fail('failed to run git: fatal: main is already checked out');
  save();
}
`;

interface GitHubState {
  reachable: boolean;
  state: string;
  head: string;
  base: string;
  /** What GitHub is going to do with the open PR by itself. */
  pending: 'none' | 'queued' | 'auto' | 'broken';
  onMerge: 'ok' | 'refuse' | 'queue' | 'queue_then_fail' | 'queue_then_hang' | 'merge_then_fail' | 'merge_then_unreachable';
  calls: string[];
}

async function fixture(mode: 'local' | 'github') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-intent-')));
  const repo = path.join(dir, 'repo');
  const remote = path.join(dir, 'remote.git');
  const bin = path.join(dir, 'bin');
  const dbPath = path.join(dir, 'al.sqlite');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), GH, { mode: 0o755 });
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await git(repo, 'config', k, v);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'init');
  if (mode === 'github') {
    await git(dir, 'init', '-q', '--bare', remote);
    await git(repo, 'remote', 'add', 'origin', remote);
  }
  const path0 = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${path0}`;

  let instance = createApp({ dbPath });
  const project = instance.store.createProject({ name: 'P', repoPath: repo });
  const { id: taskId } = instance.store.createTask({ projectId: project.id, title: 'Add a line' });
  const wt = await createTaskWorktree(repo, taskId, 'main');
  fs.writeFileSync(path.join(wt.worktreePath, 'a.txt'), 'one\ntwo\n');
  await git(wt.worktreePath, 'commit', '-q', '-am', 'work');
  const headSha = await git(wt.worktreePath, 'rev-parse', 'HEAD');
  if (mode === 'github') await git(repo, 'push', '-q', 'origin', wt.branch);
  instance.store.updateTask(taskId, {
    status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, headSha, baseSha: wt.baseSha, prNumber: mode === 'github' ? 7 : null,
    diffmap: { summary: 'Adds a line.', goals: [], nonGoals: [], mermaidDiagram: 'graph TD', generatedAt: '2026-11-30T00:00:00.000Z', nodes: [{ id: 'n', title: 'A line', kind: 'module', summary: 'More.', files: [{ path: 'a.txt', reason: 'here' }] }] },
  });
  const item = (kind: 'signoff' | 'blocker', title: string) =>
    instance.store.createInboxItem({
      projectId: project.id, kind, title, body: '', entityType: 'task', entityId: taskId, requestedBy: 'agent:reviewer:x',
      options: ['merge', 'request_changes'].map((o) => ({ id: o, label: o, consequence: '' })),
    });
  const signoff = item('signoff', 'Ready');
  const other = item('blocker', 'Something else');
  const ghFile = path.join(bin, 'github.json');
  const gh = (patch: Partial<GitHubState> = {}): GitHubState => {
    const next: GitHubState = { ...JSON.parse(fs.readFileSync(ghFile, 'utf8')), ...patch };
    fs.writeFileSync(ghFile, JSON.stringify(next));
    return next;
  };
  fs.writeFileSync(ghFile, JSON.stringify({ reachable: true, state: 'OPEN', head: headSha, base: 'main', pending: 'none', onMerge: 'ok', calls: [] } satisfies GitHubState));

  const f = {
    dir, repo, wt, taskId, headSha, signoff, other, gh, dbPath, projectId: project.id,
    get store() {
      return instance.store;
    },
    get build() {
      return instance.build;
    },
    task: (): Task => instance.store.getTask(taskId)!,
    events: <K extends TaskEvent['kind']>(kind: K) => instance.store.taskEvents.page(taskId).events.filter((e): e is Extract<TaskEvent, { kind: K }> => e.kind === kind),
    send: async (url: string, body?: unknown, method = 'POST') => {
      const res = await instance.app.request(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const json = (await res.json()) as { code?: string; error?: string; task?: Task };
      return { status: res.status, ...json };
    },
    merge: () => f.send(`/api/tasks/${taskId}/merge`, { headSha }),
    main: async () => (await git(repo, 'log', '--format=%s', 'main')).split('\n'),
    map: () => instance.store.getBlueprintDocBySlug(project.id, 'map', 'map')?.content ?? '',
    remoteBranches: async () => (mode === 'github' ? await git(repo, 'ls-remote', '--heads', 'origin') : ''),
    /** The server, stopped and started again on the same data. */
    restart: async () => {
      await instance.dispose();
      instance.db.close();
      instance = createApp({ dbPath });
      await instance.mergesRecovered;
    },
    /** Stops the server and has another process merge (through the sign-off) until `point`, where it is killed. */
    killAt: async (point: string, when?: (kill: () => void) => Promise<void>) => {
      await instance.dispose();
      instance.db.close();
      const script = `
        import { BuildOrchestrator } from '#build';
        import { ContextEngine } from '#context';
        import { DefaultRuntimeRegistry } from '#runtime';
        import { Store, openDatabase } from '#store';
        const [dbPath, inboxId, headSha, point] = process.argv.slice(1);
        const store = new Store(openDatabase(dbPath));
        const build = new BuildOrchestrator({ store, runtime: new DefaultRuntimeRegistry(), context: new ContextEngine(store),
          onMergePoint: (p) => { if (p === point) process.kill(process.pid, 'SIGKILL'); } });
        await build.resolveInbox(inboxId, { chosenOption: 'merge', note: 'looks good', headSha });
        console.log('END');
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dbPath, signoff.id, headSha, point], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      await when?.(() => child.kill('SIGKILL'));
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (out += d.toString()));
      const signal = await new Promise<NodeJS.Signals | null>((resolve) => child.on('exit', (_code, s) => resolve(s)));
      assert.equal(signal, 'SIGKILL', `${point} was not reached: ${out}`);
    },
    /** The same server with other time limits. */
    limit: async (mergeLimits: Partial<MergeLimits>) => {
      await instance.dispose();
      instance.db.close();
      instance = createApp({ dbPath, mergeLimits });
      await instance.mergesRecovered;
    },
    startAgain: async ({ settled = true } = {}) => {
      instance = createApp({ dbPath, mergeLimits: { pollMs: 50 } });
      await instance.mergesRecovered;
      // The process that was told nothing, or is done, may take a moment to be gone.
      if (settled) await until('the merge to be settled', () => !/still running/.test(f.task().mergeIntent?.problem ?? ''));
    },
    /** Everything a merge does was done, once. */
    assertMerged: async (label: string) => {
      const task = f.task();
      assert.deepEqual([task.status, task.mergeIntent, task.mergeSteps, task.worktreePath, task.headSha], ['merged', null, [], null, headSha], label);
      assert.equal(f.events('merged').length, 1, label);
      assert.equal(fs.existsSync(wt.worktreePath), false, label);
      const resolved = instance.store.getInboxItem(signoff.id)!;
      assert.equal(instance.store.getInboxItem(other.id)!.status, 'dismissed', label);
      assert.equal(f.map().split('### Add a line').length, 2, `${label}: the map has it once`);
      assert.equal(instance.build.isTaskBusy(taskId), false, label);
      if (mode === 'local') assert.equal((await f.main()).filter((m) => m.startsWith('Merge ')).length, 1, label);
      else {
        assert.equal(await f.remoteBranches(), '', label);
        assert.equal(gh().calls.filter((c) => c.startsWith('pr merge')).length, 1, label);
      }
      assert.equal(await git(repo, 'rev-parse', wt.branch), headSha, `${label}: the local branch stays`);
      return resolved;
    },
    assertUntouched: async (label: string) => {
      const task = f.task();
      assert.deepEqual([task.status, task.mergeIntent, task.mergeSteps, task.worktreePath], ['pr_open', null, [], wt.worktreePath], label);
      assert.equal(instance.store.getInboxItem(signoff.id)!.status, 'open', label);
      assert.equal(f.events('merged').length, 0, label);
      assert.equal(instance.build.isTaskBusy(taskId), false, label);
    },
    close: async () => {
      process.env.PATH = path0;
      await instance.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return f;
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const on = (mode: 'local' | 'github', name: string, fn: (f: Fixture) => Promise<void>) =>
  test(`${mode}: ${name}`, async () => {
    const f = await fixture(mode);
    try {
      await fn(f);
    } finally {
      await f.close();
    }
  });

for (const mode of ['local', 'github'] as const) {
  on(mode, 'a merge records everything, and nothing is left to do', async (f) => {
    const res = await f.merge();
    assert.equal(res.status, 200, res.error);
    await f.assertMerged('merge');
    assert.equal(f.events('merged')[0]!.data.mode, mode);
    assert.equal(f.store.getInboxItem(f.signoff.id)!.status, 'dismissed');
    await f.restart();
    await f.assertMerged('restart');
  });

  // Before git was asked to merge, nothing happened; from then on the merge is finished, whichever step was the last.
  for (const point of ['checked', 'intended'] as const) {
    on(mode, `killed after "${point}": nothing was merged, and it can be merged again`, async (f) => {
      await f.killAt(point);
      await f.startAgain();
      await f.assertUntouched(point);
      assert.equal(f.events('merge_dropped').length, point === 'intended' ? 1 : 0);
      if (point === 'intended') assert.match(f.events('merge_dropped')[0]!.text, /did not happen/);
      const res = await f.send(`/api/inbox/${f.signoff.id}/resolve`, { chosenOption: 'merge', headSha: f.headSha });
      assert.equal(res.status, 200, res.error);
      await f.assertMerged('again');
    });
  }
  for (const point of [
    'merged', 'recorded', 'inbox:begin', 'inbox:done', 'worktree:begin', 'worktree:acted', 'worktree:done',
    ...(mode === 'github' ? ['branch:begin', 'branch:acted', 'branch:done'] : []), 'map:begin', 'map:done',
  ]) {
    on(mode, `killed at "${point}": the next start finishes the merge, with nothing done twice`, async (f) => {
      await f.killAt(point);
      await f.startAgain();
      const item = await f.assertMerged(point);
      // The item that asked for it is resolved as it was asked, not closed as someone else's.
      assert.deepEqual([item.status, item.chosenOption, item.resolutionNote, item.resolvedBy], ['resolved', 'merge', 'looks good', 'human:local'], point);
      await f.restart();
      await f.assertMerged(`${point}, started twice`);
    });
  }

  on(mode, 'a task whose merge is not settled is busy, for everything that would touch it', async (f) => {
    f.store.setMergeIntent(f.taskId, { mode, headSha: f.headSha, baseBranch: 'main', baseHead: null, override: false, resolution: null, startedAt: new Date().toISOString(), runner: null, accepted: false, problem: null });
    assert.equal(f.build.isTaskBusy(f.taskId), true);
    assert.deepEqual((await f.send(`/api/tasks/${f.taskId}/request-changes`, { note: 'n' })).code, 'TASK_BUSY');
    assert.equal((await f.send(`/api/inbox/${f.signoff.id}/resolve`, { chosenOption: 'request_changes', note: 'n' })).code, 'TASK_MERGE_IN_PROGRESS');
    assert.equal((await f.send(`/api/tasks/${f.taskId}`, undefined, 'DELETE')).code, 'TASK_BUSY');
    assert.equal((await f.send(`/api/projects/${f.projectId}`, undefined, 'DELETE')).code, 'TASK_BUSY');
    f.store.updateTask(f.taskId, { status: 'blocked' });
    assert.equal((await f.send(`/api/tasks/${f.taskId}/run`)).code, 'TASK_MERGE_IN_PROGRESS');
    f.store.updateTask(f.taskId, { status: 'pr_open' });
    // Asked again, its outcome is found out first; then it is merged.
    const res = await f.merge();
    assert.equal(res.status, 200, res.error);
    assert.equal(f.events('merge_dropped').length, 1);
    await f.assertMerged('after it was settled');
  });

  on(mode, 'a repo that is missing, or not a git repo, merges nothing', async (f) => {
    fs.renameSync(f.repo, `${f.repo}-away`);
    for (const there of [false, true]) {
      if (there) fs.mkdirSync(f.repo);
      const res = await f.merge();
      assert.deepEqual([res.status, res.code], [409, 'REPO_UNAVAILABLE']);
      const viaInbox = await f.send(`/api/inbox/${f.signoff.id}/resolve`, { chosenOption: 'merge', headSha: f.headSha });
      assert.deepEqual([viaInbox.status, viaInbox.code], [409, 'REPO_UNAVAILABLE']);
      await f.assertUntouched(`there: ${there}`);
    }
    fs.rmdirSync(f.repo);
    fs.renameSync(`${f.repo}-away`, f.repo);
    assert.equal((await f.merge()).status, 200);
  });
}

// ---------------------------------------------------------------------------
// Local
// ---------------------------------------------------------------------------

on('local', 'a head without a branch is merged by git too, and a branch without a head is not merged', async (f) => {
  f.store.updateTask(f.taskId, { headSha: null });
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge`, { headSha: null })).code, 'TASK_HEAD_UNKNOWN');
  f.store.updateTask(f.taskId, { headSha: f.headSha, branch: null });
  assert.equal((await f.merge()).status, 200);
  assert.equal(await git(f.repo, 'merge-base', '--is-ancestor', f.headSha, 'main'), '');
});

on('local', 'a conflict leaves main as it was, and nothing pending', async (f) => {
  fs.writeFileSync(path.join(f.repo, 'a.txt'), 'other\n');
  await git(f.repo, 'commit', '-q', '-am', 'conflicting');
  const res = await f.merge();
  assert.equal(res.code, 'LOCAL_MERGE_FAILED', res.error);
  await f.assertUntouched('conflict');
  assert.equal(await git(f.repo, 'status', '--porcelain'), '');
  assert.equal(f.events('merge_dropped').length, 1);
});

on('local', 'what stands against a merge is said before one is begun', async (f) => {
  fs.writeFileSync(path.join(f.repo, 'a.txt'), 'dirty\n');
  assert.match((await f.merge()).error!, /uncommitted changes/);
  await git(f.repo, 'checkout', '-q', '--', 'a.txt');
  await git(f.repo, 'checkout', '-q', '--detach');
  assert.equal((await f.merge()).code, 'LOCAL_MERGE_FAILED');
  await git(f.repo, 'checkout', '-q', 'main');
  assert.equal(f.events('merge_dropped').length, 0);
  await f.assertUntouched('refused');
});

on('local', 'a merge someone has in progress in the main checkout is never aborted', async (f) => {
  await git(f.repo, 'checkout', '-q', '-b', 'theirs');
  fs.writeFileSync(path.join(f.repo, 'b.txt'), 'b\n');
  await git(f.repo, 'add', '-A');
  await git(f.repo, 'commit', '-q', '-m', 'theirs');
  await git(f.repo, 'checkout', '-q', 'main');
  await git(f.repo, 'merge', '-q', '--no-ff', '--no-commit', 'theirs');
  assert.equal((await f.merge()).code, 'LOCAL_MERGE_FAILED');
  await git(f.repo, 'rev-parse', 'MERGE_HEAD');
  await f.assertUntouched('in progress');
});

on('local', 'an intent whose repo cannot be read stays, and is settled when it can', async (f) => {
  await f.killAt('merged');
  fs.renameSync(f.repo, `${f.repo}-away`);
  await f.startAgain();
  assert.match(f.task().mergeIntent!.problem!, /could not be read/);
  for (const url of ['merge', 'merge/check']) {
    const res = await f.send(`/api/tasks/${f.taskId}/${url}`, url === 'merge' ? { headSha: f.headSha } : undefined);
    assert.deepEqual([res.status, res.code], [409, 'MERGE_UNKNOWN'], url);
  }
  assert.equal(f.task().status, 'pr_open');
  fs.renameSync(`${f.repo}-away`, f.repo);
  const res = await f.send(`/api/tasks/${f.taskId}/merge/check`);
  assert.deepEqual([res.status, res.task?.status], [200, 'merged'], res.error);
  await f.assertMerged('checked');
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).status, 200, 'nothing to check');
});

for (const point of ['intended', 'merged', 'recorded'] as const) {
  on('local', `an error at "${point}" leaves nothing that looks as if it were still going on`, async (f) => {
    const { deps } = f.build.merger as unknown as { deps: { onPoint?: (p: string) => void } };
    deps.onPoint = (p) => {
      if (p === point) throw new Error('disk on fire');
    };
    assert.equal((await f.merge()).status, 500);
    deps.onPoint = undefined;
    const { mergeIntent, status } = f.task();
    assert.equal(status, point === 'recorded' ? 'merged' : 'pr_open');
    if (point !== 'recorded') assert.match(mergeIntent!.problem!, /disk on fire/);
    const checked = await f.send(`/api/tasks/${f.taskId}/merge/check`);
    assert.equal(checked.status, 200, checked.error);
    if (point === 'intended') return f.assertUntouched(point);
    if (point === 'recorded') await f.restart();
    await f.assertMerged(point);
  });
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

on('github', 'unreachable after the merge was begun: not known, until GitHub answers', async (f) => {
  f.gh({ onMerge: 'merge_then_unreachable' });
  const res = await f.merge();
  assert.deepEqual([res.status, res.code], [409, 'MERGE_UNKNOWN'], res.error);
  assert.match(f.task().mergeIntent!.problem!, /could not be read/);
  assert.equal(f.build.isTaskBusy(f.taskId), true);
  await f.restart();
  assert.notEqual(f.task().mergeIntent, null);
  assert.equal((await f.merge()).code, 'MERGE_UNKNOWN');
  f.gh({ reachable: true });
  const checked = await f.send(`/api/tasks/${f.taskId}/merge/check`);
  assert.equal(checked.task?.status, 'merged', checked.error);
  await f.assertMerged('checked');
});

on('github', 'a failing command that merged all the same is a merge', async (f) => {
  f.gh({ onMerge: 'merge_then_fail' });
  const res = await f.merge();
  assert.equal(res.status, 200, res.error);
  await f.assertMerged('failed command');
});

on('github', 'a refused merge is none', async (f) => {
  f.gh({ onMerge: 'refuse' });
  const res = await f.merge();
  assert.equal(res.code, 'PR_MERGE_FAILED');
  await f.assertUntouched('refused');
  assert.match(f.events('merge_dropped')[0]!.text, /not mergeable/);
});

on('github', 'in the merge queue: it stays a begun merge until GitHub has made it', async (f) => {
  f.gh({ onMerge: 'queue' });
  const res = await f.merge();
  assert.deepEqual([res.status, res.code], [409, 'MERGE_UNKNOWN'], res.error);
  assert.deepEqual([f.task().status, f.task().mergeIntent!.accepted, f.task().mergeIntent!.problem], ['pr_open', true, "In GitHub's merge queue"]);
  for (const [pending, problem] of [['queued', "In GitHub's merge queue"], ['auto', 'Auto-merge is on'], ['broken', 'GitHub did not tell whether it will still merge PR #7']] as const) {
    f.gh({ pending });
    assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).code, 'MERGE_UNKNOWN', pending);
    assert.equal(f.task().mergeIntent!.problem, problem);
    assert.equal((await f.merge()).code, 'MERGE_UNKNOWN', 'and is not merged a second time');
    assert.equal(f.build.isTaskBusy(f.taskId), true);
  }
  await f.restart();
  assert.equal(f.task().mergeIntent!.accepted, true, 'GitHub is asked at start, and has not merged it');
  f.gh({ state: 'MERGED', pending: 'none' });
  await f.restart();
  await f.assertMerged('merged by the queue');
});

on('github', 'taken out of the queue: dropped, with the event, and it can be merged again', async (f) => {
  f.gh({ onMerge: 'queue' });
  await f.merge();
  f.gh({ pending: 'none', onMerge: 'ok' });
  const checked = await f.send(`/api/tasks/${f.taskId}/merge/check`);
  assert.deepEqual([checked.status, checked.task?.status], [200, 'pr_open'], checked.error);
  await f.assertUntouched('dequeued');
  assert.match(f.events('merge_dropped')[0]!.text, /still open, and GitHub will not merge it any more/);
  f.gh({ calls: [] });
  assert.equal((await f.merge()).status, 200);
  await f.assertMerged('merged then');
});

on('github', 'closed while it was queued, or merged at another head, is dropped', async (f) => {
  f.gh({ onMerge: 'queue' });
  await f.merge();
  f.gh({ state: 'CLOSED', pending: 'queued' });
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).status, 200);
  assert.match(f.events('merge_dropped')[0]!.text, /closed without merging/);
  f.gh({ state: 'OPEN', pending: 'none' });
  await f.merge();
  f.gh({ state: 'MERGED', head: 'e'.repeat(40) });
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).status, 200);
  assert.match(f.events('merge_dropped')[1]!.text, /not at the reviewed commit/);
  await f.assertUntouched('neither');
});

on('github', 'the server was killed right after GitHub put it in its queue', async (f) => {
  f.gh({ onMerge: 'queue' });
  const gh = (): GitHubState => f.gh();
  await f.killAt('-', async (kill) => {
    await until('the merge command', () => gh().calls.some((c) => c.startsWith('pr merge')));
    kill();
  });
  await f.startAgain();
  assert.match(f.task().mergeIntent?.problem ?? 'dropped', /merge queue/);
  f.gh({ state: 'MERGED', pending: 'none' });
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).task?.status, 'merged');
  await f.assertMerged('in the end');
});

for (const onMerge of ['queue_then_fail', 'queue_then_hang'] as const) {
  on('github', `queued by a command that did not say so (${onMerge}): still a begun merge`, async (f) => {
    await f.limit({ githubMs: 1_500, graceMs: 300 });
    f.gh({ onMerge });
    const res = await f.merge();
    assert.deepEqual([res.status, res.code], [409, 'MERGE_UNKNOWN'], res.error);
    assert.match(f.task().mergeIntent!.problem!, /merge queue/);
    f.gh({ state: 'MERGED', pending: 'none' });
    assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).task?.status, 'merged');
  });
}

on('github', 'an intent of an older build keeps its rule: an open PR was not merged', async (f) => {
  f.store.db.prepare('UPDATE tasks SET merge_intent_json = ? WHERE id = ?').run(
    JSON.stringify({ mode: 'github', headSha: f.headSha, baseBranch: 'main', baseHead: null, override: false, resolution: null, startedAt: new Date().toISOString(), problem: null }),
    f.taskId,
  );
  f.gh({ pending: 'queued' });
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).status, 200);
  await f.assertUntouched('older build');
  assert.ok(!f.gh().calls.some((c) => c.startsWith('api graphql')));
});

// ---------------------------------------------------------------------------
// The process a merge runs in
// ---------------------------------------------------------------------------

/** A merge that stops in a hook until the test lets it go on. */
async function pausedMerge(f: Fixture, hook = 'while [ ! -f "$1/release" ]; do sleep 0.05; done') {
  const at = path.join(f.dir, 'hook');
  fs.mkdirSync(at);
  fs.writeFileSync(path.join(f.repo, '.git/hooks/pre-merge-commit'), `#!/bin/sh\nset -- ${at}\necho $$ > "$1/started"\n${hook}\n`, { mode: 0o755 });
  const started = path.join(at, 'started');
  return {
    release: () => fs.writeFileSync(path.join(at, 'release'), ''),
    reached: () => until('the hook to start', () => fs.existsSync(started) && fs.readFileSync(started, 'utf8').trim() !== ''),
    hookPid: () => Number(fs.readFileSync(started, 'utf8')),
    /** Has another process merge, and kills it while the hook waits. */
    killServer: () =>
      f.killAt('-', async (kill) => {
        await until('the hook to start', () => fs.existsSync(started));
        kill();
      }),
  };
}

const pidIn = (problem: string | null | undefined) => Number(/\(process (\d+)\)/.exec(problem ?? '')?.[1]);

on('local', 'a merge goes on when the server is killed, and the task is busy until it is over', async (f) => {
  const hook = await pausedMerge(f);
  await hook.killServer();
  await f.startAgain({ settled: false });
  const { problem, runner } = f.task().mergeIntent!;
  assert.match(problem!, /^The merge is still running \(process \d+\)$/);
  assert.equal(pidIn(problem), runner!.pid);
  assert.ok(alive(runner!.pid) && alive(hook.hookPid()));
  for (const url of ['merge', 'merge/check']) {
    const res = await f.send(`/api/tasks/${f.taskId}/${url}`, url === 'merge' ? { headSha: f.headSha } : undefined);
    assert.deepEqual([res.status, res.code], [409, 'MERGE_UNKNOWN'], url);
  }
  assert.equal(f.build.isTaskBusy(f.taskId), true);
  assert.deepEqual([f.task().status, (await f.main()).length], ['pr_open', 1]);
  hook.release();
  // Nobody asks: it is settled by itself.
  await until('the task to be merged', () => f.task().status === 'merged' && f.task().mergeSteps.length === 0);
  const item = await f.assertMerged('released');
  assert.deepEqual([item.status, item.chosenOption], ['resolved', 'merge']);
  assert.equal(alive(runner!.pid), false);
});

on('local', 'a merge that fails after the server was killed is dropped, and what it began is taken back', async (f) => {
  const hook = await pausedMerge(f, 'while [ ! -f "$1/release" ]; do sleep 0.05; done; exit 1');
  await hook.killServer();
  await f.startAgain({ settled: false });
  hook.release();
  await until('the merge to be dropped', () => f.task().mergeIntent === null);
  await f.assertUntouched('failed');
  assert.equal(f.events('merge_dropped').length, 1);
  assert.equal(await git(f.repo, 'status', '--porcelain'), '');
});

on('local', 'a group whose leader is gone is still running', async (f) => {
  const hook = await pausedMerge(f);
  await hook.killServer();
  await f.startAgain({ settled: false });
  process.kill(f.task().mergeIntent!.runner!.pid, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(alive(hook.hookPid()));
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge/check`)).code, 'MERGE_UNKNOWN');
  assert.match(f.task().mergeIntent!.problem!, /still running/);
  hook.release();
  await until('the task to be merged', () => f.task().status === 'merged' && f.task().mergeSteps.length === 0);
  await f.assertMerged('leaderless');
});

on('local', 'ending the process ends all of it, and nothing was merged', async (f) => {
  const hook = await pausedMerge(f);
  await hook.killServer();
  await f.startAgain({ settled: false });
  process.kill(pidIn(f.task().mergeIntent!.problem), 'SIGTERM');
  await until('the merge to be dropped', () => f.task().mergeIntent === null);
  await f.assertUntouched('ended by its owner');
  assert.equal(alive(hook.hookPid()), false);
  assert.equal((await f.main()).length, 1);
});

on('local', 'a closed server looks at nothing any more', async (f) => {
  const hook = await pausedMerge(f);
  await hook.killServer();
  await f.startAgain({ settled: false });
  f.build.merger.close();
  hook.release();
  await until('the merge to be over', () => !alive(f.task().mergeIntent!.runner!.pid));
  await new Promise((r) => setTimeout(r, 300));
  assert.notEqual(f.task().mergeIntent, null);
  await f.restart();
  await f.assertMerged('at the next start');
});

for (const [name, hook] of [
  ['one that ends when it is asked to', 'sleep 60'],
  ['one that does not', "trap '' TERM; while true; do sleep 0.05; done"],
] as const) {
  on('local', `a command past its time is ended with everything it started: ${name}`, async (f) => {
    const paused = await pausedMerge(f, hook);
    await f.limit({ localMs: 600, graceMs: 400 });
    const res = await f.merge();
    assert.equal(res.code, 'LOCAL_MERGE_FAILED', res.error);
    assert.equal(alive(paused.hookPid()), false);
    await f.assertUntouched('past its time');
    assert.equal((await f.main()).length, 1);
    // What git had staged by then is the owner's to look at: nothing here throws it away.
    assert.match((await f.merge()).error!, /uncommitted changes/);
  });
}

on('local', 'what a hook leaves running holds the merge until it is over', async (f) => {
  fs.writeFileSync(path.join(f.repo, '.git/hooks/post-merge'), `#!/bin/sh\n(while [ ! -f ${f.dir}/release ]; do sleep 0.05; done) >/dev/null 2>&1 &\necho $! > ${f.dir}/left\n`, { mode: 0o755 });
  const merging = f.merge();
  await until('the hook', () => fs.existsSync(path.join(f.dir, 'left')));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(f.task().status, 'pr_open');
  fs.writeFileSync(path.join(f.dir, 'release'), '');
  assert.equal((await merging).status, 200);
  await f.assertMerged('it is over');
});

// ---------------------------------------------------------------------------
// The base branch
// ---------------------------------------------------------------------------

on('local', 'only the project’s base branch is merged into, whatever is checked out or is called the default', async (f) => {
  await git(f.repo, 'checkout', '-q', '-b', 'develop');
  const res = await f.merge();
  assert.equal(res.code, 'LOCAL_MERGE_FAILED');
  assert.match(res.error!, /must be on "main"/);
  await f.assertUntouched('on develop');
  await git(f.repo, 'remote', 'add', 'origin', f.repo);
  await git(f.repo, 'update-ref', 'refs/remotes/origin/develop', 'develop');
  await git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  assert.match((await f.merge()).error!, /must be on "main"/);
  await git(f.repo, 'remote', 'remove', 'origin');
  await git(f.repo, 'checkout', '-q', 'main');
  assert.equal((await f.merge()).status, 200);
  await f.assertMerged('on main');
});

for (const mode of ['local', 'github'] as const) {
  on(mode, 'a base branch that is not in the repo is refused by name, before anything is done', async (f) => {
    f.store.updateProject(f.projectId, { settings: { defaultBranch: 'trunk' } });
    await git(f.repo, 'tag', 'trunk'); // a tag is no branch
    const res = await f.merge();
    assert.deepEqual([res.status, res.code], [409, 'BASE_BRANCH_MISSING'], res.error);
    assert.match(res.error!, /"trunk"/);
    await f.assertUntouched('no trunk');
    assert.equal(f.events('merge_dropped').length, 0);
  });
}

on('github', 'a PR into another branch is refused before it is merged', async (f) => {
  f.gh({ base: 'develop' });
  for (const state of ['OPEN', 'MERGED']) {
    f.gh({ state });
    const res = await f.merge();
    assert.deepEqual([res.status, res.code], [409, 'PR_BASE_MISMATCH'], res.error);
    assert.match(res.error!, /develop/);
  }
  await f.assertUntouched('another base');
  assert.ok(!f.gh().calls.some((c) => c.startsWith('pr merge')));
});

on('github', 'merged on GitHub already, at exactly this head: recorded, not merged again', async (f) => {
  f.gh({ state: 'MERGED' });
  assert.equal((await f.merge()).status, 200);
  assert.equal(f.gh().calls.filter((c) => c.startsWith('pr merge')).length, 0);
  assert.equal(f.task().status, 'merged');
});

on('github', 'merged at another head, or closed, is not this merge', async (f) => {
  await f.killAt('intended');
  f.gh({ state: 'MERGED', head: 'e'.repeat(40) });
  await f.startAgain();
  await f.assertUntouched('another head');
  assert.match(f.events('merge_dropped')[0]!.text, /eeeeeee, not at the reviewed commit/);
  assert.equal((await f.merge()).code, 'PR_HEAD_MISMATCH');
});

on('github', 'the remote branch is deleted only at the merged head, and no local branch ever is', async (f) => {
  await git(f.repo, 'push', '-q', 'origin', `+main:refs/heads/${f.wt.branch}`);
  assert.equal((await f.merge()).status, 200);
  assert.notEqual(await f.remoteBranches(), '', 'it has been moved: kept');
  assert.ok(f.events('log').some((e) => /Remote branch .* kept/.test(e.text)));
  assert.ok(!f.gh().calls.some((c) => c.includes('--delete-branch')));
  assert.equal(await git(f.repo, 'rev-parse', f.wt.branch), f.headSha);
});

// ---------------------------------------------------------------------------
// Steps, and the worktree
// ---------------------------------------------------------------------------

on('local', 'a failing step fails neither the merge nor the other steps, is shown, and can be done again', async (f) => {
  // The repo's Blueprint directory leads out of it: the map cannot be written.
  const outside = path.join(f.dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.repo, '.assembly-line'));
  const res = await f.merge();
  assert.equal(res.status, 200, res.error);
  assert.deepEqual([f.task().status, f.task().worktreePath], ['merged', null]);
  assert.deepEqual(f.task().mergeSteps.map((s) => [s.kind, s.attempts]), [['map', 1]]);
  assert.match(f.task().mergeSteps[0]!.error!, /BLUEPRINT_PATH_ESCAPE/);
  assert.equal(f.build.isTaskBusy(f.taskId), false);

  const again = await f.send(`/api/tasks/${f.taskId}/merge-steps/map/retry`);
  assert.deepEqual([again.status, again.task!.mergeSteps[0]!.attempts], [200, 2]);
  await f.restart();
  assert.equal(f.task().mergeSteps[0]!.attempts, 3, 'and at the next start');
  fs.unlinkSync(path.join(f.repo, '.assembly-line'));
  assert.deepEqual((await f.send(`/api/tasks/${f.taskId}/merge-steps/map/retry`)).task!.mergeSteps, []);
  assert.equal(f.map().split('### Add a line').length, 2);
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge-steps/map/retry`)).status, 200, 'done already');
  assert.equal(f.map().split('### Add a line').length, 2);
  assert.equal((await f.send(`/api/tasks/${f.taskId}/merge-steps/nonsense/retry`)).status, 400);
  assert.equal(fs.readdirSync(outside).length, 0);
});

on('github', 'a remote that cannot be reached leaves that one step', async (f) => {
  fs.renameSync(path.join(f.dir, 'remote.git'), path.join(f.dir, 'remote-away'));
  assert.equal((await f.merge()).status, 200);
  assert.deepEqual(f.task().mergeSteps.map((s) => s.kind), ['branch']);
  assert.match(f.task().mergeSteps[0]!.error!, /REMOTE_UNAVAILABLE/);
  fs.renameSync(path.join(f.dir, 'remote-away'), path.join(f.dir, 'remote.git'));
  await f.restart();
  await f.assertMerged('reachable again');
});

on('local', 'a worktree that holds something stays after the merge, says why, and goes when someone says so', async (f) => {
  const before = await f.send(`/api/tasks/${f.taskId}/worktree/remove`, { force: true });
  assert.deepEqual([before.status, before.code], [409, 'TASK_NOT_MERGED']);
  fs.writeFileSync(path.join(f.wt.worktreePath, 'notes.md'), 'only here\n');
  fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'changed\n');
  assert.equal((await f.merge()).status, 200);
  assert.deepEqual([f.task().status, f.task().worktreePath, f.task().mergeSteps], ['merged', f.wt.worktreePath, []]);
  const [kept] = f.events('worktree_kept');
  assert.deepEqual([kept!.text, kept!.level, kept!.data], ['Worktree kept: 2 uncommitted files', 'warn', { files: 2, commits: 0 }]);
  await f.restart();
  assert.equal(f.events('worktree_kept').length, 1, 'it is not tried again by itself');

  const listed = async () => ((await (await f.send(`/api/tasks/${f.taskId}/worktree`, undefined, 'GET')) as unknown as { worktree: { files: Array<{ path: string }>; fingerprint: string } | null }).worktree);
  const seen = (await listed())!;
  assert.deepEqual(seen.files.map((x) => x.path), ['a.txt', 'notes.md']);
  for (const bad of [undefined, {}, { force: false }, { force: true, other: 1 }]) {
    assert.equal((await f.send(`/api/tasks/${f.taskId}/worktree/remove`, bad)).status, 400, JSON.stringify(bad));
  }
  fs.writeFileSync(path.join(f.wt.worktreePath, 'new.md'), 'since\n');
  const stale = await f.send(`/api/tasks/${f.taskId}/worktree/remove`, { force: true, fingerprint: seen.fingerprint });
  assert.deepEqual([stale.status, stale.code], [409, 'WORKTREE_CHANGED']);
  assert.ok(fs.existsSync(path.join(f.wt.worktreePath, 'notes.md')));
  const ok = await f.send(`/api/tasks/${f.taskId}/worktree/remove`, { force: true, fingerprint: (await listed())!.fingerprint });
  assert.deepEqual([ok.status, ok.task!.worktreePath], [200, null], ok.error);
  assert.equal(fs.existsSync(f.wt.worktreePath), false);
  assert.deepEqual(f.events('worktree_removed')[0]!.data, { files: 3, commits: 0 });
  assert.equal(await listed(), null);
  assert.equal((await f.send(`/api/tasks/${f.taskId}/worktree/remove`, { force: true })).status, 200, 'gone already');
});

on('local', 'a worktree that is not on its branch any more stays', async (f) => {
  await git(f.wt.worktreePath, 'checkout', '-q', '--detach');
  fs.writeFileSync(path.join(f.wt.worktreePath, 'a.txt'), 'later\n');
  await git(f.wt.worktreePath, 'commit', '-q', '-am', 'later');
  assert.equal((await f.merge()).status, 200);
  assert.equal(f.events('worktree_kept')[0]!.text, `Worktree kept: the worktree there is not on ${f.wt.branch}`);
  assert.equal(await git(f.wt.worktreePath, 'log', '-1', '--format=%s'), 'later');
});

test('a task that never had a branch or a head is recorded as merged, with its steps', async () => {
  const instance = createApp({ dbPath: ':memory:' });
  try {
    const { store, app } = instance;
    const project = store.createProject({ name: 'No repo', repoPath: '/tmp/al-merge-nonexistent' });
    const { id } = store.createTask({ projectId: project.id, title: 'T' });
    store.updateTask(id, { status: 'pr_open' });
    const res = await app.request(`/api/tasks/${id}/merge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ headSha: null }) });
    assert.equal(res.status, 200);
    assert.deepEqual([store.getTask(id)!.status, store.getTask(id)!.mergeSteps, store.getTask(id)!.mergeIntent], ['merged', [], null]);
  } finally {
    await instance.dispose();
  }
});
