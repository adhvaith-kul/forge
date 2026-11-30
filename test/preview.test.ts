import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PreviewManager, parsePreviewCommand, splitCommandSafe, type PreviewManagerDeps, type PreviewTimeLimits } from '#build';
import { answersInGroup, parseLsof, portOwner, procListeners, type PortOwner } from '#build/listener-owner';
import { reserveLoopbackPort } from '#build/loopback-port';
import { createTaskWorktree, execBin, existingTaskWorktree, initRepo } from '#git';
import { PREVIEW_LIMITS, PreviewSettingsSchema, type PreviewInfo, type ServerEvent } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The previewed app. It starts a child of its own (the kind of process a dev server leaves behind), records both
 * pids, the environment and the working directory in `info.json`, and then behaves as its arguments say.
 */
const APP = `
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
const has = (name) => process.argv.includes(name);
const ignoreTerm = has('--ignore-term') || has('--helper-ignores-term') ? "process.on('SIGTERM', () => {});" : '';
if (has('--ignore-term')) process.on('SIGTERM', () => {});
const serve = has('--helper-listens') ? "require('http').createServer((req, res) => res.end('from the helper')).listen(Number(process.env.PORT), '127.0.0.1');" : '';
const helper = spawn(process.execPath, ['-e', ignoreTerm + serve + 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
fs.writeFileSync('info.json.tmp', JSON.stringify({ pid: process.pid, supervisor: process.ppid, helper: helper.pid, cwd: process.cwd(), argv: process.argv.slice(2), env: process.env }));
fs.renameSync('info.json.tmp', 'info.json');
if (has('--noise')) for (let i = 0; i < 2000; i++) console.log('noise ' + i);
if (has('--long')) process.stdout.write('L'.repeat(5000) + '\\n');
const port = Number(process.env.PORT);
if (!has('--silent') && !has('--helper-listens')) {
  http.createServer((req, res) => {
    if (req.url === '/crash') process.exit(7);
    if (req.url === '/die') process.kill(process.pid, 'SIGKILL');
    if (req.url === '/x') console.error('\\u001b[31mon stderr\\u001b[0m');
    res.end('hello');
  }).listen(port, has('--v6') ? '::1' : '127.0.0.1', () => console.log('listening'));
} else if (has('--exit')) {
  console.log('last words');
  process.exitCode = 3;
  helper.unref();
} else setInterval(() => {}, 1000);
`;

interface AppInfo {
  pid: number;
  /** Its parent, which leads the group: also the group's id. */
  supervisor: number;
  helper: number;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
}

/**
 * Whether the process (or, for a negative number, any process of that group) is alive. A zombie is not: where
 * nothing reaps orphans (a container whose first process does not), it stays in the table for good.
 */
const exists = (pid: number): boolean =>
  execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .some(([id, group, state]) => (pid > 0 ? Number(id) === pid : Number(group) === -pid) && !state!.startsWith('Z'));

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 35_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function assertGroupGone(info: AppInfo): Promise<void> {
  const pids = [-info.supervisor, info.pid, info.helper];
  await until(`process group ${info.supervisor} to be gone`, () => pids.every((pid) => !exists(pid)));
}

const pgidOf = async (pid: number) => Number((await execBin('ps', ['-o', 'pgid=', '-p', String(pid)])).stdout.trim());

