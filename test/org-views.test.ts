// The org chart's explicit facts (docs/ORCHESTRATOR.md §4): who stopped a process, a reviewer's recorded verdict, a
// worker's current output, and the ticket list's summary of the current output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db/index.ts';
import { AgentStore } from '../server/orchestrator/store.ts';
import { Store } from '../server/core/store.ts';
import { decorateNodes, reviewOf, ticketLatest } from '../server/orchestrator/nodeView.ts';
import type { AgentNode } from '../server/orchestrator/types.ts';
import type { OutputRow, ReviewRow } from '../server/orchestrator/controller.ts';
import { boot } from './app-helpers.ts';

const review = (o: Partial<ReviewRow>): ReviewRow => ({ id: 'rv1', ticketId: 't1', attempt: 1, output: 1, commitSha: 'c', round: 'r', reviewer: 'gpt', model: 'm', effort: null,
  nodeId: 'ag_r', status: 'approved', verdict: { verdict: 'approve', findings: [], flag_for_owner: false }, error: null, createdAt: 'a', endedAt: 'b', role: null, ...o } as ReviewRow);
const outRow = (o: Partial<OutputRow>): OutputRow => ({ id: 'o1', ticketId: 't1', attempt: 1, output: 1, commitSha: 'c', workerNodeId: 'ag_w', report: null, createdAt: 'a', reason: null, changedPaths: null, ...o });

test('stoppedBy comes from the app\'s stop_requested event; older nodes read it from the event log', () => {
  const db = openDb(':memory:');
  const p = new Store(db).createProject({ name: 'P' }).id;
  const agents = new AgentStore(db);
  agents.begin({ id: 'ag_w', projectId: p, kind: 'worker', harness: 'claude_code', name: 'Worker', taskLabel: 'x', cwd: '/tmp' });
  assert.equal(agents.node('ag_w')!.stoppedBy, null);
  agents.ingest('ag_w', p, 'al', 'stop_requested', { by: 'cto' });
  assert.equal(agents.node('ag_w')!.stoppedBy, 'cto');
  assert.equal(agents.stopRequestedBy('ag_w'), 'cto');
  agents.ingest('ag_w', p, 'al', 'stop_requested', {});
  assert.equal(agents.node('ag_w')!.stoppedBy, 'app', 'an unnamed stop is the app\'s own');
  assert.equal(agents.stopRequestedBy('ag_none'), null);
});

test('reviewer nodes carry their recorded review; workers their current or last committed output', () => {
  const base = { parentId: null, ticketId: 't1', meta: {}, stoppedBy: null, ticketAttempt: 1, ticketOutput: null, rootId: 'x', state: 'completed' } as unknown as AgentNode;
  const nodes = [
    { ...base, id: 'ag_r', rootId: 'ag_r', kind: 'reviewer' },
    { ...base, id: 'ag_r2', rootId: 'ag_r2', kind: 'reviewer' },
    { ...base, id: 'ag_w', rootId: 'ag_w', kind: 'worker', state: 'stopped', meta: { stopRequested: true } },
    { ...base, id: 'ag_w2', rootId: 'ag_w2', kind: 'worker', state: 'running' },
  ] as AgentNode[];
  const reviews = [review({ status: 'changes', verdict: { verdict: 'request_changes', findings: [{ file: 'a', severity: 'major', summary: 's' }, { file: 'b', severity: 'nit', summary: 't' }], flag_for_owner: true, flag_reason: 'r' } }),
    review({ id: 'rv2', nodeId: 'ag_r2', status: 'running', verdict: null })];
  const ticket = { id: 't1', state: { phase: 'working', attempt: 1, output: 2, paused: null } } as never;
  const out = decorateNodes(nodes, { reviews: () => reviews, outputs: () => [outRow({})], ticket: () => ticket, stopRequestedBy: () => 'app' });
  assert.deepEqual(out[0].review, { id: 'rv1', reviewer: 'gpt', output: 1, role: null, verdict: 'request_changes', findings: 2, flaggedForOwner: true });
  assert.equal(out[1].review, null, 'a running review has no verdict yet');
  assert.equal(out[2].ticketOutput, 1, 'finished worker: its last committed output');
  assert.equal(out[2].stoppedBy, 'app', 'older node: who stopped it is read from its stop_requested event');
  assert.equal(out[3].ticketOutput, 2, 'live worker in the working phase: the ticket\'s current output');
  assert.equal(reviewOf(review({ status: 'failed', verdict: null }))!.verdict, 'failed');
  assert.equal(reviewOf(review({ status: 'cancelled' })), null);
});

