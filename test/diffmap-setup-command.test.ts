import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BuildOrchestrator, parseSetupCommand } from '#build';
import { dropMalformedTourFields, normalizeDiffmap } from '#build/diffmap-normalize';
import { ContextEngine } from '#context';
import { execBin, initRepo } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import { DIFFMAP_LIMITS, DiffmapSchema, ProjectSettingsSchema, SETUP_COMMAND_MAX, type CommitDiff, type DiffFile, type Diffmap, type TaskEvent } from '#shared';
import { openDatabase, Store } from '#store';
import { createApp } from '../apps/server/src/app.ts';
import type { TaskDiff } from '../apps/web/src/api.ts';
import { diffmapStale, excerptDiff, excerptRows } from '../apps/web/src/pr/diffmap.ts';
import { parseFilePatch } from '../apps/web/src/pr/patch.ts';

// B5: the Diffmap is a reading tour whose excerpts are checked against the real diff and which knows its head.
// B11: a project's setup command runs once in each new task worktree, before its worker, and stops the run when it fails.

const CANCELLED = 'Cancelled by user';

// ---------------------------------------------------------------------------
// normalizeDiffmap
// ---------------------------------------------------------------------------
const A_PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,5 @@',
  ' line1',
  '-old2',
  '+new2',
  '+new3',
  ' line3',
  ' line4',
  '',
].join('\n');

const LONG_PATCH = ['diff --git a/src/long.ts b/src/long.ts', '--- /dev/null', '+++ b/src/long.ts', '@@ -0,0 +1,60 @@', ...Array.from({ length: 60 }, (_, i) => `+l${i + 1}`), ''].join('\n');

function file(p: string, patch: string, extra: Partial<DiffFile> = {}): DiffFile {
  return { path: p, oldPath: null, status: 'modified', additions: 1, deletions: 1, binary: false, tooLarge: false, patch, ...extra };
}

const DIFF: CommitDiff = {
  truncated: false,
  files: [
    file('src/a.ts', A_PATCH),
    file('src/long.ts', LONG_PATCH, { status: 'added' }),
    file('img.png', '', { binary: true }),
    file('huge.json', '', { tooLarge: true }),
  ],
};

function node(over: Partial<Diffmap['nodes'][number]> = {}): Diffmap['nodes'][number] {
  return { id: 'n', title: 'Stop', kind: 'module', summary: 's', files: [{ path: 'src/a.ts', reason: 'r' }], ...over };
}

function diffmap(nodes: Diffmap['nodes']): Diffmap {
  return { summary: 'S', goals: [], nonGoals: [], mermaidDiagram: 'flowchart LR\n A --> B', nodes, generatedAt: '2026-12-07T00:00:00.000Z' };
}

test('normalizeDiffmap keeps excerpts the diff shows on their side and drops every other one', () => {
  const out = normalizeDiffmap(
    diffmap([
      node({
        excerpts: [
          { path: 'src/a.ts', side: 'new', start: 2, end: 3, caption: '  the new lines  ' },
          { path: 'src/a.ts', side: 'old', start: 2, end: 2 },
          { path: 'src/a.ts', side: 'new', start: 1, end: 5 }, // context + added lines, all shown
          { path: 'src/a.ts', side: 'new', start: 4, end: 9 }, // past the hunk
          { path: 'src/a.ts', side: 'old', start: 5, end: 5 }, // the old side has 4 lines
          { path: 'src/a.ts', side: 'new', start: 3, end: 2 }, // inverted
          { path: 'src/missing.ts', side: 'new', start: 1, end: 1 }, // not in the diff
          { path: 'img.png', side: 'new', start: 1, end: 1 }, // binary
          { path: 'huge.json', side: 'new', start: 1, end: 1 }, // too large
        ],
      }),
    ]),
    DIFF,
    'abc123',
  );
  assert.equal(out.headSha, 'abc123');
  assert.deepEqual(out.nodes[0]!.excerpts, [
    { path: 'src/a.ts', side: 'new', start: 2, end: 3, caption: 'the new lines' },
    { path: 'src/a.ts', side: 'old', start: 2, end: 2 },
    { path: 'src/a.ts', side: 'new', start: 1, end: 5 },
  ]);
});