/** Loopback listeners that hold a port for the length of a test. */
async function occupy(host: string, port = 0): Promise<{ port: number; close: () => Promise<void> } | null> {
  const server = net.createServer((socket) => socket.destroy());
  const ok = await new Promise<boolean>((resolve) => server.once('error', () => resolve(false)).listen(port, host, () => resolve(true)));
  if (!ok) return null;
  return { port: (server.address() as net.AddressInfo).port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function fixture(command = 'node app.mjs', limits: Partial<PreviewTimeLimits> = { killGraceMs: 400, readyPollMs: 25, readyTimeoutMs: 30_000 }) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-preview-')));
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await execBin('git', ['config', k, v], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'app.mjs'), APP);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'info.json*\n');
  await execBin('git', ['add', '-A'], { cwd: repo });
  await execBin('git', ['commit', '-m', 'init'], { cwd: repo });
  const instance = createApp({ dbPath: ':memory:', previewLimits: limits });
  const { store, app, previews } = instance;
  const project = store.createProject({ name: 'P', repoPath: repo, settings: { preview: { command, path: '/x' } } });
  const addTask = async (title: string) => {
    const task = store.createTask({ projectId: project.id, title });
    const wt = await createTaskWorktree(repo, task.id, 'main');
    return store.updateTask(task.id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath })!;
  };
  const task = await addTask('Main task');
  const call = async (method: string, what: string, id = task.id) => {
    const res = await app.request(`/api/tasks/${id}/preview${what}`, { method });
    return { status: res.status, body: (await res.json()) as { preview: PreviewInfo; error?: string; code?: string } };
  };
  const info = async (id = task.id): Promise<AppInfo> => {
    const file = path.join(store.getTask(id)!.worktreePath!, 'info.json');
    await until('the app to start', () => fs.existsSync(file));
    return JSON.parse(fs.readFileSync(file, 'utf8')) as AppInfo;
  };
  const state = (id = task.id) => previews.get(project.id, id);
  const reach = (status: PreviewInfo['status'], id = task.id) => until(`status ${status} (is ${state(id).status}: ${state(id).error})`, () => state(id).status === status);
  return {
    repo, instance, store, app, previews, project, task, addTask, call, info, state, reach,
    close: async () => {
      await instance.dispose();
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Command, settings, worktree
// ---------------------------------------------------------------------------
test('preview command: never a shell, and {port} is the only placeholder', () => {
  assert.deepEqual(parsePreviewCommand('npm run dev -- --port {port}'), { bin: 'npm', args: ['run', 'dev', '--', '--port', '{port}'] });
  assert.deepEqual(splitCommandSafe('x --port={port} {port}{port}', { allowPortToken: true }), ['x', '--port={port}', '{port}{port}']);
  for (const bad of ['x {ports}', 'x {PORT}', 'x { port}', 'x {port', 'x port}', 'x {{port}}', 'x {port}}', 'x {}', 'x {a,b}', 'x; y', 'x | y', 'x > y', 'x && y', 'x $(y)', 'x `y`', 'x $HOME', 'x "y', 'x\ny', '   ', '{port}', './{port} a']) {
    assert.throws(() => parsePreviewCommand(bad), /PREVIEW_COMMAND/, bad);
  }
  // Without the option (verification commands) nothing changed.
  assert.throws(() => splitCommandSafe('x {port}'), /metacharacters/);
  assert.deepEqual(splitCommandSafe('node -e "a({})" \'b c\' 😀'), ['node', '-e', 'a({})', 'b c', '😀']);

  for (const ok of ['/', '/a/b?x=1#y']) assert.equal(PreviewSettingsSchema.safeParse({ command: 'x', path: ok }).success, true, ok);
  for (const bad of ['', 'a', '//evil.example', 'http://evil.example', '/a b', '/a\\b', '/a\nb']) {
    assert.equal(PreviewSettingsSchema.safeParse({ command: 'x', path: bad }).success, false, bad);
  }
});

test('settings: preview is off by default and a bad command or path is refused with a 400', async () => {
  const { app, store } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'S', repoPath: '/tmp/al-preview-settings-nonexistent' });
  assert.equal(project.settings.preview, null);
  const patch = (preview: unknown) =>
    app.request(`/api/projects/${project.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { preview } }) });
  for (const bad of [{ command: 'a | b', path: '/' }, { command: '', path: '/' }, { command: 'a', path: 'b' }, { command: 'a' }, { command: 'a', path: '/', shell: true }, 'a', { command: 5, path: '/' }]) {
    assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(store.getProject(project.id)!.settings.preview, null);
  assert.equal((await patch({ command: ' npm run dev -- --port {port} ', path: '/' })).status, 200);
  assert.deepEqual(store.getProject(project.id)!.settings.preview, { command: 'npm run dev -- --port {port}', path: '/' });
  assert.equal((await patch(null)).status, 200);
  assert.equal(store.getProject(project.id)!.settings.preview, null);
});

test('start: refused without settings, without a worktree, for a path outside, and while the task is busy', async () => {
  const f = await fixture();
  try {
    const bare = f.store.createTask({ projectId: f.project.id, title: 'No worktree' });
    assert.deepEqual([(await f.call('POST', '/start', bare.id)).status, (await f.call('POST', '/start', bare.id)).body.code], [409, 'WORKTREE_MISSING']);
    f.store.updateTask(bare.id, { worktreePath: path.join(f.repo, '.assembly-line-worktrees', 'gone') });
    assert.equal((await f.call('POST', '/start', bare.id)).body.code, 'WORKTREE_MISSING');
    for (const outside of [os.tmpdir(), f.repo, path.join(f.repo, '.assembly-line-worktrees', '..')]) {
      f.store.updateTask(bare.id, { worktreePath: outside });
      const res = await f.call('POST', '/start', bare.id);
      assert.deepEqual([res.status, res.body.code], [400, 'WORKTREE_SAFETY'], outside);
    }
    fs.symlinkSync(os.tmpdir(), path.join(f.repo, '.assembly-line-worktrees', 'link'));
    f.store.updateTask(bare.id, { worktreePath: path.join(f.repo, '.assembly-line-worktrees', 'link') });
    assert.equal((await f.call('POST', '/start', bare.id)).body.code, 'WORKTREE_SAFETY');
    assert.equal(existingTaskWorktree('/tmp/al-no-such-repo', '/tmp/al-no-such-repo/x'), null);
    assert.equal(existingTaskWorktree(f.repo, null), null);

    assert.equal((await f.call('POST', '/start', 'nope')).status, 404);
    assert.equal((await f.call('GET', '', 'nope')).status, 404);
    assert.equal((await f.call('GET', '')).body.preview.status, 'stopped');
    assert.equal((await f.call('POST', '/stop')).status, 200, 'nothing to stop is fine');

    f.store.updateProject(f.project.id, { settings: { preview: null } });
    const off = await f.call('POST', '/start');
    assert.deepEqual([off.status, off.body.code], [409, 'PREVIEW_NOT_CONFIGURED']);
    assert.equal(f.previews.activeCount, 0);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
test('start → running → stop: own group, proved cwd, no git credentials, output kept, nothing left', async () => {
  const saved = { GH_TOKEN: process.env.GH_TOKEN, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  Object.assign(process.env, { GH_TOKEN: 'secret', SSH_AUTH_SOCK: '/tmp/agent', GITHUB_TOKEN: 'secret' });
  const f = await fixture('node app.mjs --port={port} "a b;c" --noise --long');
  try {
    const [a, b] = await Promise.all([f.call('POST', '/start'), f.call('POST', '/start')]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal(f.previews.activeCount, 1, 'starting twice starts one');
    const info = await f.info();
    await f.reach('running');
    const { preview } = (await f.call('GET', '')).body;
    assert.equal(preview.url, `http://127.0.0.1:${preview.port}/x`);
    assert.equal(await (await fetch(preview.url!)).text(), 'hello');
    assert.deepEqual(info.argv, [`--port=${preview.port}`, 'a b;c', '--noise', '--long']);
    assert.equal(info.env.PORT, String(preview.port));
    assert.equal(info.cwd, f.task.worktreePath);
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'AL_DATA_DIR']) assert.equal(info.env[key], undefined, key);
    for (const key of Object.keys(info.env)) assert.ok(!key.startsWith('NODE_'), `${key}: nothing of the supervisor's channel`);
    assert.notEqual(info.supervisor, process.pid);
    for (const pid of [info.supervisor, info.pid, info.helper]) {
      assert.equal(await pgidOf(pid), info.supervisor, 'the supervisor leads the group of the app and its children');
    }

    await until('all output', () => ['listening', 'on stderr'].every((l) => f.state().lines.includes(l))); // escape codes are removed
    const { lines } = f.state();
    assert.ok(lines.length <= PREVIEW_LIMITS.maxLines);
    assert.ok(lines.includes('noise 1999') && !lines.includes('noise 0'), 'the newest lines are kept');
    assert.ok(lines.every((l) => l.length <= PREVIEW_LIMITS.maxLineChars));
    assert.ok(lines.some((l) => l.startsWith('LLLL') && l.endsWith('…')));

    const stopped = await f.call('POST', '/stop');
    assert.equal(stopped.body.preview.status, 'stopped');
    assert.deepEqual([stopped.body.preview.url, stopped.body.preview.error], [null, null]);
    assert.equal(exists(-info.supervisor), false, 'gone by the time stop answers');
    await assertGroupGone(info);
    assert.equal((await f.call('POST', '/stop')).body.preview.status, 'stopped');

    // It can be started again.
    fs.rmSync(path.join(f.task.worktreePath!, 'info.json'));
    await f.call('POST', '/start');
    await f.reach('running');
    const again = await f.info();
    assert.notEqual(again.pid, info.pid);
    await f.call('POST', '/stop');
    await assertGroupGone(again);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await f.close();
  }
});

