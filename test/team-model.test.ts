// Build › Team's model (web/src/teamModel.ts): sections, nesting, collapse rules, Done vs Stopped, the chart's layers and
// keyboard moves — all from explicit fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agentName, agentTask, buildTeam, chartLayout, chartMove, defaultCollapsed, isCollapsed, shownState, teamSections, ticketSection,
} from '../web/src/teamModel.ts';
import type { AgentNode, Ticket } from '../web/src/types.ts';

let seq = 0;
const node = (o: Partial<AgentNode>): AgentNode => ({
  id: `n${++seq}`, projectId: 'p', rootId: '', parentId: null, externalKey: 'root', kind: 'worker', harness: 'claude_code', location: 'local', role: null,
  name: 'W', sessionId: null, spawnDepth: 0, modelRequested: 'm', modelObserved: null, effortRequested: null, effortObserved: null, taskLabel: 'task',
  modelSummary: null, lastToolName: null, state: 'running', waitingFor: null, startedAt: '2026-10-31T00:00:00Z', endedAt: null, durationMs: null,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, toolUses: 0, ticketId: null, worktreePath: null, branch: null,
  cwd: null, error: null, cliVersion: null, stateEventSeq: null, meta: {}, createdAt: `2026-10-31T00:00:${String(seq).padStart(2, '0')}Z`,
  updatedAt: '', ticketAttempt: null, ticketOutput: null, stoppedBy: null, ...o,
} as AgentNode);
const ticket = (o: Partial<Ticket> & { phase?: Ticket['state']['phase']; attempt?: number }): Ticket => ({
  id: `t${++seq}`, projectId: 'p', roadmapItemId: 'r', title: 'T', instructions: '', escalation: null, createdAt: `2026-10-31T00:00:${String(seq).padStart(2, '0')}Z`, updatedAt: '',
  state: { phase: o.phase ?? 'working', attempt: o.attempt ?? 1, output: 1, paused: null, reachedReview: false }, ...o,
} as Ticket);

test('Done vs Stopped: the app stopping an idle process after a successful turn is Done; the owner or CTO stopping it is Stopped', () => {
  assert.deepEqual(shownState(node({ state: 'stopped', stoppedBy: 'app', meta: { lastResult: { subtype: 'success' } } })), { key: 'done', label: 'Done', finished: true });
  assert.equal(shownState(node({ state: 'stopped', stoppedBy: 'owner', meta: { lastResult: { subtype: 'success' } } })).label, 'Stopped by you');
  assert.equal(shownState(node({ state: 'stopped', stoppedBy: 'cto' })).label, 'Stopped by CTO');
  assert.equal(shownState(node({ state: 'stopped', stoppedBy: 'app', meta: { lastResult: { subtype: 'error_max_turns' } } })).key, 'stopped');
  assert.equal(shownState(node({ state: 'stopped', stoppedBy: null })).key, 'stopped', 'no explicit stop record: never read as Done');
  assert.equal(shownState(node({ state: 'completed' })).label, 'Done');
});

test('sections: waiting for you, in progress, done — by explicit ticket and agent fields', () => {
  assert.equal(ticketSection(ticket({ phase: 'merged' }), []), 'done');
  assert.equal(ticketSection(ticket({ phase: 'cancelled' }), []), 'done');
  assert.equal(ticketSection(ticket({ phase: 'awaiting_merge', latest: { attempt: 1, output: 1, checks: 'passed', reviews: [], mergeStatus: 'awaiting_owner' } }), []), 'waiting');
  assert.equal(ticketSection(ticket({ phase: 'awaiting_merge', latest: { attempt: 1, output: 1, checks: 'passed', reviews: [], mergeStatus: 'ready_to_merge' } }), []), 'progress',
    'a merge the CTO may do itself does not wait for the owner');
  assert.equal(ticketSection(ticket({ phase: 'escalated' }), []), 'waiting');
  assert.equal(ticketSection(ticket({ phase: 'working' }), [node({ state: 'waiting_input' })]), 'waiting');
  assert.equal(ticketSection(ticket({ phase: 'working' }), [node({ state: 'running' })]), 'progress');
});

