// Build › Tickets: the ticket list's groups and rows (web/src/buildModel.ts), the reply-box rule, and the unified-diff
// parser behind Changes (web/src/unifiedDiff.ts). Pure functions over explicit fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STALE_AFTER_MS, activeAgent, isStale, lastEventAt, needWord, replyBoxShown, ticketBucket, ticketGroups, ticketNeeds } from '../web/src/buildModel.ts';
import { parsePatch, shownNewLines } from '../web/src/unifiedDiff.ts';
import type { AgentNode, InboxItem, Ticket } from '../web/src/types.ts';

const T0 = '2026-01-01T00:00:00.000Z';
const ticket = (id: string, o: Partial<Ticket['state']> = {}, extra: Partial<Ticket> = {}): Ticket => ({
  id, projectId: 'p', roadmapItemId: `i_${id}`, title: `Ticket ${id}`, instructions: '', escalation: null, createdAt: T0, updatedAt: T0,
  state: { phase: 'working', attempt: 1, output: 1, paused: null, reachedReview: false, ...o }, ...extra,
});
const node = (o: Partial<AgentNode>): AgentNode => ({
  id: 'n1', projectId: 'p', rootId: 'n1', parentId: null, externalKey: 'root', kind: 'worker', harness: 'claude_code', location: 'local', role: null,
  name: 'Worker', sessionId: null, spawnDepth: 0, modelRequested: null, modelObserved: null, effortRequested: null, effortObserved: null, taskLabel: '',
  modelSummary: null, lastToolName: null, state: 'running', waitingFor: null, startedAt: T0, endedAt: null, durationMs: null,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, toolUses: 0, ticketId: 't1', ticketAttempt: 1, ticketOutput: null,
  worktreePath: null, branch: null, cwd: null, error: null, cliVersion: null, stateEventSeq: null, meta: {}, createdAt: T0, updatedAt: T0, ...o,
});
const base = { stage: 'build' as const, where: ['x'], createdAt: T0 };
const merge = (ticketId: string): InboxItem => ({ ...base, id: `merge:${ticketId}`, kind: 'merge', title: 'Merge', mergeId: 'm', ticketId, reasons: [] });
const question = (blocks: string[]): InboxItem => ({ ...base, id: 'cto_question:q', kind: 'cto_question', title: 'Which?', questionId: 'q', options: [], blocksTickets: blocks });
const waiting = (ticketId: string | null): InboxItem => ({ ...base, id: 'worker_input:w', kind: 'worker_input', title: 'w', nodeId: 'w', ticketId, waitingFor: 'permission' });

test('ticket groups: Needs you is exactly the Inbox items about the ticket; then Running, Queued, Done by explicit phase and pause', () => {
  assert.deepEqual(ticketNeeds('t1', [merge('t1'), merge('t2'), question(['t1', 't3']), waiting(null)]).map(i => i.id), ['merge:t1', 'cto_question:q']);
  assert.equal(ticketBucket(ticket('t'), [merge('t')]), 'needs');
  assert.equal(ticketBucket(ticket('t', { phase: 'merged' }), [merge('t')]), 'done', 'finished tickets are done whatever waits');
  assert.equal(ticketBucket(ticket('t', { phase: 'cancelled' }), []), 'done');
  for (const phase of ['working', 'checking', 'reviewing', 'cto_revision', 'awaiting_merge'] as const) assert.equal(ticketBucket(ticket('t', { phase }), []), 'running', phase);
  assert.equal(ticketBucket(ticket('t', { phase: 'open', attempt: 0, output: 0 }), []), 'queued', 'not started yet');
  assert.equal(ticketBucket(ticket('t', { paused: { reason: 'usage_limit', resumePhase: 'working' } }), []), 'queued', 'paused');
  assert.equal(needWord([waiting('t'), merge('t')]), 'merge', 'a fixed priority, not the order of arrival');
  assert.equal(needWord([waiting('t')]), 'reply');
  assert.equal(needWord([]), null);

  const groups = ticketGroups(
    [ticket('a', { phase: 'merged' }, { updatedAt: '2026-01-02T00:00:00.000Z' }), ticket('b'), ticket('c', { phase: 'open', attempt: 0, output: 0 }), ticket('d'), ticket('e', { phase: 'merged' })],
    [node({ id: 'w1', ticketId: 'b' })], [merge('d')],
  );
  assert.deepEqual(groups.map(g => [g.bucket, g.rows.map(r => r.ticket.id)]), [['needs', ['d']], ['running', ['b']], ['queued', ['c']], ['done', ['a', 'e']]]);
  assert.equal(groups[1].rows[0].agent?.id, 'w1', 'the row names the live agent');
  assert.equal(groups[0].rows[0].word, 'merge');
});