test('an app that only listens on ::1 is reached there', async (t) => {
  if (!(await hasV6())) return t.skip('no IPv6 loopback');
  const f = await fixture('node app.mjs --v6');
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    assert.equal(f.state().url, `http://[::1]:${f.state().port}/x`);
  } finally {
    await f.close();
  }
});

test('stop: a group that ignores SIGTERM is killed after the grace period', async () => {
  const f = await fixture('node app.mjs --ignore-term');
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    const info = await f.info();
    assert.equal(f.state().signal, null);
    const began = Date.now();
    const [first, second] = await Promise.all([f.call('POST', '/stop'), f.call('POST', '/stop')]);
    assert.ok(Date.now() - began >= 390, 'it got its grace period');
    assert.deepEqual([first.body.preview.status, second.body.preview.status], ['stopped', 'stopped']);
    await assertGroupGone(info);
  } finally {
    await f.close();
  }
});

test('stop: a grandchild that ignores SIGTERM is killed after the grace period', async () => {
  const f = await fixture('node app.mjs --helper-ignores-term');
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    const info = await f.info();
    await f.call('POST', '/stop');
    assert.equal(f.state().status, 'stopped');
    await assertGroupGone(info);
  } finally {
    await f.close();
  }
});

test('crash: a grandchild that ignores SIGTERM does not outlive the app either', async () => {
  const f = await fixture('node app.mjs --helper-ignores-term');
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    const info = await f.info();
    await fetch(`http://127.0.0.1:${f.state().port}/crash`).catch(() => undefined);
    await f.reach('failed');
    await assertGroupGone(info);
    await until('the group to be forgotten', () => f.previews.activeCount === 0);
    assert.deepEqual([f.state().exitCode, f.state().error], [7, 'The app exited with code 7']);
  } finally {
    await f.close();
  }
});

test('stop without pgrep: the whole grace period passes, then the group is killed', async () => {
  const f = await fixture(`${process.execPath} app.mjs`);
  const PATH = process.env.PATH;
  try {
    process.env.PATH = path.join(f.repo, 'no-programs-here');
    await f.call('POST', '/start');
    process.env.PATH = PATH;
    await f.reach('running');
    const info = await f.info();
    const began = Date.now();
    await f.call('POST', '/stop');
    assert.ok(Date.now() - began >= 390);
    assert.deepEqual([f.state().status, f.state().error], ['stopped', null]);
    await assertGroupGone(info);
  } finally {
    process.env.PATH = PATH;
    await f.close();
  }
});

test('supervisor killed: the preview fails with a clear reason, and no group is signalled by its id', async () => {
  const f = await fixture();
  let info: AppInfo | undefined;
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    info = await f.info();
    process.kill(info.supervisor, 'SIGKILL');
    await f.reach('failed');
    await until('the preview to be forgotten', () => f.previews.activeCount === 0);
    assert.match(f.state().error!, new RegExp(`supervisor ended unexpectedly \\(SIGKILL\\).*process group ${info.supervisor}`));
    assert.equal(f.state().url, null);
    await f.call('POST', '/stop');
    assert.ok(exists(info.pid) && exists(info.helper), 'its members were left alone: the id may be another group\'s by now');
  } finally {
    // This test's own processes, which nothing else ends.
    for (const pid of info ? [info.pid, info.helper] : []) if (exists(pid)) process.kill(pid, 'SIGKILL');
    await f.close();
  }
});

test('supervisor asked to end by someone else (SIGTERM, SIGHUP, SIGINT): it ends its group first', async () => {
  const f = await fixture('node app.mjs --helper-ignores-term');
  try {
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
      fs.rmSync(path.join(f.task.worktreePath!, 'info.json'), { force: true });
      await f.call('POST', '/start');
      await f.reach('running');
      const info = await f.info();
      process.kill(info.supervisor, signal);
      await f.reach('failed');
      assert.match(f.state().error!, /^The app was ended by SIGTERM$/);
      await assertGroupGone(info);
      await until('the group to be forgotten', () => f.previews.activeCount === 0);
    }
  } finally {
    await f.close();
  }
});

test('a supervisor that does not finish in time is killed with its group', async () => {
  const f = await fixture('node app.mjs', { killGraceMs: 100, readyPollMs: 25, readyTimeoutMs: 30_000 });
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    const info = await f.info();
    process.kill(info.supervisor, 'SIGSTOP');
    const began = Date.now();
    await f.call('POST', '/stop');
    assert.ok(Date.now() - began >= 3_000, 'grace + 3 s');
    assert.deepEqual([f.state().status, f.state().error], ['stopped', null]);
    await assertGroupGone(info);
  } finally {
    await f.close();
  }
});