test('normalizeDiffmap bounds excerpts, lines, questions and texts, and keeps the tour order', () => {
  const many = Array.from({ length: 10 }, () => ({ path: 'src/a.ts', side: 'new' as const, start: 1, end: 1 }));
  const out = normalizeDiffmap(
    diffmap([
      node({ id: 'first', excerpts: many }),
      node({
        id: 'second',
        excerpts: [{ path: 'src/long.ts', side: 'new', start: 5, end: 60, caption: 'x'.repeat(1_000) }],
        questions: ['  Is the index used?  ', '', '   ', ...Array.from({ length: 10 }, (_, i) => `q${i}`), 'y'.repeat(2_000)],
        attention: { kind: 'risk', note: 'z'.repeat(5_000) },
      }),
      node({ id: 'third', attention: { kind: 'contract', note: '   ' } }),
    ]),
    DIFF,
    null,
  );
  assert.deepEqual(out.nodes.map((n) => n.id), ['first', 'second', 'third']);
  assert.equal(out.nodes[0]!.excerpts!.length, DIFFMAP_LIMITS.maxExcerptsPerNode);
  const long = out.nodes[1]!.excerpts![0]!;
  assert.deepEqual([long.start, long.end], [5, 5 + DIFFMAP_LIMITS.maxExcerptLines - 1]);
  assert.ok(long.caption!.length <= DIFFMAP_LIMITS.maxCaptionChars);
  assert.equal(out.nodes[1]!.questions!.length, DIFFMAP_LIMITS.maxQuestionsPerNode);
  assert.equal(out.nodes[1]!.questions![0], 'Is the index used?');
  assert.equal(out.nodes[1]!.attention!.kind, 'risk');
  assert.ok(out.nodes[1]!.attention!.note.length <= DIFFMAP_LIMITS.maxNoteChars);
  assert.equal(out.nodes[2]!.attention, null, 'an attention without a note is none');
  assert.equal(out.headSha, null);

  const tooMany = normalizeDiffmap(diffmap(Array.from({ length: 40 }, (_, i) => node({ id: `n${i}` }))), DIFF, null);
  assert.equal(tooMany.nodes.length, DIFFMAP_LIMITS.maxNodes);
});

test('a Diffmap stored before the tour fields parses as it is and normalizes to empty ones', () => {
  const legacy = {
    summary: 'Old',
    goals: ['g'],
    nonGoals: [],
    mermaidDiagram: 'flowchart LR\n A --> B',
    nodes: [{ id: 'core', title: 'Core', kind: 'module', summary: 's', files: [{ path: 'src/a.ts', startLine: 1, endLine: 4, reason: 'r' }] }],
    generatedAt: '2026-01-01T00:00:00.000Z',
  };
  const parsed = DiffmapSchema.parse(legacy);
  assert.deepEqual(parsed, legacy);
  assert.equal(parsed.headSha, undefined);
  const out = normalizeDiffmap(parsed, DIFF, 'h');
  assert.deepEqual([out.nodes[0]!.attention, out.nodes[0]!.excerpts, out.nodes[0]!.questions, out.headSha], [null, [], [], 'h']);
});

test('malformed tour fields from a model are left out one by one instead of failing the walkthrough', () => {
  const raw = {
    summary: 'S',
    goals: [],
    nonGoals: [],
    mermaidDiagram: 'flowchart LR\n A --> B',
    nodes: [
      {
        id: 'n',
        title: 'T',
        kind: 'api',
        summary: 's',
        files: [],
        attention: { kind: 'vibes', note: 'n' },
        excerpts: [{ path: 'src/a.ts', side: 'new', start: 0, end: 2 }, { path: 'src/a.ts', side: 'new', start: 2, end: 3 }, 'nope'],
        questions: ['ok?', 7, null],
      },
      { id: 'm', title: 'U', kind: 'ui', summary: 's', files: [], attention: null, excerpts: null, questions: 'not a list' },
    ],
  };
  const parsed = DiffmapSchema.parse({ ...(dropMalformedTourFields(raw) as object), generatedAt: 'now' });
  assert.equal(parsed.nodes[0]!.attention, null);
  assert.deepEqual(parsed.nodes[0]!.excerpts, [{ path: 'src/a.ts', side: 'new', start: 2, end: 3 }]);
  assert.deepEqual(parsed.nodes[0]!.questions, ['ok?']);
  assert.deepEqual([parsed.nodes[1]!.attention, parsed.nodes[1]!.excerpts, parsed.nodes[1]!.questions], [null, [], []]);
  // A wrong core field still fails, as before.
  assert.throws(() => DiffmapSchema.parse({ ...(dropMalformedTourFields({ ...raw, nodes: [{ ...raw.nodes[0], kind: 'nope' }] }) as object), generatedAt: 'now' }));
});

test('project settings without a setup command read as having none', () => {
  assert.equal(ProjectSettingsSchema.parse({}).setupCommand, '');
  assert.throws(() => ProjectSettingsSchema.parse({ setupCommand: 'x'.repeat(501) }));
});

