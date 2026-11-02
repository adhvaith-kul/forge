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
  assert.equal(shownState(node({ state: 'stopped', stoppedBy: 'cto' })).label, 'Stopped by the CTO');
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
  assert.equal(agentName(r2), 'Reviewer · Designer'); assert.equal(agentName(r1), 'Reviewer', 'general reviewers are named by role, never by provider');
  // S4 specialists: explicit roles name them in the table and the chart.
  assert.equal(agentName({ ...r1, role: 'security' }), 'Reviewer · Security');
  assert.equal(agentName({ ...w, role: 'qa' }), 'QA');
  assert.equal(agentName({ ...w, role: 'writer' }), 'Writer');
  assert.equal(agentName({ ...w, role: 'worker' }), 'Worker');
  assert.equal(agentName({ ...r1, review: { id: 'x', reviewer: 'openrouter', output: 1, role: null, verdict: 'approve', findings: 0, flaggedForOwner: false } }), 'Reviewer', 'the provider is the owner setting (shown as the model), not part of the name');
  assert.equal(agentTask({ ...r1, review: { id: 'x', reviewer: 'gpt', output: 1, role: null, verdict: 'request_changes', findings: 2, flaggedForOwner: false } }), 'reviewed output 1 · changes requested (2)');
  assert.equal(agentTask({ ...w, ticketOutput: 2, lastToolName: 'Edit' }), 'output 2 · using Edit');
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

// ------------------------------------------------------------------------------------------------ chart v2 (role lanes)
import {
  CTO_KEY, chartLanes, laneLabels, laneMove, laneOf, parseSelection, pipelineOf, qaLine, reviewLine, ticketActionOf, ticketBadges, ticketKey, ticketTone, agentTone,
} from '../web/src/teamModel.ts';

test('Done for Codex reviewers: a completed turn (meta.lastResult from turn/completed) or a recorded verdict, when the app stopped it', () => {
  assert.equal(shownState(node({ kind: 'reviewer', harness: 'codex', state: 'stopped', stoppedBy: 'app', meta: { lastResult: { subtype: 'success', source: 'codex' } } })).label, 'Done');
  assert.equal(shownState(node({ kind: 'reviewer', harness: 'codex', state: 'stopped', stoppedBy: 'app',
    review: { id: 'r', reviewer: 'gpt', output: 1, role: null, verdict: 'approve', findings: 0, flaggedForOwner: false } })).label, 'Done', 'older nodes: the recorded verdict');
  assert.equal(shownState(node({ kind: 'reviewer', harness: 'codex', state: 'stopped', stoppedBy: 'app' })).key, 'stopped', 'no result and no verdict: Stopped');
  assert.equal(shownState(node({ kind: 'reviewer', harness: 'codex', state: 'stopped', stoppedBy: 'owner',
    review: { id: 'r', reviewer: 'gpt', output: 1, role: null, verdict: 'approve', findings: 0, flaggedForOwner: false } })).label, 'Stopped by you');
});

test('lanes: one row per role in a fixed order, only the lanes some visible column uses; empty slots keep columns aligned', () => {
  const a = ticket({ phase: 'reviewing' }); const b = ticket({ phase: 'working' }); const done = ticket({ phase: 'merged' });
  const nodes = [
    node({ ticketId: a.id, ticketAttempt: 1, role: 'qa', state: 'stopped', stoppedBy: 'app', meta: { lastResult: { subtype: 'success' } } }),
    node({ ticketId: a.id, ticketAttempt: 1 }),
    node({ ticketId: a.id, ticketAttempt: 1, kind: 'reviewer', harness: 'codex', ticketOutput: 1 }),
    node({ ticketId: a.id, ticketAttempt: 1, kind: 'reviewer', role: 'designer', ticketOutput: 1 }),
    node({ ticketId: b.id, ticketAttempt: 1 }),
    node({ ticketId: done.id, ticketAttempt: 1, kind: 'reviewer', role: 'security', ticketOutput: 1, state: 'completed' }),
  ];
  const team = buildTeam(nodes, [a, b, done]);
  const active = chartLanes(team, false);
  assert.deepEqual(active.lanes, ['qa', 'worker', 'review:gpt', 'review:designer'], 'security lane only appears with its (done) ticket shown');
  assert.deepEqual(active.columns.map(c => c.id), [ticketKey(a.id), ticketKey(b.id)]);
  assert.equal(active.doneCount, 1);
  const bCol = active.columns[1];
  assert.equal(bCol.cells.qa, undefined, 'an empty slot where the ticket has no QA');
  assert.ok(bCol.cells.worker);
  const all = chartLanes(team, true);
  assert.deepEqual(all.columns.map(c => c.id).at(-1), ticketKey(done.id), 'done tickets last, with All');
  assert.ok(all.columns.at(-1)!.muted);
  assert.ok(all.lanes.includes('review:security'));
});

