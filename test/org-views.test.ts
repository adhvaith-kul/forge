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
const outRow = (o: Partial<OutputRow>): OutputRow => ({ id: 'o1', ticketId: 't1', attempt: 1, output: 1, commitSha: 'c', workerNodeId: 'ag_w', report: null, createdAt: 'a', ...o });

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
  assert.deepEqual(latest, { attempt: 2, output: 1, checks: 'passed', mergeStatus: 'awaiting_owner',
    reviews: [{ reviewer: 'gpt', role: null, nodeId: 'ag_r', verdict: 'approve' }, { reviewer: 'claude', role: 'designer', nodeId: 'ag_d', verdict: 'pending' }] });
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