// ---------------------------------------------------------------------------
// Build fixtures
// ---------------------------------------------------------------------------
async function gitRepo(): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-setup-')));
  await initRepo(dir, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await execBin('git', ['config', k, v], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const v = 1;\n');
  await execBin('git', ['add', '-A'], { cwd: dir });
  await execBin('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

type Worker = (req: RuntimeTurnRequest) => Promise<void> | void;

function runtimeWith(state: { worker?: Worker; diffmapText?: string }) {
  const inner = new DefaultRuntimeRegistry();
  const calls: RuntimeTurnRequest[] = [];
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: (p) => inner.tierOf(p),
    runTurn: async (req) => {
      calls.push(req);
      if (req.permissionPolicy === 'workspace_write') await state.worker?.(req);
      const res = await inner.runTurn(req);
      if (state.diffmapText !== undefined && req.systemPrompt?.includes('DIFFMAP_JSON_SCHEMA')) return { ...res, text: state.diffmapText };
      return res;
    },
  };
  return { runtime, workers: () => calls.filter((c) => c.permissionPolicy === 'workspace_write') };
}

const writes: Worker = (req) => fs.appendFileSync(path.join(req.cwd!, 'index.js'), '// more\n');

async function fixture(settings: Record<string, unknown> = {}) {
  const repo = await gitRepo();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-setup-out-')));
  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const state: { worker?: Worker; diffmapText?: string } = {};
  const rt = runtimeWith(state);
  const build = new BuildOrchestrator({ store, runtime: rt.runtime, context });
  const project = store.createProject({ name: 'P', repoPath: repo, settings });
  const task = store.createTask({ projectId: project.id, title: 'Add a thing', track: 'feature' });
  const events = (kind: TaskEvent['kind']) => store.taskEvents.page(task.id).events.filter((e) => e.kind === kind);
  return {
    repo, scratch, store, build, project, taskId: task.id, state, events, ...rt,
    task: () => store.getTask(task.id)!,
    inbox: () => store.listInbox(project.id).filter((i) => i.entityId === task.id && i.status === 'open'),
    setSetup: (setupCommand: string) => store.updateProject(project.id, { settings: { setupCommand } }),
    close: () => {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    },
  };
}

/** A setup command (no shell) that runs node with `code`; `code` must not contain double quotes, `$` or backslashes. */
const nodeSetup = (code: string) => `'${process.execPath}' -e "${code}"`;
/** Appends one line to `counter` each time it runs, with the directory it ran in. */
const countingSetup = (counter: string) => nodeSetup(`require('fs').appendFileSync('${counter}', process.cwd() + String.fromCharCode(10))`);
const porcelain = async (cwd: string) => (await execBin('git', ['status', '--porcelain', '--untracked-files=all'], { cwd })).stdout.trim();
const runsOf = (counter: string) => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []);

// ---------------------------------------------------------------------------
// Worktree setup command
// ---------------------------------------------------------------------------
test('a new worktree runs the setup command once before the worker; a reused one does not run it again', async () => {
  const f = await fixture();
  try {
    const counter = path.join(f.scratch, 'setup-runs');
    f.setSetup(countingSetup(counter));
    let setupBeforeWorker = false;
    f.state.worker = () => {
      setupBeforeWorker = runsOf(counter).length === 1;
    }; // writes nothing: the run blocks, keeping its worktree
    const first = await f.build.runTask(f.taskId);
    assert.equal(first.status, 'blocked');
    assert.ok(setupBeforeWorker, 'the setup ran before the worker started');
    assert.deepEqual(runsOf(counter), [fs.realpathSync(first.worktreePath!)], 'it ran once, in the new worktree');
    const setupEvents = f.events('verification').filter((e) => e.text.startsWith('Worktree setup'));
    assert.equal(setupEvents.length, 1);
    assert.equal((setupEvents[0]!.data as { passed: boolean }).passed, true);

    f.state.worker = writes;
    const second = await f.build.runTask(f.taskId);
    assert.equal(second.status, 'pr_open');
    assert.equal(second.worktreePath, first.worktreePath);
    assert.equal(runsOf(counter).length, 1, 'the reused worktree is not set up again');
    assert.equal(f.workers().length, 2);
  } finally {
    f.close();
  }
});

test('no setup command: nothing extra runs', async () => {
  const f = await fixture();
  try {
    f.state.worker = writes;
    const done = await f.build.runTask(f.taskId);
    assert.equal(done.status, 'pr_open');
    assert.deepEqual(f.events('verification').filter((e) => e.text.startsWith('Worktree setup')), []);
  } finally {
    f.close();
  }
});

test('a failing setup command blocks the task with an Inbox blocker before any worker starts; a retry sets it up again', async () => {
  const f = await fixture();
  try {
    f.setSetup(nodeSetup(`console.error('cannot install'); process.exit(3)`));
    f.state.worker = writes;
    const blocked = await f.build.runTask(f.taskId);
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.blockedReason!, /^Worktree setup failed: .*Failed \(exit 3\): cannot install/);
    assert.deepEqual(f.workers(), [], 'the worker never started');
    assert.ok(blocked.branch && blocked.worktreePath, 'the task keeps its worktree: it can be inspected, opened and cleaned up');
    assert.ok(fs.existsSync(blocked.worktreePath));
    assert.equal(await porcelain(blocked.worktreePath), '', 'nothing of the setup bookkeeping is in the working tree');
    const [blocker, ...rest] = f.inbox();
    assert.deepEqual(rest, []);
    assert.equal(blocker!.kind, 'blocker');
    assert.deepEqual(blocker!.payload, { type: 'worktree_setup_failed' });
    assert.match(blocker!.title, /Worktree setup failed/);
    assert.deepEqual(blocker!.options.map((o) => o.id), ['retry', 'inspect']);
    const failed = f.events('verification').filter((e) => e.text.startsWith('Worktree setup'));
    assert.deepEqual(failed.map((e) => [(e.data as { passed: boolean }).passed, (e.data as { exitCode: number }).exitCode]), [[false, 3]]);
    assert.equal(f.events('failed').length, 1);

    // Fixed: the next run continues the same worktree and sets it up again before its worker.
    const counter = path.join(f.scratch, 'setup-runs');
    f.setSetup(countingSetup(counter));
    const done = await f.build.resolveInbox(blocker!.id, { chosenOption: 'retry' }).then(async () => {
      while (f.build.isTaskRunning(f.taskId)) await new Promise((r) => setTimeout(r, 20));
      return f.task();
    });
    assert.equal(done.status, 'pr_open', done.blockedReason ?? '');
    assert.deepEqual(runsOf(counter), [blocked.worktreePath], 'the same worktree was set up again');
    assert.equal(done.worktreePath, blocked.worktreePath);
    assert.equal(f.workers().length, 1);
    const brief = JSON.stringify(f.workers()[0]!.messages);
    assert.match(brief, /Add a thing/);
    assert.doesNotMatch(brief, /Worktree setup failed|cannot install|assembly-line-worktrees/, 'the setup failure is not feedback for the worker');
  } finally {
    f.close();
  }
});

