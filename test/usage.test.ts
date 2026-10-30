import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeLimitsFromEvents, claudeLimitsFromUsage, claudePlanName, codexLimitsFromResult, readClaudeLimits } from '../server/usage/limits.ts';
import { UsageService } from '../server/usage/service.ts';
import { setup } from './helpers.ts';

// Shapes captured from the real CLIs on 2026-10-29 (Claude Code 2.1.308 `/usage`, codex-cli 0.165.0 app-server).
const CLAUDE_USAGE_EVENT = { type: 'assistant', message: { content: [{ type: 'text', text: 'display text (ignored)' }] },
  usage_report: { rate_limits: {
    limits: [
      { kind: 'session', group: 'session', percent: 3, resets_at: '2026-10-29T23:50:00.862542+00:00', scope: null, severity: 'normal', is_active: false },
      { kind: 'weekly_all', group: 'weekly', percent: 13, resets_at: '2026-11-01T11:00:00.862596+00:00', scope: null, severity: 'normal', is_active: true },
      { kind: 'weekly_scoped', group: 'weekly', percent: 0, resets_at: '2026-11-01T11:00:00+00:00', scope: { model: { display_name: 'Fable' }, surface: null }, severity: 'normal', is_active: false },
    ],
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
  } } };
const CODEX_RESULT = { rateLimits: { planType: 'plus', limitName: null, primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1793318247 },
  secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1793767294 }, credits: { hasCredits: false, unlimited: false, balance: null } },
  rateLimitsByLimitId: { codex: {} }, ordinaryUsageAllowed: true };

test('Claude limits come from the structured usage report, never the display text', () => {
  const s = claudeLimitsFromEvents([{ type: 'system', subtype: 'init' }, CLAUDE_USAGE_EVENT, { type: 'result' }], '2026-10-29T20:00:00Z');
  assert.deepEqual(s.windows.map(w => [w.key, w.label, w.usedPercent]), [
    ['session', 'Current session (5 hours)', 3], ['weekly_all', 'This week, all models', 13], ['weekly_scoped:Fable', 'This week, Fable', 0]]);
  assert.equal(s.windows[1].resetsAt, '2026-11-01T11:00:00.862596+00:00');
  assert.equal((s.extra as any).is_enabled, false);
  assert.equal(claudeLimitsFromEvents([{ type: 'result' }]).windows.length, 0);
  assert.match(claudeLimitsFromEvents([]).error!, /did not return a usage report/);
});

// Shape captured from Claude Code 2.1.308 `get_usage` (control request; no turn) on 2026-10-30, trimmed.
const CLAUDE_GET_USAGE = { session: { total_cost_usd: 0 }, subscription_type: 'max', rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 3 }, limits: [
    { kind: 'session', group: 'session', percent: 3, resets_at: '2026-10-30T20:19:59.670184+00:00', severity: 'normal', is_active: false, scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 22, resets_at: '2026-11-01T10:59:59.670205+00:00', severity: 'normal', is_active: true, scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 0, resets_at: '2026-11-01T11:00:00+00:00', severity: 'normal', is_active: false, scope: { model: { display_name: 'Fable', id: null }, surface: null } },
  ], extra_usage: { is_enabled: false, user_disabled: true } }, behaviors: null };

test('Claude limits and plan come from get_usage; the plan tier only from an explicit known value', () => {
  const s = claudeLimitsFromUsage(CLAUDE_GET_USAGE, { fetchedAt: '2026-10-30T16:00:00Z', tier: 'default_claude_max_20x' });
  assert.equal(s.plan, 'Max 20x');
  assert.deepEqual(s.windows.map(w => [w.key, w.usedPercent]), [['session', 3], ['weekly_all', 22], ['weekly_scoped:Fable', 0]]);
  assert.equal(s.error, undefined);
  assert.equal(claudePlanName('max', null), 'Max', 'no tier recorded: the reported subscription type');
  assert.equal(claudePlanName('max', 'some_new_tier'), 'Max', 'unknown tier: never guessed');
  assert.equal(claudePlanName('newplan', null), 'newplan', 'unknown subscription type: shown as reported');
  assert.equal(claudePlanName(undefined, undefined), null);
  assert.match(claudeLimitsFromUsage({ subscription_type: 'max', rate_limits: null }).error!, /did not return a usage report/);
});