for (const [how, url, code, signal] of [['exits by itself', '/crash', 7, null], ['is killed', '/die', null, 'SIGKILL']] as const) {
  test(`crash: when the app ${how}, what it left running ends with it`, async () => {
    const f = await fixture();
    try {
      await f.call('POST', '/start');
      await f.reach('running');
      const info = await f.info();
      await fetch(`http://127.0.0.1:${f.state().port}${url}`).catch(() => undefined);
      await f.reach('failed');
      await assertGroupGone(info);
      await until('the group to be forgotten', () => f.previews.activeCount === 0);
      const { preview } = (await f.call('GET', '')).body;
      assert.deepEqual([preview.status, preview.exitCode, preview.signal, preview.url], ['failed', code, signal, null]);
      assert.match(preview.error!, code === null ? /ended by SIGKILL/ : /exited with code 7/);
      assert.ok(preview.lines.includes('listening'), 'the output is kept');
      assert.equal((await f.call('POST', '/stop')).body.preview.status, 'failed', 'a failure stays visible');
      // And it can be started again.
      assert.equal((await f.call('POST', '/start')).status, 200);
      await f.reach('running');
      assert.equal(f.state().error, null);
    } finally {
      await f.close();
    }
  });
}

test('start failures: not found, exits early, never listens', async () => {
  const f = await fixture('al-no-such-binary --port {port}', { killGraceMs: 300, readyPollMs: 20, readyTimeoutMs: 6_000 });
  try {
    const missing = await f.call('POST', '/start');
    assert.equal(missing.status, 200);
    assert.equal(missing.body.preview.status, 'failed');
    assert.match(missing.body.preview.error!, /ENOENT/);
    assert.equal(f.previews.activeCount, 0);

    const use = (command: string) => f.store.updateProject(f.project.id, { settings: { preview: { command, path: '/' } } });
    use('node app.mjs --silent --exit');
    await f.call('POST', '/start');
    const early = await f.info();
    await f.reach('failed');
    await until('the group to be forgotten', () => f.previews.activeCount === 0);
    assert.match(f.state().error!, /exited with code|ended by/);
    assert.ok(f.state().lines.includes('last words'));
    await assertGroupGone(early);

    fs.rmSync(path.join(f.task.worktreePath!, 'info.json'));
    use('node app.mjs --silent');
    await f.call('POST', '/start');
    const mute = await f.info();
    assert.equal(f.state().status, 'starting');
    await f.reach('failed');
    assert.match(f.state().error!, /Nothing accepted connections on port \d+ within/);
    await assertGroupGone(mute);
  } finally {
    await f.close();
  }
});

test('stop while starting, at any moment, leaves nothing behind', async () => {
  const f = await fixture('node app.mjs --silent');
  try {
    // Before the process exists.
    const starting = f.previews.start(f.task.id);
    await f.previews.stop(f.task.id);
    await starting;
    assert.equal(f.state().status, 'stopped');
    assert.equal(f.previews.activeCount, 0);
    // Right after it exists, and some way into its start.
    for (const wait of [0, 30, 120]) {
      await f.previews.start(f.task.id);
      await new Promise((r) => setTimeout(r, wait));
      await f.previews.stop(f.task.id);
      assert.equal(f.state().status, 'stopped');
      assert.equal(f.previews.activeCount, 0);
    }
    // Starting again while the old one is still ending waits for it, and only one ever runs.
    const file = path.join(f.task.worktreePath!, 'info.json');
    fs.rmSync(file, { force: true });
    await f.previews.start(f.task.id);
    const old = await f.info();
    const stopping = f.previews.stop(f.task.id);
    await f.previews.start(f.task.id);
    assert.equal(exists(-old.supervisor), false);
    await stopping;
    assert.equal(f.state().status, 'starting');
    assert.equal(f.previews.activeCount, 1);
  } finally {
    await f.close();
  }
});

test('port: free on 127.0.0.1 and on ::1 together, or another one is taken; attempts are bounded', async (t) => {
  const v4 = (await occupy('127.0.0.1'))!;
  const v6 = await occupy('::1');
  const wild = (await occupy('0.0.0.0'))!;
  try {
    const taken = [v4, v6, wild].flatMap((o) => (o ? [o.port] : []));
    // Each taken number is tried first; the one handed out is none of them.
    const tried: number[] = [];
    const port = await reserveLoopbackPort({ candidate: (attempt) => (tried.push(attempt), taken[attempt] ?? 0) });
    assert.deepEqual(tried.slice(0, taken.length), taken.map((_, i) => i));
    assert.ok(tried.length > taken.length && !taken.includes(port));
    for (const host of v6 ? ['127.0.0.1', '::1'] : ['127.0.0.1']) {
      const again = await occupy(host, port);
      assert.ok(again, `it was released on ${host}`);
      await again.close();
    }
    // Handed out before, or taken on every attempt.
    assert.notEqual(await reserveLoopbackPort({ candidate: (attempt) => (attempt === 0 ? port : 0), isUsed: (p) => p === port }), port);
    let attempts = 0;
    await assert.rejects(reserveLoopbackPort({ candidate: () => (attempts++, v4.port) }), /PREVIEW_PORT/);
    assert.equal(attempts, 20);
    if (!v6) t.diagnostic('no IPv6 loopback');
  } finally {
    for (const o of [v4, v6, wild]) await o?.close();
  }
});

const hasV6 = async () => {
  const held = await occupy('::1');
  await held?.close();
  return held !== null;
};

const within = async <T>(ms: number, what: string, promise: Promise<T>): Promise<T> => {
  let timer!: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/** Lets `change` decide what happens instead of, or before, a server's listen callback. */
async function withListen<T>(change: (server: net.Server, listening: () => void) => void, fn: () => Promise<T>): Promise<T> {
  const original = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    const listening = args.pop() as () => void;
    return Reflect.apply(original, this, [...args, () => change(this, listening)]) as net.Server;
  } as typeof original;
  try {
    return await fn();
  } finally {
    net.Server.prototype.listen = original;
  }
}