test('a setup command that cannot be run safely blocks the task like a failing one', async () => {
  const f = await fixture();
  try {
    f.store.updateProject(f.project.id, { settings: { setupCommand: 'npm ci && rm -rf /' } });
    f.state.worker = writes;
    const blocked = await f.build.runTask(f.taskId);
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.blockedReason!, /^Worktree setup failed: .*shell metacharacters/);
    assert.deepEqual(f.workers(), []);
    assert.deepEqual([blocked.branch, blocked.worktreePath], [null, null]);
    assert.equal(fs.existsSync(path.join(f.repo, '.assembly-line-worktrees', f.taskId)), false, 'no worktree was made');
    const branches = (await execBin('git', ['branch', '--list', 'al/*'], { cwd: f.repo })).stdout.trim();
    assert.equal(branches, '', 'no task branch was made');
    assert.equal(f.inbox().length, 1);

    for (const bad of ['npm\0ci', '"" ci', "''"]) {
      f.store.updateProject(f.project.id, { settings: { setupCommand: bad } });
      const again = await f.build.runTask(f.taskId);
      assert.equal(again.status, 'blocked', bad);
      assert.match(again.blockedReason!, /^Worktree setup failed: /, bad);
      assert.equal(again.worktreePath, null, bad);
    }
    assert.deepEqual(f.workers(), []);
  } finally {
    f.close();
  }
});

test('cancelling a run during a slow setup command stops it promptly; the worker never starts', async () => {
  const f = await fixture();
  try {
    const marker = path.join(f.scratch, 'setup-started');
    f.setSetup(nodeSetup(`require('fs').writeFileSync('${marker}', ''); setTimeout(() => {}, 60000)`));
    f.state.worker = writes;
    const run = f.build.startTask(f.taskId);
    const deadline = Date.now() + 20_000;
    while (!fs.existsSync(marker)) {
      assert.ok(Date.now() < deadline, 'the setup command started');
      await new Promise((r) => setTimeout(r, 25));
    }
    const at = Date.now();
    f.build.cancelTask(f.taskId);
    const done = await run.done;
    assert.ok(Date.now() - at < 10_000, 'the setup was stopped, not waited for');
    assert.deepEqual([done.status, done.blockedReason], ['blocked', CANCELLED]);
    assert.deepEqual(f.workers(), []);
    assert.ok(done.branch && done.worktreePath, 'the worktree was recorded before its setup started');
    assert.equal(f.build.isTaskRunning(f.taskId), false);

    // Its setup did not finish: the next run sets the same worktree up again.
    const counter = path.join(f.scratch, 'setup-runs');
    f.setSetup(countingSetup(counter));
    const again = await f.build.runTask(f.taskId);
    assert.equal(again.status, 'pr_open', again.blockedReason ?? '');
    assert.deepEqual(runsOf(counter), [done.worktreePath]);
  } finally {
    f.close();
  }
});

