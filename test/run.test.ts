// Run the product (docs/ARCHITECTURE.md §9a): the run configuration (validation, audit, agents' proposals decided by the
// owner), and the app-owned runs of main and of a ticket's output — real git, a tiny real HTTP product
// (test/fixtures/run-app), real processes. Nothing here guesses a command or a port: every test configures them.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { parseRunConfig, splitCommand, maskEnv, RunConfigError } from '../server/run/config.ts';
import { parseTarget, runEnv } from '../server/run/runner.ts';
import { proposeRunConfigTool } from '../server/run/tools.ts';
import type { StampedEvent } from '../server/core/events.ts';
import { outputText } from '../server/core/tools.ts';

const FIXTURE = path.resolve(import.meta.dirname, 'fixtures/run-app');
const NODE = process.execPath;
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// The app's own environment holds a provider key: the product must never see it.
process.env.OPENAI_API_KEY = 'sk-app-secret';

const boot = async () => {
  const dataDir = tmp('al-run-');
  const app = await createApp({
    config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
    providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), new FakeProvider(() => ({ text: 'noted' }), 'claude-cli')],
    run: { stopTimeoutMs: 800, healthIntervalMs: 40, logFlushMs: 10, ringLines: 200 },
  });
  const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
      method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  return { app, api, dataDir };
};
const { app, api } = await boot();
after(async () => { await app.close(); });

const events: StampedEvent[] = [];
app.bus.subscribe(e => events.push(e));

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  s.on('error', reject);
});
const get = async (url: string) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(1000) }); return { status: r.status, text: await r.text() }; } catch { return null; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** A project with the fixture product committed in "the owner's repository", connected and cloned. */
async function project(name: string) {
  const p = app.store.createProject({ name });
  const src = tmp('al-runsrc-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' }).toString().trim();
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(src, f));
  fs.writeFileSync(path.join(src, 'version.txt'), 'main-1\n');
  fs.mkdirSync(path.join(src, 'web'));
  fs.writeFileSync(path.join(src, 'web', 'index.html'), '<p>hi</p>\n');
  g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done } = app.repos.connect(p.id, { localPath: src });
  await done;
  await app.cto.updateSettings(p.id, { repoId: repo.id });
  const clone = (...a: string[]) => execFileSync('git', a, { cwd: repo.clonePath, stdio: 'pipe' }).toString().trim();
  /** A commit on top of `base` made in a throwaway worktree of the clone (as a worker's output would be). */
  const commitIn = (base: string, files: Record<string, string>, branch: string) => {
    const wt = tmp('al-runwt-');
    fs.rmSync(wt, { recursive: true });
    clone('worktree', 'add', '-q', '-b', branch, wt, base);
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(wt, f), c);
    const w = (...a: string[]) => execFileSync('git', a, { cwd: wt, stdio: 'pipe' }).toString().trim();
    w('add', '-A');
    w('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', `change on ${branch}`);
    const sha = w('rev-parse', 'HEAD');
    clone('worktree', 'remove', '--force', wt);
    return sha;
  };
  const config = async (c: Record<string, unknown>) => {
    const r = await api(`/projects/${p.id}/run/config`, { method: 'PUT', body: c });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.config;
  };
  const run = (action: 'start' | 'stop' | 'restart', body: Record<string, unknown> = { target: 'main' }) => api(`/projects/${p.id}/run/${action}`, { method: 'POST', body });
  const status = async (target = 'main') => (await api(`/projects/${p.id}/run`)).body.targets.find((t: any) => t.target === target);
  const waitState = (state: string, target = 'main') => until(async () => { const s = await status(target); return s?.state === state && s; }, `${target} ${state}`);
  const logs = async (target = 'main', q = '') => (await api(`/projects/${p.id}/run/logs?target=${encodeURIComponent(target)}${q}`)).body;
  return { p, src, g, repo, clone, commitIn, config, run, status, waitState, logs };
}

// ------------------------------------------------------------------------------------------- configuration

