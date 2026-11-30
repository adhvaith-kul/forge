import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parsePreviewCommand, splitCommandSafe, type PreviewTimeLimits } from '#build';
import { createTaskWorktree, execBin, existingTaskWorktree, initRepo } from '#git';
import { PREVIEW_LIMITS, PreviewSettingsSchema, type PreviewInfo, type ServerEvent } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The previewed app. It starts a child of its own (the kind of process a dev server leaves behind), records both
 * pids, the environment and the working directory in `info.json`, and then behaves as its arguments say.
 */
const APP = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
const has = (name) => process.argv.includes(name);
const ignoreTerm = has('--ignore-term') ? "process.on('SIGTERM', () => {});" : '';
if (has('--ignore-term')) process.on('SIGTERM', () => {});
const helper = spawn(process.execPath, ['-e', ignoreTerm + 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
fs.writeFileSync('info.json.tmp', JSON.stringify({ pid: process.pid, helper: helper.pid, cwd: process.cwd(), argv: process.argv.slice(2), env: process.env }));
fs.renameSync('info.json.tmp', 'info.json');
if (has('--noise')) for (let i = 0; i < 2000; i++) console.log('noise ' + i);
if (has('--long')) process.stdout.write('L'.repeat(5000) + '\\n');
console.error('\\u001b[31mon stderr\\u001b[0m');
const port = Number(process.env.PORT);
if (!has('--silent')) {
  http.createServer((req, res) => {
    if (req.url === '/crash') process.exit(7);
    if (req.url === '/die') process.kill(process.pid, 'SIGKILL');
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
  helper: number;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
}

const exists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function assertGroupGone(info: AppInfo): Promise<void> {
  await until(`process group ${info.pid} to be gone`, () => !exists(-info.pid) && !exists(info.pid) && !exists(info.helper));
}

async function fixture(command = 'node app.mjs', limits: Partial<PreviewTimeLimits> = { killGraceMs: 400, readyPollMs: 25, readyTimeoutMs: 8_000 }) {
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
    const pgid = (await execBin('ps', ['-o', 'pgid=', '-p', String(info.helper)])).stdout.trim();
    assert.equal(pgid, String(info.pid), 'its children are in its own group');
    assert.notEqual(info.pid, process.pid);

    await until('all output', () => f.state().lines.includes('listening'));
    const { lines } = f.state();
    assert.ok(lines.length <= PREVIEW_LIMITS.maxLines);
    assert.ok(lines.includes('noise 1999') && !lines.includes('noise 0'), 'the newest lines are kept');
    assert.ok(lines.includes('on stderr'), 'escape codes are removed');
    assert.ok(lines.every((l) => l.length <= PREVIEW_LIMITS.maxLineChars));
    assert.ok(lines.some((l) => l.startsWith('LLLL') && l.endsWith('…')));

    const stopped = await f.call('POST', '/stop');
    assert.equal(stopped.body.preview.status, 'stopped');
    assert.deepEqual([stopped.body.preview.url, stopped.body.preview.error], [null, null]);
    assert.equal(exists(-info.pid), false, 'gone by the time stop answers');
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
  const hasV6 = await new Promise<boolean>((resolve) => {
    const s = net.createServer().once('error', () => resolve(false)).listen(0, '::1', () => s.close(() => resolve(true)));
  });
  if (!hasV6) return t.skip('no IPv6 loopback');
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
    const began = Date.now();
    const [first, second] = await Promise.all([f.call('POST', '/stop'), f.call('POST', '/stop')]);
    assert.ok(Date.now() - began >= 390, 'it got its grace period');
    assert.deepEqual([first.body.preview.status, second.body.preview.status], ['stopped', 'stopped']);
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
  const f = await fixture('al-no-such-binary --port {port}', { killGraceMs: 300, readyPollMs: 20, readyTimeoutMs: 700 });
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
    assert.equal(exists(-old.pid), false);
    await stopping;
    assert.equal(f.state().status, 'starting');
    assert.equal(f.previews.activeCount, 1);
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
    const merged = await f.app.request(`/api/tasks/${f.task.id}/merge`, { method: 'POST' });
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
    for (const info of infos) assert.equal(exists(-info.pid), false);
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

for (const [how, code, exitCode] of [['process.exit', 'process.exit(5)', 5], ['an uncaught error', "throw new Error('boom')", 1]] as const) {
  test(`a server that ends abruptly (${how}) takes its previews with it`, async () => {
    const f = await fixture('node app.mjs --ignore-term');
    try {
      // The same database and worktree in a process of their own, which then ends without dispose().
      const script = `
        import { PreviewManager } from '#build';
        import { openDatabase, Store } from '#store';
        const store = new Store(openDatabase(':memory:'));
        const project = store.createProject({ name: 'P', repoPath: process.argv[1], settings: { preview: { command: 'node app.mjs --ignore-term', path: '/' } } });
        const task = store.createTask({ projectId: project.id, title: 'T' });
        store.updateTask(task.id, { worktreePath: process.argv[2] });
        const previews = new PreviewManager({ store });
        await previews.start(task.id);
        while (previews.get(project.id, task.id).status !== 'running') await new Promise((r) => setTimeout(r, 20));
        setTimeout(() => { ${code}; }, 0);
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.repo, f.task.worktreePath!], { cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'] });
      const exited = new Promise<number | null>((resolve) => child.once('exit', (c) => resolve(c)));
      const info = await f.info();
      assert.equal(await exited, exitCode);
      await assertGroupGone(info);
    } finally {
      await f.close();
    }
  });
}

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