test('lanes: the latest agent of a role wins (newest output); sub-agents are never boxes; laneOf by explicit role, kind or harness', () => {
  const t = ticket({ phase: 'reviewing' });
  const r1 = node({ ticketId: t.id, ticketAttempt: 1, kind: 'reviewer', harness: 'codex', ticketOutput: 1, state: 'completed' });
  const r2 = node({ ticketId: t.id, ticketAttempt: 1, kind: 'reviewer', harness: 'codex', ticketOutput: 2 });
  const w = node({ ticketId: t.id, ticketAttempt: 1 });
  const sub = node({ ticketId: t.id, parentId: w.id, rootId: w.id, kind: 'subagent', name: 'Explore' });
  const l = chartLanes(buildTeam([r1, r2, w, sub], [t]), false);
  assert.equal(l.columns[0].cells['review:gpt']!.id, r2.id);
  assert.equal(laneOf(sub), null);
  assert.equal(laneOf(node({ kind: 'reviewer', harness: 'claude_code' })), 'review:claude');
  assert.equal(laneOf(node({ kind: 'reviewer', harness: 'codex', review: { id: 'x', reviewer: 'openrouter', output: 1, role: null, verdict: 'approve', findings: 0, flaggedForOwner: false } })), 'review:openrouter');
  assert.equal(laneOf(node({ kind: 'worker', role: 'writer' })), 'writer');
});

test('keyboard on the lane grid: ↓ from the CTO to the first ticket, ↓ skips empty slots, ← → stay in the row, ↑ from a ticket to the CTO', () => {
  const a = ticket({ phase: 'reviewing' }); const b = ticket({ phase: 'working' });
  const aw = node({ ticketId: a.id, ticketAttempt: 1 });
  const ar = node({ ticketId: a.id, ticketAttempt: 1, kind: 'reviewer', harness: 'codex', ticketOutput: 1 });
  const bq = node({ ticketId: b.id, ticketAttempt: 1, role: 'qa' });
  const br = node({ ticketId: b.id, ticketAttempt: 1, kind: 'reviewer', harness: 'codex', ticketOutput: 1 });
  const l = chartLanes(buildTeam([aw, ar, bq, br], [a, b]), false);
  assert.deepEqual(l.lanes, ['qa', 'worker', 'review:gpt']);
  assert.equal(laneMove(l, CTO_KEY, 'down'), ticketKey(a.id));
  assert.equal(laneMove(l, ticketKey(a.id), 'up'), CTO_KEY);
  assert.equal(laneMove(l, ticketKey(a.id), 'down'), aw.id, 'skips A\'s empty QA slot');
  assert.equal(laneMove(l, aw.id, 'down'), ar.id);
  assert.equal(laneMove(l, ar.id, 'right'), br.id);
  assert.equal(laneMove(l, aw.id, 'right'), null, 'B has no worker in that row');
  assert.equal(laneMove(l, br.id, 'up'), bq.id, 'skips B\'s empty worker slot');
  assert.equal(laneMove(l, ticketKey(a.id), 'right'), ticketKey(b.id));
});

test('selection keys: CTO, ticket:<id>, or an agent id', () => {
  assert.deepEqual(parseSelection('cto'), { kind: 'cto' });
  assert.deepEqual(parseSelection('ticket:t_1'), { kind: 'ticket', id: 't_1' });
  assert.deepEqual(parseSelection('ag_1'), { kind: 'agent', id: 'ag_1' });
  assert.equal(parseSelection(null), null);
});

test('box contents: pipeline, badges, action, QA and review lines, and tones — fixed tables over explicit fields', () => {
  assert.deepEqual(pipelineOf('reviewing'), ['done', 'done', 'current', 'todo']);
  assert.deepEqual(pipelineOf('awaiting_merge'), ['done', 'done', 'done', 'attention']);
  assert.deepEqual(pipelineOf('merged'), ['done', 'done', 'done', 'done']);
  const t = ticket({ phase: 'awaiting_merge', attempt: 2, latest: { attempt: 2, output: 1, checks: 'passed', mergeStatus: 'awaiting_owner',
    reviews: [{ reviewer: 'gpt', role: null, nodeId: null, verdict: 'approve' }, { reviewer: 'gpt', role: 'security', nodeId: null, verdict: 'request_changes', findings: 1, flaggedForOwner: true }] } });
  assert.deepEqual(ticketBadges(t).map(b => b.text), ['↻2', 'out 1/3', '✓chk', '✓rev', '⚑Sec']);
  assert.deepEqual(ticketActionOf(t), { kind: 'merge', label: 'Review merge' });
  assert.equal(ticketActionOf(ticket({ phase: 'working', waitingQuestion: { source: 'cto', text: 'q', questionId: 'q1', nodeId: null } }))!.kind, 'answer');
  assert.equal(ticketActionOf(ticket({ phase: 'working' })), null);
  assert.equal(qaLine(ticket({ latest: { attempt: 1, output: 1, checks: null, reviews: [], mergeStatus: null, qa: { status: 'red', redCheck: 'failed_as_expected', covered: 4, total: 4 } } })), 'red ✓ · 4/4 criteria');
  assert.equal(qaLine(undefined), 'tests first');
  assert.equal(reviewLine(node({ kind: 'reviewer', review: { id: 'r', reviewer: 'gpt', output: 2, role: null, verdict: 'request_changes', findings: 2, flaggedForOwner: false } })).text, '✗ changes · 2 findings');
  assert.equal(reviewLine(node({ kind: 'reviewer', ticketOutput: 1 })).text, 'reviewing output 1');
  assert.equal(agentTone(node({ state: 'waiting_input' })), 'attention');
  assert.equal(agentTone(node({ state: 'failed' })), 'danger');
  assert.equal(agentTone(node({ state: 'running' })), 'live');
  assert.equal(agentTone(node({ state: 'completed' })), 'quiet');
  const team = buildTeam([], [t]);
  assert.equal(ticketTone(team.groups[0]), 'attention');
});