// ---------------------------------------------------------------------------
// The stored walkthrough
// ---------------------------------------------------------------------------
test('a build stores the walkthrough with only the excerpts its diff shows, and the head it was written for', async () => {
  const f = await fixture();
  try {
    f.state.worker = writes;
    f.state.diffmapText = JSON.stringify({
      headSha: { not: 'a sha' },
      summary: 'Adds a line',
      goals: [],
      nonGoals: [],
      mermaidDiagram: 'flowchart LR\n A --> B',
      nodes: [
        {
          id: 'core',
          title: 'Core',
          kind: 'module',
          summary: 's',
          files: [{ path: 'index.js', reason: 'r' }],
          attention: { kind: 'contract', note: 'Exports change' },
          excerpts: [
            { path: 'index.js', side: 'new', start: 1, end: 2, caption: 'the export and the new line' },
            { path: 'index.js', side: 'new', start: 5, end: 9 },
            { path: 'ghost.js', side: 'new', start: 1, end: 1 },
            { path: 'index.js', side: 'new', start: 0, end: 1 },
            { path: 'index.js', side: 'new', start: 2, end: 2, caption: null },
          ],
          questions: ['Is the comment wanted?'],
        },
      ],
    });
    const done = await f.build.runTask(f.taskId);
    assert.equal(done.status, 'pr_open');
    assert.ok(done.headSha);
    const map = done.diffmap!;
    assert.equal(map.headSha, done.headSha);
    assert.deepEqual(map.nodes[0]!.excerpts, [
      { path: 'index.js', side: 'new', start: 1, end: 2, caption: 'the export and the new line' },
      { path: 'index.js', side: 'new', start: 2, end: 2 },
    ]);
    assert.deepEqual(map.nodes[0]!.attention, { kind: 'contract', note: 'Exports change' });
    assert.deepEqual(map.nodes[0]!.questions, ['Is the comment wanted?']);
  } finally {
    f.close();
  }
});

test('a simulated build’s own walkthrough names the file its worker changed, with an excerpt its diff shows', async () => {
  const f = await fixture();
  try {
    f.state.worker = writes; // the offline simulator writes the Diffmap; nothing overrides it
    const done = await f.build.runTask(f.taskId);
    assert.equal(done.status, 'pr_open');
    const map = done.diffmap!;
    assert.equal(map.headSha, done.headSha);
    assert.deepEqual(map.nodes.map((n) => n.files.map((x) => x.path)), [['index.js']]);
    const stop = map.nodes[0]!;
    // Kept by normalizeDiffmap, so every line is in the real diff: the hunk of the appended line.
    assert.deepEqual(stop.excerpts?.map((e) => [e.path, e.side, e.start, e.end]), [['index.js', 'new', 1, 2]]);
    assert.equal(stop.attention?.kind, 'tradeoff');
    assert.equal(stop.questions?.length, 1);
  } finally {
    f.close();
  }
});