test('port: a connection made while it is reserved is ended at once, never waited for', async () => {
  const clients: net.Socket[] = [];
  let ended = 0;
  try {
    const port = await withListen(
      (server, listening) => {
        const { address, port } = server.address() as net.AddressInfo;
        const client = net.connect({ host: address, port });
        clients.push(client);
        client.on('error', () => {});
        client.once('close', () => (ended += 1));
        client.once('connect', () => setTimeout(listening, 30));
      },
      () => within(10_000, 'the reservation', reserveLoopbackPort()),
    );
    assert.ok(port > 0 && clients.length > 0);
    await until('every client to be disconnected', () => ended === clients.length);
  } finally {
    for (const client of clients) client.destroy();
  }
});

test('port: reserving one, with everything it has to clean up, has one deadline', async () => {
  const held: net.Server[] = [];
  const began = Date.now();
  await withListen(
    (server) => held.push(server), // it listens, but nobody is told
    () => within(10_000, 'the reservation', assert.rejects(reserveLoopbackPort({ deadlineMs: 300 }), /PREVIEW_PORT.*within 0\.3 s/)),
  );
  assert.ok(Date.now() - began >= 290);
  await until('what it held to be released', () => held.length > 0 && held.every((server) => !server.listening));
});

/** A manager of its own, with every state it announces. */
function observed(f: Awaited<ReturnType<typeof fixture>>, deps: Partial<PreviewManagerDeps> = {}) {
  const states: PreviewInfo[] = [];
  const previews = new PreviewManager({ store: f.store, onUpdated: (p) => states.push(p), limits: { killGraceMs: 300, readyPollMs: 25, readyTimeoutMs: 30_000 }, ...deps });
  const state = () => previews.get(f.project.id, f.task.id);
  return { previews, states, state, reach: (status: PreviewInfo['status']) => until(`status ${status} (is ${state().status}: ${state().error})`, () => state().status === status) };
}

test('an app that stays alive and binds nothing is never running, whoever answers on its port', async () => {
  const f = await fixture('node app.mjs --silent');
  const o = observed(f, { limits: { killGraceMs: 300, readyPollMs: 25, readyTimeoutMs: 6_000 } });
  const others: Array<Awaited<ReturnType<typeof occupy>>> = [];
  try {
    const started = await o.previews.start(f.task.id);
    for (const host of ['127.0.0.1', '::1']) others.push(await occupy(host, started.port!));
    assert.ok(others[0]);
    const info = await f.info();
    await o.reach('failed');
    assert.ok(o.states.length >= 2);
    for (const s of o.states) {
      assert.ok(s.status === 'starting' || s.status === 'failed', s.status);
      assert.equal(s.url, null);
    }
    assert.match(o.state().error!, new RegExp(`^Another program answers on port ${started.port}`));
    await assertGroupGone(info);
    await until('the slot to be free', () => o.previews.activeCount === 0);
  } finally {
    for (const other of others) await other?.close();
    await o.previews.dispose();
    await f.close();
  }
});

test('an app that exits while something else answers on its port is never running either', async () => {
  const f = await fixture('node app.mjs --silent');
  const o = observed(f);
  let other: Awaited<ReturnType<typeof occupy>> = null;
  try {
    const { port } = await o.previews.start(f.task.id);
    const info = await f.info();
    process.kill(info.pid, 'SIGKILL');
    other = await occupy('127.0.0.1', port!);
    await o.reach('failed');
    await assertGroupGone(info);
    assert.match(o.state().error!, /ended by SIGKILL/);
    assert.ok(o.states.every((s) => s.url === null && s.status !== 'running'));
  } finally {
    await other?.close();
    await o.previews.dispose();
    await f.close();
  }
});

test('the address shown is the one where the app itself listens, not the one where another program does', async (t) => {
  if (!(await hasV6())) return t.skip('no IPv6 loopback');
  const f = await fixture('node app.mjs --v6');
  let other: Awaited<ReturnType<typeof occupy>> = null;
  try {
    const seen: string[] = [];
    const o = observed(f, { portOwner: async (...args) => (seen.push(await portOwner(...args)), seen.at(-1) as PortOwner) });
    try {
      const { port } = await o.previews.start(f.task.id); // the app's process exists, but does not listen yet
      other = await occupy('127.0.0.1', port!);
      await o.reach('running');
      assert.equal(o.state().url, `http://[::1]:${port}/x`);
      assert.ok(seen.includes('other') && seen.at(-1) === 'group', seen.join());
    } finally {
      await o.previews.dispose();
    }
  } finally {
    await other?.close();
    await f.close();
  }
});

test('a child of the app may be the one that listens: it is in the group', async () => {
  const f = await fixture('node app.mjs --helper-listens');
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    assert.equal(await (await fetch(f.state().url!)).text(), 'from the helper');
    assert.ok(!f.state().lines.some((l) => l.includes('lsof')), 'it was proved');
  } finally {
    await f.close();
  }
});

test('ownership that cannot be told: unknown never makes it running, unavailable does and is said in its lines', async () => {
  const f = await fixture();
  try {
    const unknown = observed(f, { portOwner: async () => 'unknown', limits: { killGraceMs: 300, readyPollMs: 25, readyTimeoutMs: 6_000 } });
    await unknown.previews.start(f.task.id);
    await unknown.reach('failed');
    assert.match(unknown.state().error!, /^Could not find out who answers on port/);
    assert.ok(unknown.states.every((s) => s.status !== 'running'));
    await unknown.previews.dispose();

    const broken = observed(f, { portOwner: async () => Promise.reject(new Error('boom')) });
    await broken.previews.start(f.task.id);
    await broken.reach('failed');
    assert.match(broken.state().error!, /boom/);
    await until('the slot to be free', () => broken.previews.activeCount === 0);
    await broken.previews.dispose();

    const none = observed(f, { portOwner: async () => 'unavailable' });
    await none.previews.start(f.task.id);
    await none.reach('running');
    assert.ok(none.state().lines.some((l) => /^Could not check that the app itself answers on port \d+: neither lsof nor \/proc is available\.$/.test(l)), none.state().lines.join('\n'));
    await none.previews.dispose();
  } finally {
    await f.close();
  }
});

