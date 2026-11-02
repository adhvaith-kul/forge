// Orchestrator O1, pure parts: glob matching, merge policy, the attempt procedure, usage gating, the reducer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globToRegExp, matchesAny } from '../server/orchestrator/glob.ts';
import { DEFAULT_PROTECTED_GLOBS, evaluateMerge, type MergeInput } from '../server/orchestrator/mergePolicy.ts';
import { countedOutputs, initialTicketState, transition, TicketTransitionError, type TicketEvent, type TicketState, type Effect } from '../server/orchestrator/attempts.ts';
import { gate } from '../server/orchestrator/gating.ts';
import { apply, emptyState, replay } from '../server/orchestrator/reducer.ts';
import type { StoredEvent } from '../server/orchestrator/types.ts';

test('glob: *, **, ?, directory and bare-name patterns', () => {
  assert.ok(globToRegExp('src/*.ts').test('src/a.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/x/a.ts'));
  assert.ok(globToRegExp('src/**/*.ts').test('src/a.ts'));
  assert.ok(globToRegExp('src/**/*.ts').test('src/x/y/a.ts'));
  assert.ok(globToRegExp('infra/').test('infra/main.tf'));
  assert.ok(!globToRegExp('infra/').test('src/infra.ts'));
  assert.ok(globToRegExp('*.lock').test('deep/dir/Cargo.lock'));
  assert.ok(globToRegExp('migrations').test('server/migrations/001.sql'));
  assert.ok(globToRegExp('file?.txt').test('file1.txt'));
  assert.ok(!globToRegExp('file?.txt').test('file/.txt'));
  assert.ok(globToRegExp('a.b').test('a.b') && !globToRegExp('a.b').test('axb'), 'dots are literal');
  assert.equal(matchesAny('./package.json', DEFAULT_PROTECTED_GLOBS), 'package.json');
  assert.equal(matchesAny('web/src/App.tsx', DEFAULT_PROTECTED_GLOBS), undefined);
  assert.ok(matchesAny('server/auth/session.ts', DEFAULT_PROTECTED_GLOBS));
  assert.ok(matchesAny('config/.env.local', DEFAULT_PROTECTED_GLOBS));
});

const eligible: MergeInput = {
  policy: 'cto_merges_eligible', selectedReviewers: ['gpt', 'openrouter'],
  reviews: [{ reviewer: 'gpt', verdict: 'approve' }, { reviewer: 'openrouter', verdict: 'approve' }],
  ci: 'passed', cleanApply: true, changedPaths: ['web/src/App.tsx'], protectedGlobs: DEFAULT_PROTECTED_GLOBS, itemNeedsOwner: false,
};

test('merge policy: eligible only when every explicit check passes; each failure is named', () => {
  assert.deepEqual(evaluateMerge(eligible), { eligible: true });
  const reasons = (i: Partial<MergeInput>) => { const d = evaluateMerge({ ...eligible, ...i }); return d.eligible ? [] : d.reasons; };
  assert.match(reasons({ policy: 'owner_approves_all' })[0], /owner approves every merge/);
  assert.match(reasons({ reviews: [{ reviewer: 'gpt', verdict: 'approve' }] })[0], /OpenRouter reviewer has not reviewed/);
  assert.match(reasons({ reviews: [...eligible.reviews, { reviewer: 'gpt', verdict: 'request_changes' }] })[0], /ChatGPT reviewer requested changes/, 'latest verdict counts');
  assert.deepEqual(reasons({ reviews: [{ reviewer: 'gpt', verdict: 'request_changes' }, ...eligible.reviews] }), [], 'a later approval supersedes');
  assert.match(reasons({ reviews: [...eligible.reviews.slice(0, 1), { reviewer: 'openrouter', verdict: 'approve', flagForOwner: true }] })[0], /flagged/);
  assert.match(reasons({ ci: 'failed' })[0], /CI failed/);
  assert.match(reasons({ ci: 'not_configured' })[0], /No CI/);
  assert.match(reasons({ cleanApply: false })[0], /apply cleanly/);
  assert.match(reasons({ changedPaths: ['a.ts', 'package-lock.json'] })[0], /protected path package-lock.json/);
  assert.match(reasons({ itemNeedsOwner: true })[0], /needs owner/);
  assert.match(reasons({ selectedReviewers: [] })[0], /No reviewers/);
  assert.equal(reasons({ changedPaths: Array.from({ length: 5000 }, (_, i) => `src/f${i}.ts`) }).length, 0, 'no size limit');
});