test('ticket latest: checks, each reviewer\'s verdict and the merge status of the current output only', () => {
  const t = { id: 't1', state: { phase: 'awaiting_merge', attempt: 2, output: 1, paused: null } } as never;
  const latest = ticketLatest(t, { view: () => ({
    outputs: [],
    checks: [{ attempt: 1, output: 3, status: 'failed' }, { attempt: 2, output: 1, status: 'passed' }],
    reviews: [review({ attempt: 1, output: 3, status: 'changes' }), review({ id: 'a', attempt: 2, output: 1, status: 'approved' }),
      review({ id: 'b', attempt: 2, output: 1, reviewer: 'claude', role: 'designer', nodeId: 'ag_d', status: 'running', verdict: null } as Partial<ReviewRow>),
      review({ id: 'c', attempt: 2, output: 1, reviewer: 'openrouter', nodeId: null, status: 'cancelled' })],
    merges: [{ status: 'superseded' }, { status: 'awaiting_owner' }],
  }) });
  assert.deepEqual(latest, { attempt: 2, output: 1, checks: 'passed', mergeStatus: 'awaiting_owner', qa: null,
    reviews: [{ reviewer: 'gpt', role: null, nodeId: 'ag_r', verdict: 'approve', findings: 0, flaggedForOwner: false },
      { reviewer: 'claude', role: 'designer', nodeId: 'ag_d', verdict: 'pending', findings: 0, flaggedForOwner: false }] });
  const none = ticketLatest(t, { view: () => ({ outputs: [], checks: [], reviews: [], merges: [{ status: 'rejected' }] }) });
  assert.equal(none.checks, null); assert.equal(none.mergeStatus, null);
});

test('through the API: nodes carry stoppedBy, review and ticketOutput; tickets carry latest', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    const pid = t.project.id;
    const item = (await t.api(`/projects/${pid}/roadmap/items`, { method: 'POST', body: { level: 'phase', title: 'Build it', acceptance: ['works'] } })).body;
    assert.equal((await t.api(`/roadmap/items/${item.id}/ready-override`, { method: 'POST', body: { reason: 'test' } })).status, 200);
    const ticket = t.app.tickets.create(pid, item.id);
    t.app.agents.begin({ id: 'ag_w', projectId: pid, kind: 'worker', harness: 'claude_code', name: 'Worker', taskLabel: 'x', cwd: '/tmp', ticketId: ticket.id, ticketAttempt: 1 });
    t.app.agents.begin({ id: 'ag_r', projectId: pid, kind: 'reviewer', harness: 'codex', name: 'Reviewer', taskLabel: 'r', cwd: '/tmp', ticketId: ticket.id, ticketAttempt: 1, ticketOutput: 1 });
    t.app.agents.ingest('ag_w', pid, 'al', 'stop_requested', { by: 'app' });
    const now = new Date().toISOString();
    t.app.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, created_at) VALUES (?,?,?,?,?,?,?)')
      .run('o1', ticket.id, 1, 1, 'abc', 'ag_w', now);
    t.app.db.prepare(`INSERT INTO ticket_reviews (id, ticket_id, attempt, output, commit_sha, round, reviewer, model, node_id, status, verdict, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('rv1', ticket.id, 1, 1, 'abc', 'r1', 'gpt', 'gpt-x', 'ag_r', 'approved', JSON.stringify({ verdict: 'approve', findings: [], flag_for_owner: false }), now);
    const nodes = (await t.api(`/projects/${pid}/agents`)).body.nodes as AgentNode[];
    const w = nodes.find(n => n.id === 'ag_w')!; const r = nodes.find(n => n.id === 'ag_r')!;
    assert.equal(w.stoppedBy, 'app');
    assert.equal(w.ticketOutput, 1);
    assert.deepEqual(r.review, { id: 'rv1', reviewer: 'gpt', output: 1, role: null, verdict: 'approve', findings: 0, flaggedForOwner: false });
    const tickets = (await t.api(`/projects/${pid}/tickets`)).body.tickets;
    assert.ok(tickets[0].latest, 'tickets carry latest');
    assert.equal(tickets[0].latest.mergeStatus, null);
  } finally { await t.close(); }
});

test('chart v2 through the API: subagentCount, ticket context (item, waiting question, merge reasons), latest.qa, and the outputs timeline', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    const pid = t.project.id;
    const item = (await t.api(`/projects/${pid}/roadmap/items`, { method: 'POST', body: { level: 'phase', title: 'Shopping list', acceptance: ['merges by name and unit', 'keeps units apart'] } })).body;
    await t.api(`/roadmap/items/${item.id}/ready-override`, { method: 'POST', body: { reason: 'test' } });
    // The QA run below is recorded by the test (the live QA hook is off, so it does not add its own).
    assert.equal((await t.api(`/projects/${pid}/orchestrator/settings`, { method: 'PATCH', body: { specialists: { qa: { enabled: false } } } })).status, 200);
    const ticket = t.app.tickets.create(pid, item.id);
    // Attempt 1, output 1 (the procedure's own events; its effects are not under test here).
    const effects = t.app.tickets.effectListeners.splice(0);
    for (const e of [{ type: 'start' }, { type: 'output_ready' }]) t.app.tickets.apply(ticket.id, e as never, 'test');
    t.app.tickets.effectListeners.push(...effects);
    t.app.agents.begin({ id: 'ag_w2', projectId: pid, kind: 'worker', harness: 'claude_code', name: 'Worker', taskLabel: 'x', cwd: '/tmp', ticketId: ticket.id, ticketAttempt: 1 });
    t.app.agents.ingestClaude('ag_w2', pid, { type: 'system', subtype: 'task_started', task_id: 'sub1', tool_use_id: 'tu1', subagent_type: 'Explore', description: 'look', task_type: 'local_agent' });
    t.app.ctoMemory.ask(pid, { text: 'Which list order?', blocksTickets: [ticket.id] });
    const now = new Date().toISOString();
    t.app.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, created_at) VALUES (?,?,?,?,?,?,?)').run('o2', ticket.id, 1, 1, 'def456', 'ag_w2', now);
    t.app.db.prepare('INSERT INTO ticket_checks (id, ticket_id, attempt, output, commit_sha, status, results, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('c2', ticket.id, 1, 1, 'def456', 'failed', JSON.stringify([{ command: 'node --test', exitCode: 1, timedOut: false, tail: '1 failing' }]), now);
    t.app.db.prepare(`INSERT INTO ticket_reviews (id, ticket_id, attempt, output, commit_sha, round, reviewer, model, node_id, status, verdict, created_at, role)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('rv2', ticket.id, 1, 1, 'def456', 'r1', 'gpt', 'gpt-x', null, 'changes',
      JSON.stringify({ verdict: 'request_changes', flag_for_owner: true, flag_reason: 'high', findings: [{ file: 'src/a.ts', line: 3, severity: 'high', category: 'auth', summary: 's' }] }), now, 'security');
    t.app.db.prepare('INSERT INTO qa_runs (id, ticket_id, project_id, status, report, created_at) VALUES (?,?,?,?,?,?)').run('qa2', ticket.id, pid, 'red',
      JSON.stringify({ tests: [{ file: 'test/a.test.ts', name: 'n', criterion: 1 }], criteriaCovered: [1], notCovered: [{ index: 2, reason: 'needs a UI' }], alreadySatisfied: [] }), now);

    const nodes = (await t.api(`/projects/${pid}/agents`)).body.nodes as AgentNode[];
    assert.equal(nodes.find(n => n.id === 'ag_w2')!.subagentCount, 1);
    const listed = (await t.api(`/projects/${pid}/tickets`)).body.tickets.find((x: { id: string }) => x.id === ticket.id);
    assert.deepEqual(listed.waitingQuestion, { source: 'cto', text: 'Which list order?', questionId: listed.waitingQuestion.questionId, nodeId: null });
    assert.equal(listed.item.title, 'Shopping list');
    assert.deepEqual(listed.item.acceptance, ['merges by name and unit', 'keeps units apart']);
    assert.equal(listed.item.stage, 'build');
    assert.deepEqual(listed.latest.qa, { status: 'red', redCheck: 'failed_as_expected', covered: 1, total: 2 });
    assert.deepEqual(listed.latest.reviews, [{ reviewer: 'gpt', role: 'security', nodeId: null, verdict: 'request_changes', findings: 1, flaggedForOwner: true }]);
    assert.deepEqual(listed.mergeReasons, []);
    const detail = (await t.api(`/tickets/${ticket.id}`)).body;
    assert.equal(detail.outputs.length, 1);
    const o = detail.outputs[0];
    assert.equal(o.commit, 'def456');
    assert.deepEqual(o.checks, { status: 'failed', commands: [{ command: 'node --test', exitCode: 1, timedOut: false }], tail: '1 failing' });
    assert.equal(o.reviews[0].role, 'security');
    assert.equal(o.reviews[0].verdict, 'request_changes');
    assert.equal(o.reviews[0].findings[0].category, 'auth');
    assert.equal(o.reviews[0].flaggedForOwner, true);
    assert.equal(detail.qaRuns.length, 1);
    assert.equal(detail.ticket.item.title, 'Shopping list', 'the detail carries the same ticket context');
  } finally { await t.close(); }
});