test('nesting: workers first, reviewers newest output first, sub-agents under their parent, earlier attempts apart', () => {
  const t = ticket({ attempt: 2, escalation: { reason: 'r', at: '', attempts: [{ number: 1, outcome: 'failed', failureReason: 'tests failed', findings: [], branch: null }] } });
  const old = node({ ticketId: t.id, ticketAttempt: 1, state: 'failed', error: 'x' });
  const w = node({ ticketId: t.id, ticketAttempt: 2 });
  const sub = node({ ticketId: t.id, parentId: w.id, rootId: w.id, kind: 'subagent', name: 'Explore' });
  const r1 = node({ ticketId: t.id, ticketAttempt: 2, kind: 'reviewer', harness: 'codex', ticketOutput: 1, state: 'stopped' });
  const r2 = node({ ticketId: t.id, ticketAttempt: 2, kind: 'reviewer', role: 'designer', ticketOutput: 2, state: 'running' });
  const cto1 = node({ kind: 'cto', state: 'stopped' }); const cto2 = node({ kind: 'cto', state: 'idle' });
  const loose = node({ kind: 'worker' });
  const team = buildTeam([old, w, sub, r1, r2, cto1, cto2, loose], [t]);
  assert.equal(team.cto!.id, cto2.id); assert.equal(team.ctoProcesses.length, 2);
  const g = team.groups[0];
  assert.deepEqual(g.current.map(l => l.node.id), [w.id, r2.id, r1.id]);
  assert.deepEqual(g.current[0].children.map(l => l.node.id), [sub.id]);
  assert.equal(g.earlier.length, 1); assert.equal(g.earlier[0].failure, 'tests failed');
  assert.deepEqual(team.others.map(l => l.node.id), [loose.id]);
  assert.equal(agentName(r2), 'Reviewer · Designer'); assert.equal(agentName(r1), 'Reviewer · GPT');
  // S4 specialists: explicit roles name them in the table and the chart.
  assert.equal(agentName({ ...r1, role: 'security' }), 'Reviewer · Security');
  assert.equal(agentName({ ...w, role: 'qa' }), 'QA');
  assert.equal(agentName({ ...w, role: 'writer' }), 'Writer');
  assert.equal(agentName({ ...w, role: 'worker' }), 'Worker');
  assert.equal(agentName({ ...r1, review: { id: 'x', reviewer: 'openrouter', output: 1, role: null, verdict: 'approve', findings: 0, flaggedForOwner: false } }), 'Reviewer · OpenRouter');
  assert.equal(agentTask({ ...r1, review: { id: 'x', reviewer: 'gpt', output: 1, role: null, verdict: 'request_changes', findings: 2, flaggedForOwner: false } }), 'reviewed output 1 · changes requested (2)');
  assert.equal(agentTask({ ...w, ticketOutput: 2, lastToolName: 'Edit' }), 'output 2 · ▸ Edit');
  assert.deepEqual(teamSections(team).map(s => s.key), ['progress']);
});

test('collapse rules: done tickets and earlier attempts start folded, finished agents fold their sub-agents, live and waiting rows never fold', () => {
  assert.equal(defaultCollapsed('ticket', { section: 'done' }), true);
  assert.equal(defaultCollapsed('ticket', { section: 'progress' }), false);
  assert.equal(defaultCollapsed('earlier', {}), true);
  assert.equal(defaultCollapsed('agent', { finished: true }), true);
  assert.equal(defaultCollapsed('agent', { finished: false }), false);
  assert.equal(isCollapsed('k', 'ticket', { section: 'progress', live: true }, { k: true }), false, 'a live ticket stays open even if folded before');
  assert.equal(isCollapsed('k', 'ticket', { section: 'waiting' }, { k: true }), false, 'waiting for you stays open');
  assert.equal(isCollapsed('k', 'ticket', { section: 'progress', live: false }, { k: true }), true, 'manual folding is remembered');
  assert.equal(isCollapsed('k', 'ticket', { section: 'done' }, { k: false }), false, 'a done ticket opened by hand stays open');
});

test('chart: CTO › tickets (waiting first) › agents; done tickets fold into one box; earlier attempts are one box; keyboard moves by layer', () => {
  const tw = ticket({ phase: 'escalated' }); const tp = ticket({ phase: 'working', attempt: 2 }); const td = ticket({ phase: 'merged' });
  const wp = node({ ticketId: tp.id, ticketAttempt: 2 }); const rp = node({ ticketId: tp.id, ticketAttempt: 2, kind: 'reviewer', harness: 'codex', state: 'completed' });
  const ep = node({ ticketId: tp.id, ticketAttempt: 1, state: 'failed' });
  const ww = node({ ticketId: tw.id, ticketAttempt: 1, state: 'waiting_input' });
  const wd = node({ ticketId: td.id, ticketAttempt: 1, state: 'completed' });
  const team = buildTeam([wp, rp, ep, ww, wd], [tp, tw, td]);
  const folded = chartLayout(team, false);
  assert.deepEqual(folded.columns.map(c => c.group!.ticket.id), [tw.id, tp.id], 'waiting for you first; done folded away');
  assert.equal(folded.done.length, 1);
  assert.deepEqual(folded.columns[1].boxes.map(b => b.kind), ['agent', 'agent', 'earlier']);
  const open = chartLayout(team, true);
  assert.deepEqual(open.columns.map(c => c.group!.ticket.id), [tw.id, tp.id, td.id]);
  const ids = { cto: 'cto', done: 'done' };
  assert.equal(chartMove(folded, ids, 'cto', 'down'), `t:${tw.id}`);
  assert.equal(chartMove(folded, ids, `t:${tw.id}`, 'right'), `t:${tp.id}`);
  assert.equal(chartMove(folded, ids, `t:${tp.id}`, 'right'), 'done', 'the folded Done box is the last sibling');
  assert.equal(chartMove(folded, ids, `t:${tp.id}`, 'down'), wp.id);
  assert.equal(chartMove(folded, ids, wp.id, 'down'), rp.id);
  assert.equal(chartMove(folded, ids, rp.id, 'left'), ww.id, 'same depth in the neighbouring column (clamped)');
  assert.equal(chartMove(folded, ids, wp.id, 'up'), `t:${tp.id}`);
  assert.equal(chartMove(folded, ids, `t:${tp.id}`, 'up'), 'cto');
});