test('the Claude reader asks get_usage and never sends a message (no turn, no tokens)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-usage-'));
  const bin = path.join(dir, 'claude');
  const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-usage-claude.ts');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  const tierFile = path.join(dir, 'claude.json');
  fs.writeFileSync(tierFile, JSON.stringify({ oauthAccount: { organizationRateLimitTier: 'default_claude_max_20x' } }));
  const logFile = path.join(dir, 'log.jsonl');
  process.env.FAKE_USAGE_LOG = logFile;
  try {
    const s = await readClaudeLimits({ bin, workDir: path.join(dir, 'w'), tierFile, timeoutMs: 10_000 });
    assert.equal(s.error, undefined, String(s.error));
    assert.equal(s.plan, 'Max 20x');
    assert.deepEqual(s.windows.map(w => w.usedPercent), [3, 22]);
    const got = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(got.filter(m => m.type).map(m => m.request?.subtype ?? m.type), ['initialize', 'get_usage'], 'no user message is ever sent');
    assert.ok(got[0].argv.includes('--tools') && got[0].argv[got[0].argv.indexOf('--tools') + 1] === '');
    process.env.FAKE_USAGE_MODE = 'error';
    const e = await readClaudeLimits({ bin, workDir: path.join(dir, 'w'), tierFile, timeoutMs: 10_000 });
    assert.match(e.error!, /did not return a usage report: get_usage is not supported/);
  } finally { delete process.env.FAKE_USAGE_LOG; delete process.env.FAKE_USAGE_MODE; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ChatGPT plan limits map from Codex account/rateLimits/read', () => {
  const s = codexLimitsFromResult(CODEX_RESULT, '2026-10-29T20:00:00Z');
  assert.equal(s.plan, 'plus');
  assert.deepEqual(s.windows.map(w => [w.key, w.label, w.usedPercent, w.windowMinutes]), [['primary', 'Current 5 hours', 0, 300], ['secondary', 'This week', 3, 10080]]);
  assert.equal(s.windows[0].resetsAt, new Date(1793318247 * 1000).toISOString());
  assert.deepEqual((s.extra as any).credits, { hasCredits: false, unlimited: false, balance: null });
  // Notifications carry the same snapshot shape.
  assert.equal(codexLimitsFromResult({ rateLimits: { primary: { usedPercent: 41, windowDurationMins: 300, resetsAt: null } } }).windows[0].usedPercent, 41);
});

test('consumption is summed from measured run usage, per provider, model, project and day', async () => {
  const t = setup();
  await t.say('@GPT one');
  await t.say('@Claude two');
  const svc = new UsageService(t.db, t.bus, {});
  const c = svc.consumption(7);
  const total = (rows: any[]) => rows.reduce((n, r) => n + r.input + r.output, 0);
  assert.equal(c.byProvider.length, 2);
  assert.equal(total(c.byProvider), total(c.byModel));
  assert.equal(total(c.byProject), total(c.byProvider));
  assert.equal(c.byProject[0].project, 'Learning Platform');
  assert.equal(c.recent.length, 2);
  assert.ok(c.recent.every((r: any) => typeof r.input === 'number' && r.participant));
});

test('refresh is deduplicated, emits usage.updated, and stale snapshots refresh in the background', async () => {
  const t = setup();
  let calls = 0;
  const seen: string[] = [];
  t.bus.subscribe(e => { if (e.event.type === 'usage.updated') seen.push(e.event.provider); });
  const svc = new UsageService(t.db, t.bus, {
    claude: async () => { calls++; await new Promise(r => setTimeout(r, 20)); return claudeLimitsFromEvents([CLAUDE_USAGE_EVENT]); },
  });
  await Promise.all([svc.refresh('claude'), svc.refresh('claude')]);
  assert.equal(calls, 1);
  assert.deepEqual(seen, ['claude']);
  const fresh = svc.view();
  assert.equal((fresh.limits.claude as any).windows.length, 3);
  assert.equal(calls, 1, 'a fresh snapshot is not re-read');
  svc.view({ now: Date.now() + 120_000 });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(calls, 2, 'a stale snapshot is refreshed');
});

test('GET /usage returns measured consumption through the app', async () => {
  const { boot } = await import('./app-helpers.ts');
  const t = await boot(() => ({ text: 'ok' }));
  try {
    await t.say('@GPT hello');
    const body = (await t.api('/usage')).body;
    assert.ok(body.consumption.byProvider.some((r: any) => r.provider === 'chatgpt' && r.input > 0));
    assert.deepEqual(Object.keys(body.limits), []);
  } finally { await t.close(); }
});