test('who answers on a port: by the group of the listener that gets the connection', async () => {
  const own = true;
  const other = false;
  const at = (address: string, v6: boolean, mine: boolean) => ({ address, v6, own: mine });
  const v4 = '127.0.0.1' as const;
  const v6 = '::1' as const;
  for (const [listeners, on4, on6] of [
    [[], false, false],
    [[at(v4, false, own)], true, false],
    [[at(v4, false, other)], false, false],
    [[at(v6, true, own), at(v4, false, other)], false, true],
    [[at('*', false, own)], true, false],
    [[at('*', true, own)], true, true],
    [[at('*', true, own), at(v4, false, other)], false, true], // the exact address wins
    [[at('*', true, other), at(v4, false, own)], true, false],
    [[at('*', true, own), at('*', false, other)], false, true],
    [[at(v4, false, own), at(v4, false, other)], false, false], // shared: either may get it
    [[at('192.168.1.2', false, other), at(v4, false, own)], true, false],
    [[at('192.168.1.2', false, own)], false, false],
  ] as const) {
    assert.equal(answersInGroup(listeners, v4), on4, JSON.stringify([listeners, v4]));
    assert.equal(answersInGroup(listeners, v6), on6, JSON.stringify([listeners, v6]));
  }

  const out = 'p10\ng7\nf3\ntIPv4\nn127.0.0.1:80\nf4\ntIPv6\nn*:80\np11\ng8\nf5\ntIPv6\nn[::1]:80\nf6\ntIPv6\nn[::ffff:127.0.0.1]:80\n';
  assert.deepEqual(parseLsof(out, 7), [at(v4, false, own), at('*', true, own), at(v6, true, other), at(v4, true, other)]);
  assert.deepEqual(parseLsof('', 7), []);
  for (const foreign of ['1\t/bin/busybox\t/dev/null\n', 'COMMAND PID USER\n', 'p10\ng7\nnnonsense\n', 'px\n']) assert.equal(parseLsof(foreign, 7), null, foreign);

  // The real thing, for this test's own process group.
  const group = await pgidOf(process.pid);
  const held = (await occupy(v4))!;
  try {
    assert.equal(await portOwner(held.port, v4, group), 'group');
    assert.equal(await portOwner(held.port, v4, group + 1), 'other');
    assert.equal(await portOwner(held.port, v6, group), 'other', 'nothing of the group is there');
  } finally {
    await held.close();
  }
});

test('who answers on a port, from /proc', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'al-proc-'));
  try {
    assert.equal(procListeners(5173, 7, root), null, 'no /proc here');
    const write = (name: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), text);
    };
    const proc = (pid: number, comm: string, group: number, inodes: number[]) => {
      write(`${pid}/stat`, `${pid} (${comm}) S 1 ${group} ${group} 0 -1 4194560\n`);
      fs.mkdirSync(path.join(root, `${pid}/fd`));
      fs.symlinkSync('/dev/null', path.join(root, `${pid}/fd/0`));
      inodes.forEach((inode, i) => fs.symlinkSync(`socket:[${inode}]`, path.join(root, `${pid}/fd/${i + 3}`)));
    };
    const row = (n: number, local: string, state: string, inode: number) =>
      `   ${n}: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;
    // As the kernel prints it on this machine: each 32-bit word in its own byte order.
    const words = (hex: string) => (os.endianness() === 'LE' ? hex.replace(/../g, (b) => `${b} `).trim().split(' ').reduce<string[]>((acc, b, i) => ((acc[i >> 2] = b + (acc[i >> 2] ?? '')), acc), []).join('') : hex);
    const port = `:${(5173).toString(16).toUpperCase().padStart(4, '0')}`;
    const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
    const lo4 = words('7F000001').toUpperCase();
    write('net/tcp', head + row(0, lo4 + port, '0A', 100) + row(1, words('00000000') + port, '0A', 101) + row(2, `${lo4}:0050`, '0A', 102) + row(3, lo4 + port, '01', 103));
    write('net/tcp6', head + row(0, words('00000000000000000000000000000001').toUpperCase() + port, '0A', 200) + row(1, words('0'.repeat(32)) + port, '0A', 201) + row(2, words('00000000000000000000FFFF7F000001').toUpperCase() + port, '0A', 202));
    proc(50, 'node', 7, [100, 103]);
    proc(51, 'we (ird) name', 7, [200, 202]);
    proc(52, 'node', 8, [101, 201]);
    write('self/stat', 'not a process');
    assert.deepEqual(procListeners(5173, 7, root), [
      { address: '127.0.0.1', v6: false, own: true },
      { address: '*', v6: false, own: false },
      { address: '::1', v6: true, own: true },
      { address: '*', v6: true, own: false },
      { address: '127.0.0.1', v6: true, own: true },
    ]);
    assert.deepEqual(procListeners(81, 7, root), []);
    fs.rmSync(path.join(root, 'net/tcp6'));
    assert.equal(procListeners(5173, 7, root)!.length, 2, 'a machine without IPv6');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Startup deadline
// ---------------------------------------------------------------------------
/** While `fn` runs, a supervisor is a program that answers nothing and ignores every request. */
async function withDeafSupervisor(f: Awaited<ReturnType<typeof fixture>>, fn: (pidFile: string) => Promise<void>): Promise<void> {
  const { execPath } = process;
  const pidFile = path.join(f.repo, 'deaf.pid');
  const deaf = path.join(f.repo, 'deaf');
  fs.writeFileSync(deaf, `#!/bin/sh\ntrap '' TERM HUP INT\necho $$ > '${pidFile}'\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
  try {
    process.execPath = deaf;
    await fn(pidFile);
  } finally {
    process.execPath = execPath;
  }
}

