// Owner budgets (server/usage/budgets.ts, docs/ORCHESTRATOR.md §3.6): explicit sums of reported Work usage per period
// (local calendar days), each refusal, pause and resume, the per-attempt token cap kept across restarts, the plan
// stop-at percentage, the plan gate on discussions, and that dollars are never derived from tokens.
// The local time zone is fixed so a local day differs from the UTC day (00:00 here is 18:30 UTC the day before).
process.env.TZ = 'Asia/Kolkata';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';
import { Budgets, localDay } from '../server/usage/budgets.ts';
import { gate } from '../server/orchestrator/gating.ts';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import type { LimitsSnapshot } from '../server/usage/limits.ts';
import { setup as engineSetup } from './helpers.ts';

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
/** A local wall-clock time in the fixed zone. */
const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s);

function usageRow(db: ReturnType<typeof openDb>, o: { project: string; at: Date; output: number | null; cost?: number | null; provider?: string }) {
  db.prepare(`INSERT INTO work_usage (project_id, provider, model, role, input, cached, output, reasoning, cost_usd, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(o.project, o.provider ?? 'claude-cli', 'm', 'worker', 1000, null, o.output, null, o.cost ?? null, o.at.toISOString());
}

/** Two projects (work_usage rows reference a project). */
function projects(db: ReturnType<typeof openDb>) {
  const store = new Store(db);
  return [store.createProject({ name: 'One' }).id, store.createProject({ name: 'Two' }).id];
}

// ------------------------------------------------------------------------------------------- the rule (unit)

test('daily sums use the local calendar day; total sums run from when the total was set; unreported output is listed, not counted', () => {
  assert.equal(local(2026, 11, 1).toISOString(), '2026-10-31T18:30:00.000Z', 'local midnight is not UTC midnight in this zone');
  const db = openDb(':memory:');
  const [p1, p2] = projects(db);
  let clock = local(2026, 11, 1, 10);
  const b = new Budgets(db, { now: () => clock });
  usageRow(db, { project: p1, at: local(2026, 10, 31, 23, 59, 59), output: 1000 });   // yesterday (same UTC date as today's first rows)
  usageRow(db, { project: p1, at: local(2026, 11, 1, 0, 0, 0), output: 10 });          // today's first instant
  usageRow(db, { project: p1, at: local(2026, 11, 1, 23, 59, 59), output: 20 });       // today's last second
  usageRow(db, { project: p1, at: local(2026, 11, 1, 12), output: null });             // output not reported
  usageRow(db, { project: p2, at: local(2026, 11, 1, 9), output: 300 });               // another project
  usageRow(db, { project: p1, at: local(2026, 11, 2, 0, 0, 0), output: 5000 });        // tomorrow's first instant

  const day = localDay(clock);
  assert.equal(day.start.getTime(), local(2026, 11, 1).getTime());
  assert.equal(day.end.getTime(), local(2026, 11, 2).getTime());
  const s = b.spend(p1, day.start, day.end);
  assert.deepEqual([s.outputTokens, s.outputNotReported, s.rows], [30, 1, 3]);
  assert.equal(b.spend(null, day.start, day.end).outputTokens, 330, 'all projects today');
  assert.equal(b.view(p1).spend.daily.outputTokens, 30);
  assert.equal(b.view(p1).spend.total, null, 'no total limit: no total period');

  // Total: starts when first set, kept while the limit changes, restarted only by an explicit reset, cleared with the limit.
  clock = local(2026, 11, 1, 12);
  b.updateProject(p1, { total: { outputTokens: 100 } });
  const since = b.project(p1).total.since;
  assert.equal(since, clock.toISOString());
  assert.equal(b.view(p1).spend.total!.outputTokens, 20 + 5000, 'rows at or after the moment it was set');
  clock = local(2026, 11, 1, 13);
  b.updateProject(p1, { total: { outputTokens: 200 } });
  assert.equal(b.project(p1).total.since, since, 'raising the limit keeps the period');
  b.updateProject(p1, { total: { reset: true } });
  assert.equal(b.project(p1).total.since, clock.toISOString(), 'reset restarts it now');
  b.updateProject(p1, { total: { outputTokens: null } });
  assert.equal(b.project(p1).total.since, null);
});

test('dollars are never derived from tokens: only provider-reported cost (OpenRouter) counts towards a dollar budget', () => {
  const db = openDb(':memory:');
  const [p1, p2] = projects(db);
  const clock = local(2026, 11, 1, 10);
  const b = new Budgets(db, { now: () => clock });
  usageRow(db, { project: p1, at: local(2026, 11, 1, 9), output: 5_000_000, provider: 'claude-cli' });
  usageRow(db, { project: p1, at: local(2026, 11, 1, 9), output: 9_000_000, provider: 'chatgpt' });
  b.updateProject(p1, { daily: { costUsd: 0.01 } });
  const day = localDay(clock);
  const s = b.spend(p1, day.start, day.end);
  assert.deepEqual([s.costUsd, s.costReports], [0, 0], 'millions of plan tokens are $0 reported, not an estimate');
  assert.equal(b.check(p1).allowed, true);
  usageRow(db, { project: p1, at: local(2026, 11, 1, 9, 30), output: 70, cost: 0.004, provider: 'openrouter' });
  assert.equal(b.check(p1).allowed, true);
  usageRow(db, { project: p1, at: local(2026, 11, 1, 9, 31), output: 70, cost: 0.006, provider: 'openrouter' });
  const c = b.check(p1);
  assert.equal(c.allowed, false);
  assert.deepEqual([c.reached!.unit, c.reached!.limit, c.reached!.period], ['cost_usd', 0.01, 'daily']);
  assert.ok(Math.abs(c.reached!.spent - 0.01) < 1e-9);
  assert.match(c.reason!, /US dollars \(OpenRouter-reported\)/);
  // The module computes no prices: nothing in it multiplies tokens by a rate.
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../server/usage/budgets.ts'), 'utf8');
  assert.doesNotMatch(src, /price|perMillion|per_million|rate\s*\*/i);
});

test('each refusal: project daily, project total, all projects daily — reached at spent >= limit, in a fixed order', () => {
  const db = openDb(':memory:');
  const [p1, p2] = projects(db);
  let clock = local(2026, 11, 1, 10);
  const b = new Budgets(db, { now: () => clock });
  usageRow(db, { project: p1, at: local(2026, 11, 1, 9), output: 100 });
  usageRow(db, { project: p2, at: local(2026, 11, 1, 9), output: 400 });

  b.updateProject(p1, { daily: { outputTokens: 101 } });
  assert.equal(b.check(p1).allowed, true, '100 of 101');
  b.updateProject(p1, { daily: { outputTokens: 100 } });
  let c = b.check(p1);
  assert.deepEqual([c.allowed, c.code, c.reached!.scope, c.reached!.period, c.reached!.spent], [false, 'budget_exhausted', 'project', 'daily', 100]);
  assert.match(c.reason!, /^daily Work budget reached: 100 of 100 output tokens today\.$/);

  b.updateProject(p1, { daily: { outputTokens: null } });
  clock = local(2026, 11, 1, 8); // the total period starts before the row
  b.updateProject(p1, { total: { outputTokens: 50 } });
  clock = local(2026, 11, 1, 10);
  c = b.check(p1);
  assert.deepEqual([c.allowed, c.reached!.period], [false, 'total']);
  b.updateProject(p1, { total: { outputTokens: null } });

  b.updateGlobal({ daily: { outputTokens: 500 } });
  c = b.check(p1);
  assert.deepEqual([c.allowed, c.reached!.scope, c.reached!.spent], [false, 'global', 500], 'all projects together');
  assert.match(c.reason!, /^All projects' daily Work budget reached/);
  assert.equal(b.check(p2).allowed, false, 'the global cap pauses every project');
});

test('enforce records one open pause per project; it clears when the owner raises the budget or the local day rolls over', () => {
  const db = openDb(':memory:');
  const [p1, p2] = projects(db);
  let clock = local(2026, 11, 1, 10);
  const b = new Budgets(db, { now: () => clock });
  const told: (string | null)[] = [];
  b.listeners.push(p => told.push(p));
  usageRow(db, { project: p1, at: local(2026, 11, 1, 9), output: 100 });
  b.updateProject(p1, { daily: { outputTokens: 100 } });
  told.length = 0;
  assert.equal(b.enforce(p1).allowed, false);
  assert.equal(b.enforce(p1).allowed, false);
  assert.equal(b.pauses(p1).length, 1, 'one pause, however many refusals');
  assert.deepEqual(told, [p1], 'told once');
  const p = b.openPause(p1)!;
  assert.deepEqual([p.scope, p.period, p.unit, p.limit, p.spent], ['project', 'daily', 'output_tokens', 100, 100]);

  // Raising the budget clears it (explicit event).
  b.updateProject(p1, { daily: { outputTokens: 1000 } });
  assert.equal(b.openPause(p1), undefined);
  assert.equal(b.pauses(p1)[0].clearedBy, 'budget_changed');

  // Over again; a change that still does not allow Work keeps the pause.
  b.updateProject(p1, { daily: { outputTokens: 50 } });
  b.enforce(p1);
  b.updateProject(p1, { daily: { outputTokens: 60 } });
  assert.ok(b.openPause(p1), 'still over: still paused');
  // The local day rolls over: today's sum is 0.
  clock = local(2026, 11, 2, 0, 0, 1);
  b.rollover();
  assert.equal(b.openPause(p1), undefined);
  assert.equal(b.pauses(p1).at(-1)!.clearedBy, 'period_rollover');
  assert.equal(b.check(p1).allowed, true);
});

test('settings are validated and every change is logged with before/after', () => {
  const db = openDb(':memory:');
  const [p1, p2] = projects(db);
  const b = new Budgets(db);
  for (const bad of [{ daily: { outputTokens: 0 } }, { daily: { outputTokens: 1.5 } }, { daily: { costUsd: -1 } }, { daily: { tokens: 5 } }, { weekly: {} },
    { total: { reset: false } }, { daily: 'x' }]) {
    assert.throws(() => b.updateProject(p1, bad), (e: Error) => e.name === 'Error' && /must|Unknown/.test(e.message), JSON.stringify(bad));
  }
  for (const bad of [{ workStopAtPercent: 0 }, { workStopAtPercent: 101 }, { workStopAtPercent: 80.5 }, { discussionStopAtPercent: 'x' }, { other: 1 }]) {
    assert.throws(() => b.updateGlobal(bad), /must|Unknown/, JSON.stringify(bad));
  }
  assert.deepEqual(b.global(), { daily: { outputTokens: null, costUsd: null }, workStopAtPercent: 100, discussionStopAtPercent: null }, 'defaults: no limits, today\'s 100% behaviour, discussions off');
  b.updateGlobal({ workStopAtPercent: 80, discussionStopAtPercent: 90 });
  b.updateProject(p1, { daily: { outputTokens: 2000, costUsd: 1.5 } });
  const log = b.log('global');
  assert.equal(log.length, 1);
  assert.equal((log[0].before as any).workStopAtPercent, 100);
  assert.equal((log[0].after as any).workStopAtPercent, 80);
  assert.deepEqual((b.log(p1)[0].after as any).daily, { outputTokens: 2000, costUsd: 1.5 });
});

test('plan gate: the owner\'s stop-at percentage replaces 100%; default 100 keeps the old rule; reported values only', () => {
  const snap = (pct: number): LimitsSnapshot => ({ provider: 'claude-cli', source: 't', fetchedAt: new Date().toISOString(), windows: [{ key: 'session', label: 'Current session (5 hours)', usedPercent: pct, resetsAt: null, severity: 'normal' }] });
  assert.equal(gate('claude_code', { claude: snap(85) }, {}).allowed, true, 'default: 85% is allowed');
  const g = gate('claude_code', { claude: snap(85) }, {}, { stopAtPercent: 80 });
  assert.deepEqual([g.allowed, g.code], [false, 'plan_threshold']);
  assert.match(g.reason!, /85%; your stop-at percentage is 80%/);
  assert.equal(gate('claude_code', { claude: snap(79) }, {}, { stopAtPercent: 80 }).allowed, true);
  assert.equal(gate('claude_code', { claude: snap(100) }, {}, { stopAtPercent: 80 }).code, 'rate_limited');
  const chat: LimitsSnapshot = { provider: 'chatgpt', source: 't', fetchedAt: new Date().toISOString(), windows: [{ key: 'primary', label: '5h', usedPercent: 90, resetsAt: null }] };
  assert.equal(gate('codex', { chatgpt: chat }, {}).allowed, true);
  assert.equal(gate('codex', { chatgpt: chat }, {}, { stopAtPercent: 90 }).code, 'plan_threshold');
});

test('plan gate for discussions (warnings: false): only hard limits and the stop-at percentage refuse; early warnings do not', () => {
  const now = new Date().toISOString();
  const snap = (pct: number, severity = 'normal'): LimitsSnapshot => ({ provider: 'claude-cli', source: 't', fetchedAt: now, windows: [{ key: 'session', label: 'Current session (5 hours)', usedPercent: pct, resetsAt: null, severity }] });
  const warn = { claude: { status: 'allowed_warning', at: now } };
  // Work starts keep the existing gate: an early warning refuses.
  assert.equal(gate('claude_code', {}, warn).code, 'usage_warning');
  assert.equal(gate('claude_code', { claude: snap(60, 'warning') }, {}).code, 'usage_warning');
  // Discussions: the same warnings do not.
  assert.equal(gate('claude_code', {}, warn, { warnings: false }).allowed, true, 'allowed_warning does not refuse a reply');
  assert.equal(gate('claude_code', { claude: snap(60, 'warning') }, {}, { warnings: false }).allowed, true, 'a warning severity does not refuse a reply');
  // Hard limits still do.
  assert.equal(gate('claude_code', {}, { claude: { status: 'rejected', at: now } }, { warnings: false }).code, 'rate_limited');
  assert.equal(gate('claude_code', { claude: snap(100, 'warning') }, {}, { warnings: false }).code, 'rate_limited');
  const chat = (extra: Record<string, unknown>): LimitsSnapshot => ({ provider: 'chatgpt', source: 't', fetchedAt: now, windows: [], extra } as LimitsSnapshot);
  assert.equal(gate('codex', { chatgpt: chat({ limitReached: 'primary' }) }, {}, { warnings: false }).code, 'rate_limited');
  assert.equal(gate('codex', { chatgpt: chat({ ordinaryUsageAllowed: false }) }, {}, { warnings: false }).code, 'rate_limited');
  // And the owner's discussion stop-at percentage when set.
  assert.equal(gate('claude_code', { claude: snap(85, 'warning') }, {}, { warnings: false, stopAtPercent: 80 }).code, 'plan_threshold');
});

test('discussions: a refused plan gate fails the reply with usage_limit and nothing is sent to the provider', async () => {
  let open = false;
  const t = engineSetup({ engine: { planGate: p => (p === 'claude-cli' && !open ? { allowed: false, reason: 'Claude reports Current session (5 hours) at 100%.' } : { allowed: true }) } });
  await t.say('@Claude hello');
  const m = t.transcript().find(x => x.authorKind === 'agent')!;
  assert.equal(m.status, 'failed');
  assert.equal(m.meta.error?.code, 'usage_limit');
  assert.match(m.meta.error!.message, /at 100%/);
  assert.equal(t.calls(t.claude).length, 0, 'the provider was never called');
  await t.say('@GPT hello');
  assert.equal(t.calls(t.gpt).length, 1, 'a provider without a plan is not gated');
  open = true;
  await t.say('@Claude again');
  assert.equal(t.calls(t.claude).length, 1);
});

// ------------------------------------------------------------------------------------------- the app (integration)

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-agent-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
/** The budgets' clock: real time, moved forward by the test that rolls the day over. */
let offsetMs = 0;
const dataDir = tmp('al-budgets-');
const claudeChat = new FakeProvider(() => ({ text: 'claude says hi' }), 'claude-cli');
let app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), claudeChat],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000, ctoWakeBatchMs: 30, budgetNow: () => new Date(Date.now() + offsetMs) },
});
after(async () => { await app.close(); });

const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: await res.json() as any };
};
async function until<T>(fn: () => T | undefined | false, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

async function project(name: string, script: Record<string, unknown[]> = {}) {
  const scriptFile = path.join(tmp('al-script-'), 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  process.env.FAKE_SCRIPT = scriptFile;
  process.env.FAKE_LOG = path.join(path.dirname(scriptFile), 'log.jsonl');
  const p = app.store.createProject({ name });
  app.store.setWorkMode(p.id, true);
  const src = tmp('al-src-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'hi\n'); g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done } = app.repos.connect(p.id, { localPath: src });
  await done;
  await app.cto.updateSettings(p.id, { repoId: repo.id });
  const phase = app.roadmap.add(p.id, { kind: 'owner' }, { level: 'phase', title: 'Core' });
  const item = app.roadmap.add(p.id, { kind: 'owner' }, { parentId: phase.id, level: 'feature', title: `${name} feature`, acceptance: ['It works'] });
  app.roadmap.markReadyWithoutApproval(item.id, 'test setup: no spec document');
  const r = await api(`/projects/${p.id}/orchestrator/settings`, { method: 'PATCH', body: { specialists: { qa: { enabled: false }, security: { enabled: false } }, reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ticket = app.tickets.create(p.id, item.id);
  const tool = async (n: string, args: Record<string, unknown>) => (await app.cto['execute'](p.id, { id: 'x', name: n, arguments: args })).output as string;
  const spawn = (args: Record<string, unknown> = {}) => tool('worker_spawn', { ticket_id: ticket.id, harness: 'claude_code', model: 'claude-sonnet-5-5', instructions: 'Build it', ...args });
  const addUsage = (output: number) => usageRow(app.db, { project: p.id, at: new Date(), output });
  const inbox = async () => (await api(`/projects/${p.id}/inbox`)).body.items as any[];
  return { p, ticket, spawn, tool, addUsage, inbox, t: () => app.tickets.get(ticket.id)! };
}

test('API: read and update budgets with current spend; validation errors are 400; changes are logged', async () => {
  const s = await project('Budget API');
  s.addUsage(42);
  let r = await api(`/projects/${s.p.id}/budget`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.settings, { daily: { outputTokens: null, costUsd: null }, total: { outputTokens: null, costUsd: null, since: null } });
  assert.equal(r.body.spend.daily.outputTokens, 42);
  assert.equal(r.body.check.allowed, true);
  r = await api(`/projects/${s.p.id}/budget`, { method: 'PATCH', body: { daily: { outputTokens: 0 } } });
  assert.equal(r.status, 400);
  r = await api(`/projects/${s.p.id}/budget`, { method: 'PATCH', body: { daily: { outputTokens: 5000, costUsd: 2 }, total: { outputTokens: 1_000_000 } } });
  assert.equal(r.status, 200);
  assert.equal(r.body.settings.daily.outputTokens, 5000);
  assert.ok(r.body.settings.total.since);
  assert.equal(r.body.spend.total.outputTokens, 0, 'the total period starts now');
  r = await api('/budgets', { method: 'PATCH', body: { workStopAtPercent: 95 } });
  assert.equal(r.body.settings.workStopAtPercent, 95);
  r = await api('/budgets');
  assert.ok(r.body.projects.some((x: any) => x.projectId === s.p.id && x.spend.daily.outputTokens === 42));
  assert.equal((await api(`/projects/${s.p.id}/budget/log`)).body.log.length, 1);
  assert.equal((await api('/budgets/log')).body.log.at(-1).after.workStopAtPercent, 95);
  await api('/budgets', { method: 'PATCH', body: { workStopAtPercent: 100 } });
  assert.equal((await api('/projects/nope/budget')).status, 404);
});

test('worker_spawn is refused with budget_exhausted; the Inbox shows one "Work paused" item until the budget is raised', async () => {
  const s = await project('Refused', { worker: [{ write: { 'app.txt': 'v1\n' } }] });
  await api(`/projects/${s.p.id}/budget`, { method: 'PATCH', body: { daily: { outputTokens: 100 } } });
  s.addUsage(100);
  assert.match(await s.spawn(), /^refused: budget_exhausted — daily Work budget reached: 100 of 100 output tokens today\./);
  assert.match(await s.spawn(), /^refused: budget_exhausted/);
  assert.equal(s.t().state.phase, 'open', 'nothing started');
  const items = (await s.inbox()).filter(i => i.kind === 'budget');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Work paused in Refused: daily budget reached');
  assert.equal(items[0].stage, 'build');
  await api(`/projects/${s.p.id}/budget`, { method: 'PATCH', body: { daily: { outputTokens: 10_000 } } });
  assert.equal((await s.inbox()).filter(i => i.kind === 'budget').length, 0, 'cleared by the owner raising the budget');
  assert.match(await s.spawn(), /^Started worker/);
  await until(() => s.t().state.phase === 'awaiting_merge', 'awaiting merge');
  await app.controller.idle();
});

test('a reached budget pauses the ticket before its review round (running work finishes); the day rolling over resumes it', async () => {
  const s = await project('Rollover', { worker: [{ write: { 'app.txt': 'v1\n' }, sleep: 300 }] });
  await api(`/projects/${s.p.id}/budget`, { method: 'PATCH', body: { daily: { outputTokens: 1000 } } });
  assert.match(await s.spawn(), /^Started worker/);
  s.addUsage(5000); // the budget is reached while the worker's turn is running
  await until(() => s.t().state.paused?.reason === 'budget_exhausted', 'budget pause');
  await app.controller.idle();
  assert.equal(s.t().state.phase, 'reviewing');
  assert.equal(app.tickets.get(s.ticket.id)!.resumeAction?.type, 'request_reviews');
  assert.equal(app.controller.view(s.ticket.id).outputs.length, 1, 'the running worker finished its turn; its output was kept');
  assert.equal(app.controller.view(s.ticket.id).reviews.length, 0, 'no reviewer started');
  assert.equal((await s.inbox()).filter(i => i.kind === 'budget').length, 1);

  offsetMs = 86_400_000; // the next local day: today's usage is yesterday's
  app.budgets.rollover();
  await until(() => s.t().state.phase === 'awaiting_merge', 'resumed after the day rolled over');
  await app.controller.idle();
  assert.equal(app.budgets.pauses(s.p.id).at(-1)!.clearedBy, 'period_rollover');
  assert.equal((await s.inbox()).filter(i => i.kind === 'budget').length, 0);
  offsetMs = 0;
});

test('the CTO takes no new turn while the budget is reached (its events wait); raising the budget starts the turn', async () => {
  const s = await project('CTO');
  await api(`/projects/${s.p.id}/budget`, { method: 'PATCH', body: { daily: { outputTokens: 10 } } });
  s.addUsage(10);
  app.cto.postOwnerMessage(s.p.id, 'What next?');
  await until(() => { const v = app.cto.view(s.p.id); return v.blocked?.reason === 'budget_exhausted' && !v.session.busy; }, 'blocked by the budget');
  const v = app.cto.view(s.p.id);
  assert.equal(v.turns.length, 0, 'no turn started');
  assert.ok(v.pendingEvents >= 1, 'the owner message waits');
  assert.match(v.blocked!.detail, /daily Work budget reached/);
  await api(`/projects/${s.p.id}/budget`, { method: 'PATCH', body: { daily: { outputTokens: null } } });
  await until(() => app.cto.view(s.p.id).turns.some(t => t.status === 'done'), 'the CTO turn ran');
});

test('the per-worker token cap is stored with the attempt: it survives a restart and covers a restarted worker of that attempt', async () => {
  const s = await project('Cap', { worker: [{ write: { 'app.txt': 'v1\n' } }] });
  assert.match(await s.spawn({ token_cap: 10 }), /^Started worker/);
  assert.equal(app.tickets.attempt(s.ticket.id, 1)!.tokenCap, 10);
  // The fake worker reports 15 tokens in its first turn: stopped by the app, the CTO is told.
  await until(() => app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'worker_failed' && /exceeded the cap of 10/.test(String((e.payload as any).error))), 'cap stop');
  await app.controller.idle();
  await app.cto.idle();

  // Restart the app on the same data: the cap is still there, and a new worker process of the same attempt is held to it.
  await app.close();
  app = await createApp({
    config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
    providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), claudeChat],
    orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000, ctoWakeBatchMs: 30, budgetNow: () => new Date(Date.now() + offsetMs) },
  });
  assert.equal(app.tickets.attempt(s.ticket.id, 1)!.tokenCap, 10, 'persisted');
  app.agents.begin({ id: 'ag_restarted', projectId: s.p.id, kind: 'worker', harness: 'claude_code', name: 'Worker restarted', taskLabel: 'x', cwd: '/tmp', ticketId: s.ticket.id, ticketAttempt: 1 });
  app.agents.ingestClaude('ag_restarted', s.p.id, { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' });
  app.agents.ingestClaude('ag_restarted', s.p.id, { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } });
  await until(() => app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'worker_failed' && (e.payload as any).nodeId === 'ag_restarted'), 'the restarted worker is held to the cap');
  // Let the CTO's turn for that event finish, so no CTO process is starting when the app closes.
  await until(() => { const v = app.cto.view(s.p.id); return v.pendingEvents === 0 && !v.session.busy; }, 'the CTO took the event');
  await app.cto.idle();
});

test('discussions in the app: the plan gate at hard limits only, plus the owner\'s discussion stop-at percentage only when set', async () => {
  const p = app.store.createProject({ name: 'Chat gate' });
  const g = (await api(`/projects/${p.id}/groups`, { method: 'POST', body: { name: 'Chat', participants: [{ name: 'Claude', provider: 'claude-cli', model: 'fake-large', roleTitle: 'Technical Lead' }] } })).body;
  const d = g.discussions[0].id;
  const say = async (text: string) => { await api(`/discussions/${d}/messages`, { method: 'POST', body: { text } }); await app.engine.waitIdle(d); };
  const last = () => app.store.messages(d).filter(m => m.authorKind === 'agent').at(-1)!;
  app.usage.accept('claude', { provider: 'claude-cli', source: 't', fetchedAt: new Date().toISOString(), windows: [{ key: 'session', label: 'Current session (5 hours)', usedPercent: 85, resetsAt: null, severity: 'normal' }] });

  await say('@Claude one');
  assert.equal(last().status, 'complete', 'discussion stop-at is off by default: 85% is allowed');
  app.usage.accept('claude', { provider: 'claude-cli', source: 't', fetchedAt: new Date().toISOString(), windows: [{ key: 'session', label: 'Current session (5 hours)', usedPercent: 85, resetsAt: null, severity: 'warning' }] });
  await say('@Claude early warning');
  assert.equal(last().status, 'complete', 'an early warning does not refuse a discussion reply');
  await api('/budgets', { method: 'PATCH', body: { discussionStopAtPercent: 80 } });
  await say('@Claude two');
  assert.equal(last().status, 'failed');
  assert.equal(last().meta.error?.code, 'usage_limit');
  assert.match(last().meta.error!.message, /85%; your stop-at percentage is 80%/);
  await api('/budgets', { method: 'PATCH', body: { discussionStopAtPercent: null } });
  app.usage.accept('claude', { provider: 'claude-cli', source: 't', fetchedAt: new Date().toISOString(), windows: [{ key: 'session', label: 'Current session (5 hours)', usedPercent: 100, resetsAt: null, severity: 'normal' }] });
  await say('@Claude three');
  assert.equal(last().meta.error?.code, 'usage_limit', 'the provider\'s own full window always refuses');
  app.usage.accept('claude', { provider: 'claude-cli', source: 't', fetchedAt: new Date().toISOString(), windows: [] });
});
