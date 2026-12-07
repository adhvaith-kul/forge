import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agent, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { assertResolvesToLoopback, BuildOrchestrator, createWorkspaceTools, runVerificationSuite } from '#build';
import { ContextEngine } from '#context';
import {
  createTaskWorktree,
  execBin,
  GitHubClient,
  initRepo,
  readRepoBlueprintFiles,
  removeTaskWorktree,
  scrubbedEnv,
  writeBlueprintToRepo,
  type GitCommand,
} from '#git';
import { DefaultRuntimeRegistry, runAcpClientTurn, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import { MAX_MEMORY_MD_BYTES, type ProviderKind } from '#shared';
import { openDatabase, Store } from '#store';
import { StudioService } from '#studio';
import { createApp } from '../apps/server/src/app.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function tmpDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function gitRepo(prefix: string): Promise<string> {
  const dir = tmpDir(prefix);
  await initRepo(dir, 'main');
  await execBin('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await execBin('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const v = 1;\n');
  await execBin('git', ['add', '-A'], { cwd: dir });
  await execBin('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function setup() {
  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  return { store, context };
}

/** Wraps the offline runtime: records every request, lets a test override tier or the worker turn. */
function recordingRuntime(opts: {
  tier?: 'owned' | 'managed_cli';
  worker?: (req: RuntimeTurnRequest) => Promise<{ text?: string; externalSessionId?: string } | void>;
} = {}) {
  const inner = new DefaultRuntimeRegistry();
  const calls: RuntimeTurnRequest[] = [];
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p: ProviderKind) => inner.familyOf(p),
    tierOf: (p: ProviderKind) => opts.tier ?? inner.tierOf(p),
    runTurn: async (req) => {
      calls.push(req);
      const isWorker = req.permissionPolicy === 'workspace_write';
      const custom = isWorker && opts.worker ? await opts.worker(req) : undefined;
      const res = await inner.runTurn(req);
      return { ...res, ...(custom?.text ? { text: custom.text } : {}), ...(custom?.externalSessionId ? { externalSessionId: custom.externalSessionId } : {}) };
    },
  };
  const workerCalls = () => calls.filter((c) => c.permissionPolicy === 'workspace_write');
  return { runtime, calls, workerCalls };
}

class FakeGitHub extends GitHubClient {
  authenticated = true;
  prHead = 'a'.repeat(40);
  state: 'OPEN' | 'MERGED' = 'OPEN';
  mergeCalls: Array<{ prNumber: number; headSha: string }> = [];
  override async isAuthenticated() {
    return this.authenticated ? { available: true } : { available: false, reason: 'not logged in' };
  }
  override async getPullRequest() {
    return { ok: true as const, pr: { id: 'PR_1', state: this.state, headSha: this.prHead, baseBranch: 'main', baseSha: 'f'.repeat(40), queued: false, hasQueue: false, autoMerge: false } };
  }
  override mergeCommand(cwd: string, prNumber: number, headSha: string): GitCommand {
    this.mergeCalls.push({ prNumber, headSha });
    this.state = 'MERGED';
    return { bin: 'git', args: ['--version'], cwd };
  }
}