test('reducer: a completed Codex turn records meta.lastResult like Claude\'s result (so Done reads the same for both harnesses)', () => {
  const db = openDb(':memory:');
  const p = new Store(db).createProject({ name: 'P' });
  const s = new AgentStore(db);
  s.begin({ id: 'ag_c', projectId: p.id, kind: 'reviewer', harness: 'codex', name: 'Reviewer', taskLabel: 'r', cwd: '/tmp', sessionId: 'thr1' });
  s.ingest('ag_c', p.id, 'codex', 'thread/started', { thread: { id: 'thr1', model: 'gpt-x' } });
  s.ingest('ag_c', p.id, 'codex', 'turn/completed', { threadId: 'thr1', turn: { status: 'completed' } });
  assert.deepEqual((s.node('ag_c')!.meta.lastResult as Record<string, unknown>).subtype, 'success');
  s.begin({ id: 'ag_f', projectId: p.id, kind: 'reviewer', harness: 'codex', name: 'Reviewer', taskLabel: 'r', cwd: '/tmp', sessionId: 'thr2' });
  s.ingest('ag_f', p.id, 'codex', 'thread/started', { thread: { id: 'thr2' } });
  s.ingest('ag_f', p.id, 'codex', 'turn/completed', { threadId: 'thr2', turn: { status: 'failed', error: { message: 'x' } } });
  assert.equal((s.node('ag_f')!.meta.lastResult as Record<string, unknown>).subtype, 'failed');
});
