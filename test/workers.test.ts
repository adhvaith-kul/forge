// Orchestrator O3: workers and reviewers through the whole attempt procedure, with fake Claude Code / Codex CLIs,
// a fake OpenRouter provider, real git and the real macOS sandbox for check commands.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { runSandboxed, sandboxAvailable, seatbeltProfile } from '../server/orchestrator/sandbox.ts';
import { validateVerdict, verdictFromSchemaOutput } from '../server/orchestrator/contracts.ts';

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-agent-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const APPROVE = { verdict: 'approve', findings: [], flag_for_owner: false, flag_reason: null };
const CHANGES = (s: string) => ({ verdict: 'request_changes', findings: [{ file: 'app.txt', line: 1, severity: 'major', summary: s }], flag_for_owner: false, flag_reason: null });

let openrouterReply: () => { toolCalls?: { name: string; arguments: unknown }[]; text?: string } = () => ({ toolCalls: [{ name: 'review_submit', arguments: APPROVE }] });
const openrouter = new FakeProvider(() => openrouterReply(), 'openrouter');
const dataDir = tmp('al-workers-');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), new FakeProvider(() => ({ text: 'claude' }), 'claude-cli'), openrouter],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000, ctoWakeBatchMs: 30 },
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
    if (Date.now() > end) {
      if (process.env.DEBUG_O3) console.error(JSON.stringify({ tickets: app.db.prepare('SELECT id, state, resume_action FROM tickets').all(),
        reviews: app.db.prepare('SELECT ticket_id, reviewer, status, error, output FROM ticket_reviews').all(), checks: app.db.prepare('SELECT ticket_id, status, output FROM ticket_checks').all(),
        outputs: app.db.prepare('SELECT ticket_id, attempt, output FROM ticket_outputs').all() }, null, 1));
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise(r => setTimeout(r, 25));
  }
}
const readLog = (f: string): any[] => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