test('run configuration: explicit validation, the documented command-string rule, env masked in the log', async () => {
  // The single-string form splits on spaces only; anything a shell would interpret is refused.
  assert.deepEqual(splitCommand('npm run dev -- --port 5173'), ['npm', 'run', 'dev', '--', '--port', '5173']);
  for (const bad of ['npm run dev && rm -rf /', 'echo $HOME', 'vite "a b"', 'a | b', 'a;b', 'a > out', 'ls *']) {
    assert.throws(() => splitCommand(bad), RunConfigError, bad);
  }
  const c = parseRunConfig({ command: ['npm', 'run', 'dev'], cwd: './web/', env: { PORT: '5173' }, url: 'http://127.0.0.1:5173', setup: 'npm ci' });
  assert.deepEqual(c, { command: ['npm', 'run', 'dev'], cwd: 'web', env: { PORT: '5173' }, url: 'http://127.0.0.1:5173', setup: ['npm', 'ci'], healthUrl: null, healthTimeoutSec: 60, setupTimeoutSec: 600 });
  const refused: [unknown, RegExp][] = [
    [{}, /command is required/],
    [{ command: [] }, /non-empty list/],
    [{ command: ['node', 1] }, /command\[1\] must be text/],
    [{ command: ['node'], cwd: '../outside' }, /may not contain "\.\."/],
    [{ command: ['node'], cwd: '/etc' }, /relative to the repository/],
    [{ command: ['node'], env: { '1BAD': 'x' } }, /env name "1BAD" is not valid/],
    [{ command: ['node'], env: { A: 5 } }, /env A must be text/],
    [{ command: ['node'], url: 'file:///etc/passwd' }, /must start with http/],
    [{ command: ['node'], url: 'http://user:pw@127.0.0.1:1' }, /user name or password/],
    [{ command: ['node'], healthUrl: 'http://example.com/health' }, /must be on this machine/],
    [{ command: ['node'], healthTimeoutSec: 0 }, /healthTimeoutSec must be a whole number/],
    [{ command: ['node'], port: 5173 }, /Unknown run setting "port"/],
  ];
  for (const [v, why] of refused) assert.throws(() => parseRunConfig(v), why, JSON.stringify(v));
  assert.deepEqual(maskEnv(c).env, { PORT: '•••' });
  assert.deepEqual(parseTarget('main'), { kind: 'main' });
  assert.deepEqual(parseTarget('ticket:t_1'), { kind: 'ticket', ticketId: 't_1' });
  assert.throws(() => parseTarget('ticket:../x'), /target must be/);
  // The product's environment: the fixed pass-through list plus the configured variables; never the app's keys.
  const env = runEnv({ GREETING: 'hi' });
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GREETING, 'hi');
  assert.equal(env.PATH, process.env.PATH);

  const s = await project('RunConfig');
  assert.deepEqual((await api(`/projects/${s.p.id}/run`)).body.config, null);
  const bad = await api(`/projects/${s.p.id}/run/config`, { method: 'PUT', body: { command: 'npm run dev && x' } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /no shell runs/);
  await s.config({ command: 'npm run dev', env: { API_TOKEN: 'hunter2' }, url: 'http://127.0.0.1:5173' });
  await s.config({ command: ['npm', 'start'], env: { API_TOKEN: 'hunter3' }, url: 'http://127.0.0.1:5173' });
  const view = (await api(`/projects/${s.p.id}/run/config`)).body;
  assert.deepEqual(view.config.env, { API_TOKEN: 'hunter3' }, 'the owner reads their own values back');
  assert.equal(view.log.length, 2);
  assert.equal(view.log[0].before, null);
  assert.deepEqual(view.log[1].before.command, ['npm', 'run', 'dev']);
  assert.deepEqual(view.log[1].after.env, { API_TOKEN: '•••' });
  assert.ok(!JSON.stringify(view.log).includes('hunter'), 'env values are never in the log');
  assert.equal(view.log[1].source, 'owner');
  assert.ok(events.some(e => e.event.type === 'run_config.updated' && e.event.projectId === s.p.id));
  assert.equal((await api(`/projects/${s.p.id}/run/config`, { method: 'DELETE' })).body.config, null);
  assert.equal((await api(`/projects/${s.p.id}/run`)).body.config, null);
});