test('a row: the active agent (waiting first, else the newest live), the last event, and a fixed stale threshold', () => {
  const nodes = [
    node({ id: 'old', createdAt: '2026-01-01T00:01:00.000Z' }),
    node({ id: 'new', kind: 'reviewer', createdAt: '2026-01-01T00:02:00.000Z', updatedAt: '2026-01-01T00:30:00.000Z' }),
    node({ id: 'done', state: 'completed', createdAt: '2026-01-01T00:03:00.000Z' }),
    node({ id: 'cto', kind: 'cto', ticketId: 't1', createdAt: '2026-01-01T00:04:00.000Z' }),
  ];
  assert.equal(activeAgent('t1', nodes)?.id, 'new');
  assert.equal(activeAgent('t1', [...nodes, node({ id: 'ask', state: 'waiting_input' })])?.id, 'ask');
  assert.equal(activeAgent('t1', [node({ state: 'failed' })]), null);
  assert.equal(lastEventAt(ticket('t1'), nodes), '2026-01-01T00:30:00.000Z');
  const last = '2026-01-01T00:30:00.000Z';
  const at = Date.parse(last);
  assert.equal(isStale('running', last, at + STALE_AFTER_MS - 1), false);
  assert.equal(isStale('running', last, at + STALE_AFTER_MS), true);
  assert.equal(isStale('queued', last, at + 10 * STALE_AFTER_MS), false, 'only running tickets can be stale');
});

test('the reply box shows for a top-level agent that runs, waits for input, or is the CTO — never for sub-agents', () => {
  assert.equal(replyBoxShown(node({ id: 'w', state: 'running' }), ['w']), true);
  assert.equal(replyBoxShown(node({ id: 'w', state: 'waiting_input' }), []), true, 'its row reads "Needs input": the box is there');
  assert.equal(replyBoxShown(node({ id: 'w', state: 'completed' }), []), false);
  assert.equal(replyBoxShown(node({ id: 'c', kind: 'cto', state: 'idle' }), []), true);
  assert.equal(replyBoxShown(node({ id: 's', parentId: 'w', state: 'waiting_input' }), ['s']), false);
});

test('parsePatch numbers git\'s unified diff lines; a cut patch drops its partial last line', () => {
  const patch = [
    'diff --git a/app.ts b/app.ts', 'index 1..2 100644', '--- a/app.ts', '+++ b/app.ts',
    '@@ -1,3 +1,4 @@ export function a() {', ' keep', '-old', '+new', '+added', ' tail', '\\ No newline at end of file',
    '@@ -10,2 +11,2 @@', ' ten', '-x', '+y', '',
  ].join('\n');
  const p = parsePatch(patch);
  assert.equal(p.binary, false);
  assert.equal(p.hunks.length, 2);
  assert.deepEqual(p.hunks[0].lines.map(l => [l.kind, l.oldNo, l.newNo, l.text]), [
    ['ctx', 1, 1, 'keep'], ['del', 2, null, 'old'], ['add', null, 2, 'new'], ['add', null, 3, 'added'], ['ctx', 3, 4, 'tail'], ['note', null, null, 'No newline at end of file'],
  ]);
  assert.deepEqual(p.hunks[1].lines.map(l => [l.kind, l.oldNo, l.newNo]), [['ctx', 10, 11], ['del', 11, null], ['add', null, 12]]);
  assert.deepEqual([...shownNewLines(p)].sort((a, b) => a - b), [1, 2, 3, 4, 11, 12]);
  const cut = parsePatch('@@ -1 +1,2 @@\n+one\n+tw', true);
  assert.deepEqual(cut.hunks[0].lines.map(l => l.text), ['one'], 'the partial line is not shown as if whole');
  assert.equal(parsePatch('diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n').binary, true);
});