/** A project in Work mode with a small repository, a Ready leaf item, its ticket, the given settings and a fresh fake script. */
async function setup(name: string, settings: Record<string, unknown>, script: Record<string, unknown[]>) {
  const scriptFile = path.join(tmp('al-script-'), 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  process.env.FAKE_SCRIPT = scriptFile;
  const logFile = path.join(path.dirname(scriptFile), 'log.jsonl');
  process.env.FAKE_LOG = logFile;
  const project = app.store.createProject({ name });
  app.store.setWorkMode(project.id, true);
  const src = tmp('al-src-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'hi\n'); g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done } = app.repos.connect(project.id, { localPath: src });
  await done;
  await app.cto.updateSettings(project.id, { repoId: repo.id });
  const rm = app.roadmap;
  const phase = rm.add(project.id, { kind: 'owner' }, { level: 'phase', title: 'Core' });
  const item = rm.add(project.id, { kind: 'owner' }, { parentId: phase.id, level: 'feature', title: `${name} feature`, acceptance: ['It works'] });
  rm.markReadyWithoutApproval(item.id, 'test setup: no spec document');
  // These tests cover the O3 procedure; the S4 specialists (QA before workers, security by path rule) are tested in specialists.test.ts.
  const r = await api(`/projects/${project.id}/orchestrator/settings`, { method: 'PATCH', body: { specialists: { qa: { enabled: false }, security: { enabled: false } }, ...settings } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ticket = app.tickets.create(project.id, item.id);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await app.cto['execute'](project.id, { id: 'x', name, arguments: args });
    return r.output;
  };
  const spawn = (args: Record<string, unknown> = {}) => tool('worker_spawn', { ticket_id: ticket.id, harness: 'claude_code', model: 'claude-sonnet-5-5', instructions: 'Build it', ...args });
  const t = () => app.tickets.get(ticket.id)!;
  const work = () => app.controller.view(ticket.id);
  const ctoKinds = () => app.ctoMemory.events(project.id, { limit: 500 }).map(e => e.kind);
  return { project, repo, item, ticket, spawn, tool, t, work, log: () => readLog(logFile), ctoKinds, scriptFile };
}

test('happy path: failing check → findings → output 2 passes checks; every reviewer approves; owner approves the merge', async () => {
  const s = await setup('Happy', {
    reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }, { kind: 'gpt', model: 'gpt-5.5', effort: 'high' }],
    checkCommands: ['grep -q v2 app.txt'],
  }, {
    worker: [{ write: { 'app.txt': 'v1\n' }, report: { summary: 'first cut', tests_run: [{ command: 'grep', result: 'not run' }], known_gaps: ['v2'] } }, { write: { 'app.txt': 'v2\n' } }],
    reviewer: [{ verdict: APPROVE }],
    codex: [{ message: APPROVE }],
  });
  assert.match(await s.spawn(), /^Started worker ag_\w+ \(attempt 1\)/);
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'awaiting merge');
  await app.controller.idle();

  const t = s.t();
  assert.equal(t.state.attempt, 1); assert.equal(t.state.output, 2);
  const w = s.work();
  assert.equal(w.outputs.length, 2);
  assert.equal(w.outputs[0].report!.summary, 'first cut', 'the worker\'s typed report is kept with its output');
  assert.deepEqual(w.checks.map(c => c.status), ['failed', 'passed']);
  assert.equal(w.checks[0].results[0].exitCode, 1);
  assert.deepEqual(w.reviews.map(r => [r.reviewer, r.output, r.status]).sort(), [['claude', 2, 'approved'], ['gpt', 2, 'approved']]);
  assert.equal(app.roadmap.item(s.item.id)!.status, 'in_review');
  assert.deepEqual(w.merges[0].reasons, ['Merge policy: the owner approves every merge.']);
  assert.equal(w.merges[0].status, 'awaiting_owner');
  const inbox = (await api(`/projects/${s.project.id}/review`)).body;
  assert.equal(inbox.merges.length, 1);
  assert.equal(inbox.merges[0].commitSha, w.outputs[1].commitSha);

  // The worker: OS sandbox, the exact check command, its report tool; its second turn carries the check failure.
  const log = s.log();
  const worker = log.find(l => l.argv && l.role === 'worker');
  const a: string[] = worker.argv;
  assert.equal(JSON.parse(a[a.indexOf('--settings') + 1]).sandbox.enabled, true);
  assert.ok(a[a.indexOf('--allowedTools') + 1].split(',').includes('Bash(grep -q v2 app.txt)'));
  assert.ok(a[a.indexOf('--allowedTools') + 1].split(',').includes('mcp__app__worker_report'));
  const turn2 = log.filter(l => l.role === 'worker' && l.turn === 2)[0];
  assert.match(turn2.text, /Revise your work for output 2/);
  assert.match(turn2.text, /grep -q v2 app\.txt exited with 1/);
  // Claude reviewer: read-only, confined, verdict tool only, in a throwaway checkout of the exact commit.
  const rev = log.find(l => l.argv && l.role === 'reviewer');
  const ra: string[] = rev.argv;
  assert.equal(ra[ra.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.ok(ra.includes('--restricted'));
  assert.ok(ra[ra.indexOf('--allowedTools') + 1].split(',').includes('mcp__app__review_submit'));
  assert.match(rev.cwd, /review-rv_/);
  assert.equal(fs.existsSync(rev.cwd), false, 'the review checkout is removed afterwards');
  // GPT reviewer: Codex read-only sandbox, verdict via the turn's output schema.
  const codexStart = log.find(l => l.method === 'turn/start');
  assert.equal(codexStart.params.outputSchema.required.includes('verdict'), true);
  assert.equal(log.find(l => l.method === 'thread/start').params.sandbox, 'read-only');
  // The app made one commit per output on the attempt branch.
  const att = app.tickets.attempts(s.ticket.id)[0];
  const subjects = execFileSync('git', ['log', '--format=%an|%s', `${att.baseSha}..${att.branch}`], { cwd: s.repo.clonePath }).toString().trim().split('\n');
  assert.deepEqual(subjects, [`Assembly Line|Assembly Line: ticket ${s.ticket.id}, attempt 1, output 2`, `Assembly Line|Assembly Line: ticket ${s.ticket.id}, attempt 1, output 1`]);
  // The CTO hears each step.
  await until(() => ['ci_completed', 'review_verdict', 'merge_readiness'].every(k => s.ctoKinds().includes(k as any)), 'CTO events');
  await app.supervisor.stopAll();
});

test('requires-changes loops stop at output 3; attempt 2 is a fresh worker on a clean worktree; then the owner gets the escalation', async () => {
  const changes = Array.from({ length: 6 }, (_, i) => ({ message: CHANGES(`still wrong ${i + 1}`) }));
  const s = await setup('Escalate', { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }] }, { worker: [{ write: { 'a1.txt': 'attempt 1' } }, {}, {}, { write: { 'a2.txt': 'attempt 2' } }], codex: changes });
  await s.spawn();
  await until(() => s.t().state.phase === 'cto_revision', 'attempt 1 failed');
  await app.controller.idle();
  const [a1] = app.tickets.attempts(s.ticket.id);
  assert.equal(a1.outcome, 'failed');
  assert.equal(a1.failureReason, 'Output 3 still required changes');
  assert.deepEqual(a1.findings, ['gpt (gpt-5.5): [major] app.txt:1 — still wrong 3']);
  assert.equal(s.work().outputs.length, 3);
  assert.ok(s.ctoKinds().includes('attempt_failed'));
  await until(() => !fs.existsSync(a1.worktreePath!), 'attempt 1 worktree removed');
  assert.ok(execFileSync('git', ['branch', '--list', a1.branch!], { cwd: s.repo.clonePath }).toString().includes(a1.branch!), 'failed branch kept');
  // Output 2's message carried output 1's findings.
  assert.match(s.log().find(l => l.role === 'worker' && l.turn === 2).text, /still wrong 1/);

  // The CTO revises and starts attempt 2 on another model.
  assert.match(await s.spawn({ model: 'claude-opus-5-5', effort: 'high' }), /\(attempt 2\)/);
  const a2 = await until(() => { const x = app.tickets.attempts(s.ticket.id)[1]; return x?.workerNodeId ? x : undefined; }, 'attempt 2');
  assert.notEqual(a2.workerNodeId, a1.workerNodeId);
  assert.notEqual(a2.worktreePath, a1.worktreePath);
  assert.equal(a2.baseSha, a1.baseSha);
  assert.equal(fs.existsSync(path.join(a2.worktreePath!, 'a1.txt')), false, 'clean worktree');
  assert.equal(a2.model, 'claude-opus-5-5');

  await until(() => s.t().state.phase === 'escalated', 'escalated to the owner');
  await app.controller.idle();
  const t = s.t();
  assert.equal(t.escalation!.attempts.length, 2);
  assert.deepEqual(t.escalation!.attempts.map(x => x.outcome), ['failed', 'failed']);
  const q = (await api(`/projects/${s.project.id}/review`)).body.questions.find((x: any) => x.blocksTickets.includes(s.ticket.id));
  assert.ok(q, 'escalation in the Needs you inbox');
  assert.deepEqual(q.options, ['Clarify the requirement', 'Relax an acceptance criterion', 'Change the approach', 'Drop the item']);
  assert.match(q.text, /Attempt 1 \(claude_code claude-sonnet-5-5\): failed/);
  assert.match(q.text, /Attempt 2 \(claude_code claude-opus-5-5, high\): failed/);
  assert.ok(s.ctoKinds().includes('ticket_escalated'));
  assert.equal(s.work().outputs.length, 6);
  // Terminal failure blocks the roadmap item explicitly (§2.2a): back to Ready, with the ticket and the Inbox question.
  const item = app.roadmap.item(s.item.id)!;
  assert.deepEqual([item.status, item.blocked?.reason, item.blocked?.ticketId, item.blocked?.questionId], ['ready', 'attempts_failed', s.ticket.id, q.id]);
  assert.match(item.blocked!.detail, /Attempt 2 failed: Output 3 still required changes/);
  await app.supervisor.stopAll();
});