// ------------------------------------------------------------------------------------------- attempt procedure

function run(events: TicketEvent[], s: TicketState = initialTicketState()) {
  const effects: Effect[] = [];
  for (const e of events) { const r = transition(s, e); s = r.state; effects.push(...r.effects); }
  return { s, effects };
}
const toReview: TicketEvent[] = [{ type: 'output_ready' }, { type: 'checks_passed' }];
const changes: TicketEvent = { type: 'review_changes', findings: ['fix X'] };

test('attempt procedure: approval at output 1 → awaiting merge → done with evidence', () => {
  const { s, effects } = run([{ type: 'start' }, ...toReview, { type: 'review_approved' }, { type: 'merged', mergeCommit: 'abc', checksPassed: true, by: 'cto' }]);
  assert.equal(s.phase, 'merged');
  assert.deepEqual(effects.filter(e => e.type === 'roadmap').map(e => (e as any).status), ['in_progress', 'in_review', 'done']);
  assert.deepEqual((effects.at(-1) as any).evidence, { mergeCommit: 'abc', checksPassed: true });
});

test('attempt procedure: 2 attempts × outputs 1–3, CTO revision between, then escalation', () => {
  // Attempt 1: output 1 → changes → output 2 → changes → output 3 → changes ⇒ attempt failed → CTO.
  let { s, effects } = run([{ type: 'start' }, ...toReview, changes, ...toReview, changes, ...toReview]);
  assert.equal(s.output, 3);
  assert.deepEqual(effects.filter(e => e.type === 'send_to_worker').map(e => (e as any).nextOutput), [2, 3]);
  ({ s, effects } = run([changes], s));
  assert.equal(s.phase, 'cto_revision');
  assert.deepEqual(effects.map(e => e.type), ['attempt_failed', 'notify_cto']);
  // Attempt 2 starts fresh at output 1, on a new worktree; roadmap stays In review (no backwards move).
  ({ s, effects } = run([{ type: 'cto_revised' }], s));
  assert.equal(s.attempt, 2); assert.equal(s.output, 1); assert.equal(s.phase, 'working');
  assert.deepEqual(effects.map(e => e.type), ['create_worktree', 'spawn_worker']);
  ({ s, effects } = run([...toReview, changes, ...toReview, changes, { type: 'output_ready' }, { type: 'checks_failed', detail: 'tests red' }], s));
  assert.equal(s.phase, 'escalated');
  assert.ok(!effects.some(e => e.type === 'roadmap'), 'no second In review move');
  assert.match((effects.at(-1) as any).reason, /Attempt 2 failed: Output 3 still required changes/);
  assert.throws(() => transition(s, { type: 'cto_revised' }), TicketTransitionError, 'only one CTO revision');
});