test('a supervisor that does not answer is ended, its preview fails, and the slot is free again', async () => {
  const f = await fixture('node app.mjs', { killGraceMs: 100, readyPollMs: 25, readyTimeoutMs: 8_000, answerTimeoutMs: 400 });
  try {
    await withDeafSupervisor(f, async (pidFile) => {
      const started = await within(20_000, 'the start', f.call('POST', '/start'));
      assert.equal(started.status, 200);
      assert.equal(started.body.preview.status, 'failed');
      assert.match(started.body.preview.error!, /supervisor did not answer within 0\.4 s/);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      await until('the supervisor to be gone', () => !exists(-pid) && !exists(pid));
      assert.equal(f.previews.activeCount, 0);
    });
    // A real supervisor, with the time it really has.
    const o = observed(f);
    await o.previews.start(f.task.id);
    await o.reach('running');
    await o.previews.dispose();
  } finally {
    await f.close();
  }
});

test('one deadline covers the supervisor\'s answer and the app\'s readiness; stopping works before either', async () => {
  const f = await fixture('node app.mjs', { killGraceMs: 100, readyPollMs: 25, readyTimeoutMs: 500, answerTimeoutMs: 60_000 });
  try {
    await withDeafSupervisor(f, async () => {
      const starting = f.previews.start(f.task.id);
      await f.reach('failed'); // long before the 60 s it would wait for an answer
      assert.match(f.state().error!, /did not start within/);
      await within(20_000, 'the start', starting);
      await until('the slot to be free', () => f.previews.activeCount === 0);

      const again = f.previews.start(f.task.id);
      await until('the supervisor to be started', () => f.state().port !== null);
      await within(20_000, 'the stop', f.previews.stop(f.task.id));
      await within(20_000, 'the start', again);
      assert.equal(f.previews.activeCount, 0);
    });
  } finally {
    await f.close();
  }
});

test('at most three previews run; the fourth is refused and names them', async () => {
  const f = await fixture('node app.mjs --silent');
  try {
    const others = [await f.addTask('Second'), await f.addTask('Third'), await f.addTask('Fourth')];
    const all = await Promise.all([f.task, ...others].map((t) => f.call('POST', '/start', t.id)));
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 200, 409]);
    const refused = all.find((r) => r.status === 409)!;
    assert.equal(refused.body.code, 'PREVIEW_LIMIT');
    for (const title of ['Main task', 'Second', 'Third']) assert.ok(refused.body.error!.includes(`"${title}"`), refused.body.error);
    assert.equal(f.previews.activeCount, 3, 'none was evicted');
    await f.call('POST', '/stop');
    assert.equal((await f.call('POST', '/start', others[2]!.id)).status, 200);
    assert.equal((await f.call('POST', '/start')).status, 409);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// What ends a preview
// ---------------------------------------------------------------------------
test('a new run ends the task\'s preview before the worker starts, and none can start meanwhile', async () => {
  const f = await fixture('node app.mjs --ignore-term');
  try {
    await f.call('POST', '/start');
    await f.reach('running');
    const info = await f.info();
    f.store.updateTask(f.task.id, { status: 'ready' });
    const run = f.instance.build.startTask(f.task.id);
    const busy = await f.call('POST', '/start');
    // Its old preview is still ending (it ignores SIGTERM); afterwards the running build refuses a new one.
    assert.deepEqual([busy.status, busy.body.code], [409, 'PREVIEW_TASK_BUSY']);
    await run.done;
    assert.equal(f.state().status, 'stopped');
    await assertGroupGone(info);
    assert.equal((await f.call('POST', '/start')).status, 200, 'and it can start again afterwards');
  } finally {
    await f.close();
  }
});

test('merging, deleting the task and deleting the project end their previews', async () => {
  const f = await fixture();
  try {
    const deleted = await f.addTask('Deleted');
    const inProject = await f.addTask('In deleted project');
    const headSha = (await execBin('git', ['rev-parse', f.task.branch!], { cwd: f.repo })).stdout.trim();
    f.store.updateTask(f.task.id, { headSha });
    const infos: AppInfo[] = [];
    for (const t of [f.task, deleted, inProject]) {
      await f.call('POST', '/start', t.id);
      await f.reach('running', t.id);
      infos.push(await f.info(t.id));
    }
    const merged = await f.app.request(`/api/tasks/${f.task.id}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ headSha }),
    });
    assert.equal(merged.status, 200, await merged.clone().text());
    await assertGroupGone(infos[0]!);
    assert.equal(f.state().status, 'stopped');
    assert.equal(fs.existsSync(f.task.worktreePath!), false);

    assert.equal((await f.app.request(`/api/tasks/${deleted.id}`, { method: 'DELETE' })).status, 200);
    await assertGroupGone(infos[1]!);
    assert.ok(exists(infos[2]!.pid), 'other previews keep running');
    assert.equal((await f.app.request(`/api/projects/${f.project.id}`, { method: 'DELETE' })).status, 200);
    await assertGroupGone(infos[2]!);
    assert.equal(f.previews.activeCount, 0);
  } finally {
    await f.close();
  }
});

test('dispose ends every preview, including one that is being started, and allows no more', async () => {
  const f = await fixture('node app.mjs --ignore-term');
  const second = await f.addTask('Second');
  const third = await f.addTask('Third');
  try {
    for (const t of [f.task, second]) {
      await f.call('POST', '/start', t.id);
      await f.reach('running', t.id);
    }
    const infos = [await f.info(), await f.info(second.id)];
    const starting = f.previews.start(third.id);
    const disposed = f.instance.dispose();
    assert.equal(f.instance.dispose() instanceof Promise, true, 'safe to call twice');
    await disposed;
    await starting;
    for (const info of infos) await assertGroupGone(info);
    assert.equal(f.previews.activeCount, 0);
    const late = await f.call('POST', '/start');
    assert.deepEqual([late.status, late.body.code], [409, 'PREVIEW_UNAVAILABLE']);
  } finally {
    await f.close();
  }
});

test('preview.updated follows the states, and a page the preview serves cannot call this server', async () => {
  const f = await fixture();
  const running = f.instance.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    const port = (running.server.address() as { port: number }).port;
    const { default: WebSocket } = await import('ws');
    const states: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => {
      const ev = JSON.parse(String(raw)) as ServerEvent;
      if (ev.type === 'preview.updated' && ev.taskId === f.task.id && states.at(-1) !== ev.preview.status) states.push(ev.preview.status);
    });
    await f.call('POST', '/start');
    await f.reach('running');

    const origin = new URL(f.state().url!).origin;
    for (const method of ['GET', 'POST'] as const) {
      const res = await fetch(`http://127.0.0.1:${port}/api/tasks/${f.task.id}/preview${method === 'POST' ? '/stop' : ''}`, { method, headers: { Origin: origin } });
      assert.equal(res.status, 403, method);
    }
    const upgrade = await new Promise<number>((resolve) => {
      const bad = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: origin } });
      bad.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      bad.once('open', () => resolve(200));
      bad.once('error', () => {});
    });
    assert.equal(upgrade, 403);
    assert.equal(f.state().status, 'running');

    await f.call('POST', '/stop');
    await until('the last event', () => states.at(-1) === 'stopped');
    assert.deepEqual(states, ['starting', 'running', 'stopped']);
    ws.close();
  } finally {
    await running.close();
    await f.close();
  }
});