test('a worker\'s typed spec_gaps reach the CTO as data with its output; a gap naming another item is refused to the worker', async () => {
  const s = await setup('Gaps', { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }] }, {});
  const gap = { item_id: s.item.id, target: 'spec', section: 'Scoring', text: 'Is partial credit rounded?' };
  const report = (gaps: unknown[]) => ({ summary: 'cut', tests_run: [], known_gaps: ['docs later'], spec_gaps: gaps });
  fs.writeFileSync(s.scriptFile, JSON.stringify({
    worker: [{ write: { 'g.txt': '1' }, report: report([{ ...gap, item_id: 'rm_other' }]) }, { write: { 'g.txt': '2' }, report: report([gap]) }],
    codex: [{ message: CHANGES('again') }, { message: APPROVE }],
  }));
  assert.match(await s.spawn(), /^Started worker/);
  await until(() => s.t().state.phase === 'awaiting_merge', 'approved at output 2');
  await app.controller.idle();
  const calls = s.log().filter(l => l.tool === 'worker_report');
  assert.equal(calls[0].isError, true);
  assert.match(calls[0].output, /must be this ticket's roadmap item/);
  assert.equal(calls[1].isError, false);
  const [o1, o2] = s.work().outputs;
  assert.equal(o1.report, null, 'a refused report is not recorded');
  assert.deepEqual(o2.report!.spec_gaps, [gap]);
  assert.deepEqual(o2.report!.known_gaps, ['docs later'], 'free-text notes stay separate');
  const evs = app.ctoMemory.events(s.project.id, { limit: 500 }).filter(e => e.kind === 'spec_gap_reported');
  assert.equal(evs.length, 1);
  assert.deepEqual(evs[0].payload, { ticketId: s.ticket.id, itemId: s.item.id, attempt: 1, output: 2, gaps: [gap] });
  assert.deepEqual(app.roadmap.item(s.item.id)!.links.filter(l => l.type === 'ticket').map(l => l.ref), [s.ticket.id], 'the ticket is linked on its item');
  await app.supervisor.stopAll();
});