// ---------------------------------------------------------------------------
// Blocker 5: approved-only Blueprint consumption
// ---------------------------------------------------------------------------
test('Approved-only Blueprint: store, MCP, worker brief and handoff never see unapproved draft edits', async () => {
  const { app, store, context, mcpRegistry, build } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'BP', repoPath: '/tmp/al-approved-only-nonexistent' });
  const spec = store.upsertBlueprintDoc({ projectId: project.id, kind: 'spec', slug: 'pay', title: 'Payments', content: 'APPROVED_TEXT use idempotency keys', authorId: 'h', approve: true });
  store.upsertBlueprintDoc({ projectId: project.id, kind: 'spec', slug: 'pay', title: 'Payments', content: 'DRAFT_SECRET drop idempotency', authorId: 'agent:pm' });
  store.upsertBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'Memory', content: '# Memory\n- APPROVED_MEMORY', authorId: 'h', approve: true });
  store.upsertBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'Memory', content: '# Memory\n- DRAFT_MEMORY', authorId: 'h' });

  // Store accessors return the exact approved snapshot.
  const approved = store.getApprovedBlueprintContent(spec.id)!;
  assert.equal(approved.version, 1);
  assert.equal(approved.content, 'APPROVED_TEXT use idempotency keys');
  assert.ok(store.listApprovedBlueprintDocs(project.id).every((d) => !d.content.includes('DRAFT')));
  assert.equal(store.searchApprovedBlueprint(project.id, 'DRAFT_SECRET').length, 0);
  assert.equal(store.searchApprovedBlueprint(project.id, 'APPROVED_TEXT').length, 1);
  assert.equal(store.searchBlueprint(project.id, 'DRAFT_SECRET').length, 1, 'the human UI search still sees drafts');

  // MCP blueprint_read / blueprint_search.
  const task = store.createTask({ projectId: project.id, title: 'T' });
  const { token } = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: 'agent:w' });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await app.request(`/mcp/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return ((await res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
  };
  const read = await call('blueprint_read', { kind: 'spec', slug: 'pay' });
  assert.ok(read.includes('APPROVED_TEXT') && !read.includes('DRAFT_SECRET'), read);
  assert.ok(!(await call('blueprint_read', { kind: 'memory', slug: 'memory' })).includes('DRAFT_MEMORY'));
  assert.ok(!(await call('blueprint_search', { query: 'DRAFT_SECRET' })).includes('spec/pay'));
  assert.ok((await call('blueprint_search', { query: 'APPROVED_TEXT' })).includes('spec/pay'));

  // HandoffCompiler.
  const session = context.ensureSession({ projectId: project.id, agentRole: 'x', scopeType: 'project', scopeId: project.id, provider: 'fake', model: 'm', tier: 'owned' });
  const brief = context.previewHandoff(session.id).compiledBrief;
  assert.ok(brief.includes('APPROVED_MEMORY') && !brief.includes('DRAFT_MEMORY'));

  // Build worker brief.
  void build;
  const rec = recordingRuntime();
  const orchestrator = new BuildOrchestrator({ store, runtime: rec.runtime, context });
  await orchestrator.runTask(task.id);
  const workerPrompt = rec.workerCalls()[0]!.messages.map((m) => m.content).join('\n');
  assert.ok(workerPrompt.includes('APPROVED_TEXT') && workerPrompt.includes('APPROVED_MEMORY'));
  assert.ok(!workerPrompt.includes('DRAFT_SECRET') && !workerPrompt.includes('DRAFT_MEMORY'));

  // Approving the draft re-indexes the approved search to the new snapshot.
  store.approveBlueprintDoc(spec.id);
  assert.equal(store.searchApprovedBlueprint(project.id, 'DRAFT_SECRET').length, 1);
  assert.equal(store.searchApprovedBlueprint(project.id, 'APPROVED_TEXT').length, 0);
});

// ---------------------------------------------------------------------------
// Blocker 3: symlink & path-escape protection
// ---------------------------------------------------------------------------
test('Blueprint sync rejects .., absolute and symlink-escaping blueprintDir / files', () => {
  const repo = tmpDir('al-bp-escape-');
  const outside = tmpDir('al-bp-outside-');
  try {
    const doc = { kind: 'spec' as const, slug: 'x', title: 'X', content: '# X', version: 1, approvedVersion: 1 };
    for (const bad of ['../escape', 'a/../../escape', outside, '/etc', '']) {
      assert.throws(() => writeBlueprintToRepo(repo, bad, doc), /BLUEPRINT_PATH_ESCAPE/, bad);
      assert.throws(() => readRepoBlueprintFiles(repo, bad), /BLUEPRINT_PATH_ESCAPE/, bad);
    }

    // A symlinked blueprint dir pointing outside the repo.
    fs.symlinkSync(outside, path.join(repo, '.linked'));
    assert.throws(() => writeBlueprintToRepo(repo, '.linked', doc), /BLUEPRINT_PATH_ESCAPE/);
    assert.throws(() => readRepoBlueprintFiles(repo, '.linked'), /BLUEPRINT_PATH_ESCAPE/);
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written outside the repo');

    // A symlinked kind directory / file inside a real blueprint dir.
    fs.mkdirSync(path.join(repo, '.assembly-line'));
    fs.symlinkSync(outside, path.join(repo, '.assembly-line', 'spec'));
    assert.throws(() => writeBlueprintToRepo(repo, '.assembly-line', doc), /BLUEPRINT_PATH_ESCAPE/);
    fs.unlinkSync(path.join(repo, '.assembly-line', 'spec'));
    fs.writeFileSync(path.join(outside, 'secret.md'), '# leaked secret');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(repo, '.assembly-line', 'memory.md'));
    assert.throws(() => readRepoBlueprintFiles(repo, '.assembly-line'), /BLUEPRINT_PATH_ESCAPE/);
    assert.throws(
      () => writeBlueprintToRepo(repo, '.assembly-line', { ...doc, kind: 'memory', slug: 'memory' }),
      /BLUEPRINT_PATH_ESCAPE/,
    );
    assert.equal(fs.readFileSync(path.join(outside, 'secret.md'), 'utf8'), '# leaked secret');

    // A safe nested relative dir still works.
    fs.unlinkSync(path.join(repo, '.assembly-line', 'memory.md'));
    assert.equal(writeBlueprintToRepo(repo, 'docs/al', doc), path.join('docs', 'al', 'spec', 'x.md'));
    assert.equal(readRepoBlueprintFiles(repo, 'docs/al').length, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Worktrees: a symlinked .assembly-line-worktrees or an outside worktreePath is refused', async () => {
  const repo = await gitRepo('al-wt-escape-');
  const outside = tmpDir('al-wt-outside-');
  try {
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep me');
    const refused = async (worktreePath: string) => {
      const res = await removeTaskWorktree({ repoPath: repo, worktreePath, branch: 'al/tsk_1' }, null);
      assert.equal(res.removed, false);
      return (res as { why: string }).why;
    };
    assert.match(await refused(outside), /worktrees folder/);
    assert.match(await refused(path.join(repo, '.assembly-line-worktrees', '..', '..')), /worktrees folder/);
    assert.ok(fs.existsSync(path.join(outside, 'precious.txt')));

    fs.symlinkSync(outside, path.join(repo, '.assembly-line-worktrees'));
    await assert.rejects(createTaskWorktree(repo, 'tsk_1', 'main'), /WORKTREE_SAFETY/);
    assert.match(await refused(path.join(repo, '.assembly-line-worktrees', 'tsk_1')), /WORKTREE_SAFETY/);
    assert.ok(fs.existsSync(path.join(outside, 'precious.txt')));
    fs.unlinkSync(path.join(repo, '.assembly-line-worktrees'));

    // Normal lifecycle still works, and worktrees stay out of the founder's git status.
    const wt = await createTaskWorktree(repo, 'tsk_1', 'main');
    assert.ok(wt.worktreePath.startsWith(path.join(repo, '.assembly-line-worktrees') + path.sep));
    assert.equal((await execBin('git', ['status', '--porcelain'], { cwd: repo })).stdout.trim(), '');
    assert.deepEqual(await removeTaskWorktree({ repoPath: repo, worktreePath: wt.worktreePath, branch: wt.branch }, wt.headSha), { removed: true });
    assert.equal(fs.existsSync(wt.worktreePath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Tier 1 workspace tools are jailed inside realpath(workCwd)', async () => {
  const work = tmpDir('al-jail-');
  const outside = tmpDir('al-jail-outside-');
  try {
    const tools = Object.fromEntries(createWorkspaceTools(work).map((t) => [t.name, t]));
    const run = async (name: string, args: Record<string, unknown>) => tools[name]!.execute(args);

    assert.match(await run('write_file', { path: 'src/a.ts', content: 'export const a = 1;\n' }), /Wrote/);
    assert.equal(await run('read_file', { path: 'src/a.ts' }), 'export const a = 1;\n');
    assert.ok((await run('list_files', {})).includes('src/a.ts'));

    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
    fs.symlinkSync(outside, path.join(work, 'link'));
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(work, 'file-link'));
    fs.mkdirSync(path.join(work, '.git'));
    for (const [name, args] of [
      ['read_file', { path: '../etc/passwd' }],
      ['read_file', { path: '/etc/passwd' }],
      ['read_file', { path: 'link/secret.txt' }],
      ['read_file', { path: 'file-link' }],
      ['write_file', { path: 'link/pwn.txt', content: 'x' }],
      ['write_file', { path: 'file-link', content: 'x' }],
      ['write_file', { path: '.git/hooks/pre-commit', content: 'x' }],
      ['write_file', { path: 'src/../../escape.txt', content: 'x' }],
      ['list_files', { path: 'link' }],
      ['list_files', { path: '..' }],
    ] as const) {
      await assert.rejects(Promise.resolve().then(() => run(name, args)), /WORKSPACE_/, `${name} ${JSON.stringify(args)}`);
    }
    assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'top secret');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Tier 1 (owned) build workers receive the jailed file tools and can actually change code', async () => {
  const repo = await gitRepo('al-tier1-');
  try {
    const { store, context } = setup();
    const rec = recordingRuntime({
      worker: async (req) => {
        const write = req.tools!.find((t) => t.name === 'write_file')!;
        await write.execute({ path: 'feature.js', content: 'export const feature = true;\n' });
      },
    });
    const build = new BuildOrchestrator({ store, runtime: rec.runtime, context });
    const project = store.createProject({ name: 'T1', repoPath: repo });
    const task = store.createTask({ projectId: project.id, title: 'Add feature' });
    const built = await build.runTask(task.id);
    assert.deepEqual(rec.workerCalls()[0]!.tools!.map((t) => t.name).sort(), ['context_query', 'edit_file', 'list_files', 'read_file', 'request_decision', 'run_command', 'write_file']);
    assert.deepEqual(built.changedFiles, ['feature.js']);
    assert.match(built.headSha ?? '', /^[0-9a-f]{40}$/);
    // Reviewer & diffmap turns are read-only and run in the worktree, never the primary checkout.
    const readOnly = rec.calls.filter((c) => c.permissionPolicy === 'read_only');
    assert.equal(readOnly.length, 2);
    assert.ok(readOnly.every((c) => c.cwd === built.worktreePath && c.tools === undefined));
    assert.ok(!fs.existsSync(path.join(repo, 'feature.js')), 'primary checkout untouched before merge');
    // The fake reviewer is the same "family" as the fake worker: flagged, never a silent cross-family pass.
    assert.ok(built.reviews[0]!.findings.some((f) => f.severity === 'warning' && /NOT a cross-family gate/.test(f.message)));

    // Local (non-GitHub) merge really merges the reviewed commit into main.
    const signoff = store.listInbox(project.id).find((i) => i.kind === 'signoff')!;
    await build.resolveInbox(signoff.id, { chosenOption: 'merge', headSha: built.headSha });
    assert.equal(store.getTask(task.id)!.status, 'merged');
    assert.equal(fs.readFileSync(path.join(repo, 'feature.js'), 'utf8'), 'export const feature = true;\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Blocker 2: merge, task & inbox integrity
// ---------------------------------------------------------------------------
test('mergeTask: status guard, gh auth/head-commit enforcement, never deletes the worktree on failure', async () => {
  const repo = await gitRepo('al-merge-');
  try {
    const { store, context } = setup();
    const github = new FakeGitHub();
    const build = new BuildOrchestrator({ store, runtime: new DefaultRuntimeRegistry(), context, github });
    const project = store.createProject({ name: 'GH', repoPath: repo, githubRepo: 'founder/app' });

    for (const status of ['backlog', 'ready', 'building', 'merged'] as const) {
      const t = store.createTask({ projectId: project.id, title: `S ${status}`, status });
      await assert.rejects(build.mergeTask(t.id, { headSha: null }), /TASK_NOT_MERGEABLE|TASK_ALREADY_RUNNING/, status);
    }
    const blocked = store.createTask({ projectId: project.id, title: 'Blocked', status: 'blocked' });
    await assert.rejects(build.mergeTask(blocked.id, { headSha: null }), /TASK_NOT_MERGEABLE/);

    const wt = await createTaskWorktree(repo, 'tsk_gh', 'main');
    const reviewed = wt.headSha;
    const task = store.createTask({ projectId: project.id, title: 'PR task' });
    store.updateTask(task.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, prNumber: 7, headSha: reviewed });

    // GitHub-backed but gh is not authenticated → hard failure, nothing faked.
    github.authenticated = false;
    await assert.rejects(build.mergeTask(task.id, { headSha: reviewed }), /GH_NOT_AUTHENTICATED/);
    assert.equal(store.getTask(task.id)!.status, 'pr_open');
    assert.ok(fs.existsSync(wt.worktreePath));
    github.authenticated = true;

    // An unreviewed commit was pushed to the PR → refuse.
    github.prHead = 'b'.repeat(40);
    await assert.rejects(build.mergeTask(task.id, { headSha: reviewed }), /PR_HEAD_MISMATCH/);
    assert.equal(github.mergeCalls.length, 0);
    assert.ok(fs.existsSync(wt.worktreePath));

    // GitHub-backed with no PR at all → refuse instead of a fake local "merge".
    const noPr = store.createTask({ projectId: project.id, title: 'No PR' });
    store.updateTask(noPr.id, { status: 'pr_open', headSha: reviewed });
    await assert.rejects(build.mergeTask(noPr.id, { headSha: reviewed }), /PR_MISSING/);

    // Happy path names the reviewed sha to GitHub.
    github.prHead = reviewed;
    const merged = await build.mergeTask(task.id, { headSha: reviewed });
    assert.equal(merged.status, 'merged');
    assert.deepEqual(github.mergeCalls, [{ prNumber: 7, headSha: reviewed }]);
    assert.equal(fs.existsSync(wt.worktreePath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveInbox: open-only, option allowlist, dismiss never merges, only signoff/blocker kinds merge', async () => {
  const { store, context } = setup();
  const github = new FakeGitHub();
  const build = new BuildOrchestrator({ store, runtime: new DefaultRuntimeRegistry(), context, github });
  const repo = await gitRepo('al-inbox-');
  const project = store.createProject({ name: 'I', repoPath: repo });
  const task = store.createTask({ projectId: project.id, title: 'T' });
  store.updateTask(task.id, { status: 'pr_open' });
  const signoff = () =>
    store.createInboxItem({
      projectId: project.id,
      kind: 'signoff',
      title: 'Ready',
      body: '',
      entityType: 'task',
      entityId: task.id,
      options: [{ id: 'merge', label: 'Merge', consequence: '' }, { id: 'request_changes', label: 'Changes', consequence: '' }],
      requestedBy: 'agent:reviewer:x',
    });

  // Dismissing a sign-off — even with chosenOption 'merge' — never merges.
  const s1 = signoff();
  const dismissed = await build.resolveInbox(s1.id, { chosenOption: 'merge', dismiss: true });
  assert.equal(dismissed.status, 'dismissed');
  assert.equal(dismissed.chosenOption, null);
  assert.equal(store.getTask(task.id)!.status, 'pr_open');

  // Already resolved/dismissed items are immutable.
  await assert.rejects(build.resolveInbox(s1.id, { chosenOption: 'merge' }), /INBOX_NOT_OPEN/);

  // Options must come from the item itself.
  const s2 = signoff();
  await assert.rejects(build.resolveInbox(s2.id, { chosenOption: 'override_merge' }), /INBOX_BAD_OPTION/);
  await assert.rejects(build.resolveInbox(s2.id, {}), /INBOX_BAD_OPTION/);
  assert.equal(store.getInboxItem(s2.id)!.status, 'open');

  // An agent-raised decision offering a "merge" option can never merge.
  const decision = store.createInboxItem({
    projectId: project.id,
    kind: 'decision',
    title: 'Sneaky',
    body: '',
    entityType: 'task',
    entityId: task.id,
    options: [{ id: 'merge', label: 'Merge it', consequence: '' }],
    requestedBy: `agent:worker:${task.id}`,
  });
  await build.resolveInbox(decision.id, { chosenOption: 'merge' });
  assert.equal(store.getTask(task.id)!.status, 'pr_open');

  // A failing merge leaves the sign-off open (here: a PR exists but no reviewed head was recorded).
  store.updateTask(task.id, { prNumber: 5 });
  await assert.rejects(build.resolveInbox(s2.id, { chosenOption: 'merge', headSha: null }), /TASK_HEAD_UNKNOWN/);
  assert.equal(store.getInboxItem(s2.id)!.status, 'open');
  assert.equal(store.getTask(task.id)!.status, 'pr_open');

  // With the reviewed head recorded (and matching the PR), the sign-off merges and resolves.
  store.updateTask(task.id, { headSha: github.prHead });
  const resolved = await build.resolveInbox(s2.id, { chosenOption: 'merge', headSha: github.prHead, note: 'ok' });
  assert.deepEqual([resolved.status, resolved.chosenOption, resolved.resolutionNote, resolved.resolvedBy], ['resolved', 'merge', 'ok', 'human:local']);
  assert.equal(store.getTask(task.id)!.status, 'merged');
  fs.rmSync(repo, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Blocker 6: concurrent build lock, error recovery, retry/rework
// ---------------------------------------------------------------------------
test('runTask: concurrent runs are rejected, crashes block the task, and only ready/blocked tasks start', async () => {
  const { store, context } = setup();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let crash = false;
  const rec = recordingRuntime({
    worker: async () => {
      if (crash) throw new Error('JSON parse explosion');
      await gate;
    },
  });
  const build = new BuildOrchestrator({ store, runtime: rec.runtime, context });
  const project = store.createProject({ name: 'C', repoPath: '/tmp/al-concurrency-nonexistent' });
  const task = store.createTask({ projectId: project.id, title: 'T' });

  const first = build.runTask(task.id);
  await assert.rejects(build.runTask(task.id), /TASK_ALREADY_RUNNING/);
  release();
  assert.equal((await first).status, 'pr_open');
  await assert.rejects(build.runTask(task.id), /TASK_NOT_RUNNABLE/);

  crash = true;
  const doomed = store.createTask({ projectId: project.id, title: 'Doomed' });
  await assert.rejects(build.runTask(doomed.id), /JSON parse explosion/);
  const after = store.getTask(doomed.id)!;
  assert.equal(after.status, 'blocked');
  assert.match(after.blockedReason ?? '', /worker turn: JSON parse explosion/);
  assert.equal(build.isTaskRunning(doomed.id), false, 'lock released in finally');

  // A task stranded mid-build by a previous process is recovered to blocked.
  const stranded = store.createTask({ projectId: project.id, title: 'Stranded', status: 'reviewing' });
  assert.deepEqual(build.recoverInterruptedTasks(), [stranded.id]);
  assert.equal(store.getTask(stranded.id)!.status, 'blocked');
});

test('Inbox retry / rework re-run the worker with check errors or reviewer findings as feedback', async () => {
  const repo = await gitRepo('al-retry-');
  try {
    const { store, context } = setup();
    // Every run changes a file: a run that changes none stops before its checks.
    const rec = recordingRuntime({ worker: async (req) => fs.appendFileSync(path.join(req.cwd!, 'index.js'), '// more\n') });
    const build = new BuildOrchestrator({ store, runtime: rec.runtime, context });
    const marker = path.join(repo, 'ok.flag');
    const project = store.createProject({
      name: 'R',
      repoPath: repo,
      settings: { checkCommands: [`node -e "process.exit(require('fs').existsSync('${marker}') ? 0 : 3)"`] },
    });
    const task = store.createTask({ projectId: project.id, title: 'Quick fix', track: 'quick' });

    const failed = await build.runTask(task.id);
    assert.equal(failed.status, 'blocked');
    const blocker = store.listInbox(project.id).find((i) => i.kind === 'blocker' && i.entityId === task.id)!;
    assert.ok(blocker.options.some((o) => o.id === 'retry'));

    fs.writeFileSync(marker, '');
    await build.resolveInbox(blocker.id, { chosenOption: 'retry', note: 'Check the flag file' });
    const retried = store.getTask(task.id)!;
    assert.equal(retried.status, 'pr_open');
    const retryPrompt = rec.workerCalls()[1]!.messages.map((m) => m.content).join('\n');
    assert.ok(retryPrompt.includes('failed verification') && retryPrompt.includes('Failed (exit 3)') && retryPrompt.includes('Check the flag file'));
    // The retry continued in the same worktree.
    assert.equal(rec.workerCalls()[1]!.cwd, rec.workerCalls()[0]!.cwd);

    // Founder "request changes" on the sign-off → rework with the note.
    const signoff = store.listInbox(project.id).find((i) => i.kind === 'signoff' && i.entityId === task.id)!;
    await build.resolveInbox(signoff.id, { chosenOption: 'request_changes', note: 'Rename the flag' });
    assert.ok(rec.workerCalls()[2]!.messages.at(-1)!.content.includes('Rename the flag'));
    assert.equal(store.getTask(task.id)!.status, 'pr_open');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Blocker 4 + Warning 7: ACP permission policy & stop reasons
// ---------------------------------------------------------------------------
function permissionAgent(kind: string | undefined, stopReason = 'end_turn', more: Record<string, unknown> = {}) {
  const outcomes: unknown[] = [];
  const app = agent({ name: 'perm-agent' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: 's1' }))
    .onRequest('session/prompt', async (ctx) => {
      const perm = await ctx.client.request('session/request_permission', {
        sessionId: ctx.params.sessionId,
        toolCall: { toolCallId: 't1', title: 'Some tool', ...(kind ? { kind } : {}), ...more },
        options: [
          { optionId: 'once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'rej', name: 'Reject', kind: 'reject_once' },
        ],
      } as never);
      outcomes.push(perm.outcome);
      return { stopReason } as never;
    });
  return { app, outcomes };
}

test('ACP: read_only (the default) rejects mutating/executing tools; workspace_write allows them', async () => {
  const req = (over: Partial<RuntimeTurnRequest> = {}) =>
    ({ provider: 'claude-acp', model: 'x', systemPrompt: 's', messages: [{ role: 'user', content: 'hi' }], ...over }) as RuntimeTurnRequest;
  const decide = async (kind: string | undefined, over: Partial<RuntimeTurnRequest> = {}, more: Record<string, unknown> = {}) => {
    const a = permissionAgent(kind, 'end_turn', more);
    await runAcpClientTurn(a.app, req(over), '/tmp');
    return a.outcomes[0];
  };
  for (const kind of ['edit', 'delete', 'move', 'execute', 'fetch', 'other', undefined]) {
    assert.deepEqual(await decide(kind), { outcome: 'selected', optionId: 'rej' }, String(kind));
  }
  for (const kind of ['read', 'search', 'think']) {
    assert.deepEqual(await decide(kind), { outcome: 'selected', optionId: 'once' }, kind);
  }
  // workspace_write: an edit inside the worktree is allowed; one that names no path is refused (fail closed).
  assert.deepEqual(await decide('edit', { permissionPolicy: 'workspace_write' }, { locations: [{ path: 'src/a.ts' }] }), { outcome: 'selected', optionId: 'once' });
  assert.deepEqual(await decide('edit', { permissionPolicy: 'workspace_write' }), { outcome: 'selected', optionId: 'rej' });
  assert.deepEqual(await decide('execute', { permissionPolicy: 'workspace_write' }), { outcome: 'selected', optionId: 'once' });
  assert.deepEqual(await decide('execute', { permissionPolicy: 'read_only' }), { outcome: 'selected', optionId: 'rej' });

  // Cancelled / refused turns are failures, not successful answers.
  for (const stop of ['cancelled', 'refusal']) {
    await assert.rejects(runAcpClientTurn(permissionAgent('read', stop).app, req(), '/tmp'), /ACP_TURN_NOT_COMPLETED/);
  }
});

// ---------------------------------------------------------------------------
// Warning 7: compiled handoff injection + ACP session continuity
// ---------------------------------------------------------------------------
test('Context continuity: externalSessionId persists and resumes; rotation clears it and injects the compiled brief', async () => {
  const { store, context } = setup();
  let n = 0;
  const rec = recordingRuntime({ tier: 'managed_cli', worker: async () => ({ externalSessionId: `ext-${++n}` }) });
  const build = new BuildOrchestrator({ store, runtime: rec.runtime, context });
  const project = store.createProject({ name: 'K', repoPath: '/tmp/al-continuity-nonexistent' });
  const task = store.createTask({ projectId: project.id, title: 'Continuity' });
  const session = () => store.findSession(project.id, 'task', task.id, `worker:${task.id}`)!;
  const rework = async () => {
    const signoff = store.listInbox(project.id).find((i) => i.kind === 'signoff' && i.entityId === task.id)!;
    await build.resolveInbox(signoff.id, { chosenOption: 'request_changes', note: 'again' });
  };

  await build.runTask(task.id);
  assert.equal(rec.workerCalls()[0]!.externalSessionId, undefined);
  assert.equal(session().externalSessionId, 'ext-1');

  await rework();
  assert.equal(rec.workerCalls()[1]!.externalSessionId, 'ext-1', 'resumes the persisted ACP session');
  assert.equal(session().externalSessionId, 'ext-2');

  context.rotateHandoff(session().id);
  assert.equal(session().externalSessionId, null);
  const epoch = context.buildEpochContext(session().id, { excludeCategories: ['system'] });
  assert.ok(epoch.compiledBrief?.includes('Compiled Handoff Brief'));

  await rework();
  const third = rec.workerCalls()[2]!;
  assert.equal(third.externalSessionId, undefined, 'a rotated session starts fresh');
  assert.ok(third.messages[0]!.content.includes('Compiled Handoff Brief'), 'the compiled brief is fed into the next prompt');
});

test('buildEpochContext feeds live items in full and pruned items as vault pointers', () => {
  const { store, context } = setup();
  const project = store.createProject({ name: 'E', repoPath: '/tmp/al-epoch' });
  const s = context.ensureSession({ projectId: project.id, agentRole: 'w', scopeType: 'task', scopeId: 't', provider: 'fake', model: 'm', tier: 'owned' });
  context.recordItem({ sessionId: s.id, category: 'system', label: 'Sys', content: 'SYSTEM_PROMPT' });
  context.recordItem({ sessionId: s.id, category: 'tools', label: 'old log', content: 'OLD_LOG '.repeat(200) });
  context.recordItem({ sessionId: s.id, category: 'conversation', label: 'report', content: 'LIVE_REPORT' });
  const tool = store.listContextItems(s.id).find((i) => i.label === 'old log')!;
  context.pruneItem(s.id, tool.id);

  const epoch = context.buildEpochContext(s.id, { excludeCategories: ['system'] });
  assert.ok(!epoch.text.includes('SYSTEM_PROMPT'));
  assert.ok(epoch.text.includes('LIVE_REPORT'));
  assert.ok(!epoch.text.includes('OLD_LOG'));
  assert.match(epoch.text, /Pruned: old log · retrieve via context_query\(handle="vlt_/);
  assert.equal(epoch.items.find((i) => i.label === 'old log')!.pruned, true);
});

test('Studio: Tier 2 specialists get a per-turn MCP session and persist/resume their ACP session', async () => {
  const { store, context } = setup();
  const inner = new DefaultRuntimeRegistry();
  const seen: RuntimeTurnRequest[] = [];
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: () => 'managed_cli',
    runTurn: async (req) => {
      seen.push(req);
      return { ...(await inner.runTurn(req)), externalSessionId: 'studio-ext' };
    },
  };
  const opened: string[] = [];
  const closed: string[] = [];
  const studio = new StudioService({
    store,
    runtime,
    context,
    createMcpSession: (req) => {
      opened.push(`${req.initiativeId}:${req.actor}`);
      return { url: 'http://127.0.0.1:9/mcp/t', token: 't', close: () => void closed.push(req.actor) };
    },
  });
  const project = store.createProject({ name: 'S', repoPath: '/tmp/al-studio-nonexistent' });
  const ini = studio.createInitiative({ projectId: project.id, title: 'I', intent: 'x' });
  await studio.sendMessage({ initiativeId: ini.id, text: '@pm hi' });
  await studio.sendMessage({ initiativeId: ini.id, text: '@pm again' });
  assert.deepEqual(opened, [`${ini.id}:agent:pm`, `${ini.id}:agent:pm`]);
  assert.deepEqual(closed, ['agent:pm', 'agent:pm']);
  assert.equal(seen[0]!.mcpServerUrl, 'http://127.0.0.1:9/mcp/t');
  assert.equal(seen[0]!.permissionPolicy, 'read_only');
  assert.equal(seen[0]!.externalSessionId, undefined);
  assert.equal(seen[1]!.externalSessionId, 'studio-ext');

  // A challenge on the simulator is explicitly flagged, never presented as cross-family.
  const { report } = await studio.runChallengePass(ini.id);
  assert.ok(report.warnings.some((w) => /NOT a cross-family gate/.test(w)));
});

// ---------------------------------------------------------------------------
// Warning 8: memory cap before write + real memory_propose apply
// ---------------------------------------------------------------------------
test('memory.md: cap enforced before SQLite; accepted memory_propose is appended and synced to the repo', async () => {
  const repo = tmpDir('al-memory-');
  try {
    const { app, store, mcpRegistry, build, studio } = createApp({ dbPath: ':memory:' });
    const project = store.createProject({ name: 'Mem', repoPath: repo });
    const task = store.createTask({ projectId: project.id, title: 'T' });

    // Oversized memory never reaches SQLite (store) nor git (studio), and is never swallowed.
    const huge = 'x'.repeat(MAX_MEMORY_MD_BYTES + 1);
    assert.throws(() => store.upsertBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'M', content: huge, authorId: 'h' }), /MEMORY_CAP_EXCEEDED/);
    assert.throws(() => studio.saveBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'M', content: huge }), /MEMORY_CAP_EXCEEDED/);
    assert.equal(store.getBlueprintDocBySlug(project.id, 'memory', 'memory'), undefined);
    assert.equal(fs.existsSync(path.join(repo, '.assembly-line', 'memory.md')), false);

    studio.saveBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'Memory', content: '# Memory\n- Keep modules flat.' });
    const { token } = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: 'agent:worker:t' });
    const propose = async (convention: string) => {
      await app.request(`/mcp/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_propose', arguments: { convention, rationale: 'because' } } }),
      });
      return store.listInbox(project.id).find((i) => i.payload?.type === 'memory_proposal' && i.payload.convention === convention)!;
    };

    const item = await propose('Always pass idempotency keys to payment calls');
    await build.resolveInbox(item.id, { chosenOption: 'add_memory' });
    const mem = store.getApprovedBlueprintDocBySlug(project.id, 'memory', 'memory')!;
    assert.ok(mem.content.includes('- Keep modules flat.') && mem.content.includes('- Always pass idempotency keys to payment calls'));
    assert.ok(fs.readFileSync(path.join(repo, '.assembly-line', 'memory.md'), 'utf8').includes('Always pass idempotency keys'));

    // Rejecting leaves memory alone.
    const rejected = await propose('Use tabs');
    await build.resolveInbox(rejected.id, { chosenOption: 'reject' });
    assert.ok(!store.getApprovedBlueprintDocBySlug(project.id, 'memory', 'memory')!.content.includes('Use tabs'));

    // An accept that would overflow the cap fails loudly and leaves the item open.
    studio.saveBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'Memory', content: `# Memory\n${'y'.repeat(MAX_MEMORY_MD_BYTES - 200)}` });
    const overflow = await propose('z'.repeat(500));
    await assert.rejects(build.resolveInbox(overflow.id, { chosenOption: 'add_memory' }), /MEMORY_CAP_EXCEEDED/);
    assert.equal(store.getInboxItem(overflow.id)!.status, 'open');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Warning 9: env scrubbing, loopback DNS, skipped results