// ---------------------------------------------------------------------------
// Saving the setup command
// ---------------------------------------------------------------------------
test('the server refuses a setup command with shell syntax on create and on update, and saves a plain one', async () => {
  const repo = await gitRepo();
  const instance = createApp({ dbPath: ':memory:' });
  try {
    const { app } = instance;
    const send = (url: string, method: string, body: unknown) =>
      app.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    for (const bad of ['npm ci && npm test', 'npm ci | tee log', 'npm ci; rm -rf /', 'echo $(whoami)', 'echo `id`', 'npm ci > out', '""', "'' ci", 'npm\0ci', 'x'.repeat(SETUP_COMMAND_MAX + 1)]) {
      const res = await send('/api/projects', 'POST', { name: 'P', repoPath: repo, settings: { setupCommand: bad } });
      assert.equal(res.status, 400, bad);
      assert.equal(((await res.json()) as { code: string }).code, 'SETUP_COMMAND', bad);
    }
    assert.equal(instance.store.listProjects().length, 0, 'nothing was created');

    const created = await send('/api/projects', 'POST', { name: 'P', repoPath: repo, settings: { setupCommand: 'npm ci' } });
    assert.equal(created.status, 201);
    const { project } = (await created.json()) as { project: { id: string; settings: { setupCommand: string } } };
    assert.equal(project.settings.setupCommand, 'npm ci');

    const refused = await send(`/api/projects/${project.id}`, 'PATCH', { settings: { setupCommand: 'npm ci || true' } });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /shell metacharacters/);
    const notText = await send(`/api/projects/${project.id}`, 'PATCH', { settings: { setupCommand: 42 } });
    assert.equal(notText.status, 400);
    assert.equal(instance.store.getProject(project.id)!.settings.setupCommand, 'npm ci');

    const quoted = await send(`/api/projects/${project.id}`, 'PATCH', { settings: { setupCommand: "pnpm install --filter 'web app'" } });
    assert.equal(quoted.status, 200);
    assert.equal(instance.store.getProject(project.id)!.settings.setupCommand, "pnpm install --filter 'web app'");
    const cleared = await send(`/api/projects/${project.id}`, 'PATCH', { settings: { setupCommand: '' } });
    assert.equal(cleared.status, 200);
    assert.equal(instance.store.getProject(project.id)!.settings.setupCommand, '');
  } finally {
    instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// parseSetupCommand
// ---------------------------------------------------------------------------
test('parseSetupCommand: empty is none, a plain command is its argv, and everything else is refused', () => {
  assert.equal(parseSetupCommand(''), null);
  assert.equal(parseSetupCommand('   '), null);
  assert.deepEqual(parseSetupCommand('  npm ci  '), ['npm', 'ci']);
  assert.deepEqual(parseSetupCommand("pnpm install --filter 'web app'"), ['pnpm', 'install', '--filter', 'web app']);
  assert.deepEqual(parseSetupCommand(` ${'x'.repeat(SETUP_COMMAND_MAX)} `), ['x'.repeat(SETUP_COMMAND_MAX)], 'the bound is on the trimmed text');
  for (const bad of ['""', "''", '"" ci', 'npm\0ci', 'npm ci \0', 'npm ci && x', 'echo $HOME', 'x'.repeat(SETUP_COMMAND_MAX + 1), 'npm "ci']) {
    assert.throws(() => parseSetupCommand(bad), (err: Error & { code?: string }) => err.code === 'SETUP_COMMAND', JSON.stringify(bad));
  }
  assert.equal(ProjectSettingsSchema.parse({ setupCommand: '  npm ci \n' }).setupCommand, 'npm ci', 'stored trimmed');
});

// ---------------------------------------------------------------------------
// normalizeDiffmap: more diff shapes
// ---------------------------------------------------------------------------
const TWO_HUNKS = [
  'diff --git a/src/b.ts b/src/b.ts',
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -1,2 +1,3 @@',
  ' b1',
  '+b2',
  ' b3',
  '@@ -20,2 +21,3 @@',
  ' b21',
  '+b22',
  ' b23',
  '',
].join('\n');

const RENAMED = ['diff --git a/src/old.ts b/src/new.ts', 'similarity index 90%', 'rename from src/old.ts', 'rename to src/new.ts', '--- a/src/old.ts', '+++ b/src/new.ts', '@@ -1,1 +1,2 @@', ' r1', '+r2', ''].join('\n');

test('normalizeDiffmap: across hunks only the lines shown are kept; a renamed file is found by its new path', () => {
  const diff: CommitDiff = {
    truncated: false,
    files: [file('src/b.ts', TWO_HUNKS), file('src/new.ts', RENAMED, { status: 'renamed', oldPath: 'src/old.ts' })],
  };
  const out = normalizeDiffmap(
    diffmap([
      node({
        excerpts: [
          { path: 'src/b.ts', side: 'new', start: 1, end: 3 }, // first hunk
          { path: 'src/b.ts', side: 'new', start: 3, end: 21 }, // spans the gap between the hunks
          { path: 'src/b.ts', side: 'new', start: 21, end: 23, caption: null }, // second hunk
          { path: 'src/b.ts', side: 'old', start: 20, end: 21 }, // second hunk, old side
          { path: 'src/new.ts', side: 'new', start: 1, end: 2 },
          { path: 'src/new.ts', side: 'old', start: 1, end: 1 },
          { path: 'src/old.ts', side: 'old', start: 1, end: 1 }, // the old name is not a file of the diff
        ],
      }),
    ]),
    diff,
    'h',
  );
  assert.deepEqual(out.nodes[0]!.excerpts, [
    { path: 'src/b.ts', side: 'new', start: 1, end: 3 },
    { path: 'src/b.ts', side: 'new', start: 21, end: 23 },
    { path: 'src/b.ts', side: 'old', start: 20, end: 21 },
    { path: 'src/new.ts', side: 'new', start: 1, end: 2 },
    { path: 'src/new.ts', side: 'old', start: 1, end: 1 },
  ]);
});

test('a model’s headSha is never taken, a null caption keeps its excerpt, and pathological output is bounded', () => {
  const base = { summary: 'S', goals: [], nonGoals: [], mermaidDiagram: 'flowchart LR\n A --> B' };
  for (const headSha of [42, { sha: 'x' }, ['a'], 'deadbeef', null]) {
    const raw = { ...base, headSha, nodes: [{ id: 'n', title: 'T', kind: 'api', summary: 's', files: [], excerpts: [{ path: 'src/a.ts', side: 'new', start: 2, end: 3, caption: null }] }] };
    const parsed = DiffmapSchema.parse({ ...(dropMalformedTourFields(raw) as object), generatedAt: 'now' });
    assert.equal(parsed.headSha, undefined, JSON.stringify(headSha));
    assert.equal(parsed.nodes[0]!.excerpts!.length, 1, 'caption: null is no caption, not a malformed excerpt');
    assert.equal(normalizeDiffmap(parsed, DIFF, 'real').headSha, 'real');
    assert.deepEqual(normalizeDiffmap(parsed, DIFF, 'real').nodes[0]!.excerpts, [{ path: 'src/a.ts', side: 'new', start: 2, end: 3 }]);
  }

  const flood = {
    ...base,
    nodes: Array.from({ length: 500 }, (_, i) => ({
      id: `n${i}`,
      title: 'T',
      kind: 'api',
      summary: 's',
      files: [],
      excerpts: Array.from({ length: 5_000 }, () => ({ path: 'src/long.ts', side: 'new', start: 1, end: 1_000_000 })),
      questions: Array.from({ length: 5_000 }, () => 'q'),
    })),
  };
  const at = Date.now();
  const cleaned = dropMalformedTourFields(flood) as { nodes: { excerpts: unknown[]; questions: unknown[] }[] };
  assert.equal(cleaned.nodes.length, DIFFMAP_LIMITS.maxNodes);
  assert.ok(cleaned.nodes.every((n) => n.excerpts.length < 5_000 && n.questions.length < 5_000));
  const out = normalizeDiffmap(DiffmapSchema.parse({ ...cleaned, generatedAt: 'now' }), DIFF, null);
  assert.equal(out.nodes.length, DIFFMAP_LIMITS.maxNodes);
  assert.equal(out.nodes[0]!.excerpts!.length, DIFFMAP_LIMITS.maxExcerptsPerNode);
  assert.ok(Date.now() - at < 5_000, 'bounded work');
});

// ---------------------------------------------------------------------------
// Worktree setup: lifecycle
// ---------------------------------------------------------------------------
test('a retry after a setup failure runs on the base branch as it is now when the worktree has no work yet', async () => {
  const f = await fixture();
  try {
    const counter = path.join(f.scratch, 'setup-runs');
    // Fails until the base branch has fixed.lock (a broken lockfile, fixed on main).
    f.setSetup(nodeSetup(`require('fs').accessSync('fixed.lock'); require('fs').appendFileSync('${counter}', process.cwd() + String.fromCharCode(10))`));
    f.state.worker = writes;
    const blocked = await f.build.runTask(f.taskId);
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.blockedReason!, /^Worktree setup failed/);
    assert.ok(blocked.worktreePath);

    fs.writeFileSync(path.join(f.repo, 'fixed.lock'), 'ok\n');
    await execBin('git', ['add', 'fixed.lock'], { cwd: f.repo });
    await execBin('git', ['commit', '-q', '-m', 'fix the lockfile'], { cwd: f.repo });
    const mainHead = (await execBin('git', ['rev-parse', 'main'], { cwd: f.repo })).stdout.trim();

    const [blocker] = f.inbox();
    await f.build.resolveInbox(blocker!.id, { chosenOption: 'retry' });
    while (f.build.isTaskRunning(f.taskId)) await new Promise((r) => setTimeout(r, 20));
    const done = f.task();
    assert.equal(done.status, 'pr_open', done.blockedReason ?? '');
    assert.deepEqual(runsOf(counter), [blocked.worktreePath]);
    assert.equal(done.baseSha, mainHead, 'the diff is measured against the base branch as it is now');
    const changed = (await execBin('git', ['diff', '--name-only', `${mainHead}..${done.headSha}`], { cwd: f.repo })).stdout.trim();
    assert.equal(changed, 'index.js');
  } finally {
    f.close();
  }
});

test('a task worktree checked out again (its folder was deleted) is set up again; one that was set up is not', async () => {
  const f = await fixture();
  try {
    const counter = path.join(f.scratch, 'setup-runs');
    f.setSetup(countingSetup(counter));
    f.state.worker = () => {}; // writes nothing: blocked, keeps its branch
    const first = await f.build.runTask(f.taskId);
    assert.equal(first.status, 'blocked');
    assert.equal(runsOf(counter).length, 1);

    fs.rmSync(first.worktreePath!, { recursive: true, force: true });
    const second = await f.build.runTask(f.taskId);
    assert.equal(second.worktreePath, first.worktreePath);
    assert.equal(runsOf(counter).length, 2, 'the fresh checkout was set up');

    await f.build.runTask(f.taskId);
    assert.equal(runsOf(counter).length, 2, 'and is not set up again');
  } finally {
    f.close();
  }
});

test('a setup command added while a task worktree exists is not run in it mid-task', async () => {
  const f = await fixture();
  try {
    f.state.worker = () => {};
    const first = await f.build.runTask(f.taskId);
    assert.ok(first.worktreePath);
    const counter = path.join(f.scratch, 'setup-runs');
    f.setSetup(countingSetup(counter));
    f.state.worker = writes;
    const done = await f.build.runTask(f.taskId);
    assert.equal(done.status, 'pr_open', done.blockedReason ?? '');
    assert.deepEqual(runsOf(counter), []);
  } finally {
    f.close();
  }
});

test('the setup command runs without git credentials, and its large output is vaulted', async () => {
  const f = await fixture();
  const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
  process.env.GH_TOKEN = 'gh-secret';
  process.env.GITHUB_TOKEN = 'github-secret';
  process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  try {
    const seen = path.join(f.scratch, 'env.json');
    f.setSetup(nodeSetup(`const e = process.env; require('fs').writeFileSync('${seen}', JSON.stringify([e.GH_TOKEN, e.GITHUB_TOKEN, e.SSH_AUTH_SOCK])); console.log('x'.repeat(5000))`));
    f.state.worker = writes;
    const done = await f.build.runTask(f.taskId);
    assert.equal(done.status, 'pr_open', done.blockedReason ?? '');
    assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), [null, null, null]);
    const [event] = f.events('verification').filter((e) => e.text.startsWith('Worktree setup'));
    const data = event!.data as { passed: boolean; vaultHandle: string | null };
    assert.equal(data.passed, true);
    assert.ok(data.vaultHandle, 'the output was vaulted');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    f.close();
  }
});