test('attempt procedure: a failing check counts as a round; worker failure fails the attempt', () => {
  const a = run([{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_failed', detail: 'lint' }]);
  assert.equal(a.s.output, 2);
  assert.deepEqual((a.effects.at(-1) as any).findings, ['Checks failed: lint']);
  const b = run([{ type: 'start' }, { type: 'worker_failed', reason: 'crashed' }]);
  assert.equal(b.s.phase, 'cto_revision');
});

test('attempt procedure: pauses never count; invalid events are refused; merge needs evidence', () => {
  let { s } = run([{ type: 'start' }, { type: 'output_ready' }, { type: 'pause', reason: 'usage_limit' }]);
  assert.throws(() => transition(s, { type: 'checks_passed' }), TicketTransitionError);
  ({ s } = run([{ type: 'resume' }], s));
  assert.equal(s.phase, 'checking'); assert.equal(s.output, 1); assert.equal(s.attempt, 1);
  const stopped = transition(transition(initialTicketState(), { type: 'start' }).state, { type: 'pause', reason: 'owner_stopped' });
  assert.deepEqual(stopped.effects, [{ type: 'stop_worker', attempt: 1 }]);
  assert.throws(() => transition(initialTicketState(), { type: 'output_ready' }), TicketTransitionError);
  const approved = run([{ type: 'start' }, ...toReview, { type: 'review_approved' }]).s;
  assert.throws(() => transition(approved, { type: 'merged', mergeCommit: '', checksPassed: true, by: 'cto' }), /merge commit/);
  assert.throws(() => transition(approved, { type: 'merged', mergeCommit: 'x', checksPassed: false, by: 'cto' }), /passing checks/);
  assert.equal(transition(approved, { type: 'merged', mergeCommit: 'x', checksPassed: false, by: 'owner' }).effects[0].type, 'roadmap', 'the owner may merge without passing checks');
  const esc = transition(approved, { type: 'escalate', reason: 'CTO unsure' });
  assert.equal(esc.state.phase, 'escalated');
});

test('attempt procedure: recheck (the owner relaxed the criteria) judges the current output again from every phase past the worker', () => {
  const approved = run([{ type: 'start' }, ...toReview, { type: 'review_approved' }]).s;
  const escalated = run([{ type: 'escalate', reason: 'unsure' }], approved).s;
  const revising = run([{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_failed', detail: 'a' }, { type: 'output_ready' }, { type: 'checks_failed', detail: 'b' },
    { type: 'output_ready' }, { type: 'checks_failed', detail: 'c' }]).s;
  assert.equal(revising.phase, 'cto_revision');
  const pausedReview = run([{ type: 'start' }, ...toReview, { type: 'pause', reason: 'review_failed' }]).s;
  for (const from of [approved, escalated, revising, pausedReview, run([{ type: 'start' }, { type: 'output_ready' }]).s]) {
    const r = transition(from, { type: 'recheck' });
    assert.deepEqual([r.state.phase, r.state.attempt, r.state.output, r.state.paused, r.state.reachedReview], ['checking', from.attempt, from.output, null, true], from.phase);
    assert.deepEqual(r.effects, [{ type: 'run_checks', attempt: from.attempt, output: from.output }], 'no rework: the same output, and no roadmap move (the owner set In review)');
  }
  assert.throws(() => transition(initialTicketState(), { type: 'recheck' }), TicketTransitionError, 'nothing to judge before the worker');
  assert.throws(() => transition(run([{ type: 'start' }]).s, { type: 'recheck' }), TicketTransitionError, 'a worker is producing the output');
});

test('attempt procedure: conflict-only rework does not use up outputs; 3 in a row are free, the 4th counts and tells the CTO', () => {
  const conflict = (sha: string): TicketEvent => ({ type: 'base_update', baseSha: sha, findings: ['conflicts in a.txt'], reason: 'conflict' });
  const approve: TicketEvent[] = [...toReview, { type: 'review_approved' }];
  // Output 1 needs changes (counted: 1 → 2); output 2 is approved, then conflicts three times at merge time.
  let { s, effects } = run([{ type: 'start' }, ...toReview, changes, ...approve, conflict('b1'), ...approve, conflict('b2'), ...approve, conflict('b3')]);
  assert.equal(s.phase, 'working');
  assert.deepEqual([s.output, s.conflictReworks, s.conflictStreak, s.outputReason, countedOutputs(s)], [5, 3, 3, 'conflict', 2]);
  assert.deepEqual(effects.filter(e => e.type === 'send_to_worker').map(e => [(e as any).nextOutput, (e as any).conflict ?? false, (e as any).updateBase ?? null]),
    [[2, false, null], [3, true, 'b1'], [4, true, 'b2'], [5, true, 'b3']]);
  // A conflict found before the checks (the output is rebased before it is reviewed) is the same rework.
  assert.throws(() => transition(run([{ type: 'start' }]).s, conflict('x')), TicketTransitionError, 'not while the worker produces it');
  assert.equal(transition(run([{ type: 'start' }, { type: 'output_ready' }]).s, conflict('x')).state.outputReason, 'conflict');
  assert.throws(() => transition(run([{ type: 'start' }, { type: 'output_ready' }]).s, { ...conflict('x'), reason: 'checks' } as TicketEvent), TicketTransitionError);
  // The 4th conflict in a row counts (output 6, counted 3) and tells the CTO; the next counted rework fails the attempt.
  ({ s, effects } = run([...approve, conflict('b4')], s));
  effects = effects.slice(-2);
  assert.deepEqual(effects.map(e => e.type), ['conflict_limit', 'send_to_worker']);
  assert.deepEqual(effects[0], { type: 'conflict_limit', attempt: 1, reworks: 3 });
  assert.deepEqual([s.output, s.conflictReworks, s.conflictStreak, s.outputReason, countedOutputs(s)], [6, 3, 0, null, 3]);
  ({ s, effects } = run([...toReview, changes], s));
  assert.equal(s.phase, 'cto_revision');
  assert.match((effects.find(e => e.type === 'attempt_failed') as any).reason, /Output 3 still required changes/);
  // A new attempt starts with no conflict reworks.
  ({ s } = run([{ type: 'cto_revised' }], s));
  assert.deepEqual([s.output, s.conflictReworks, s.conflictStreak], [1, 0, 0]);
  // Failing checks on the merge result are real rework: counted, and they end a conflict streak.
  const c = run([{ type: 'start' }, ...approve, conflict('b'), ...approve, { type: 'base_update', baseSha: 'c', findings: ['checks'], reason: 'checks' }]).s;
  assert.deepEqual([c.output, c.conflictReworks, c.conflictStreak, countedOutputs(c)], [3, 1, 0, 2]);
  // The CTO's rework of an output awaiting merge counts like a review finding.
  const r = transition(run([{ type: 'start' }, ...approve]).s, { type: 'cto_rework', findings: ['Fix the README'] });
  assert.deepEqual([r.state.phase, r.state.output, countedOutputs(r.state)], ['working', 2, 2]);
  assert.deepEqual((r.effects[0] as any).findings, ['The CTO asked for changes before merging: Fix the README']);
  assert.throws(() => transition(run([{ type: 'start' }, { type: 'output_ready' }]).s, { type: 'cto_rework', findings: ['x'] }), TicketTransitionError, 'only while awaiting merge');
  // States stored before these fields existed read as zero.
  const old = { phase: 'awaiting_merge', attempt: 1, output: 3, paused: null, reachedReview: true } as unknown as TicketState;
  assert.equal(transition(old, conflict('z')).state.conflictReworks, 1);
});

// ------------------------------------------------------------------------------------------- gating

test('gating: only explicit provider fields block a start', () => {
  const snap = (windows: any[], extra: any = null) => ({ provider: 'claude-cli' as const, source: 's', fetchedAt: 'now', windows, extra });
  const w = (usedPercent: number, severity = 'normal') => ({ key: 'k', label: 'This week', usedPercent, resetsAt: null, severity });
  assert.equal(gate('claude_code', {}, {}).allowed, true, 'no data is not a limit');
  assert.equal(gate('claude_code', { claude: snap([w(99)]) }, {}).allowed, true);
  assert.equal(gate('claude_code', { claude: snap([w(100)]) }, {}).allowed, false);
  assert.equal(gate('claude_code', { claude: snap([w(50, 'warning')]) }, {}).allowed, false);
  assert.equal(gate('claude_code', {}, { claude: { status: 'rejected', at: 'now' } }).allowed, false);
  assert.equal(gate('claude_code', {}, { claude: { status: 'allowed_warning', at: 'now' } }).allowed, false);
  assert.equal(gate('claude_code', {}, { claude: { status: 'allowed', at: 'now', overageInUse: true } }).allowed, false);
  const stale = { claude: { status: 'rejected', at: '2026-10-29T10:00:00Z' } };
  assert.equal(gate('claude_code', { claude: { ...snap([w(40)]), fetchedAt: '2026-10-29T11:00:00Z' } }, stale).allowed, true, 'a newer /usage report supersedes');
  assert.equal(gate('claude_code', { claude: { ...snap([w(40)]), fetchedAt: '2026-10-29T09:00:00Z' } }, stale).allowed, false, 'an older one does not');
  const gpt = (extra: any, windows: any[] = []) => ({ chatgpt: { ...snap(windows, extra), provider: 'chatgpt' as const } });
  assert.equal(gate('codex', gpt({ limitReached: null, ordinaryUsageAllowed: true }), {}).allowed, true);
  assert.equal(gate('codex', gpt({ limitReached: 'primary' }), {}).allowed, false);
  assert.equal(gate('codex', gpt({ ordinaryUsageAllowed: false }), {}).allowed, false);
  assert.equal(gate('codex', gpt({}, [w(100)]), {}).allowed, false);
  assert.equal(gate('codex', {}, { claude: { status: 'rejected', at: 'now' } }).allowed, true, 'providers are gated independently');
});

// ------------------------------------------------------------------------------------------- reducer

let seq = 0;
const ev = (type: string, subtype: string | null, payload: Record<string, unknown>): StoredEvent =>
  ({ seq: ++seq, rootId: 'ag_1', projectId: 'p1', type, subtype, payload, receivedAt: new Date(Date.UTC(2026, 9, 29, 0, 0, seq)).toISOString() });
const spawn = (harness: 'claude_code' | 'codex') => ev('al', 'spawn', { id: 'ag_1', projectId: 'p1', kind: 'worker', harness, name: 'Worker', taskLabel: 'Build X', cwd: '/w', modelRequested: 'opus' });

test('reducer (Claude): tasks nest by parent_task_id; hook effort before task start is kept; absence ≠ completion', () => {
  const events = [
    spawn('claude_code'),
    ev('system', 'hook_started', { type: 'system', subtype: 'hook_started', hook_event: 'SubagentStart', hook_input: { agent_id: 't1', effort: { level: 'high' } } }),
    ev('system', 'init', { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-opus-5-5', claude_code_version: '2.1.400' }),
    ev('system', 'task_started', { type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'tu1', description: 'Explore', task_type: 'local_agent' }),
    ev('system', 'task_started', { type: 'system', subtype: 'task_started', task_id: 't2', parent_task_id: 't1', description: 'Deeper', task_type: 'local_agent' }),
    ev('system', 'task_started', { type: 'system', subtype: 'task_started', task_id: 'b1', task_type: 'local_bash' }),
    ev('assistant', null, { type: 'assistant', parent_tool_use_id: 'tu1', message: { model: 'claude-haiku-5-5', content: [{ type: 'tool_use', name: 'Read' }] } }),
    ev('system', 'background_tasks_changed', { type: 'system', subtype: 'background_tasks_changed', tasks: [] }),
    ev('system', 'session_state_changed', { type: 'system', subtype: 'session_state_changed', state: 'requires_action', reason: 'permission' }),
  ];
  const st = replay(events);
  const root = st.nodes.get('root')!, t1 = st.nodes.get('t1')!, t2 = st.nodes.get('t2')!;
  assert.equal(st.nodes.has('b1'), false, 'shell tasks are not agents');
  assert.equal(t1.parentId, 'ag_1'); assert.equal(t2.parentId, 'ag_1~t1'); assert.equal(t2.spawnDepth, 2);
  assert.equal(t1.effortObserved, 'high'); assert.equal(t1.modelObserved, 'claude-haiku-5-5'); assert.equal(t1.lastToolName, 'Read');
  assert.equal(t1.state, 'running', 'an empty live set does not complete anything');
  assert.equal(root.state, 'waiting_input'); assert.equal(root.waitingFor, 'permission');
  assert.equal(root.modelObserved, 'claude-opus-5-5'); assert.equal(root.sessionId, 's1');
  // Exit: children cannot outlive the root; stop requested ⇒ stopped, not failed.
  const st2 = replay([...events, ev('al', 'stop_requested', {}), ev('al', 'exit', { code: null, signal: 'SIGTERM' })]);
  assert.equal(st2.nodes.get('root')!.state, 'stopped');
  assert.equal(st2.nodes.get('t1')!.state, 'stopped');
  const st3 = replay([...events, ev('al', 'exit', { code: 1, signal: null, stderrTail: 'bad' })]);
  assert.equal(st3.nodes.get('root')!.state, 'failed'); assert.equal(st3.nodes.get('root')!.error, 'bad');
  assert.equal(st3.nodes.get('t1')!.state, 'interrupted');
});

test('reducer (Codex): subagent threads by parentThreadId; token totals are absolute; a subagent turn completing completes it', () => {
  const st = emptyState();
  const events = [
    spawn('codex'),
    ev('codex', 'thread/started', { thread: { id: 'th_main', parentThreadId: null, model: 'gpt-5.5', reasoningEffort: 'medium' } }),
    ev('codex', 'turn/started', { threadId: 'th_main', turn: { id: 'u1' } }),
    ev('codex', 'thread/started', { thread: { id: 'th_sub', parentThreadId: 'th_main', agentNickname: 'Scout', agentRole: 'explorer', model: 'gpt-5.5-mini', reasoningEffort: 'low' } }),
    ev('codex', 'item/started', { threadId: 'th_main', item: { type: 'collabAgentToolCall', receiverThreadIds: ['th_sub'], model: 'gpt-5.5-mini', reasoningEffort: 'low' } }),
    ev('codex', 'thread/tokenUsage/updated', { threadId: 'th_sub', tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, totalTokens: 13 } } }),
    ev('codex', 'thread/tokenUsage/updated', { threadId: 'th_sub', tokenUsage: { total: { inputTokens: 20, cachedInputTokens: 2, outputTokens: 5, totalTokens: 25 } } }),
    ev('codex', 'turn/completed', { threadId: 'th_sub', turn: { status: 'completed', durationMs: 50 } }),
    ev('codex', 'thread/status/changed', { threadId: 'th_main', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }),
  ];
  for (const e of events) apply(st, e);
  const root = st.nodes.get('root')!, sub = st.nodes.get('th_sub')!;
  assert.equal(root.sessionId, 'th_main'); assert.equal(root.modelObserved, 'gpt-5.5');
  assert.equal(sub.parentId, 'ag_1'); assert.equal(sub.name, 'Scout'); assert.equal(sub.role, 'explorer');
  assert.equal(sub.effortRequested, 'low'); assert.equal(sub.tokens.total, 25, 'absolute, not summed');
  assert.equal(sub.state, 'completed'); assert.equal(sub.durationMs, 50);
  assert.equal(root.state, 'waiting_input'); assert.equal(root.waitingFor, 'waitingOnUserInput');
  assert.equal(root.toolUses, 1);
  // Replaying the same events yields identical nodes (rebuild is deterministic).
  assert.deepEqual([...replay(events).nodes.values()], [...st.nodes.values()]);
});