test('a reviewer that ends without a verdict fails the review (paused, not counted); invalid verdicts are refused; resume → eligible → ready to merge', async () => {
  const s = await setup('NoVerdict', { reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }], mergePolicy: 'cto_merges_eligible', checkCommands: ['test -f ok.txt'] }, {
    worker: [{ write: { 'ok.txt': '1' } }],
    reviewer: [{}, { invalid: { verdict: 'request_changes', findings: [], flag_for_owner: false, flag_reason: null }, verdict: APPROVE }],
  });
  await s.spawn();
  await until(() => s.t().state.paused?.reason === 'review_failed', 'paused for the failed review');
  await app.controller.idle();
  const failed = s.work().reviews[0];
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /^no_verdict/);
  assert.equal(s.t().state.output, 1, 'the output is not counted');
  assert.equal(app.tickets.attempts(s.ticket.id)[0].outcome, null);
  assert.ok(s.ctoKinds().includes('review_failed'));

  const r = await api(`/tickets/${s.ticket.id}/resume`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'approved after resume');
  await app.controller.idle();
  const refused = s.log().find(l => l.tool === 'review_submit' && l.isError);
  assert.match(refused.output, /request_changes needs at least one finding/);
  const m = s.work().merges[0];
  assert.equal(m.eligible, true); assert.equal(m.status, 'ready_to_merge'); assert.deepEqual(m.reasons, []);
  assert.equal((await api(`/projects/${s.project.id}/review`)).body.merges.length, 0, 'eligible changes do not wait for the owner');
  assert.equal(s.t().state.output, 1);
  await app.supervisor.stopAll();
});

test('same model is the owner\'s choice: a reviewer on the worker\'s model is allowed (with a note); no reviewers or no sandbox → refused', async () => {
  const none = await setup('NoReviewers', {}, {});
  assert.match(await none.spawn(), /^refused: not_configured/);

  const s = await setup('SameModel', { reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }] }, { worker: [{ write: { 'same.txt': '1' } }] });
  process.env.FAKE_SANDBOX = 'off';
  try {
    assert.match(await s.spawn({ model: 'claude-sonnet-5-5' }), /^refused: sandbox_unavailable — .*not running/);
  } finally { delete process.env.FAKE_SANDBOX; }
  assert.equal(execFileSync('git', ['branch', '--list', 'al/*'], { cwd: s.repo.clonePath }).toString().trim(), '', 'the refused attempt left no branch');
  assert.equal(s.t().state.phase, 'open');
  // The worker runs on the reviewer's own model: allowed, and the CTO is told it is usually better to mix providers.
  const out = await s.spawn({ model: 'claude-opus-5-5' });
  assert.match(out, /^Started worker/);
  assert.match(out, /claude-opus-5-5 is also a selected reviewer \(claude\)\. Reviews by the same model are allowed; a different provider usually catches more\./);
  await until(() => s.t().state.phase === 'awaiting_merge', 'reviewed by the same model and approved');
  await app.controller.idle();
  const [rv] = s.work().reviews;
  assert.equal(rv.status, 'approved');
  assert.equal(rv.model, 'claude-opus-5-5');
  const m = s.work().merges.at(-1)!;
  assert.ok(!m.reasons.some(r => /same model|skipped/i.test(r)), 'same-model reviews do not block merging');
  // The settings view carries the same note as information.
  const settings = (await api(`/projects/${s.project.id}/orchestrator/settings`)).body;
  assert.deepEqual(settings.notes, ['The claude reviewer (claude-opus-5-5) runs on a model your workers use. Reviews by the same model are allowed; a different provider usually catches more.']);
  await app.supervisor.stopAll();
});

test('pauses never count: a usage limit mid-turn and an owner stop both resume the same output', async () => {
  const s = await setup('Pauses', { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }] }, { worker: [{ api429: true }, { write: { 'x.txt': '1' } }] });
  await s.spawn();
  await until(() => s.t().state.paused?.reason === 'usage_limit', 'usage pause');
  assert.equal(s.t().state.output, 1);
  assert.equal(s.work().outputs.length, 0);
  // The provider reports usage again (and nothing blocks starts): the worker continues the same output.
  app.bus.emit({ type: 'usage.updated', provider: 'claude' } as any);
  await until(() => s.t().state.phase === 'awaiting_merge', 'approved after the pause');
  assert.equal(s.t().state.output, 1, 'the pause did not use up an output');
  assert.match(s.log().filter(l => l.role === 'worker' && l.turn === 2)[0].text, /usage limit that stopped you has reset/);

  const s2 = await setup('OwnerStop', { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }] }, { worker: [{ sleep: 3000 }, { write: { 'y.txt': '1' } }] });
  await s2.spawn();
  const first = await until(() => app.tickets.attempts(s2.ticket.id)[0]?.workerNodeId ?? undefined, 'worker');
  await until(() => s2.log().some(l => l.role === 'worker' && l.turn === 1), 'worker busy');
  assert.match(await s2.tool('worker_stop', { run_id: first }), /^Stopped/);
  await until(() => s2.t().state.paused?.reason === 'owner_stopped', 'owner-stop pause');
  assert.match(await s2.tool('ticket_resume', { ticket_id: s2.ticket.id }), /only the owner resumes it/);
  assert.equal((await api(`/tickets/${s2.ticket.id}/resume`, { method: 'POST' })).status, 200);
  await until(() => s2.t().state.phase === 'awaiting_merge', 'approved after the owner resumed');
  const second = app.tickets.attempts(s2.ticket.id)[0].workerNodeId;
  assert.notEqual(second, first, 'a new worker process');
  const restarted = s2.log().filter(l => l.argv && l.role === 'worker').at(-1);
  assert.equal(restarted.argv[restarted.argv.indexOf('--resume') + 1], app.agents.node(first)!.sessionId, 'it continues the same session');
  assert.equal(s2.t().state.output, 1);
  assert.equal(app.tickets.attempts(s2.ticket.id)[0].outcome, 'approved');
  await app.supervisor.stopAll();
});

