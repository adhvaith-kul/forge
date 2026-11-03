// Per-project consumption: discussion runs + Work (CTO, workers, reviewers), provider-reported counts only, exact shares.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { AgentStore } from '../server/orchestrator/store.ts';
import { WorkUsage, MODEL_NOT_REPORTED } from '../server/usage/work.ts';
import { UsageService } from '../server/usage/service.ts';
import { addSums, emptySums, sharesOf, sumsFromRow } from '../server/usage/shares.ts';

const DAY = 86_400_000;

/** Two projects: discussion runs in Learning Platform, Work in both. Every number below is what a provider reported. */
async function seed(opts: { catchUpLater?: boolean } = {}) {
  const t = setup({ gptProvider: 'chatgpt' });
  await t.say('@GPT one');
  await t.say('@Claude two');
  const runs = t.db.prepare('SELECT id, provider FROM runs').all() as { id: string; provider: string }[];
  const setUsage = (provider: string, u: object) => t.db.prepare('UPDATE runs SET usage = ? WHERE id = ?').run(JSON.stringify(u), runs.find(r => r.provider === provider)!.id);
  setUsage('chatgpt', { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200, reasoningTokens: 50 });
  setUsage('claude-cli', { inputTokens: 3000, cachedInputTokens: 2000, outputTokens: 300 }); // Claude reports no reasoning count
  const billing = t.store.createProject({ name: 'Billing' });

  const agents = new AgentStore(t.db);
  const work = new WorkUsage(t.db);
  const recorded: string[] = [];
  work.onRecorded = p => recorded.push(p);
  if (!opts.catchUpLater) { work.catchUp(); agents.eventListeners.push(ev => work.record(ev)); }

  // Claude Code worker in Billing: per-model usage from modelUsage (one row per model).
  agents.begin({ id: 'ag_w', projectId: billing.id, kind: 'worker', harness: 'claude_code', name: 'Worker', taskLabel: 'x', cwd: '/tmp' });
  agents.ingestClaude('ag_w', billing.id, { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' });
  agents.ingestClaude('ag_w', billing.id, { type: 'result', subtype: 'success', session_id: 's_w', usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: { 'claude-sonnet-5-5': { inputTokens: 100, cacheReadInputTokens: 900, cacheCreationInputTokens: 0, outputTokens: 50 },
      'claude-haiku-5-5': { inputTokens: 10, outputTokens: 5 } } });
  // CTO in Learning Platform: no modelUsage → the turn's usage under the model system/init reported.
  agents.begin({ id: 'ag_cto', projectId: t.project.id, kind: 'cto', harness: 'claude_code', name: 'CTO', taskLabel: 'CTO', cwd: '/tmp' });
  agents.ingestClaude('ag_cto', t.project.id, { type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
  agents.ingestClaude('ag_cto', t.project.id, { type: 'result', subtype: 'success', usage: { input_tokens: 500, cache_read_input_tokens: 1500, output_tokens: 100 } });
  // Codex reviewer in Billing: cumulative thread totals → recorded as increases.
  agents.begin({ id: 'ag_r', projectId: billing.id, kind: 'reviewer', harness: 'codex', name: 'Reviewer', taskLabel: 'r', cwd: '/tmp' });
  agents.ingest('ag_r', billing.id, 'al', 'session', { sessionId: 'th1', model: 'gpt-6.1-sol' });
  agents.ingest('ag_r', billing.id, 'codex', 'thread/tokenUsage/updated', { threadId: 'th1', tokenUsage: { total: { inputTokens: 1000, cachedInputTokens: 100, outputTokens: 100, reasoningOutputTokens: 30 } } });
  agents.ingest('ag_r', billing.id, 'codex', 'thread/tokenUsage/updated', { threadId: 'th1', tokenUsage: { total: { inputTokens: 2500, cachedInputTokens: 300, outputTokens: 180, reasoningOutputTokens: 60 } } });
  // OpenRouter reviews (no agent process): reported usage and cost.
  work.recordReview({ projectId: t.project.id, reviewId: 'rv1', model: 'openai/gpt-x', usage: { inputTokens: 700, outputTokens: 70, costUsd: 0.0123 } });
  work.recordReview({ projectId: billing.id, reviewId: 'rv2', model: 'openai/gpt-x', usage: { inputTokens: 300, outputTokens: 30, costUsd: 0.0377 } });
  return { ...t, billing, agents, work, recorded, svc: new UsageService(t.db, t.bus, {}) };
}

const block = (c: any, provider: string) => c.projects.find((b: any) => b.provider === provider);
const proj = (b: any, name: string) => b.projects.find((p: any) => p.project === name);

test('Work rows hold exactly the reported fields: modelUsage per model, init model fallback, Codex increases, OpenRouter cost', async () => {
  const t = await seed();
  const rows = t.db.prepare('SELECT root_id, review_id, provider, model, role, input, cached, output, reasoning, cost_usd FROM work_usage ORDER BY id').all() as any[];
  assert.deepEqual(rows.map(r => [r.root_id ?? r.review_id, r.provider, r.model, r.role, r.input, r.cached, r.output, r.reasoning, r.cost_usd]), [
    ['ag_w', 'claude-cli', 'claude-sonnet-5-5', 'worker', 1000, 900, 50, null, null],
    ['ag_w', 'claude-cli', 'claude-haiku-5-5', 'worker', 10, null, 5, null, null],
    ['ag_cto', 'claude-cli', 'claude-opus-5-5', 'cto', 2000, 1500, 100, null, null],
    ['ag_r', 'chatgpt', 'gpt-6.1-sol', 'reviewer', 1000, 100, 100, 30, null],
    ['ag_r', 'chatgpt', 'gpt-6.1-sol', 'reviewer', 1500, 200, 80, 30, null],
    ['rv1', 'openrouter', 'openai/gpt-x', 'reviewer', 700, null, 70, null, 0.0123],
    ['rv2', 'openrouter', 'openai/gpt-x', 'reviewer', 300, null, 30, null, 0.0377],
  ]);
  assert.deepEqual([...new Set(t.recorded)].sort(), ['chatgpt', 'claude-cli', 'openrouter'], 'the dashboard is told to refresh');
});

test('per-project sums and shares are exact, per provider and per model, with Discussions / Work split', async () => {
  const t = await seed();
  const c = t.svc.consumption(7);

  const claude = block(c, 'claude-cli');
  assert.equal(claude.totals.input, 3000 + 1000 + 10 + 2000);
  assert.equal(claude.totals.cached, 2000 + 900 + 1500);
  assert.equal(claude.totals.missing.cached, 1, 'the Haiku row did not report cached input');
  assert.equal(claude.totals.output, 300 + 50 + 5 + 100);
  assert.equal(claude.totals.reasoning, null, 'Claude reports no reasoning count: not reported, not 0');
  assert.equal(claude.totals.missing.reasoning, 4);
  const lp = proj(claude, 'Learning Platform');
  assert.equal(lp.all.input, 5000);
  assert.equal(lp.all.share.input, 5000 / 6010);
  assert.equal(lp.discussion.share.input, 3000 / 6010);
  assert.equal(lp.work.share.input, 2000 / 6010);
  assert.equal(lp.all.share.cached, 3500 / 4400);
  assert.equal(lp.all.share.reasoning, null);
  const bill = proj(claude, 'Billing');
  assert.equal(bill.discussion, null, 'no discussion runs in Billing');
  assert.equal(bill.all.share.output, 55 / 455);
  // Model shares compare with that model's own total: Sonnet and Haiku ran only in Billing.
  assert.deepEqual(bill.models.map((m: any) => [m.model, m.all.input, m.all.share.input]), [['claude-haiku-5-5', 10, 1], ['claude-sonnet-5-5', 1000, 1]]);
  assert.deepEqual(lp.models.map((m: any) => m.model), ['claude-opus-5-5', 'fake-large']);

  const gpt = block(c, 'chatgpt');
  assert.deepEqual([gpt.totals.input, gpt.totals.cached, gpt.totals.output, gpt.totals.reasoning], [3500, 700, 380, 110]);
  assert.equal(proj(gpt, 'Learning Platform').all.share.reasoning, 50 / 110);
  assert.equal(proj(gpt, 'Billing').work.share.cached, 300 / 700);

  const or = block(c, 'openrouter');
  assert.equal(or.totals.costUsd, 0.0123 + 0.0377);
  assert.equal(proj(or, 'Learning Platform').all.share.costUsd, 0.0123 / (0.0123 + 0.0377));
  assert.equal(proj(or, 'Billing').all.share.cached, null, 'OpenRouter did not report cached input here');

  // Flat breakdown: project × provider × model × source.
  const flat = c.byProjectModel.filter((r: any) => r.provider === 'claude-cli' && r.project === 'Learning Platform');
  assert.deepEqual(flat.map((r: any) => [r.model, r.source, r.input]), [['claude-opus-5-5', 'work', 2000], ['fake-large', 'discussion', 3000]]);
});

test('the response has no totals across providers, models or token types', async () => {
  const t = await seed();
  const c = t.svc.consumption(7) as any;
  assert.deepEqual(Object.keys(c).sort(), ['byDay', 'byModel', 'byProject', 'byProjectModel', 'byProvider', 'projects', 'recent', 'since']);
  for (const b of c.projects) {
    assert.deepEqual(Object.keys(b).sort(), ['projects', 'provider', 'totals']);
    // Each project also carries its icon and colour (the usage table shows them beside the name); no totals.
    for (const p of b.projects) assert.deepEqual(Object.keys(p).sort(), ['all', 'color', 'discussion', 'icon', 'models', 'project', 'projectId', 'work']);
  }
  const fields = ['runs', 'input', 'cached', 'output', 'reasoning', 'costUsd', 'missing'];
  assert.deepEqual(Object.keys(block(c, 'chatgpt').totals).sort(), [...fields].sort(), 'no combined token count');
  assert.equal(c.byProvider.length, 3, 'one row per provider; nothing summed across them');
});

test('the day window applies to Work usage too', async () => {
  const t = await seed();
  t.work.recordReview({ projectId: t.billing.id, reviewId: 'old', model: 'openai/gpt-x', usage: { inputTokens: 9000, outputTokens: 900, costUsd: 1 },
    at: new Date(Date.now() - 10 * DAY).toISOString() });
  assert.equal(block(t.svc.consumption(7), 'openrouter').totals.input, 1000);
  assert.equal(block(t.svc.consumption(30), 'openrouter').totals.input, 10000);
});

test('events stored before the recorder ran are caught up once; recording is idempotent', async () => {
  const t = await seed({ catchUpLater: true });
  const count = () => (t.db.prepare('SELECT COUNT(*) AS n FROM work_usage WHERE root_id IS NOT NULL').get() as any).n;
  assert.equal(count(), 0);
  assert.equal(t.work.catchUp(), 5);
  assert.equal(t.work.catchUp(), 0);
  const ev = t.agents.events('ag_cto', 0).find(e => e.type === 'result')!;
  t.work.record(ev);
  assert.equal(count(), 5, 'an event already processed is not recorded twice');
});

test('missing reports stay null: no init model, no usage fields, a decreasing Codex total', async () => {
  const t = await seed();
  t.agents.begin({ id: 'ag_x', projectId: t.billing.id, kind: 'worker', harness: 'claude_code', name: 'W', taskLabel: 'x', cwd: '/tmp' });
  t.agents.ingestClaude('ag_x', t.billing.id, { type: 'result', subtype: 'success', usage: { output_tokens: 7 } });
  t.agents.ingestClaude('ag_x', t.billing.id, { type: 'result', subtype: 'error_during_execution' });
  const x = t.db.prepare(`SELECT model, input, cached, output FROM work_usage WHERE root_id = 'ag_x'`).all() as any[];
  assert.deepEqual(x.map(r => ({ ...r })), [{ model: MODEL_NOT_REPORTED, input: null, cached: null, output: 7 }]);
  t.agents.ingest('ag_r', t.billing.id, 'codex', 'thread/tokenUsage/updated', { threadId: 'th1', tokenUsage: { total: { inputTokens: 100, outputTokens: 200 } } });
  const last = t.db.prepare(`SELECT input, cached, output, note FROM work_usage WHERE root_id = 'ag_r' ORDER BY id DESC LIMIT 1`).get() as any;
  assert.deepEqual({ ...last }, { input: null, cached: null, output: 20, note: 'inputTokens total decreased from 2500 to 100' });
});

test('sums keep unreported fields null and count them; shares divide like by like', () => {
  const a = sumsFromRow({ runs: 2, input: 10, cached: null, output: 4, reasoning: null, costUsd: null, inputMissing: 0, cachedMissing: 2, outputMissing: 0, reasoningMissing: 2, costUsdMissing: 2 });
  const b = sumsFromRow({ runs: 1, input: 30, cached: 5, output: null, reasoning: null, costUsd: null, inputMissing: 0, cachedMissing: 0, outputMissing: 1, reasoningMissing: 1, costUsdMissing: 1 });
  const s = addSums(a, b);
  assert.deepEqual([s.runs, s.input, s.cached, s.output, s.reasoning], [3, 40, 5, 4, null]);
  assert.deepEqual(s.missing, { input: 0, cached: 2, output: 1, reasoning: 3, costUsd: 3 });
  assert.deepEqual(sharesOf(a, s), { input: 0.25, cached: null, output: 1, reasoning: null, costUsd: null });
  assert.equal(sharesOf(emptySums(), s).input, null);
});

test('through the app: Work usage is recorded live and the dashboard is told to refresh', async () => {
  const { boot } = await import('./app-helpers.ts');
  const t = await boot(() => ({ text: 'ok' }));
  const seen: string[] = [];
  t.app.bus.subscribe(e => { if (e.event.type === 'consumption.updated') seen.push(e.event.provider); });
  try {
    t.app.agents.begin({ id: 'ag_live', projectId: t.project.id, kind: 'cto', harness: 'claude_code', name: 'CTO', taskLabel: 'CTO', cwd: '/tmp' });
    t.app.agents.ingestClaude('ag_live', t.project.id, { type: 'result', subtype: 'success', session_id: 's_live', modelUsage: { 'claude-opus-5-5': { inputTokens: 40, outputTokens: 4 } } });
    assert.deepEqual(seen, ['claude-cli']);
    const body = (await t.api('/usage')).body;
    const lp = proj(block(body.consumption, 'claude-cli'), t.project.name);
    assert.equal(lp.work.input, 40);
  } finally { await t.close(); }
});

test('Claude thinking tokens: reported output_tokens_details.thinking_tokens becomes reasoning; absent stays null', async () => {
  const { mapUsage } = await import('../server/providers/claude-cli/adapter.ts');
  assert.deepEqual(mapUsage({ input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 90, output_tokens_details: { thinking_tokens: 30 } }),
    { inputTokens: 100, outputTokens: 50, cachedInputTokens: 90, reasoningTokens: 30 });
  assert.equal(mapUsage({ input_tokens: 10, output_tokens: 5 })!.reasoningTokens, undefined, 'not reported → absent, not 0');
  assert.equal(mapUsage({ input_tokens: 10, output_tokens: 5, output_tokens_details: { thinking_tokens: 0 } })!.reasoningTokens, 0, 'a reported 0 is kept');

  const t = await seed();
  t.agents.begin({ id: 'ag_t', projectId: t.billing.id, kind: 'worker', harness: 'claude_code', name: 'W', taskLabel: 'x', cwd: '/tmp' });
  t.agents.ingestClaude('ag_t', t.billing.id, { type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
  t.agents.ingestClaude('ag_t', t.billing.id, { type: 'result', subtype: 'success', usage: { input_tokens: 20, output_tokens: 40, output_tokens_details: { thinking_tokens: 25 } } });
  // With modelUsage, reasoning is the model's own reported thinkingTokens; absent there stays null.
  t.agents.ingestClaude('ag_t', t.billing.id, { type: 'result', subtype: 'success', session_id: 's_t', usage: { output_tokens: 9, output_tokens_details: { thinking_tokens: 4 } },
    modelUsage: { 'claude-opus-5-5': { inputTokens: 3, outputTokens: 9 } } });
  const rows = t.db.prepare(`SELECT input, output, reasoning FROM work_usage WHERE root_id = 'ag_t' ORDER BY id`).all() as any[];
  assert.deepEqual(rows.map(r => [r.input, r.output, r.reasoning]), [[20, 40, 25], [3, 9, null]]);
  const claude = block(t.svc.consumption(7), 'claude-cli');
  assert.equal(claude.totals.reasoning, 25);
  assert.equal(proj(claude, 'Billing').all.share.reasoning, 1);
});

test('Claude modelUsage is cumulative per session: rows hold the increases, also across a resumed process', async () => {
  // Shapes from the O6 live run (2026-10-30): one CTO session over two processes; modelUsage grows turn by turn and
  // the resumed process's first result already includes the earlier process's turn.
  const t = await seed();
  const mu = (i: number, o: number, th: number, cr: number, cw: number) => ({ 'claude-opus-5-5': { inputTokens: i, outputTokens: o, thinkingTokens: th, cacheReadInputTokens: cr, cacheCreationInputTokens: cw } });
  const res = (root: string, m: object) => t.agents.ingestClaude(root, t.billing.id, { type: 'result', subtype: 'success', session_id: 'sess-1', usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: m });
  t.agents.begin({ id: 'ag_c1', projectId: t.billing.id, kind: 'cto', harness: 'claude_code', name: 'CTO', taskLabel: 'CTO', cwd: '/tmp' });
  res('ag_c1', mu(8, 875, 0, 26524, 9852));
  t.agents.begin({ id: 'ag_c2', projectId: t.billing.id, kind: 'cto', harness: 'claude_code', name: 'CTO', taskLabel: 'CTO', cwd: '/tmp' });
  res('ag_c2', mu(20, 2250, 323, 69680, 21549));
  res('ag_c2', mu(28, 2862, 323, 106699, 23088));
  const rows = t.db.prepare(`SELECT input, cached, output, reasoning FROM work_usage WHERE thread_id = 'claude:sess-1' ORDER BY id`).all() as any[];
  assert.deepEqual(rows.map(r => [r.input, r.cached, r.output, r.reasoning]), [
    [8 + 26524 + 9852, 26524, 875, 0],
    [(20 + 69680 + 21549) - (8 + 26524 + 9852), 69680 - 26524, 2250 - 875, 323],
    [(28 + 106699 + 23088) - (20 + 69680 + 21549), 106699 - 69680, 2862 - 2250, 0],
  ]);
  // Sum of the rows equals the session's last reported totals: nothing is counted twice.
  const sum = t.db.prepare(`SELECT SUM(output) AS o, SUM(cached) AS c FROM work_usage WHERE thread_id = 'claude:sess-1'`).get() as any;
  assert.equal(sum.o, 2862);
  assert.equal(sum.c, 106699);
});