test('start is refused without a configuration, without a repository, and for a bad target', async () => {
  const s = await project('RunRefusals');
  let r = await s.run('start');
  assert.equal(r.status, 409);
  assert.match(r.body.error, /no run configuration/);
  await s.config({ command: [NODE, 'server.mjs'] });
  r = await s.run('start', { target: 'staging' });
  assert.equal(r.status, 400);
  r = await s.run('start', { target: 'main', commit: 'abc1234' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Main always runs at the tip/);
  r = await s.run('start', { target: 'ticket:t_nope' });
  assert.equal(r.status, 404);
  const bare = app.store.createProject({ name: 'NoRepo' });
  await api(`/projects/${bare.id}/run/config`, { method: 'PUT', body: { command: [NODE, 'server.mjs'] } });
  r = await api(`/projects/${bare.id}/run/start`, { method: 'POST', body: { target: 'main' } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /no repository/);
});

// ------------------------------------------------------------------------------------------- runs

test('main: setting_up → starting → running; output captured and streamed; stop sends SIGTERM; restart; one run per target; clone untouched', async () => {
  const s = await project('RunMain');
  const port = await freePort();
  await s.config({ command: [NODE, 'server.mjs'], env: { PORT: String(port), GREETING: 'hello there' }, url: `http://127.0.0.1:${port}` });
  const cloneHead = s.clone('rev-parse', 'HEAD');
  const from = events.length;
  const r = await s.run('start');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.run.state, 'setting_up');
  assert.equal(r.body.run.url, `http://127.0.0.1:${port}`);
  const running = await s.waitState('running');
  assert.equal(running.commitSha, s.clone('rev-parse', 'refs/heads/main'));
  assert.ok(running.pid > 0 && alive(running.pid));
  // "running" means the process is alive; the product answers once it listens.
  assert.deepEqual((await until(() => get(`http://127.0.0.1:${port}/`), 'the server'))?.text, 'version main-1');
  // A second start of the same target is refused while it runs.
  const again = await s.run('start');
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already running/);

  // The states it went through, in order, from the SSE stream; its output lines, in order, with their streams.
  const states = events.slice(from).filter(e => e.event.type === 'product_run.updated' && e.event.projectId === s.p.id).map(e => (e.event as any).run.state);
  assert.deepEqual([...new Set(states)], ['setting_up', 'starting', 'running']);
  // stdout and stderr are separate pipes, so their lines arrive in no fixed order: wait for each line explicitly.
  const want = (l: any) => [`listening on ${port}`, 'stderr hello'].every(t => l.lines.some((x: any) => x.text === t)) && l.lines.some((x: any) => x.text.startsWith('secret visible: '));
  const log = await until(async () => { const l = await s.logs(); return want(l) && l; }, 'the listening, stderr and env lines');
  assert.equal(log.source, 'memory');
  const texts = log.lines.map((x: any) => `${x.stream}:${x.text}`);
  assert.ok(texts.includes('stderr:stderr hello'));
  // stderr is not a failure by itself (Node writes warnings there): only the app's own lines reporting a failure carry it.
  assert.ok(log.lines.every((x: any) => !x.failure), 'no failure lines in a healthy run');
  assert.ok(texts.some((t: string) => t.startsWith('stdout:secret visible: no; greeting: hello there; cwd: ')), texts.join('\n'));
  assert.ok(texts.some((t: string) => t.startsWith(`system:$ ${NODE} server.mjs`)));
  // Log lines are streamed in batches: wait for the batch that carries the listening line.
  const streamedText = () => events.slice(from).filter(e => e.event.type === 'product_run.log').flatMap(e => (e.event as any).lines.map((l: any) => l.text as string));
  await until(() => streamedText().includes(`listening on ${port}`), 'the listening line on the event stream');
  // Only new lines after a seq.
  const last = log.lines.at(-1).seq;
  assert.deepEqual((await s.logs('main', `&after=${last}`)).lines, []);

  // It runs from its own checkout, never in the clone's working tree.
  assert.ok(running.checkoutPath.startsWith(path.join(app.config.dataDir, 'run', s.p.id)));
  assert.notEqual(running.checkoutPath, s.repo.clonePath);
  assert.equal(s.clone('rev-parse', 'HEAD'), cloneHead);
  assert.equal(s.clone('status', '--porcelain'), '');

  const stopped = await s.run('stop');
  assert.equal(stopped.body.run.state, 'stopped');
  assert.equal(stopped.body.run.stopRequested, true);
  assert.equal(stopped.body.run.exitCode, 0, 'the fixture exits 0 on SIGTERM');
  assert.equal(alive(running.pid), false);
  assert.equal(await get(`http://127.0.0.1:${port}/`), null);
  assert.ok((await s.logs()).lines.some((x: any) => x.text === 'got SIGTERM'));
  // The log file has the whole run.
  assert.match(fs.readFileSync(running.logPath, 'utf8'), /stdout listening on \d+\n/);

  // Restart picks up the base branch's current tip (a merge landed meanwhile).
  const merged = s.commitIn('refs/heads/main', { 'version.txt': 'main-2\n' }, 'al/merged-1');
  s.clone('update-ref', 'refs/heads/main', merged);
  await s.run('start');
  const r1 = await s.waitState('running');
  const restarted = await s.run('restart');
  assert.equal(restarted.status, 200);
  const r2 = await s.waitState('running');
  assert.notEqual(r2.runId, r1.runId);
  assert.equal(r2.commitSha, merged);
  assert.equal((await until(() => get(`http://127.0.0.1:${port}/`), 'the restarted server'))?.text, 'version main-2');
  assert.equal(alive(r1.pid), false);
  await s.run('stop');
  assert.equal(s.clone('rev-parse', 'HEAD'), cloneHead, 'the clone\'s own checkout never moved');
});