test('an owner stop while a ticket is checking or in review pauses it; findings never restart the worker; resume redoes the step', async () => {
  // Worker stopped while its output is in review; the reviewer then requests changes.
  const s = await setup('StopInReview', { reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }] }, {
    worker: [{ write: { 'a.txt': '1' } }, { write: { 'a.txt': '2' } }],
    reviewer: [{ sleep: 1500, verdict: CHANGES('needs 2') }, { verdict: APPROVE }],
  });
  await s.spawn();
  await until(() => s.t().state.phase === 'reviewing' && s.work().reviews.some(r => r.status === 'running' && r.nodeId), 'in review');
  const worker = app.tickets.attempts(s.ticket.id)[0].workerNodeId!;
  assert.equal((await api(`/agents/${worker}/stop`, { method: 'POST' })).body.stopped, true);
  await until(() => s.t().state.paused?.reason === 'owner_stopped', 'paused by the stop');
  await app.controller.idle();
  await new Promise(r => setTimeout(r, 1800)); // the reviewer's verdict would have arrived by now
  await app.controller.idle();
  assert.equal(s.t().state.paused?.reason, 'owner_stopped', 'still paused');
  assert.equal(s.t().state.output, 1, 'no new output started');
  assert.equal(app.tickets.attempts(s.ticket.id)[0].workerNodeId, worker, 'the worker was not restarted');
  assert.equal(s.log().filter(l => l.role === 'worker' && l.argv).length, 1, 'one worker process only');
  assert.ok(s.work().reviews.every(r => r.status !== 'running'), 'the running review was cancelled');
  assert.match(await s.tool('ticket_resume', { ticket_id: s.ticket.id }), /only the owner resumes it/);
  assert.equal((await api(`/tickets/${s.ticket.id}/resume`, { method: 'POST' })).status, 200);
  await until(() => s.t().state.phase === 'awaiting_merge', 'a new round approves output 1');
  assert.equal(s.t().state.output, 1);

  // A reviewer stopped by the owner: owner_stopped, not a failed review.
  const s2 = await setup('StopReviewer', { reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }] }, {
    worker: [{ write: { 'b.txt': '1' } }], reviewer: [{ sleep: 3000, verdict: APPROVE }, { verdict: APPROVE }],
  });
  await s2.spawn();
  const rv = await until(() => s2.work().reviews.find(r => r.status === 'running' && r.nodeId), 'reviewer running');
  await until(() => app.supervisor.isRunning(rv.nodeId!), 'reviewer process');
  await api(`/agents/${rv.nodeId}/stop`, { method: 'POST' });
  await until(() => s2.t().state.paused?.reason === 'owner_stopped', 'paused, not review_failed');
  assert.match(s2.work().reviews.find(r => r.id === rv.id)!.error!, /stopped by the owner/);
  assert.ok(!s2.ctoKinds().includes('review_failed'));

  await app.supervisor.stopAll();
});