// ---------------------------------------------------------------------------
// Diffmap tab helpers
// ---------------------------------------------------------------------------
test('Diffmap tab: excerpt rows, the diff they are read from, and staleness', () => {
  const patch = parseFilePatch(TWO_HUNKS);
  assert.deepEqual(excerptRows(patch, 'new', 1, 3), [
    { line: 1, text: 'b1', change: 'ctx' },
    { line: 2, text: 'b2', change: 'add' },
    { line: 3, text: 'b3', change: 'ctx' },
  ]);
  assert.deepEqual(excerptRows(patch, 'old', 20, 21)?.map((r) => r.line), [20, 21]);
  assert.equal(excerptRows(patch, 'new', 3, 21), null, 'the gap between hunks is not shown');
  assert.equal(excerptRows(patch, 'new', 3, 2), null, 'an inverted range has no rows');
  assert.equal(excerptRows(patch, 'new', 99, 99), null);

  const map = (headSha: string | null | undefined) => ({ ...diffmap([]), ...(headSha === undefined ? {} : { headSha }) }) as Diffmap;
  const loaded = (headSha: string | null) => ({ headSha, files: [] }) as unknown as TaskDiff;
  assert.equal(excerptDiff(map('h1'), loaded('h1'))?.headSha, 'h1');
  assert.equal(excerptDiff(map('h1'), loaded('h2')), null, 'a diff of another commit');
  assert.equal(excerptDiff(map('h1'), loaded(null)), null, 'a diff whose commit is unknown is not the walkthrough’s');
  assert.equal(excerptDiff(map('h1'), null), null);
  assert.equal(excerptDiff(map(undefined), loaded('h2'))?.headSha, 'h2', 'a walkthrough stored without its head takes the loaded diff');
  assert.equal(excerptDiff(map(null), loaded(null))?.headSha, null);

  assert.equal(diffmapStale(map('h1'), 'h2'), true);
  assert.equal(diffmapStale(map('h1'), 'h1'), false);
  assert.equal(diffmapStale(map('h1'), null), false);
  assert.equal(diffmapStale(map(undefined), 'h2'), false);
});