// ---------------------------------------------------------------------------
test('Check commands never receive git credentials; git/gh opt in explicitly', async () => {
  const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
  process.env.GH_TOKEN = 'ghp_secret';
  process.env.GITHUB_TOKEN = 'ghs_secret';
  process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  try {
    assert.equal(scrubbedEnv().GH_TOKEN, undefined);
    assert.equal(scrubbedEnv().SSH_AUTH_SOCK, undefined);
    assert.equal(scrubbedEnv(undefined, { allowGitCredentials: true }).GH_TOKEN, 'ghp_secret');

    const { store, context } = setup();
    const project = store.createProject({ name: 'Env', repoPath: os.tmpdir() });
    const [res] = await runVerificationSuite({
      projectId: project.id,
      sessionId: null,
      cwd: os.tmpdir(),
      commands: ['node -e "process.exit(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.SSH_AUTH_SOCK ? 9 : 0)"'],
      context,
    });
    assert.equal(res!.passed, true, res!.summary);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('Verifier: localhost must resolve only to loopback', async () => {
  await assertResolvesToLoopback('localhost', async () => [{ address: '127.0.0.1' }, { address: '::1' }]);
  await assertResolvesToLoopback('127.0.0.1');
  await assertResolvesToLoopback('[::1]');
  await assert.rejects(assertResolvesToLoopback('localhost', async () => [{ address: '127.0.0.1' }, { address: '10.0.0.7' }]), /non-loopback/);
  await assert.rejects(assertResolvesToLoopback('localhost', async () => []), /did not resolve/);
});