test('Work API: owner messages to agents (typed refusals), every input recorded, attempt/output on nodes, dismiss, typed CTO blocked state', async () => {
  const s = await setup('WorkApi', { reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }] }, { worker: [{ write: { 'w.txt': '1' } }, {}] });
  await s.spawn();
  await until(() => s.t().state.phase === 'awaiting_merge', 'approved');
  await app.controller.idle();
  const worker = app.tickets.attempts(s.ticket.id)[0].workerNodeId!;
  const reviewer = s.work().reviews[0].nodeId!;
  assert.equal(app.agents.node(worker)!.ticketAttempt, 1);
  assert.deepEqual([app.agents.node(reviewer)!.ticketAttempt, app.agents.node(reviewer)!.ticketOutput], [1, 1]);

  // Every prompt the app sent is in the transcript, attributed.
  const inputs = (id: string) => app.agents.events(id, 0, 1000).filter(e => e.type === 'al' && e.subtype === 'input');
  assert.equal(inputs(worker)[0].payload.from, 'app');
  assert.match(String(inputs(worker)[0].payload.text), /Build it/);
  assert.match(String(inputs(reviewer)[0].payload.text), /# Review: ticket/);

  // Owner → a live worker: delivered and recorded; typed refusals otherwise.
  assert.ok(app.supervisor.isRunning(worker));
  const sent = await api(`/agents/${worker}/messages`, { method: 'POST', body: { text: 'Please also update the README.' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(inputs(worker).at(-1)!.payload.from, 'owner');
  await until(() => s.log().some(l => l.role === 'worker' && /update the README/.test(l.text ?? '')), 'the worker got it');
  assert.deepEqual([(await api(`/agents/${worker}/messages`, { method: 'POST', body: { text: '  ' } })).body.code], ['empty']);
  assert.equal((await api(`/agents/${reviewer}/messages`, { method: 'POST', body: { text: 'hi' } })).body.code, 'not_live', 'the reviewer has finished');
  // The usage recorder never counts input events (only provider-reported usage).
  assert.deepEqual(app.workUsage.fromEvent(inputs(worker).at(-1)!), []);

  // Dismiss is recorded on the server.
  assert.ok((await api(`/agents/${reviewer}/dismiss`, { method: 'POST' })).body.dismissedAt);
  assert.ok(app.agents.node(reviewer)!.dismissedAt);

  // The CTO's blocked state is typed, from explicit sources.
  app.store.setWorkMode(s.project.id, false);
  assert.deepEqual((await api(`/projects/${s.project.id}/cto`)).body.blocked.reason, 'work_mode_off');
  assert.equal((await api(`/agents/${worker}/messages`, { method: 'POST', body: { text: 'x' } })).body.code, 'work_mode_off');
  app.store.setWorkMode(s.project.id, true);
  await app.supervisor.stopAll();
});

test('gate codes come from the provider\'s explicit fields', async () => {
  const { gate } = await import('../server/orchestrator/gating.ts');
  const at = new Date().toISOString();
  assert.equal(gate('claude_code', {}, { claude: { status: 'allowed_warning', at } }).code, 'usage_warning');
  assert.equal(gate('claude_code', {}, { claude: { status: 'rejected', at } }).code, 'rate_limited');
  assert.equal(gate('claude_code', {}, { claude: { status: 'allowed', at, overageInUse: true } }).code, 'extra_usage');
  assert.equal(gate('codex', { chatgpt: { provider: 'chatgpt', source: '', fetchedAt: at, windows: [], extra: { limitReached: 'primary' } } }, {}).code, 'rate_limited');
  assert.equal(gate('claude_code', {}, {}).allowed, true);
});

test('merge readiness: protected paths and "needs owner" send an approved change to the owner, with reasons; OpenRouter reviews through its tool', async () => {
  const s = await setup('Protected', {
    reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }, { kind: 'openrouter', model: 'anthropic/claude-sonnet-x' }],
    mergePolicy: 'cto_merges_eligible', checkCommands: ['true'],
  }, { worker: [{ write: { 'package.json': '{"name":"x"}' } }] });
  assert.equal((await api(`/tickets/${s.ticket.id}/needs-owner`, { method: 'POST', body: { on: true } })).status, 200);
  await s.spawn();
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'approved');
  await app.controller.idle();
  const m = s.work().merges[0];
  assert.equal(m.status, 'awaiting_owner');
  assert.deepEqual(m.reasons, ['Touches protected path package.json (rule "package.json").', 'The roadmap item is marked "needs owner".']);
  const or = s.work().reviews.find(r => r.reviewer === 'openrouter')!;
  assert.equal(or.status, 'approved');
  const call = openrouter.calls.at(-1)!.req;
  assert.deepEqual(call.tools!.map(t => t.name), ['review_submit']);
  assert.equal(call.model, 'anthropic/claude-sonnet-x');
  assert.match(call.input[0].text, /package\.json/, 'the diff is in the prompt');

  // An OpenRouter reviewer that answers in prose only: the review fails; nothing is read from its text.
  openrouterReply = () => ({ text: 'Looks good to me, approve!' });
  try {
    const s2 = await setup('ProseOnly', { reviewers: [{ kind: 'openrouter', model: 'openai/gpt-x' }] }, { worker: [{ write: { 'x.txt': 'x' } }] });
    await s2.spawn();
    await until(() => s2.t().state.paused?.reason === 'review_failed', 'failed review');
    assert.match(s2.work().reviews[0].error!, /without calling review_submit/);
  } finally { openrouterReply = () => ({ toolCalls: [{ name: 'review_submit', arguments: APPROVE }] }); }
  await app.supervisor.stopAll();
});