test('a ticket runs its output commit in its own checkout, next to main; never in a worker\'s worktree', async () => {
  const s = await project('RunTicket');
  // The product reads its port from port.txt: main and the ticket's change serve on different ports.
  const [mainPort, ticketPort] = [await freePort(), await freePort()];
  const base = s.clone('rev-parse', 'refs/heads/main');
  const onMain = s.commitIn(base, { 'port.txt': `${mainPort}\n` }, 'al/port');
  s.clone('update-ref', 'refs/heads/main', onMain);
  await s.config({ command: [NODE, 'server.mjs'], url: `http://127.0.0.1:${mainPort}` });

  const phase = app.roadmap.add(s.p.id, { kind: 'owner' }, { level: 'phase', title: 'Core' });
  const item = app.roadmap.add(s.p.id, { kind: 'owner' }, { parentId: phase.id, level: 'feature', title: 'Version two', acceptance: ['Shows v2'] });
  app.roadmap.markReadyWithoutApproval(item.id, 'test setup');
  const t = app.tickets.create(s.p.id, item.id);
  // No output yet: nothing to run.
  let r = await s.run('start', { target: `ticket:${t.id}` });
  assert.equal(r.status, 404);
  assert.match(r.body.error, /no output yet/);
  const out1 = s.commitIn(onMain, { 'version.txt': 'ticket-1\n', 'port.txt': `${ticketPort}\n` }, `al/${t.id}-1`);
  app.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, report, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('out_1', t.id, 1, 1, out1, null, null, new Date().toISOString());

  await s.run('start');
  r = await s.run('start', { target: `ticket:${t.id}` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [m, tk] = [await s.waitState('running'), await s.waitState('running', `ticket:${t.id}`)];
  assert.equal(tk.commitSha, out1);
  assert.equal(tk.kind, 'ticket');
  assert.equal(tk.ticketId, t.id);
  assert.notEqual(tk.checkoutPath, m.checkoutPath);
  assert.ok(!tk.checkoutPath.startsWith(app.worktrees.root), 'not under the workers\' worktrees');
  assert.equal((await until(() => get(`http://127.0.0.1:${mainPort}/`), 'main'))?.text, 'version main-1');
  assert.equal((await until(() => get(`http://127.0.0.1:${ticketPort}/`), 'ticket'))?.text, 'version ticket-1');
  // The status lists main first, then the ticket.
  const targets = (await api(`/projects/${s.p.id}/run`)).body.targets.map((x: any) => x.target);
  assert.deepEqual(targets, ['main', `ticket:${t.id}`]);
  // Stopping one leaves the other running.
  await s.run('stop', { target: `ticket:${t.id}` });
  assert.equal((await get(`http://127.0.0.1:${mainPort}/`))?.text, 'version main-1');
  await s.run('stop');

  // A later output; and an explicit earlier one by its commit (it must be one of the ticket's outputs).
  const out2 = s.commitIn(out1, { 'version.txt': 'ticket-2\n' }, `al/${t.id}-1b`);
  app.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, report, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('out_2', t.id, 1, 2, out2, null, null, new Date().toISOString());
  await s.run('start', { target: `ticket:${t.id}` });
  assert.equal((await s.waitState('running', `ticket:${t.id}`)).commitSha, out2);
  assert.equal((await until(() => get(`http://127.0.0.1:${ticketPort}/`), 'ticket server'))?.text, 'version ticket-2');
  await s.run('stop', { target: `ticket:${t.id}` });
  r = await s.run('start', { target: `ticket:${t.id}`, commit: out1 });
  assert.equal((await s.waitState('running', `ticket:${t.id}`)).commitSha, out1);
  await s.run('stop', { target: `ticket:${t.id}` });
  r = await s.run('start', { target: `ticket:${t.id}`, commit: onMain });
  assert.equal(r.status, 404);
  assert.match(r.body.error, /not one of this ticket's outputs/);

  // Removing the ticket's checkout (not while it runs).
  assert.equal(fs.existsSync(tk.checkoutPath), true);
  const rm = await api(`/projects/${s.p.id}/run/checkout/remove`, { method: 'POST', body: { target: `ticket:${t.id}` } });
  assert.deepEqual(rm.body, { removed: true });
  assert.equal(fs.existsSync(tk.checkoutPath), false);
  assert.ok(!s.clone('worktree', 'list').includes(tk.checkoutPath));
});

test('setup runs when the commit changed, is skipped otherwise; a failing setup fails the run', async () => {
  const s = await project('RunSetup');
  const port = await freePort();
  const setupLog = path.join(tmp('al-setuplog-'), 'setup.log');
  await s.config({ command: [NODE, 'server.mjs'], setup: [NODE, 'setup.mjs'], env: { PORT: String(port), SETUP_LOG: setupLog } });
  const cycle = async () => { await s.run('start'); const st = await s.waitState('running'); await s.run('stop'); return st; };
  assert.equal((await cycle()).setupRan, true);
  assert.equal((await cycle()).setupRan, false, 'same commit, same setup: skipped');
  assert.match((await s.logs()).lines.map((l: any) => l.text).join('\n'), /Setup skipped/);
  const next = s.commitIn('refs/heads/main', { 'version.txt': 'main-2\n' }, 'al/next');
  s.clone('update-ref', 'refs/heads/main', next);
  assert.equal((await cycle()).setupRan, true, 'the commit changed');
  // Asked for explicitly.
  await s.run('start', { target: 'main', forceSetup: true });
  assert.equal((await s.waitState('running')).setupRan, true);
  await s.run('stop');
  assert.deepEqual(fs.readFileSync(setupLog, 'utf8').trim().split('\n'), ['main-1', 'main-2', 'main-2']);
  // A changed setup command runs again, and its failure fails the run (the command never starts).
  await s.config({ command: [NODE, 'server.mjs'], setup: [NODE, 'setup.mjs'], env: { PORT: String(port), SETUP_LOG: setupLog, SETUP_EXIT: '2' } });
  await s.run('start');
  const failed = await s.waitState('failed');
  assert.equal(failed.exitCode, 2);
  assert.match(failed.error, /Setup exited with code 2/);
  assert.equal(failed.pid, null);
  assert.equal(await get(`http://127.0.0.1:${port}/`), null);
});

test('switching the project\'s repository makes the checkout again from the new clone; Remove this checkout; a checkout without a recorded repository is made again', async () => {
  const s = await project('RunSwitch');
  const port = await freePort();
  await s.config({ command: [NODE, 'server.mjs'], setup: [NODE, 'setup.mjs'], env: { PORT: String(port) } });
  await s.run('start');
  const a = await s.waitState('running');
  assert.equal(a.hasCheckout, true);
  assert.equal((await until(() => get(`http://127.0.0.1:${port}/`), 'repo A'))?.text, 'version main-1');
  await s.run('stop');

  // Repository B: unrelated history (none of A's commits), connected and chosen in Build settings › CTO › Repository.
  const srcB = tmp('al-runsrcb-');
  const gb = (...x: string[]) => execFileSync('git', x, { cwd: srcB, stdio: 'pipe' }).toString().trim();
  gb('init', '-q', '-b', 'main'); gb('config', 'user.email', 't@t'); gb('config', 'user.name', 't');
  for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(srcB, f));
  fs.writeFileSync(path.join(srcB, 'version.txt'), 'repo-b\n');
  gb('add', '.'); gb('commit', '-qm', 'B');
  const b = app.repos.connect(s.p.id, { localPath: srcB });
  await b.done;
  await app.cto.updateSettings(s.p.id, { repoId: b.repo.id });

  // Before the fix this failed with "git checkout failed: fatal: unable to read tree": the checkout still used A's git dir.
  await s.run('start');
  const r = await s.waitState('running');
  assert.equal(r.commitSha, gb('rev-parse', 'HEAD'));
  assert.equal(r.checkoutPath, a.checkoutPath, 'the same folder, made again');
  assert.equal(r.setupRan, true, 'a new checkout runs setup');
  assert.equal((await until(() => get(`http://127.0.0.1:${port}/`), 'repo B'))?.text, 'version repo-b');
  assert.ok(!s.clone('worktree', 'list').includes(a.checkoutPath), 'repository A no longer lists the checkout');
  const bList = execFileSync('git', ['worktree', 'list'], { cwd: b.repo.clonePath }).toString();
  assert.ok(bList.includes(fs.realpathSync(r.checkoutPath)) || bList.includes(r.checkoutPath), bList);

  // Remove this checkout: refused while it runs; afterwards the folder and the row are gone and the next start makes it again.
  const busy = await api(`/projects/${s.p.id}/run/checkout/remove`, { method: 'POST', body: { target: 'main' } });
  assert.equal(busy.status, 409);
  await s.run('stop');
  const rm = await api(`/projects/${s.p.id}/run/checkout/remove`, { method: 'POST', body: { target: 'main' } });
  assert.deepEqual(rm.body, { removed: true });
  assert.equal(fs.existsSync(r.checkoutPath), false);
  assert.equal((await s.status()).hasCheckout, false);
  assert.ok(!execFileSync('git', ['worktree', 'list'], { cwd: b.repo.clonePath }).toString().includes(r.checkoutPath));
  assert.deepEqual((await api(`/projects/${s.p.id}/run/checkout/remove`, { method: 'POST', body: { target: 'main' } })).body, { removed: false });
  await s.run('start');
  assert.equal((await s.waitState('running')).setupRan, true);
  await s.run('stop');

  // A checkout recorded before repositories were (repo_id NULL) is made again once, then reused.
  app.db.prepare('UPDATE run_checkouts SET repo_id=NULL WHERE project_id=?').run(s.p.id);
  await s.run('start');
  assert.equal((await s.waitState('running')).setupRan, true);
  await s.run('stop');
  await s.run('start');
  assert.equal((await s.waitState('running')).setupRan, false);
  await s.run('stop');
});

test('exits and failures: a non-zero exit fails, exit 0 by itself is stopped, a missing program fails, a missing cwd fails', async () => {
  const s = await project('RunExits');
  await s.config({ command: [NODE, 'server.mjs'], env: { EXIT_CODE: '3' } });
  await s.run('start');
  let st = await s.waitState('failed');
  assert.equal(st.exitCode, 3);
  assert.equal(st.stopRequested, false);
  assert.match(st.error, /exited with code 3/);
  assert.ok((await s.logs()).lines.some((l: any) => l.text === 'exiting by myself'));
  // The app's "Failed …" line is the one marked as a failure (explicit field; the UI shows only those in red).
  const failed = (await s.logs()).lines.filter((l: any) => l.failure);
  assert.deepEqual(failed.map((l: any) => [l.stream, /^Failed \(exit code 3\)/.test(l.text)]), [['system', true]]);

  await s.config({ command: [NODE, '-e', 'console.log("done")'] });
  await s.run('start');
  st = await s.waitState('stopped');
  assert.equal(st.exitCode, 0);
  assert.match(st.error, /exited by itself/);

  await s.config({ command: ['al-no-such-program-xyz'] });
  await s.run('start');
  st = await s.waitState('failed');
  assert.match(st.error, /Could not start "al-no-such-program-xyz": .*ENOENT/);

  await s.config({ command: [NODE, 'server.mjs'], cwd: 'nope' });
  await s.run('start');
  st = await s.waitState('failed');
  assert.match(st.error, /"nope" does not exist in this commit/);

  // A relative cwd that exists: the process runs there.
  const port = await freePort();
  await s.config({ command: [NODE, '../server.mjs'], cwd: 'web', env: { PORT: String(port) } });
  await s.run('start');
  await s.waitState('running');
  const line = await until(async () => (await s.logs()).lines.find((l: any) => l.text.startsWith('secret visible')), 'the cwd line');
  assert.match(line.text, /cwd: .*\/main\/web$/);
  await s.run('stop');
});

test('stop escalates to SIGKILL when the process ignores SIGTERM', async () => {
  const s = await project('RunKill');
  const port = await freePort();
  await s.config({ command: [NODE, 'server.mjs'], env: { PORT: String(port), IGNORE_TERM: '1' } });
  await s.run('start');
  const st = await s.waitState('running');
  await until(async () => (await s.logs()).lines.some((l: any) => l.text === `listening on ${port}`), 'listening');
  const t0 = Date.now();
  const stopped = (await s.run('stop')).body.run;
  assert.ok(Date.now() - t0 >= 700, 'waited for the stop timeout');
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.signal, 'SIGKILL');
  assert.equal(alive(st.pid), false);
  const texts = (await s.logs()).lines.map((l: any) => l.text);
  assert.ok(texts.includes('ignoring SIGTERM'));
  assert.ok(texts.some((t: string) => /killed \(SIGKILL\)/.test(t)));
});

test('explicit health check: starting until healthUrl answers 2xx; failed (and stopped) when it never does', async () => {
  const s = await project('RunHealth');
  const port = await freePort();
  await s.config({ command: [NODE, 'server.mjs'], env: { PORT: String(port), HEALTH_DELAY_MS: '600' }, healthUrl: `http://127.0.0.1:${port}/health`, healthTimeoutSec: 10 });
  const from = events.length;
  await s.run('start');
  const st = await s.waitState('running');
  assert.ok(Date.parse(st.runningAt) - Date.parse(st.startedAt) >= 500, 'running only after /health answered 2xx');
  const states = events.slice(from).filter(e => e.event.type === 'product_run.updated' && e.event.projectId === s.p.id).map(e => (e.event as any).run.state);
  assert.ok(states.indexOf('starting') < states.indexOf('running'));
  assert.ok((await s.logs()).lines.some((l: any) => /Health check passed/.test(l.text)));
  await s.run('stop');

  const other = await freePort();
  await s.config({ command: [NODE, 'server.mjs'], env: { PORT: String(port) }, healthUrl: `http://127.0.0.1:${other}/health`, healthTimeoutSec: 1 });
  await s.run('start');
  const failed = await s.waitState('failed');
  assert.match(failed.error, /did not answer 2xx within 1s/);
  assert.equal(alive(failed.pid), false);
});

test('the ring buffer keeps the newest lines; the log file keeps them all', async () => {
  const s = await project('RunRing');
  const port = await freePort();
  await s.config({ command: [NODE, 'server.mjs'], env: { PORT: String(port), LINES: '500' } });
  await s.run('start');
  await s.waitState('running');
  const l = await until(async () => { const x = await s.logs('main', '&limit=5000'); return x.lines.some((y: any) => y.text === `listening on ${port}`) && x; }, 'all lines');
  assert.equal(l.lines.length, 200, 'bounded (ringLines = 200 in this app)');
  assert.ok(l.firstSeq > 1);
  assert.ok(!l.lines.some((y: any) => y.text === 'line 1'));
  assert.equal((await s.logs('main', '&limit=10')).lines.length, 10);
  const st = await s.status();
  await s.run('stop');
  const file = fs.readFileSync(st.logPath, 'utf8');
  assert.match(file, /stdout line 1\n/);
  assert.match(file, /stdout line 500\n/);
});

// ------------------------------------------------------------------------------------------- proposals

test('a proposal from the Engineering room is an owner decision; applied only when the owner accepts', async () => {
  const s = await project('RunPropose');
  await app.rooms.ensure(s.p.id);
  const rooms = app.rooms.view(s.p.id);
  const plan = rooms.find(r => r.stage === 'plan')!;
  const define = rooms.find(r => r.stage === 'define')!;
  const tl = plan.participants[0];
  const tool = proposeRunConfigTool({ store: app.store, decisions: app.decisions, configs: app.runConfigs, changed: () => {} });
  const ctx = (room: typeof plan) => ({ projectId: s.p.id, groupId: room.group.id, discussionId: room.current.id, participantId: room.participants[0].id, runId: 'run_x', runKind: 'reply' as const });
  const args = { command: ['npm', 'run', 'dev'], cwd: 'web', env: { PORT: '5173' }, url: 'http://127.0.0.1:5173', setup: ['npm', 'ci'], reason: 'README › Development' };

  assert.match(outputText(await tool.run(args, ctx(define))), /Engineering room/);
  assert.match(outputText(await tool.run({ ...args, command: ['npm', 'run', 'dev', '&&', 'x'], url: 'ftp://x' }, ctx(plan))), /^Error: url must start with http/);
  assert.match(outputText(await tool.run({ ...args, reason: '' }, ctx(plan))), /reason is required/);
  const out = outputText(await tool.run(args, ctx(plan)));
  assert.match(out, /^Proposed \(proposal rcp_\w+, decision dec_\w+\)/);
  assert.equal(app.runConfigs.get(s.p.id), null, 'nothing is applied by proposing');
  assert.match(outputText(await tool.run(args, ctx(plan))), /already waiting for the owner/);

  const inbox = (await api(`/projects/${s.p.id}/inbox`)).body;
  const item = inbox.items.find((i: any) => i.kind === 'decision');
  assert.equal(item.stage, 'plan');
  assert.equal(item.participantId, tl.id);
  assert.deepEqual(item.options.map((o: any) => o.label), ['Use this run configuration', 'Don\'t use it']);
  assert.equal(item.recommended, 0);
  assert.match(item.options[0].consequence, /Command: npm run dev\nIn: web\nSetup when the commit changed: npm ci\nEnvironment: PORT=5173\nOpen: http:\/\/127\.0\.0\.1:5173/);
  assert.deepEqual(item.runProposal.config.command, ['npm', 'run', 'dev']);
  assert.equal((await api(`/projects/${s.p.id}/run`)).body.proposals.length, 1);

  // The owner accepts: applied, logged with its source.
  const ans = await api(`/decisions/${item.requestId}/answer`, { method: 'POST', body: { option: 0 } });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.deepEqual(app.runConfigs.get(s.p.id)?.command, ['npm', 'run', 'dev']);
  const log = app.runConfigs.log(s.p.id);
  assert.equal(log.at(-1)!.source, 'proposal');
  assert.equal(app.runConfigs.proposals(s.p.id).at(-1)!.status, 'accepted');
  await app.engine.waitIdle(plan.current.id);

  // A second proposal, dismissed: rejected, nothing changes. A third, answered "Don't use it": rejected too.
  for (const resolve of ['dismiss', 'reject'] as const) {
    assert.match(outputText(await tool.run({ ...args, command: ['pnpm', 'dev'] }, ctx(plan))), /^Proposed/);
    const p = app.runConfigs.proposals(s.p.id, 'open')[0];
    const r = resolve === 'dismiss' ? await api(`/decisions/${p.decisionId}/dismiss`, { method: 'POST', body: {} })
      : await api(`/decisions/${p.decisionId}/answer`, { method: 'POST', body: { option: 1 } });
    assert.equal(r.status, 200);
    assert.equal(app.runConfigs.proposal(p.id)!.status, 'rejected');
    assert.deepEqual(app.runConfigs.get(s.p.id)?.command, ['npm', 'run', 'dev']);
    await app.engine.waitIdle(plan.current.id);
  }
});

test('a proposal from the CTO is one of its questions; applied only on "Use this run configuration"', async () => {
  const s = await project('RunProposeCto');
  const exec = async (args: Record<string, unknown>) => (await app.cto['execute'](s.p.id, { id: 'x', name: 'propose_run_config', arguments: args })).output as string;
  const args = { command: ['npm', 'start'], url: 'http://127.0.0.1:3000', env: { PORT: '3000' }, reason: 'package.json scripts.start' };
  assert.match(await exec(args), /Work mode is off/);
  app.store.setWorkMode(s.p.id, true);
  assert.ok(app.cto.toolSpecs().some(t => t.name === 'propose_run_config'));
  const out = await exec(args);
  assert.match(out, /^Proposed \(proposal rcp_\w+, question q_\w+\)/);
  // Answering wakes the CTO: keep Work mode off so no CTO process starts in this test.
  app.store.setWorkMode(s.p.id, false);
  const q = app.ctoMemory.questions(s.p.id, 'open')[0];
  assert.deepEqual(q.options, ['Use this run configuration', 'Don\'t use it']);
  const item = (await api(`/projects/${s.p.id}/inbox`)).body.items.find((i: any) => i.kind === 'cto_question');
  assert.equal(item.runProposal.proposedBy, 'cto');
  // A free-text answer without the option is not an acceptance.
  assert.equal((await api(`/cto/questions/${q.id}/answer`, { method: 'POST', body: { text: 'Use port 4000 instead' } })).status, 200);
  assert.equal(app.runConfigs.get(s.p.id), null);
  assert.equal(app.runConfigs.byQuestion(q.id)!.status, 'rejected');

  app.store.setWorkMode(s.p.id, true);
  await exec(args);
  app.store.setWorkMode(s.p.id, false);
  const q2 = app.ctoMemory.questions(s.p.id, 'open')[0];
  assert.equal((await api(`/cto/questions/${q2.id}/answer`, { method: 'POST', body: { option: 0 } })).status, 200);
  assert.deepEqual(app.runConfigs.get(s.p.id), parseRunConfig({ command: ['npm', 'start'], url: 'http://127.0.0.1:3000', env: { PORT: '3000' } }));
  assert.equal(app.runConfigs.byQuestion(q2.id)!.status, 'accepted');
});

// ------------------------------------------------------------------------------------------- shutdown

test('shutdown stops every run; a run left active by a crashed app is marked failed at the next start', async () => {
  const b = await boot();
  const p = b.app.store.createProject({ name: 'RunShutdown' });
  const src = tmp('al-runsrc-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' }).toString().trim();
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(src, f));
  g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done } = b.app.repos.connect(p.id, { localPath: src });
  await done;
  await b.app.cto.updateSettings(p.id, { repoId: repo.id });
  const port = await freePort();
  await b.api(`/projects/${p.id}/run/config`, { method: 'PUT', body: { command: [NODE, 'server.mjs'], env: { PORT: String(port) } } });
  await b.api(`/projects/${p.id}/run/start`, { method: 'POST', body: { target: 'main' } });
  const st = await until(async () => { const t = (await b.api(`/projects/${p.id}/run`)).body.targets[0]; return t.state === 'running' && t; }, 'running');
  assert.ok(alive(st.pid));
  await until(() => get(`http://127.0.0.1:${port}/`), 'the server');
  await until(() => b.app.runner.logs(p.id, { kind: 'main' }).lines.some(l => l.text === `listening on ${port}`), 'listening');
  await b.app.close();
  assert.equal(alive(st.pid), false, 'the product stopped with the app');
  assert.equal(await get(`http://127.0.0.1:${port}/`), null);

  // Reopen the same data: the run is recorded as stopped. Then simulate a crash (a row left "running").
  const again = await createApp({ config: { dataDir: b.dataDir, port: 0 }, token: 'tok', staticDir: b.dataDir,
    providers: [new FakeProvider(() => ({ text: 'x' }), 'chatgpt'), new FakeProvider(() => ({ text: 'x' }), 'claude-cli')] });
  assert.equal(again.runner.statusOf(p.id, { kind: 'main' }).state, 'stopped');
  // After a restart the log comes from the run's log file.
  const fromFile = again.runner.logs(p.id, { kind: 'main' });
  assert.equal(fromFile.source, 'file');
  assert.ok(fromFile.lines.some(l => l.text === `listening on ${port}` && l.stream === 'stdout'));
  again.db.prepare(`UPDATE product_runs SET state='running', pid=999999 WHERE id=?`).run(st.runId);
  await again.close();
  const third = await createApp({ config: { dataDir: b.dataDir, port: 0 }, token: 'tok', staticDir: b.dataDir,
    providers: [new FakeProvider(() => ({ text: 'x' }), 'chatgpt'), new FakeProvider(() => ({ text: 'x' }), 'claude-cli')] });
  const s3 = third.runner.statusOf(p.id, { kind: 'main' });
  assert.equal(s3.state, 'failed');
  assert.match(s3.error!, /The app stopped while this run was active \(process 999999\)/);
  await third.close();
});
