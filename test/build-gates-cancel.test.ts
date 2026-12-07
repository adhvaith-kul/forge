import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BuildOrchestrator } from '#build';
import { ContextEngine } from '#context';
import { createTaskWorktree, execBin, GitHubClient, initRepo, type GitCommand, type PullRequestStatus } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import type { TaskEvent } from '#shared';
import { openDatabase, Store } from '#store';
import { createApp } from '../apps/server/src/app.ts';

// Build runs can be stopped; a run that changed nothing, failed its checks or waits on a decision never goes silently
// on, or silently nowhere; GitHub CI is read, and a failed one refuses a merge.

const CANCELLED = 'Cancelled by user';
const NO_CHANGES = 'Worker completed without making any file changes';

async function gitRepo(): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-gates-')));
  await initRepo(dir, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await execBin('git', ['config', k, v], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const v = 1;\n');
  await execBin('git', ['add', '-A'], { cwd: dir });
  await execBin('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

type Worker = (req: RuntimeTurnRequest) => Promise<void> | void;

/** The offline runtime, with the worker's turn replaced by `state.worker` (run before the offline answer). */
function runtimeWith(state: { worker?: Worker }) {
  const inner = new DefaultRuntimeRegistry();
  const calls: RuntimeTurnRequest[] = [];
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
  const isWorker = (c: RuntimeTurnRequest) => c.permissionPolicy === 'workspace_write';
  return {
    runtime,
    calls,
    workers: () => calls.filter(isWorker),
    readOnly: () => calls.filter((c) => !isWorker(c)),
    reviewers: () => calls.filter((c) => c.systemPrompt?.includes('REVIEW_VERDICT_SCHEMA')),
  };
}

const writes: Worker = (req) => fs.appendFileSync(path.join(req.cwd!, 'index.js'), '// more\n');

/** A worker turn that ends only when its signal aborts it, as the real runtimes do. */
function holdsUntilAborted(onStart: () => void): Worker {
  return (req) =>
    new Promise<void>((_, reject) => {
      assert.ok(req.signal instanceof AbortSignal, 'the worker turn gets the run signal');
      req.signal.addEventListener('abort', () => reject(new Error('turn aborted')), { once: true });
      onStart();
    });
}

async function fixture(settings: Record<string, unknown> = {}) {
  const repo = await gitRepo();
  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const state: { worker?: Worker } = {};
  const rt = runtimeWith(state);
  const updated: string[] = [];
  const build = new BuildOrchestrator({ store, runtime: rt.runtime, context, hooks: { onTaskUpdated: (_, id) => updated.push(id) } });
  const project = store.createProject({ name: 'P', repoPath: repo, settings });
  const task = store.createTask({ projectId: project.id, title: 'Add a thing', track: 'feature' });
  const events = (kind: TaskEvent['kind']) => store.taskEvents.page(task.id).events.filter((e) => e.kind === kind);
  const inbox = () => store.listInbox(project.id).filter((i) => i.entityId === task.id);
  return {
    repo, store, build, project, taskId: task.id, state, updated, events, inbox, ...rt,
    task: () => store.getTask(task.id)!,
    close: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------
test('a running build is stopped: blocked "Cancelled by user", logged, nothing after it, and the lock is released', async () => {
  const f = await fixture();
  try {
    assert.throws(() => f.build.cancelTask(f.taskId), /TASK_NOT_RUNNING/);
    let started!: () => void;
    const inTurn = new Promise<void>((resolve) => (started = resolve));
    f.state.worker = holdsUntilAborted(() => started());
    const run = f.build.startTask(f.taskId);
    await inTurn;

    const cancelled = f.build.cancelTask(f.taskId);
    assert.deepEqual([cancelled.status, cancelled.blockedReason], ['blocked', CANCELLED]);
    // Stopping one that is stopping changes nothing; another run waits until it has stopped.
    assert.equal(f.build.cancelTask(f.taskId).blockedReason, CANCELLED);
    assert.throws(() => f.build.startTask(f.taskId), /still stopping/);

    const done = await run.done;
    assert.deepEqual([done.status, done.blockedReason], ['blocked', CANCELLED]);
    assert.equal(f.build.isTaskRunning(f.taskId), false);
    assert.throws(() => f.build.cancelTask(f.taskId), /TASK_NOT_RUNNING/);
    assert.deepEqual(f.readOnly(), [], 'no diffmap or review after a cancel');
    assert.deepEqual(f.events('commit'), []);
    assert.deepEqual(f.events('failed').map((e) => [e.text, e.data]), [[CANCELLED, { phase: 'worker turn' }]]);
    assert.ok(f.task().branch && f.task().worktreePath, 'the worktree it made is recorded, for the next run');
    assert.deepEqual(f.inbox(), []);

    // The next run continues in the same worktree, and every model turn of it can be stopped.
    f.state.worker = writes;
    const next = await f.build.runTask(f.taskId);
    assert.equal(next.status, 'pr_open');
    assert.equal(f.workers()[1]!.cwd, f.workers()[0]!.cwd);
    assert.ok(f.readOnly().length >= 2 && f.readOnly().every((c) => c.signal instanceof AbortSignal));
  } finally {
    f.close();
  }
});

test('a worker turn that ignores the signal still ends the run at the next checkpoint, with nothing recorded after the cancel', async () => {
  const f = await fixture();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const inTurn = new Promise<void>((resolve) => (started = resolve));
    f.state.worker = async (req) => {
      started();
      await gate;
      writes(req);
    };
    const run = f.build.startTask(f.taskId);
    await inTurn;
    f.build.cancelTask(f.taskId);
    release();
    const done = await run.done;
    assert.deepEqual([done.status, done.blockedReason, done.headSha], ['blocked', CANCELLED, null]);
    assert.deepEqual(f.readOnly(), []);
    assert.deepEqual(f.events('commit'), []);
  } finally {
    f.close();
  }
});

test('feedback a cancelled worker never showed it had is owed again, and the next run sends it', async () => {
  const f = await fixture();
  try {
    f.store.updateTask(f.taskId, { status: 'pr_open' });
    let started!: () => void;
    const inTurn = new Promise<void>((resolve) => (started = resolve));
    f.state.worker = holdsUntilAborted(() => started());
    const { run } = await f.build.requestChanges(f.taskId, { note: 'Rename the export' });
    await inTurn;
    f.build.cancelTask(f.taskId);
    await until(() => !f.build.isTaskRunning(f.taskId));
    assert.equal(f.events('feedback_returned').length, 1);
    assert.equal(f.store.getOwedFeedback(f.taskId)?.note, 'Rename the export');

    f.state.worker = writes;
    await f.build.runTask(f.taskId);
    assert.ok(f.workers().at(-1)!.messages.at(-1)!.content.includes('Rename the export'));
    assert.ok(run >= 1);
  } finally {
    f.close();
  }
});

test('HTTP: cancel and refresh-ci answer 404 for no task and 409 when there is nothing to stop or read', async () => {
  const instance = createApp({ dbPath: ':memory:' });
  try {
    const { app, store } = instance;
    const project = store.createProject({ name: 'H', repoPath: '/tmp/al-gates-nonexistent' });
    const task = store.createTask({ projectId: project.id, title: 'T' });
    const post = async (url: string) => {
      const res = await app.request(url, { method: 'POST' });
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    assert.deepEqual(await post('/api/tasks/nope/cancel'), [404, undefined]);
    assert.deepEqual(await post(`/api/tasks/${task.id}/cancel`), [409, 'TASK_NOT_RUNNING']);
    assert.deepEqual(await post('/api/tasks/nope/refresh-ci'), [404, undefined]);
    assert.deepEqual(await post(`/api/tasks/${task.id}/refresh-ci`), [409, 'TASK_NO_PR']);
  } finally {
    await instance.dispose();
  }
});

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'timed out');
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------
test('a worker that changed no file is blocked with a retry/inspect blocker: no checks, review or PR', async () => {
  const f = await fixture({ checkCommands: ['node -e "process.exit(0)"'] });
  try {
    const task = await f.build.runTask(f.taskId);
    assert.deepEqual([task.status, task.blockedReason, task.changedFiles, task.verifications, task.diffmap], ['blocked', NO_CHANGES, [], [], null]);
    assert.deepEqual(f.readOnly(), []);
    assert.deepEqual(f.events('verification'), []);
    assert.deepEqual(f.events('failed').map((e) => e.text), [NO_CHANGES]);
    const [blocker, ...more] = f.inbox();
    assert.deepEqual(more, []);
    assert.equal(blocker!.kind, 'blocker');
    assert.deepEqual(blocker!.options.map((o) => o.id), ['retry', 'inspect']);

    // Retry tells the worker what went wrong; with a change, it goes on to review.
    f.state.worker = writes;
    await f.build.resolveInbox(blocker!.id, { chosenOption: 'retry' });
    assert.equal(f.task().status, 'pr_open');
    const prompt = f.workers()[1]!.messages.at(-1)!.content;
    assert.ok(prompt.includes('The previous attempt was blocked') && prompt.includes(NO_CHANGES), prompt);
  } finally {
    f.close();
  }
});

test('failed verification always raises a blocker, also before the retry limit and off the quick track', async () => {
  const f = await fixture({ checkCommands: ['node -e "process.exit(4)"'] });
  try {
    f.state.worker = writes;
    const task = await f.build.runTask(f.taskId);
    assert.deepEqual([task.status, task.track, task.retryCount], ['blocked', 'feature', 1]);
    const blockers = f.inbox().filter((i) => i.kind === 'blocker');
    assert.equal(blockers.length, 1);
    assert.deepEqual(blockers[0]!.options.map((o) => o.id), ['retry', 'inspect']);
    assert.equal(f.events('signoff').length, 1);
  } finally {
    f.close();
  }
});

test('a decision the worker raised holds the task until it is answered; the answer is in the next brief', async () => {
  const f = await fixture();
  try {
    f.state.worker = async (req) => {
      writes(req);
      const tool = req.tools!.find((t) => t.name === 'request_decision')!;
      await tool.execute({
        title: 'CSV or JSON?',
        body: 'Which export format?',
        options: [
          { id: 'csv', label: 'CSV', consequence: 'Spreadsheet friendly' },
          { id: 'json', label: 'JSON', consequence: 'Keeps nesting' },
        ],
      });
    };
    const held = await f.build.runTask(f.taskId);
    assert.equal(held.status, 'blocked');
    assert.match(held.blockedReason!, /Waiting on a decision: "CSV or JSON\?"/);
    assert.deepEqual(f.readOnly(), [], 'no review while the question is open');
    assert.deepEqual(f.inbox().map((i) => i.kind), ['decision']);
    assert.ok(f.events('log').some((e) => e.text.includes('CSV or JSON?')));

    // Still open: the next run is told so, and is held again.
    f.state.worker = writes;
    await f.build.runTask(f.taskId);
    assert.ok(f.workers()[1]!.messages.at(-1)!.content.includes('## Open Questions'));
    assert.equal(f.task().status, 'blocked');

    const decision = f.inbox()[0]!;
    await f.build.resolveInbox(decision.id, { chosenOption: 'json', note: 'Pretty-print it' });
    const done = await f.build.runTask(f.taskId);
    assert.equal(done.status, 'pr_open');
    const brief = f.workers()[2]!.messages.at(-1)!.content;
    assert.ok(brief.includes('## Founder Decisions') && brief.includes('### CSV or JSON?'), brief);
    assert.ok(brief.includes('JSON (Keeps nesting)') && brief.includes('Pretty-print it'), brief);
    assert.ok(!brief.includes('## Open Questions'));
  } finally {
    f.close();
  }
});

test('a decision raised through MCP (any task-scoped decision item) holds the task the same way', async () => {
  const f = await fixture();
  try {
    f.state.worker = (req) => {
      writes(req);
      f.store.createInboxItem({
        projectId: f.project.id, kind: 'decision', title: 'Which port?', body: '', entityType: 'task', entityId: f.taskId,
        options: [], requestedBy: `agent:worker:${f.taskId}`,
      });
    };
    const held = await f.build.runTask(f.taskId);
    assert.equal(held.status, 'blocked');
    assert.match(held.blockedReason!, /Which port\?/);
    // Dismissed is not answered: it neither holds the task nor goes into the brief.
    await f.build.resolveInbox(f.inbox()[0]!.id, { dismiss: true });
    f.state.worker = writes;
    assert.equal((await f.build.runTask(f.taskId)).status, 'pr_open');
    assert.ok(!f.workers()[1]!.messages.at(-1)!.content.includes('Which port?'));
  } finally {
    f.close();
  }
});

test('the TigerStyle audit is in the review only when the project asks for it', async () => {
  for (const tigerStyleReview of [true, false]) {
    const f = await fixture({ tigerStyleReview });
    try {
      f.state.worker = writes;
      await f.build.runTask(f.taskId);
      const prompt = f.reviewers()[0]!.systemPrompt!;
      assert.equal(prompt.includes('TigerStyle Safety Audit'), tigerStyleReview);
      assert.equal(prompt.includes('"tigerstyle"'), tigerStyleReview);
    } finally {
      f.close();
    }
  }
});

// ---------------------------------------------------------------------------
// GitHub CI
// ---------------------------------------------------------------------------
class FakeGitHub extends GitHubClient {
  prHead = 'a'.repeat(40);
  state: 'OPEN' | 'MERGED' = 'OPEN';
  status: PullRequestStatus = { state: 'OPEN', ciStatus: 'pending', mergeable: 'MERGEABLE' };
  statusReads = 0;
  mergeCalls: string[] = [];
  override async isAuthenticated() {
    return { available: true };
  }
  override async getPullRequestStatus() {
    this.statusReads += 1;
    return this.status;
  }
  override async getPullRequest() {
    return { ok: true as const, pr: { id: 'PR_7', state: this.state, headSha: this.prHead, baseBranch: 'main', baseSha: 'f'.repeat(40), queued: false, hasQueue: false, autoMerge: false } };
  }
  override mergeCommand(cwd: string, _prNumber: number, headSha: string): GitCommand {
    this.mergeCalls.push(headSha);
    this.state = 'MERGED';
    return { bin: 'git', args: ['--version'], cwd };
  }
}

test('refreshPrStatus records what GitHub says of the PR’s CI, and refuses where it cannot tell', async () => {
  const repo = await gitRepo();
  try {
    const store = new Store(openDatabase(':memory:'));
    const github = new FakeGitHub();
    const updated: string[] = [];
    const build = new BuildOrchestrator({ store, runtime: new DefaultRuntimeRegistry(), context: new ContextEngine(store), github, hooks: { onTaskUpdated: (_, id) => updated.push(id) } });
    const project = store.createProject({ name: 'C', repoPath: repo, githubRepo: 'o/r' });
    const noPr = store.createTask({ projectId: project.id, title: 'No PR' });
    await assert.rejects(build.refreshPrStatus(noPr.id), /TASK_NO_PR/);
    const task = store.createTask({ projectId: project.id, title: 'PR' });
    store.updateTask(task.id, { status: 'pr_open', prNumber: 7, ciStatus: 'pending' });

    github.status = { state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE' };
    assert.equal((await build.refreshPrStatus(task.id)).ciStatus, 'failed');
    assert.deepEqual(updated, [task.id]);
    // Unchanged: nothing to announce.
    await build.refreshPrStatus(task.id);
    assert.deepEqual(updated, [task.id]);
    // An answer that cannot be read changes nothing.
    github.status = { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN' };
    await assert.rejects(build.refreshPrStatus(task.id), /PR_VIEW_FAILED/);
    assert.equal(store.getTask(task.id)!.ciStatus, 'failed');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a PR whose CI failed is not merged, unless with an explicit override; CI that passed is recorded', async () => {
  const repo = await gitRepo();
  try {
    const store = new Store(openDatabase(':memory:'));
    const github = new FakeGitHub();
    const build = new BuildOrchestrator({ store, runtime: new DefaultRuntimeRegistry(), context: new ContextEngine(store), github });
    const project = store.createProject({ name: 'M', repoPath: repo, githubRepo: 'o/r' });
    const prTask = async (id: string) => {
      const wt = await createTaskWorktree(repo, id, 'main');
      const task = store.createTask({ projectId: project.id, title: id });
      store.updateTask(task.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, prNumber: 7, headSha: wt.headSha, ciStatus: 'pending' });
      github.prHead = wt.headSha;
      github.state = 'OPEN';
      return { id: task.id, head: wt.headSha };
    };

    const a = await prTask('tsk_ci_a');
    github.status = { state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE' };
    await assert.rejects(build.mergeTask(a.id, { headSha: a.head }), /CI_FAILED/);
    assert.deepEqual([store.getTask(a.id)!.status, store.getTask(a.id)!.ciStatus, store.getTask(a.id)!.mergeIntent], ['pr_open', 'failed', null]);
    assert.deepEqual(github.mergeCalls, []);

    const reads = github.statusReads;
    assert.equal((await build.mergeTask(a.id, { headSha: a.head, override: true })).status, 'merged');
    assert.equal(github.statusReads, reads, 'an override does not ask');
    assert.deepEqual(github.mergeCalls, [a.head]);

    const b = await prTask('tsk_ci_b');
    github.status = { state: 'OPEN', ciStatus: 'passed', mergeable: 'MERGEABLE' };
    const merged = await build.mergeTask(b.id, { headSha: b.head });
    assert.deepEqual([merged.status, merged.ciStatus], ['merged', 'passed']);

    // CI that cannot be read refuses nothing: GitHub enforces its own required checks.
    const c = await prTask('tsk_ci_c');
    github.status = { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN' };
    assert.equal((await build.mergeTask(c.id, { headSha: c.head })).status, 'merged');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