test('settings: validated, audited; OpenRouter only with a key', async () => {
  const p = app.store.createProject({ name: 'Settings' });
  const patch = (body: unknown) => api(`/projects/${p.id}/orchestrator/settings`, { method: 'PATCH', body });
  assert.deepEqual((await api(`/projects/${p.id}/orchestrator/settings`)).body.reviewers, []);
  assert.equal((await api(`/projects/${p.id}/orchestrator/settings`)).body.mergePolicy, 'owner_approves_all');
  assert.equal((await patch({ nope: 1 })).status, 400);
  assert.equal((await patch({ reviewers: [{ kind: 'gpt' }] })).status, 400, 'explicit model required');
  assert.equal((await patch({ reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }, { kind: 'gpt', model: 'gpt-5.4' }] })).status, 400, 'one per kind');
  assert.equal((await patch({ reviewers: [{ kind: 'claude', model: 'claude-fable-5-1' }] })).status, 400, 'credit models never review');
  assert.equal((await patch({ reviewers: [{ kind: 'openrouter', model: 'gpt-5' }] })).status, 400, 'provider/model ids');
  assert.equal((await patch({ checkCommands: ['npm test (all)'] })).status, 400);
  assert.equal((await patch({ mergePolicy: 'yolo' })).status, 400);
  assert.equal((await patch({ allowedDomains: ['not a domain'] })).status, 400);
  assert.equal((await patch({ workerMaxTurns: 0 })).status, 400);
  const ok = await patch({ reviewers: [{ kind: 'gpt', model: 'gpt-5.5', effort: 'high' }, { kind: 'claude', model: 'claude-sonnet-5-5' }], checkCommands: ['npm test'], workerMaxTurns: 40, allowedDomains: ['registry.npmjs.org'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const log = (await api(`/projects/${p.id}/orchestrator/settings/log`)).body.log;
  assert.equal(log.length, 1);
  assert.deepEqual(log[0].before.reviewers, []);
  assert.equal(log[0].after.workerMaxTurns, 40);
  // Without an OpenRouter key: refused (a provider that reports not ready).
  const status = openrouter.status.bind(openrouter);
  openrouter.status = async () => ({ provider: 'openrouter', ready: false });
  try { assert.equal((await patch({ reviewers: [{ kind: 'openrouter', model: 'openai/gpt-x' }] })).status, 409); }
  finally { openrouter.status = status; }
});

test('the real layout works: a worktree inside the app data dir inside a denied home is usable; its parents stay unreadable', { skip: !sandboxAvailable().ok }, async () => {
  // Real worktrees live in <home>/Library/Application Support/AssemblyLine/…: home and the data dir are denied
  // (contents and listings), the worktree re-allowed. Tools must still resolve real paths through every parent.
  const fakeHome = fs.realpathSync(tmp('al-sbx-home-'));
  const data = path.join(fakeHome, 'Library', 'Application Support', 'AssemblyLine');
  const wt = path.join(data, 'orchestrator', 'worktrees', 't_1-1');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'f.txt'), 'hi');
  fs.writeFileSync(path.join(data, 'assembly-line.db'), 'secret');
  fs.writeFileSync(path.join(fakeHome, 'notes.txt'), 'private');
  const sbxTmp = fs.realpathSync(tmp('al-sbx-tmp-'));
  const profile = seatbeltProfile({ worktree: wt, tmpDir: sbxTmp, denyRead: [data], readable: [], homeDir: fakeHome });
  const sh = (c: string) => { try { execFileSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', c], { cwd: wt, stdio: 'pipe' }); return 0; } catch (e: any) { return e.status ?? 1; } };
  assert.equal(sh('cat f.txt'), 0, 'worktree readable');
  assert.equal(sh('echo x > g.txt'), 0, 'worktree writable');
  assert.equal(sh(`"${process.execPath}" -e "process.cwd(); require('fs').realpathSync('.')"`), 0, 'node resolves the cwd through denied parents');
  assert.notEqual(sh(`cat "${path.join(data, 'assembly-line.db')}"`), 0, 'app data unreadable');
  assert.notEqual(sh(`ls "${data}"`), 0, 'app data not listable');
  assert.notEqual(sh(`cat "${path.join(fakeHome, 'notes.txt')}"`), 0, 'home unreadable');
});

test('check commands run in the OS sandbox: no writes outside the worktree or to .git, no secrets or app data, no network', { skip: !sandboxAvailable().ok }, async () => {
  const wt = tmp('al-sbx-wt-');
  fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /somewhere\n');
  const secret = path.join(dataDir, 'secret.txt');
  fs.writeFileSync(secret, 'shh');
  const run = (c: string) => runSandboxed(c, { worktree: wt, dataDir });
  assert.equal((await run('echo ok > inside.txt')).exitCode, 0);
  assert.equal(fs.readFileSync(path.join(wt, 'inside.txt'), 'utf8'), 'ok\n');
  const outside = path.join(path.dirname(wt), `escape-${path.basename(wt)}.txt`);
  assert.notEqual((await run(`echo x > ${outside}`)).exitCode, 0);
  assert.equal(fs.existsSync(outside), false);
  assert.notEqual((await run('echo "gitdir: /tmp/evil" > .git')).exitCode, 0, 'the .git pointer is protected');
  assert.equal(fs.readFileSync(path.join(wt, '.git'), 'utf8'), 'gitdir: /somewhere\n');
  assert.notEqual((await run(`cat ${secret}`)).exitCode, 0, 'app data is unreadable');
  assert.notEqual((await run(`/usr/bin/curl -s -m 3 http://127.0.0.1:${app.http.port}/`)).exitCode, 0, 'no network, localhost included');
  // Unix sockets: only inside the worktree. A socket elsewhere (e.g. Docker's) must be unreachable.
  const outsideDir = tmp('al-sbx-sock-');
  const outsideSock = path.join(outsideDir, 'd.sock');
  const server = net.createServer(c => c.end('hi')).listen(outsideSock);
  await new Promise(r => server.once('listening', r));
  try {
    const client = (p: string) => `node -e "require('net').connect('${p}').on('data',()=>process.exit(0)).on('error',()=>process.exit(3))"`;
    assert.notEqual((await run(client(outsideSock))).exitCode, 0, 'a Unix socket outside the worktree is unreachable');
    const inside = `node -e "const n=require('net'),p=require('path').resolve('t.sock');n.createServer(c=>c.end('hi')).listen(p,()=>n.connect(p).on('data',()=>process.exit(0)).on('error',()=>process.exit(3)))"`;
    assert.equal((await run(inside)).exitCode, 0, 'a Unix socket inside the worktree works');
  } finally { server.close(); }
});

test('sandbox reads: home is unreadable except the owner\'s readable paths; secrets and app data never; settings refuse paths that would expose them', { skip: !sandboxAvailable().ok }, async () => {
  const wt = tmp('al-sbx-home-');
  const run = (c: string, readable?: string[]) => runSandboxed(c, { worktree: wt, dataDir, readable });
  const home = os.homedir();
  assert.notEqual((await run(`ls "${home}/Library/Preferences"`)).exitCode, 0, 'an arbitrary home directory is unreadable');
  assert.equal((await run(`ls "${home}/Library/Caches" > /dev/null`)).exitCode, 0, 'a default readable toolchain path');
  assert.notEqual((await run(`ls "${home}/Library/Caches" > /dev/null`, [])).exitCode, 0, 'not readable once the owner removes it');
  assert.equal((await run('ls /usr/bin > /dev/null && echo ok > inside.txt')).exitCode, 0, 'system paths and the worktree stay usable');
  if (fs.existsSync(path.join(home, '.ssh'))) assert.notEqual((await run(`ls "${home}/.ssh"`, ['~/.ssh'])).exitCode, 0, 'a secret stays denied even if listed');

  const pid = app.store.createProject({ name: 'Readable' }).id;
  const patch = (readablePaths: string[]) => api(`/projects/${pid}/orchestrator/settings`, { method: 'PATCH', body: { readablePaths } });
  assert.deepEqual((await api(`/projects/${pid}/orchestrator/settings`)).body.readablePaths.slice(0, 2), ['~/.nvm', '~/.npm']);
  for (const [bad, why] of [['~', /absolute/], ['/', /home directory/], ['~/', /home directory/], ['~/.config', /would expose ~\/.config\/gh/], ['relative/x', /absolute/],
    ['~/a/../.ssh', /\.\./], [dataDir, /Assembly Line's data/]] as const) {
    const r = await patch([bad]);
    assert.equal(r.status, 400, bad); assert.match(r.body.error, why);
  }
  assert.equal((await patch(['~/.nvm', '/opt/toolchains'])).status, 200);
  // A Claude worker's own sandbox gets the same policy: home denied, the worktree and readable paths re-allowed.
  const { workerReadRules } = await import('../server/orchestrator/sandbox.ts');
  const r = workerReadRules({ worktree: wt, dataDir, readable: ['~/.nvm', '~/.config'] });
  assert.equal(r.denyRead[0], home);
  assert.ok(r.denyRead.includes(dataDir) && r.denyRead.includes(path.join(home, '.ssh')));
  assert.deepEqual(r.allowRead, [wt, path.join(home, '.nvm')], 'a path that would expose a secret is dropped');
});

test('verdict contract: strict validation, schema output parsed only as exact JSON', () => {
  assert.deepEqual(validateVerdict(APPROVE), { verdict: 'approve', findings: [], flag_for_owner: false });
  assert.throws(() => validateVerdict({ ...APPROVE, verdict: 'lgtm' }), /verdict must be/);
  assert.throws(() => validateVerdict({ ...APPROVE, extra: 1 }), /Unknown field/);
  assert.throws(() => validateVerdict({ ...APPROVE, flag_for_owner: true }), /flag_reason is required/);
  assert.throws(() => verdictFromSchemaOutput('Approve. {"verdict":"approve"}'), /not the JSON/);
  assert.equal(verdictFromSchemaOutput(JSON.stringify(CHANGES('x'))).findings[0].summary, 'x');
});

test('worker instructions name the exact commands it may run and say files change only through the editing tools', async () => {
  const { WORKER_PROMPT_FOR } = await import('../server/orchestrator/controller.ts');
  const p = WORKER_PROMPT_FOR('claude_code', ['node --test']);
  assert.match(p, /The commands you may run are exactly: `node --test`\./);
  assert.match(p, /writing files through the shell is blocked/);
  assert.match(p, /call worker_report/);
  assert.match(WORKER_PROMPT_FOR('codex', []), /No commands are configured/);
});