for (const [how, code, expected] of [
  ['process.exit', 'process.exit(5)', [5, null]],
  ['an uncaught error', "throw new Error('boom')", [1, null]],
  ['SIGKILL', "process.kill(process.pid, 'SIGKILL')", [null, 'SIGKILL']],
  ['SIGHUP', "process.kill(process.pid, 'SIGHUP')", [null, 'SIGHUP']],
] as const) {
  for (const command of ['node app.mjs', 'node app.mjs --ignore-term']) {
    test(`a server that ends abruptly (${how}) takes its previews with it: ${command}`, async () => {
      const f = await fixture(command);
      try {
        // The same worktree in a server process of its own, which then ends without dispose().
        const script = `
          import { PreviewManager } from '#build';
          import { openDatabase, Store } from '#store';
          const store = new Store(openDatabase(':memory:'));
          const project = store.createProject({ name: 'P', repoPath: process.argv[1], settings: { preview: { command: process.argv[3], path: '/' } } });
          const task = store.createTask({ projectId: project.id, title: 'T' });
          store.updateTask(task.id, { worktreePath: process.argv[2] });
          const previews = new PreviewManager({ store, limits: { killGraceMs: 500 } });
          await previews.start(task.id);
          while (previews.get(project.id, task.id).status !== 'running') await new Promise((r) => setTimeout(r, 20));
          setTimeout(() => { ${code}; }, 0);
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.repo, f.task.worktreePath!, command], { cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'] });
        const exited = new Promise((resolve) => child.once('exit', (c, s) => resolve([c, s])));
        const info = await f.info();
        assert.deepEqual(await exited, expected);
        await assertGroupGone(info);
      } finally {
        await f.close();
      }
    });
  }
}

test('a server killed while a preview starts leaves nothing behind', async () => {
  const f = await fixture('node app.mjs --silent');
  try {
    const script = `
      import { SupervisedApp } from '#build/supervised-app';
      const app = new SupervisedApp({ bin: 'node', args: ['app.mjs', '--silent'], cwd: process.argv[1], env: { PATH: process.env.PATH, PORT: '1' }, graceMs: 300, answerMs: 5_000, onExit: () => {} });
      process.stdout.write(String(app.child.pid), () => setTimeout(() => process.kill(process.pid, 'SIGKILL'), Number(process.argv[2])));
    `;
    for (const wait of [0, 20, 60, 150]) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.task.worktreePath!, String(wait)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      await new Promise((resolve) => child.once('close', resolve));
      const supervisor = Number(out);
      assert.ok(supervisor > 1, out);
      await until(`group ${supervisor} to be gone (killed after ${wait} ms)`, () => !exists(-supervisor) && !exists(supervisor));
    }
  } finally {
    await f.close();
  }
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`CLI: ${signal} ends the previews before the server exits (demo, offline)`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-cli-preview-'));
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const server = spawn(process.execPath, [path.join(ROOT, 'apps/server/src/cli.ts')], {
      env: { ...process.env, AL_DEMO: '1', AL_PORT: String(port), AL_DATA_DIR: dir },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise<number | null>((resolve) => server.once('exit', (code) => resolve(code)));
    try {
      const base = `http://127.0.0.1:${port}`;
      await until('the server', async () => (await fetch(`${base}/api/health`).catch(() => null))?.ok === true);
      const get = async <T>(url: string, method = 'GET') => (await (await fetch(`${base}${url}`, { method })).json()) as T;
      const { projects } = await get<{ projects: Array<{ id: string }> }>('/api/projects');
      const { tasks } = await get<{ tasks: Array<{ id: string; status: string }> }>(`/api/projects/${projects[0]!.id}/tasks`);
      const task = tasks.find((t) => t.status === 'pr_open')!;
      await get(`/api/tasks/${task.id}/preview/start`, 'POST');
      let preview!: PreviewInfo;
      await until('the preview', async () => (preview = (await get<{ preview: PreviewInfo }>(`/api/tasks/${task.id}/preview`)).preview).status === 'running');
      assert.match(await (await fetch(preview.url!)).text(), /Checkout funnel/);
      server.kill(signal);
      assert.equal(await exited, 0);
      await assert.rejects(fetch(preview.url!), 'the previewed app is gone');
    } finally {
      server.kill('SIGKILL');
      await exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
