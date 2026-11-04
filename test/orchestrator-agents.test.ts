// Orchestrator O1 with real processes (fake CLIs), the HTTP API, git worktrees and tickets.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';
import { Roadmap } from '../server/core/roadmap.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { AgentStore } from '../server/orchestrator/store.ts';
import { AgentSupervisor, SpawnRefused, type SpawnRequest } from '../server/orchestrator/supervisor.ts';
import { Worktrees, WorktreeError } from '../server/orchestrator/worktrees.ts';
import { Tickets } from '../server/orchestrator/tickets.ts';
import type { AgentNode } from '../server/orchestrator/types.ts';
import { CODEX_PROFILE_CONFIG, codexRefusalReason, loginStatusState } from '../server/orchestrator/codexProfile.ts';

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-orch-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const dataDir = tmp('al-orch-');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'x' }), 'chatgpt'), new FakeProvider(() => ({ text: 'x' }), 'claude-cli')],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000, ctoWakeBatchMs: 30 },
});
after(() => app.close());

const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: await res.json() as any };
};

const project = app.store.createProject({ name: 'Assembly' });
app.store.setWorkMode(project.id, true);
const cwd = tmp('al-orch-cwd-');

/** Runs fn with extra env for the fake CLIs, restoring afterwards. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
async function until(id: string, ok: (n: AgentNode) => boolean, ms = 8000): Promise<AgentNode> {
  const end = Date.now() + ms;
  for (;;) {
    const n = app.agents.node(id);
    if (n && ok(n)) return n;
    if (Date.now() > end) throw new Error(`timed out; node is ${JSON.stringify(n && { state: n.state, error: n.error })}`);
    await new Promise(r => setTimeout(r, 20));
  }
}
const req = (o: Partial<SpawnRequest> = {}): SpawnRequest => ({
  projectId: project.id, kind: 'worker', harness: 'claude_code', name: 'Worker 1', model: 'opus', effort: 'high', taskLabel: 'Build X',
  cwd, prompt: 'go', profile: 'worktree_write', sandbox: { allowedDomains: ['registry.npmjs.org'], denyRead: ['~/.ssh'], allowRead: [cwd] }, ...o,
});
const readLog = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('Claude Code worker: locked-down flags and env, org-chart nodes from task/hook events, stop via work mode', async () => {
  const log = path.join(tmp('al-log-'), 'claude.jsonl');
  const updates: AgentNode[] = [];
  const off = app.bus.subscribe(({ event }) => { if (event.type === 'agent.updated') updates.push(...event.nodes); });
  const root = await withEnv({ FAKE_LOG: log, ANTHROPIC_API_KEY: 'sk-should-not-leak' },
    () => app.supervisor.spawn(req({ bashAllow: ['Bash(npm test:*)', 'Bash(x) ; rm -rf ~'] })));
  await until(root.id, n => n.state === 'idle');

  const [inv] = readLog(log).filter((l: any) => !l.argv.includes('--help') && !l.argv.includes('--version'));
  const a: string[] = inv.argv;
  for (const f of ['--include-hook-events', '--forward-subagent-text', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf('--name') + 1], 'Worker 1');
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(a[a.indexOf('--setting-sources') + 1], '');
  const allowed = a[a.indexOf('--allowedTools') + 1];
  assert.ok(allowed.includes('Bash(npm test:*)') && !allowed.includes('rm -rf'), 'only well-formed Bash rules');
  assert.ok(a[a.indexOf('--disallowedTools') + 1].includes('Bash(git push:*)'));
  assert.ok(!a.includes('--fallback-model') && !a.includes('--dangerously-skip-permissions'));
  assert.equal(inv.env.ANTHROPIC_API_KEY, undefined, 'billing env scrubbed');
  assert.equal(inv.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1');
  assert.equal(inv.cwd, fs.realpathSync(cwd));

  const { body } = await api(`/projects/${project.id}/agents`);
  assert.equal(body.workMode, true);
  const by = (k: string) => body.nodes.find((n: AgentNode) => n.externalKey === k);
  const r = by('root'), t1 = by('t1'), t2 = by('t2');
  assert.deepEqual(body.nodes.map((n: AgentNode) => n.externalKey).sort(), ['root', 't1', 't2', 't3'], 'shell and ambient tasks excluded');
  assert.equal(r.state, 'idle'); assert.equal(r.cliVersion, '2.1.400'); assert.equal(r.effortRequested, 'high');
  assert.deepEqual(r.tokens, { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, total: 165 });
  assert.equal(t1.parentId, r.id); assert.equal(t1.name, 'Explore'); assert.equal(t1.effortObserved, 'medium');
  assert.equal(t1.modelObserved, 'claude-haiku-5-5'); assert.equal(t1.tokens.total, 1500); assert.equal(t1.toolUses, 4);
  assert.equal(t1.modelSummary, 'Found 3 files'); assert.equal(t1.state, 'completed'); assert.equal(t1.meta.transcriptPath, '/tmp/t1.jsonl');
  assert.equal(t2.parentId, t1.id); assert.equal(t2.state, 'completed');
  assert.equal(by('t3').state, 'running', 'filled in from the live set');
  assert.ok(updates.some(n => n.externalKey === 't1'), 'agent.updated events emitted');

  const ev = await api(`/agents/${t1.id}/events?after=0`);
  assert.equal(ev.body.rootId, r.id);
  assert.equal(ev.body.events[0].subtype, 'spawn');

  // A follow-up message runs another turn on the same process; tokens add up per turn.
  assert.equal(app.supervisor.send(r.id, 'again'), true);
  await until(r.id, n => n.tokens.total === 330 && n.state === 'idle');

  // Rebuilding from the event log reproduces the stored nodes exactly.
  const before = app.agents.nodes(project.id).filter(n => n.rootId === r.id);
  app.agents.rebuild(r.id);
  assert.deepEqual(app.agents.nodes(project.id).filter(n => n.rootId === r.id), before);

  const stop = await api(`/projects/${project.id}/work-mode`, { method: 'POST', body: { on: false } });
  assert.deepEqual(stop.body, { workMode: false, stopped: 1 });
  const done = await until(r.id, n => n.state === 'stopped');
  assert.equal(done.error, null, 'a stop is not a failure');
  assert.equal(app.agents.node(by('t3').id)!.state, 'stopped');
  await assert.rejects(app.supervisor.spawn(req()), (e: SpawnRefused) => e.code === 'work_mode_off');
  assert.equal((await api(`/projects/${project.id}/work-mode`, { method: 'POST', body: { on: true } })).body.workMode, true);
  off();
});

test('Claude Code workers run only inside the OS sandbox: sandbox settings, file tools confined, .git protected; fail closed', async () => {
  const log = path.join(tmp('al-log-'), 'claude.jsonl');
  const root = await withEnv({ FAKE_LOG: log }, () => app.supervisor.spawn(req({ bashAllow: ['Bash(npm test)'] })));
  await until(root.id, n => n.state === 'idle');
  const [inv] = readLog(log).filter((l: any) => !l.argv.includes('--help') && !l.argv.includes('--version'));
  const a: string[] = inv.argv;
  assert.ok(a.includes('--restricted'), 'file tools confined to the worktree');
  assert.deepEqual(JSON.parse(a[a.indexOf('--settings') + 1]), {
    switchModelsOnFlag: false,
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
      network: { allowedDomains: ['registry.npmjs.org'], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },
      filesystem: { denyRead: ['~/.ssh'], allowRead: [cwd] },
    },
  });
  const denied = a[a.indexOf('--disallowedTools') + 1].split(',');
  for (const d of ['Edit(./.git)', 'Edit(./.git/**)', 'Write(./.git)', 'Write(./.git/**)']) assert.ok(denied.includes(d), d);
  assert.ok(a[a.indexOf('--allowedTools') + 1].split(',').includes('Bash(npm test)'));
  assert.equal(app.agents.events(root.id).find(e => e.type === 'al' && e.subtype === 'sandbox')!.payload.ok, true);
  await app.supervisor.stop(root.id);

  // Read-only agents get no sandbox settings, but their file tools are confined too.
  const ro = await withEnv({ FAKE_LOG: log }, () => app.supervisor.spawn(req({ kind: 'reviewer', profile: 'read_only', sandbox: undefined, name: 'Reviewer' })));
  await until(ro.id, n => n.state === 'idle');
  const roArgs: string[] = readLog(log).filter((l: any) => l.argv.includes('Reviewer')).at(-1).argv;
  assert.ok(roArgs.includes('--restricted'));
  assert.deepEqual(JSON.parse(roArgs[roArgs.indexOf('--settings') + 1]), { switchModelsOnFlag: false });
  await app.supervisor.stop(ro.id);

  // Fail closed: no sandbox configured → refused before any process starts.
  await assert.rejects(app.supervisor.spawn(req({ sandbox: undefined })), (e: SpawnRefused) => e.code === 'sandbox_unavailable');
  // Claude Code reports its sandbox is not running → the worker is stopped before its first message.
  const log2 = path.join(tmp('al-log-'), 'claude.jsonl');
  await assert.rejects(withEnv({ FAKE_SANDBOX: 'off', FAKE_LOG: log2 }, () => app.supervisor.spawn(req({ name: 'NoSandbox' }))),
    (e: SpawnRefused) => e.code === 'sandbox_unavailable' && /not running: sandbox dependencies missing/.test(e.message));
  const n = app.agents.nodes(project.id).find(x => x.name === 'NoSandbox')!;
  const failedNode = await until(n.id, x => x.state === 'failed');
  assert.match(failedNode.error!, /Refusing to run/);
  assert.equal(app.agents.events(n.id).some(e => e.type === 'assistant' || e.type === 'result'), false, 'no turn ran');
});

test('Claude Code refusals: API-key billing, credit models, overage, missing flags, usage gate, crash', async () => {
  const failed = async (env: Record<string, string>, o: Partial<SpawnRequest> = {}) => {
    const n = await withEnv(env, () => app.supervisor.spawn(req(o)));
    return until(n.id, x => x.state === 'failed');
  };
  assert.match((await failed({ FAKE_ACCOUNT_KEY: 'ANTHROPIC_API_KEY' })).error!, /Refusing to run.*ANTHROPIC_API_KEY/);
  assert.match((await failed({ FAKE_INIT_KEY: 'apiKeyHelper' })).error!, /apiKeySource "apiKeyHelper"/);
  assert.match((await failed({ FAKE_SCENARIO: 'credit_subagent' })).error!, /claude-fable-5-1.*usage credits/);
  assert.match((await failed({ FAKE_SCENARIO: 'exit_error' })).error!, /boom/);
  assert.match((await failed({ FAKE_INIT_MODEL: 'claude-haiku-5-5' }, { model: 'sonnet' })).error!, /claude-haiku-5-5 instead of the requested sonnet/, 'model substitution is refused');
  await assert.rejects(app.supervisor.spawn(req({ model: 'fable' })), (e: SpawnRefused) => e.code === 'credit_model');
  await assert.rejects(app.supervisor.spawn(req({ cwd: '/nonexistent/dir' })), (e: SpawnRefused) => e.code === 'bad_cwd');

  // Overage stops the agent and closes the gate until a newer provider usage report supersedes the stream event.
  assert.match((await failed({ FAKE_SCENARIO: 'overage' })).error!, /extra-usage credits/);
  await assert.rejects(app.supervisor.spawn(req()), (e: SpawnRefused) => e.code === 'usage_gate');
  await new Promise(r => setTimeout(r, 5));
  app.usage.accept('claude', { provider: 'claude-cli', source: 'test', fetchedAt: new Date().toISOString(), windows: [] });
  const ok = await app.supervisor.spawn(req());
  await until(ok.id, n => n.state === 'idle');
  await app.supervisor.stop(ok.id);

  const mk = (gate = () => ({ allowed: true })) => new AgentSupervisor({ store: app.agents, dataDir, claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE],
    codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], codexProfile: { home: path.join(dataDir, 'codex'), refusal: async () => undefined }, workModeOn: () => true, gate });
  await withEnv({ FAKE_HELP_OMIT: '--include-hook-events' }, () =>
    assert.rejects(mk().spawn(req()), (e: SpawnRefused) => e.code === 'cli_unsupported' && /--include-hook-events/.test(e.message)));
  await assert.rejects(mk(() => ({ allowed: false, reason: 'Claude reports This week at 100%.' })).spawn(req()), (e: SpawnRefused) => e.code === 'usage_gate');
});

test('Codex worker: ChatGPT login only, approvals declined, subagent threads in the org chart', async () => {
  const log = path.join(tmp('al-log-'), 'codex.jsonl');
  const root = await withEnv({ FAKE_LOG: log, OPENAI_API_KEY: 'sk-nope' }, () =>
    app.supervisor.spawn(req({ harness: 'codex', model: 'gpt-5.5', effort: 'medium', name: 'Codex worker' })));
  await until(root.id, n => n.state === 'idle' && n.tokens.total === 1100);
  const nodes = app.agents.nodes(project.id).filter(n => n.rootId === root.id);
  const sub = nodes.find(n => n.externalKey === 'th_sub')!;
  assert.equal(sub.name, 'Scout'); assert.equal(sub.parentId, root.id); assert.equal(sub.state, 'completed');
  assert.equal(sub.tokens.total, 440); assert.equal(sub.lastToolName, 'commandExecution');
  const lines = readLog(log);
  assert.equal(lines[0].env.OPENAI_API_KEY, undefined, 'billing env scrubbed');
  // The app's own Codex profile, never the owner's ~/.codex.
  assert.equal(lines[0].env.CODEX_HOME, path.join(dataDir, 'codex'));
  const start = lines.find((l: any) => l.method === 'thread/start');
  assert.equal(start.params.approvalPolicy, 'never'); assert.equal(start.params.sandbox, 'workspace-write');
  assert.equal(lines.find((l: any) => l.method === 'turn/start').params.effort, 'medium');
  const declined = lines.find((l: any) => l.id === 9001 && l.method === undefined);
  assert.ok(declined.error, 'approval request answered with an error, never granted');
  assert.ok(app.agents.events(root.id).some(e => e.subtype === 'al/declined_request'));
  assert.equal(await app.supervisor.stop(root.id), true);
  await until(root.id, n => n.state === 'stopped');

  for (const [env, re] of [[{ FAKE_CODEX_ACCOUNT: 'apiKey' }, /signed in with "apiKey"/], [{ FAKE_CODEX_PROVIDER: 'openrouter' }, /model provider "openrouter"/]] as const) {
    const log2 = path.join(tmp('al-log-'), 'codex.jsonl');
    const n = await withEnv({ ...env, FAKE_LOG: log2 }, () => app.supervisor.spawn(req({ harness: 'codex' })));
    assert.match((await until(n.id, x => x.state === 'failed')).error!, re);
    assert.ok(!readLog(log2).some((l: any) => l.method === 'turn/start'), 'no model turn after a refusal');
  }

  // Stopping a running turn interrupts it first.
  const log3 = path.join(tmp('al-log-'), 'codex.jsonl');
  const h = await withEnv({ FAKE_SCENARIO: 'hang', FAKE_LOG: log3 }, () => app.supervisor.spawn(req({ harness: 'codex', profile: 'read_only' })));
  await until(h.id, n => n.state === 'running');
  assert.equal((await api(`/agents/${h.id}/stop`, { method: 'POST' })).body.stopped, true);
  await until(h.id, n => n.state === 'stopped');
  const l3 = readLog(log3);
  assert.ok(l3.some((l: any) => l.method === 'turn/interrupt'));
  assert.equal(l3.find((l: any) => l.method === 'thread/start').params.sandbox, 'read-only');
});

test('Codex for agents: the app\'s own CODEX_HOME and config, explicit sign-in states, refusals and the browser sign-in', async () => {
  const home = path.join(dataDir, 'codex');
  // The profile folder and its config: app-owned, written on start; no MCP servers, plugins, apps, browser or computer use.
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.equal(config, CODEX_PROFILE_CONFIG);
  assert.ok(!/mcp_servers/.test(config));
  for (const f of ['apps', 'plugins', 'computer_use', 'browser_use', 'in_app_browser', 'hooks']) assert.match(config, new RegExp(`^${f} = false$`, 'm'));
  assert.match(config, /^cli_auth_credentials_store = "file"$/m);
  assert.ok(!fs.readdirSync(home).includes('auth.json'), 'nothing copied from ~/.codex');

  // Status from `codex login status`, by exit code and exact output.
  assert.deepEqual(loginStatusState({ code: 0, output: 'Logged in using ChatGPT\n' }).state, 'signed_in');
  assert.deepEqual(loginStatusState({ code: 1, output: 'Not logged in\n' }).state, 'not_signed_in');
  assert.deepEqual(loginStatusState({ code: 0, output: 'Logged in using an API key - sk-***' }).state, 'other_login');
  assert.deepEqual(loginStatusState({ code: 1, output: 'Error: bad config' }).state, 'error');
  assert.deepEqual(loginStatusState({ code: null, output: '', missing: true }).state, 'cli_missing');
  // The refusal quotes the CLI's own words only when it printed some (never an empty ("")).
  assert.match(codexRefusalReason({ state: 'other_login', detail: 'Logged in using an API key' }, 'codex')!, /without a ChatGPT plan \("Logged in using an API key"\); Codex/);
  assert.match(codexRefusalReason({ state: 'other_login', detail: null }, 'codex')!, /without a ChatGPT plan; Codex/);
  assert.doesNotMatch(codexRefusalReason({ state: 'other_login', detail: null }, 'codex')!, /\(""\)/);
  assert.equal((await api('/codex-agents')).body.state, 'signed_in');
  assert.equal((await api('/codex-agents')).body.home, home);
  assert.equal((await withEnv({ FAKE_CODEX_LOGIN: 'api_key' }, () => api('/codex-agents'))).body.state, 'other_login');
  assert.equal((await withEnv({ FAKE_CODEX_LOGIN: 'broken' }, () => api('/codex-agents'))).body.state, 'error');

  await withEnv({ FAKE_CODEX_LOGIN: 'signed_out' }, async () => {
    assert.equal((await api('/codex-agents')).body.state, 'not_signed_in');
    // Not signed in: a Codex agent does not start (no process, no fallback), and the project's Inbox says why.
    const log = path.join(tmp('al-log-'), 'codex.jsonl');
    const before = app.agents.nodes(project.id).length;
    await withEnv({ FAKE_LOG: log }, () => assert.rejects(app.supervisor.spawn(req({ harness: 'codex' })),
      (e: SpawnRefused) => e.code === 'codex_signed_out' && /Codex for agents isn't signed in/.test(e.message) && /never your personal one/.test(e.message)));
    assert.equal(app.agents.nodes(project.id).length, before, 'no agent recorded');
    const started = fs.existsSync(log) ? readLog(log) : [];
    assert.ok(started.some((l: any) => l.argv?.join(' ') === 'login status' && l.env.CODEX_HOME === home), 'the status was read from the app\'s profile');
    assert.ok(!started.some((l: any) => l.argv?.[0] === 'app-server'), 'no app-server started');
    const inbox = (await api(`/projects/${project.id}/inbox`)).body.items.find((i: any) => i.id === 'account:codex-agents');
    assert.equal(inbox.kind, 'account'); assert.equal(inbox.title, 'Codex for agents isn\'t ready'); assert.deepEqual(inbox.where, ['Settings', 'Accounts']);
    assert.match(inbox.detail, /Settings › Accounts › Codex for agents/);

    // Sign in: `codex login` with the app's CODEX_HOME; its output (the sign-in link) is kept for Settings.
    await withEnv({ FAKE_CODEX_LOGIN_MS: '300' }, async () => {
      const started = await api('/codex-agents/login', { method: 'POST' });
      assert.equal(started.body.login.running, true);
      for (let i = 0; i < 100 && !(await api('/codex-agents')).body.login.output.includes('authorize'); i++) await new Promise(r => setTimeout(r, 20));
    });
    let s: any;
    for (let i = 0; i < 200; i++) { s = (await api('/codex-agents')).body; if (!s.login.running) break; await new Promise(r => setTimeout(r, 20)); }
    assert.equal(s.login.exitCode, 0);
    assert.match(s.login.output, /https:\/\/auth\.example\.test\/oauth\/authorize/);
    assert.equal(s.state, 'signed_in');
    assert.ok(fs.existsSync(path.join(home, 'auth.json')), 'the sign-in lands in the app\'s profile');
    assert.equal((await api('/codex-agents/login', { method: 'POST' })).status, 409, 'already signed in');
    assert.equal((await api(`/projects/${project.id}/inbox`)).body.items.some((i: any) => i.id === 'account:codex-agents'), false);
    // Sign out: `codex logout` against the app's profile only.
    assert.equal((await api('/codex-agents/logout', { method: 'POST' })).body.state, 'not_signed_in');
    assert.ok(!fs.existsSync(path.join(home, 'auth.json')));
  });

  // The server must report the app's own home; any other profile is refused before a thread starts.
  const log2 = path.join(tmp('al-log-'), 'codex.jsonl');
  const n = await withEnv({ FAKE_CODEX_REPORT_HOME: path.join(os.homedir(), '.codex'), FAKE_LOG: log2 }, () => app.supervisor.spawn(req({ harness: 'codex' })));
  assert.match((await until(n.id, x => x.state === 'failed')).error!, /instead of Assembly Line's own/);
  assert.ok(!readLog(log2).some((l: any) => l.method === 'thread/start'));
});

test('startup: roots left active by a crash are marked interrupted, with their children', () => {
  const dir = tmp('al-orch-crash-');
  let db = openDb(dir);
  const pid = new Store(db).createProject({ name: 'P' }).id;
  let s = new AgentStore(db);
  s.begin({ id: 'ag_x', projectId: pid, kind: 'cto', harness: 'claude_code', name: 'CTO', taskLabel: 'Run', cwd: dir });
  s.ingestClaude('ag_x', pid, { type: 'system', subtype: 'task_started', task_id: 'k1', task_type: 'local_agent', description: 'sub' });
  db.close();
  db = openDb(dir);
  s = new AgentStore(db);
  assert.equal(s.markInterruptedOnStartup(), 1);
  assert.equal(s.node('ag_x')!.state, 'interrupted');
  assert.equal(s.node('ag_x~k1')!.state, 'interrupted');
  assert.equal(s.markInterruptedOnStartup(), 0, 'idempotent');
  db.close();
});

test('worktrees: one per attempt from a recorded base; changed paths; clean-apply check; nothing pushed', async () => {
  const repo = tmp('al-repo-');
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); g('add', '.'); g('commit', '-qm', 'init');
  const wts = new Worktrees(tmp('al-data-'));
  const w = await wts.create({ repoPath: repo, projectId: 'p_1', ticketId: 't_1', attempt: 1, baseRef: 'main' });
  assert.equal(w.branch, 'al/t_1-1');
  assert.equal(w.baseSha, g('rev-parse', 'main').trim());
  assert.ok(w.path.endsWith(path.join('worktrees', 'p_1', 't_1-1')));
  fs.writeFileSync(path.join(w.path, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(w.path, 'new.txt'), 'x\n');
  assert.deepEqual(await wts.changedPaths(w.path, w.baseSha), ['a.txt', 'new.txt']);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qam', 'change'], { cwd: w.path });
  assert.equal(await wts.appliesCleanly(repo, 'main', w.branch), true);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'conflict\n'); g('commit', '-qam', 'main moves');
  assert.equal(await wts.appliesCleanly(repo, 'main', w.branch), false);
  await assert.rejects(wts.create({ repoPath: repo, projectId: 'p_1', ticketId: 't_1', attempt: 1, baseRef: 'main' }), WorktreeError);
  await assert.rejects(wts.create({ repoPath: repo, projectId: '../x', ticketId: 't_1', attempt: 2, baseRef: 'main' }), WorktreeError);
  await assert.rejects(wts.create({ repoPath: repo, projectId: 'p_1', ticketId: 't_1', attempt: 2, baseRef: '--upload-pack=x' }), WorktreeError);
  await wts.remove(repo, w.path);
  assert.ok(!fs.existsSync(w.path));
  assert.match(g('branch', '--list', 'al/*'), /al\/t_1-1/, 'the attempt branch is kept');
  await assert.rejects(wts.remove(repo, repo), WorktreeError, 'only our own worktrees are removed');
});

test('tickets: cut from Ready leaves; the procedure drives the roadmap as the orchestrator; escalation package', () => {
  const db = openDb(':memory:');
  const pid = new Store(db).createProject({ name: 'P' }).id;
  const rm = new Roadmap(db);
  const owner = { kind: 'owner' as const };
  const ph = rm.add(pid, owner, { level: 'phase', title: 'Phase' });
  const ft = rm.add(pid, owner, { parentId: ph.id, level: 'feature', title: 'Feature' });
  const sf = rm.add(pid, owner, { parentId: ft.id, level: 'subfeature', title: 'Sub' });
  const step = rm.add(pid, owner, { parentId: sf.id, level: 'step', title: 'Do it' });
  const tk = new Tickets(db, rm);
  assert.throws(() => tk.create(pid, step.id), /Only Ready items/);
  assert.throws(() => tk.create(pid, sf.id), /Only Ready items|leaf/);
  rm.markReadyWithoutApproval(step.id, 'test setup: no spec document');
  const t = tk.create(pid, step.id);
  assert.throws(() => tk.create(pid, step.id), /already has an open ticket/);
  const runId = 'orch_1';
  const go = (e: any) => tk.apply(t.id, e, runId);
  assert.deepEqual(go({ type: 'start' }).effects.map(e => e.type), ['create_worktree', 'spawn_worker']);
  assert.equal(rm.item(step.id)!.status, 'in_progress');
  tk.recordAttempt(t.id, 1, { branch: 'al/x-1', baseSha: 'abc', workerNodeId: 'ag_w' });
  go({ type: 'output_ready' }); go({ type: 'checks_passed' });
  assert.equal(rm.item(step.id)!.status, 'in_review');
  for (let i = 0; i < 2; i++) { go({ type: 'review_changes', findings: [`f${i}`] }); go({ type: 'output_ready' }); go({ type: 'checks_passed' }); }
  go({ type: 'review_changes', findings: ['still wrong'] });
  assert.equal(tk.get(t.id)!.state.phase, 'cto_revision');
  assert.deepEqual(tk.attempts(t.id)[0], { ...tk.attempts(t.id)[0], outcome: 'failed', findings: ['still wrong'], branch: 'al/x-1', workerNodeId: 'ag_w' });
  go({ type: 'cto_revised' });
  go({ type: 'worker_failed', reason: 'crashed twice' });
  const esc = tk.get(t.id)!;
  assert.equal(esc.state.phase, 'escalated');
  assert.equal(esc.escalation!.attempts.length, 2);
  assert.match(esc.escalation!.reason, /Attempt 2 failed: crashed twice/);
  assert.throws(() => go({ type: 'output_ready' }), /not allowed/);
  assert.equal(tk.log(t.id).length, 12);
  const evs = rm.events(pid, { runId }).filter(e => e.action === 'status');
  assert.deepEqual(evs.map(e => (e.after as any).status), ['in_progress', 'in_review'], 'roadmap moved only by the orchestrator actor, forward only');

  // A second item through to Done with merge evidence.
  const s2 = rm.add(pid, owner, { parentId: sf.id, level: 'step', title: 'Second' });
  rm.markReadyWithoutApproval(s2.id, 'test setup: no spec document');
  const t2 = tk.create(pid, s2.id);
  for (const e of [{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_passed' }, { type: 'review_approved' }, { type: 'merged', mergeCommit: 'def', checksPassed: true, by: 'cto' }]) tk.apply(t2.id, e as any, runId);
  assert.equal(rm.item(s2.id)!.status, 'done');
  assert.equal(tk.attempts(t2.id)[0].outcome, 'approved');
});
