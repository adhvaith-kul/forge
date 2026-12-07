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

test('a Stop pressed on a run that has ended does not stop the next one (TASK_RUN_CHANGED)', async () => {
  const f = await fixture();
  try {
    let started!: () => void;
    let inTurn = new Promise<void>((resolve) => (started = resolve));
    f.state.worker = holdsUntilAborted(() => started());
    const first = f.build.startTask(f.taskId);
    await inTurn;
    f.build.cancelTask(f.taskId, { run: first.run });
    await first.done;

    inTurn = new Promise<void>((resolve) => (started = resolve));
    const second = f.build.startTask(f.taskId);
    await inTurn;
    assert.equal(second.run, first.run + 1);
    assert.throws(() => f.build.cancelTask(f.taskId, { run: first.run }), /TASK_RUN_CHANGED/);
    assert.equal(f.task().status, 'building', 'the newer run goes on');
    assert.equal(f.build.isTaskRunning(f.taskId), true);
    assert.equal(f.build.cancelTask(f.taskId, { run: second.run }).blockedReason, CANCELLED);
    await second.done;
  } finally {
    f.close();
  }
});

test('HTTP: cancel with the run that was shown refuses when another one runs', async () => {
  const repo = await gitRepo();
  let started!: () => void;
  const inTurn = new Promise<void>((resolve) => (started = resolve));
  const state: { worker?: Worker } = { worker: holdsUntilAborted(() => started()) };
  const instance = createApp({ dbPath: ':memory:', runtime: runtimeWith(state).runtime });
  try {
    const { app, store, build } = instance;
    const project = store.createProject({ name: 'H', repoPath: repo });
    const task = store.createTask({ projectId: project.id, title: 'T' });
    const { run, done } = build.startTask(task.id);
    await inTurn;
    const cancel = async (body: object) => {
      const res = await app.request(`/api/tasks/${task.id}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    assert.deepEqual(await cancel({ run: run + 1 }), [409, 'TASK_RUN_CHANGED']);
    assert.equal(build.isTaskRunning(task.id), true);
    assert.deepEqual(await cancel({ run }), [200, undefined]);
    await done;
  } finally {
    await instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('what the worker said before a cancel is in the log before the cancel', async () => {
  const f = await fixture();
  try {
    let started!: () => void;
    const inTurn = new Promise<void>((resolve) => (started = resolve));
    f.state.worker = (req) => {
      req.onTextDelta?.('Looking at index.js');
      return holdsUntilAborted(() => started())(req);
    };
    const run = f.build.startTask(f.taskId);
    await inTurn;
    f.build.cancelTask(f.taskId);
    await run.done;
    const log = f.store.taskEvents.page(f.taskId).events.filter((e) => e.kind === 'agent_text' || e.kind === 'failed');
    assert.deepEqual(log.map((e) => [e.kind, e.text]), [['agent_text', 'Looking at index.js'], ['failed', CANCELLED]]);
  } finally {
    f.close();
  }
});

test('a call open when the build is cancelled ends in the log as cancelled, also when the runtime reports it late', async () => {
  for (const when of ['in abort()', 'after abort()'] as const) {
    const f = await fixture();
    try {
      let started!: () => void;
      const inTurn = new Promise<void>((resolve) => (started = resolve));
      f.state.worker = (req) =>
        new Promise<void>((_, reject) => {
          req.onToolEvent?.({ phase: 'start', name: 'Edit', id: 't1', kind: 'edit' });
          req.signal!.addEventListener(
            'abort',
            () => {
              // ACP settles at once; PiAi and the fake runtime only once the stop reaches the running call.
              const end = () => {
                req.onToolEvent?.({ phase: 'end', name: 'Edit', id: 't1', kind: 'edit', status: 'cancelled' });
                // Anything else the turn still sends after the stop is not kept.
                req.onToolEvent?.({ phase: 'end', name: 'Other', id: 't2', status: 'completed' });
                req.onTextDelta?.('late');
                reject(new Error('turn aborted'));
              };
              if (when === 'in abort()') end();
              else setTimeout(end, 20);
            },
            { once: true },
          );
          started();
        });
      const run = f.build.startTask(f.taskId);
      await inTurn;
      f.build.cancelTask(f.taskId);
      await run.done;
      const log = f.store.taskEvents
        .page(f.taskId)
        .events.filter((e) => e.kind === 'tool' || e.kind === 'agent_text' || e.kind === 'failed')
        .map((e) => [e.kind, e.text, (e.data as { phase?: string; status?: string }).status ?? (e.data as { phase?: string }).phase]);
      const end = ['tool', 'Edit', 'cancelled'];
      const expected = when === 'in abort()'
        ? [['tool', 'Edit', 'start'], end, ['failed', CANCELLED, 'worker turn']]
        : [['tool', 'Edit', 'start'], ['failed', CANCELLED, 'worker turn'], end];
      assert.deepEqual(log, expected, when);
    } finally {
      f.close();
    }
  }
});

test('a cancel during verification ends the check commands at once, and what they started', async () => {
  const marker = path.join(fs.realpathSync(os.tmpdir()), `al-verify-${process.pid}-${Date.now()}`);
  // The check starts a grandchild that holds its output open, then waits: only a group kill ends it.
  const script = `require('fs').writeFileSync('${marker}', ''); require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'inherit' }); setTimeout(()=>{}, 60000)`;
  const f = await fixture({ checkCommands: [`node -e "${script}"`, 'node -e "process.exit(0)"'] });
  try {
    f.state.worker = writes;
    const run = f.build.startTask(f.taskId);
    await until(() => fs.existsSync(marker));
    const stoppedAt = Date.now();
    f.build.cancelTask(f.taskId);
    const done = await run.done;
    assert.ok(Date.now() - stoppedAt < 5_000, `stopped after ${Date.now() - stoppedAt}ms`);
    assert.deepEqual([done.status, done.blockedReason], ['blocked', CANCELLED]);
    assert.deepEqual(f.events('verification'), [], 'a stopped check is no verdict');
    assert.deepEqual(f.readOnly(), []);
    assert.deepEqual(f.inbox(), []);
    assert.deepEqual(f.events('failed').map((e) => e.data), [{ phase: 'verification' }]);
  } finally {
    fs.rmSync(marker, { force: true });
    f.close();
  }
});

test('a check command that cannot be run safely fails its check with a blocker, not the run', async () => {
  const f = await fixture({ checkCommands: ['npm test && rm -rf /'] });
  try {
    f.state.worker = writes;
    const task = await f.build.runTask(f.taskId);
    assert.equal(task.status, 'blocked');
    assert.match(task.verifications[0]!.summary, /^Not run: .*shell metacharacters/);
    assert.deepEqual(f.inbox().map((i) => i.kind), ['blocker']);
  } finally {
    f.close();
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

test('a decision answered while the worker ran holds the sign-off: the worker never saw it; the next brief has it', async () => {
  const f = await fixture();
  try {
    // One asked before the run and one asked in it, both answered before the turn ends.
    const before = f.store.createInboxItem({
      projectId: f.project.id, kind: 'decision', title: 'Tabs or spaces?', body: '', entityType: 'task', entityId: f.taskId,
      options: [{ id: 'tabs', label: 'Tabs', consequence: 'Narrow' }], requestedBy: `agent:worker:${f.taskId}`,
    });
    f.state.worker = async (req) => {
      writes(req);
      const tool = req.tools!.find((t) => t.name === 'request_decision')!;
      await tool.execute({ title: 'CSV or JSON?', body: '', options: [{ id: 'json', label: 'JSON', consequence: 'Keeps nesting' }] });
      for (const d of f.inbox().filter((i) => i.kind === 'decision' && i.status === 'open')) {
        await f.build.resolveInbox(d.id, { chosenOption: d.options[0]!.id });
      }
    };
    const held = await f.build.runTask(f.taskId);
    assert.equal(held.status, 'blocked');
    assert.match(held.blockedReason!, /Answered after the worker started: .*"Tabs or spaces\?".*"CSV or JSON\?"/);
    assert.deepEqual(f.readOnly(), [], 'no review of work that did not follow the answer');
    assert.equal(held.prNumber, null);
    assert.ok(f.events('log').some((e) => e.text.includes(before.id) && e.text.includes('did not see the answer')));
    assert.deepEqual(f.inbox().filter((i) => i.status === 'open').map((i) => i.kind), ['blocker']);
    const first = f.workers()[0]!.messages.at(-1)!.content;
    assert.ok(first.includes('## Open Questions') && first.includes('- Tabs or spaces?') && !first.includes('## Founder Decisions'), first);

    f.state.worker = writes;
    const done = await f.build.runTask(f.taskId);
    assert.equal(done.status, 'pr_open');
    const brief = f.workers()[1]!.messages.at(-1)!.content;
    assert.ok(brief.includes('### Tabs or spaces?') && brief.includes('### CSV or JSON?') && brief.includes('JSON (Keeps nesting)'), brief);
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
  status: PullRequestStatus = { state: 'OPEN', ciStatus: 'pending', mergeable: 'MERGEABLE', headSha: null };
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

    github.status = { state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE', headSha: null };
    assert.equal((await build.refreshPrStatus(task.id)).ciStatus, 'failed');
    assert.deepEqual(updated, [task.id]);
    // Unchanged: nothing to announce.
    await build.refreshPrStatus(task.id);
    assert.deepEqual(updated, [task.id]);
    // An answer that cannot be read changes nothing.
    github.status = { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN', headSha: null };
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
    github.status = { state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE', headSha: a.head };
    await assert.rejects(build.mergeTask(a.id, { headSha: a.head }), /CI_FAILED/);
    assert.deepEqual([store.getTask(a.id)!.status, store.getTask(a.id)!.ciStatus, store.getTask(a.id)!.mergeIntent], ['pr_open', 'failed', null]);
    assert.deepEqual(github.mergeCalls, []);

    // Missing GitHub headSha on a committed PR is also refused so another revision's CI cannot slip through.
    github.status = { state: 'OPEN', ciStatus: 'passed', mergeable: 'MERGEABLE', headSha: null };
    await assert.rejects(build.mergeTask(a.id, { headSha: a.head }), /PR_HEAD_MISMATCH/);

    const reads = github.statusReads;
    assert.equal((await build.mergeTask(a.id, { headSha: a.head, override: true })).status, 'merged');
    assert.equal(github.statusReads, reads, 'an override does not ask');
    assert.deepEqual(github.mergeCalls, [a.head]);

    const b = await prTask('tsk_ci_b');
    github.status = { state: 'OPEN', ciStatus: 'passed', mergeable: 'MERGEABLE', headSha: b.head };
    const merged = await build.mergeTask(b.id, { headSha: b.head });
    assert.deepEqual([merged.status, merged.ciStatus], ['merged', 'passed']);

    // CI that cannot be read refuses nothing: GitHub enforces its own required checks.
    const c = await prTask('tsk_ci_c');
    github.status = { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN', headSha: null };
    assert.equal((await build.mergeTask(c.id, { headSha: c.head })).status, 'merged');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('refreshPrStatus records CI only as the reviewed commit’s, and only the latest of overlapping reads', async () => {
  const repo = await gitRepo();
  try {
    const store = new Store(openDatabase(':memory:'));
    const reviewed = 'a'.repeat(40);
    const answers: Array<(s: PullRequestStatus) => void> = [];
    class SlowGitHub extends FakeGitHub {
      override async getPullRequestStatus() {
        return new Promise<PullRequestStatus>((resolve) => answers.push(resolve));
      }
    }
    const build = new BuildOrchestrator({ store, runtime: new DefaultRuntimeRegistry(), context: new ContextEngine(store), github: new SlowGitHub() });
    const project = store.createProject({ name: 'C', repoPath: repo, githubRepo: 'o/r' });
    const task = store.createTask({ projectId: project.id, title: 'PR' });
    store.updateTask(task.id, { status: 'pr_open', prNumber: 7, headSha: reviewed, ciStatus: 'pending' });
    const answer = (ciStatus: PullRequestStatus['ciStatus'], headSha: string | null) => ({ state: 'OPEN' as const, ciStatus, mergeable: 'MERGEABLE', headSha });

    // Another commit's CI is not this one's: refused, nothing recorded.
    const moved = build.refreshPrStatus(task.id);
    answers.shift()!(answer('passed', 'b'.repeat(40)));
    await assert.rejects(moved, /PR_HEAD_MISMATCH/);
    assert.equal(store.getTask(task.id)!.ciStatus, 'pending');

    // Two reads overlap and answer out of order: the earlier one's answer, arriving last, is not recorded.
    const older = build.refreshPrStatus(task.id);
    const newer = build.refreshPrStatus(task.id);
    const [answerOlder, answerNewer] = answers.splice(0, 2);
    answerNewer!(answer('failed', reviewed));
    assert.equal((await newer).ciStatus, 'failed');
    answerOlder!(answer('passed', reviewed));
    assert.equal((await older).ciStatus, 'failed');
    assert.equal(store.getTask(task.id)!.ciStatus, 'failed');

    // A run pushed another commit while it read: the answer is not about the task's head any more.
    const during = build.refreshPrStatus(task.id);
    store.updateTask(task.id, { headSha: 'c'.repeat(40), ciStatus: 'pending' });
    answers.shift()!(answer('passed', reviewed));
    assert.equal((await during).ciStatus, 'pending');
    // GitHub omitting headRefOid on a committed PR is refused so another commit's CI cannot be attributed here.
    const unsaid = build.refreshPrStatus(task.id);
    answers.shift()!(answer('passed', null));
    await assert.rejects(unsaid, /PR_HEAD_MISMATCH/);
    assert.equal(store.getTask(task.id)!.ciStatus, 'pending');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a merge is never judged by the CI of another commit than the reviewed one', async () => {
  const repo = await gitRepo();
  try {
    const store = new Store(openDatabase(':memory:'));
    const github = new FakeGitHub();
    const build = new BuildOrchestrator({ store, runtime: new DefaultRuntimeRegistry(), context: new ContextEngine(store), github });
    const project = store.createProject({ name: 'M', repoPath: repo, githubRepo: 'o/r' });
    const wt = await createTaskWorktree(repo, 'tsk_ci_head', 'main');
    const task = store.createTask({ projectId: project.id, title: 'tsk_ci_head' });
    store.updateTask(task.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, prNumber: 7, headSha: wt.headSha, ciStatus: 'pending' });
    github.prHead = wt.headSha;
    // The PR moved between the two reads: its checks are another commit's.
    github.status = { state: 'OPEN', ciStatus: 'passed', mergeable: 'MERGEABLE', headSha: 'b'.repeat(40) };
    await assert.rejects(build.mergeTask(task.id, { headSha: wt.headSha }), /PR_HEAD_MISMATCH/);
    assert.deepEqual([store.getTask(task.id)!.status, store.getTask(task.id)!.ciStatus], ['pr_open', 'pending']);
    assert.deepEqual(github.mergeCalls, []);

    github.status = { state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE', headSha: wt.headSha.toUpperCase() };
    await assert.rejects(build.mergeTask(task.id, { headSha: wt.headSha }), (err: Error) => {
      assert.match(err.message, /CI_FAILED|CI failed/);
      assert.doesNotMatch(err.message, /override/, 'no override is offered where there is none');
      return true;
    });
    assert.equal(store.getTask(task.id)!.ciStatus, 'failed');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a cancel while the branch is pushed opens no PR', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-push-')));
  const repo = path.join(dir, 'repo');
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await execBin('git', ['config', k, v], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'index.js'), 'export const v = 1;\n');
  await execBin('git', ['add', '-A'], { cwd: repo });
  await execBin('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  await execBin('git', ['init', '-q', '--bare', 'remote.git'], { cwd: dir });
  await execBin('git', ['remote', 'add', 'origin', 'https://github.com/o/r.git'], { cwd: repo });
  await execBin('git', ['remote', 'set-url', '--push', 'origin', path.join(dir, 'remote.git')], { cwd: repo });
  // The push waits until the test lets it go.
  const pushing = path.join(dir, 'pushing');
  const go = path.join(dir, 'go');
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch "${pushing}"\nwhile [ ! -f "${go}" ]; do sleep 0.05; done\nexit 0\n`, { mode: 0o755 });
  try {
    const store = new Store(openDatabase(':memory:'));
    const created: string[] = [];
    class PrGitHub extends FakeGitHub {
      override async createPullRequest(input: { head: string }) {
        created.push(input.head);
        return { ok: true, number: 9, url: 'https://github.com/o/r/pull/9' };
      }
    }
    const rt = runtimeWith({ worker: writes });
    const build = new BuildOrchestrator({ store, runtime: rt.runtime, context: new ContextEngine(store), github: new PrGitHub() });
    const project = store.createProject({ name: 'P', repoPath: repo, githubRepo: 'o/r' });
    const task = store.createTask({ projectId: project.id, title: 'T' });
    const run = build.startTask(task.id);
    await until(() => fs.existsSync(pushing));
    build.cancelTask(task.id);
    fs.writeFileSync(go, '');
    const done = await run.done;
    assert.deepEqual([done.status, done.blockedReason, done.prNumber], ['blocked', CANCELLED, null]);
    assert.deepEqual(created, [], 'gh pr create is not run after a cancel');
    assert.deepEqual(store.taskEvents.page(task.id).events.filter((e) => e.kind === 'pr'), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