test('CTO state: Asleep between wakes (app closed the idle process, Work mode on, not blocked); Stopped only by the owner', async () => {
  const { ctoState } = await import('../web/src/teamModel.ts');
  const cto = (o: Record<string, unknown> = {}) => ({ session: { busy: false, running: false, sessionId: 's1', rotatePending: null }, blocked: null, wakingEvents: 0, pendingEvents: 2, ...o }) as never;
  assert.deepEqual(ctoState(cto(), true), { label: 'Asleep', tone: 'asleep', detail: 'wakes on events · 2 queued' });
  assert.equal(ctoState(cto(), true, node({ kind: 'cto', state: 'stopped', stoppedBy: 'owner' })).label, 'Stopped by you');
  assert.equal(ctoState(cto(), false).label, 'Off');
  assert.equal(ctoState(cto({ session: { busy: false, running: true, sessionId: 's1' } }), true).label, 'Idle');
  assert.equal(ctoState(cto({ session: { busy: false, running: false, sessionId: null } }), true).label, 'Not started');
  assert.equal(ctoState(cto({ wakingEvents: 3 }), true).label, '3 queued');
});

test('a lane exists only when a column in the CURRENT filter has an agent for it — Active and All', () => {
  const live = ticket({ phase: 'working' });
  const done = ticket({ phase: 'merged' });
  const worker = node({ ticketId: live.id, ticketAttempt: 1 });
  const writer = node({ ticketId: done.id, ticketAttempt: 1, role: 'writer', state: 'completed' });
  const security = node({ ticketId: done.id, ticketAttempt: 1, kind: 'reviewer', role: 'security', ticketOutput: 1, state: 'completed' });
  const team = buildTeam([worker, writer, security], [live, done]);
  const active = chartLanes(team, false);
  assert.deepEqual(active.lanes, ['worker'], 'Active: the writer and security lanes belong only to a done ticket, so they are absent');
  assert.ok(active.columns.every(c => active.lanes.some(l => c.cells[l]) || !Object.keys(c.cells).length));
  const all = chartLanes(team, true);
  assert.deepEqual(all.lanes, ['worker', 'review:security', 'writer'], 'All: the done ticket is shown, so its lanes appear');
  // Every lane shown has at least one filled cell in the shown columns.
  for (const l of [active, all]) for (const lane of l.lanes) assert.ok(l.columns.some(c => c.cells[lane]), `${lane} has an agent in a shown column`);
});

test('no provider names in reviewer labels: one general review lane reads "Review"; several are told apart by their model', () => {
  const a = ticket({ phase: 'reviewing' });
  const g = node({ ticketId: a.id, ticketAttempt: 1, kind: 'reviewer', harness: 'codex', ticketOutput: 1, modelRequested: 'gpt-6.1-sol' });
  const w = node({ ticketId: a.id, ticketAttempt: 1 });
  const one = chartLanes(buildTeam([w, g], [a]), false);
  assert.deepEqual(laneLabels(one), ['Worker', 'Review']);
  const c = node({ ticketId: a.id, ticketAttempt: 1, kind: 'reviewer', harness: 'claude_code', ticketOutput: 1, modelRequested: 'claude-opus-5-5' });
  const two = chartLanes(buildTeam([w, g, c], [a]), false);
  assert.deepEqual(laneLabels(two), ['Worker', 'Review · gpt-6.1-sol', 'Review · claude-opus-5-5']);
  for (const l of [...laneLabels(one), ...laneLabels(two)]) assert.doesNotMatch(l, /\b(GPT|OpenRouter)\b/);
});
