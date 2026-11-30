import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlueprintDoc, ContextSnapshot, InboxItem, Initiative, MockupScreen, Task, TaskStatus, Turn } from '#shared';
import { fillColor, fullestSession } from '../apps/web/src/shell/contextFill.ts';
import { groupDocs, groupInbox, groupInitiatives, groupTasks, openInbox } from '../apps/web/src/shell/lists.ts';
import { resolveSelection, type SelectionData } from '../apps/web/src/shell/selection.ts';

const task = (id: string, status: TaskStatus) => ({ id, status }) as Task;
const initiative = (id: string) => ({ id }) as Initiative;
const doc = (id: string, kind: BlueprintDoc['kind']) => ({ id, kind }) as BlueprintDoc;
const mockup = (id: string) => ({ id }) as MockupScreen;
const inboxItem = (id: string, kind: InboxItem['kind'], status: InboxItem['status'] = 'open') => ({ id, kind, status }) as InboxItem;
const session = (sessionId: string, fillRatio = 0.1, handoffThreshold = 0.65) =>
  ({ sessionId, fillRatio, handoffThreshold }) as ContextSnapshot;

function data(partial: Partial<SelectionData> = {}): SelectionData {
  return { initiatives: [], tasks: [], docs: [], mockups: [], inbox: [], sessions: [], turns: [], ...partial };
}

test('resolveSelection keeps an explicit id while it still exists', () => {
  const d = data({ initiatives: [initiative('a'), initiative('b')] });
  assert.equal(resolveSelection('studio', 'b', d), 'b');
});

test('resolveSelection falls back to the default when the explicit id is gone or absent', () => {
  const d = data({ initiatives: [initiative('a'), initiative('b')] });
  assert.equal(resolveSelection('studio', 'gone', d), 'a');
  assert.equal(resolveSelection('studio', undefined, d), 'a');
  assert.equal(resolveSelection('studio', null, data()), null);
});

test('build defaults to the first pr_open task, else the first task in list order', () => {
  const withPr = data({ tasks: [task('t1', 'ready'), task('t2', 'pr_open'), task('t3', 'pr_open')] });
  assert.equal(resolveSelection('build', null, withPr), 't2');
  // No pr_open: the sidebar's group order (In Progress before Ready before Backlog) decides.
  const noPr = data({ tasks: [task('t1', 'backlog'), task('t2', 'ready'), task('t3', 'building')] });
  assert.equal(resolveSelection('build', null, noPr), 't3');
  assert.equal(resolveSelection('build', 't1', noPr), 't1');
});

test('blueprint ids are namespaced; default is the first doc in DOC_KINDS order, else the first mockup', () => {
  const d = data({ docs: [doc('m1', 'memory'), doc('s1', 'spec')], mockups: [mockup('x')] });
  assert.equal(resolveSelection('blueprint', null, d), 'doc:s1');
  assert.equal(resolveSelection('blueprint', 'mockup:x', d), 'mockup:x');
  assert.equal(resolveSelection('blueprint', 'x', d), 'doc:s1', 'a bare id is not a valid blueprint selection');
  assert.equal(resolveSelection('blueprint', null, data({ mockups: [mockup('x'), mockup('y')] })), 'mockup:x');
  assert.equal(resolveSelection('blueprint', null, data()), null);
});

test('inbox defaults to the first open item in sidebar order (Decisions, Sign-offs, Blockers)', () => {
  const d = data({
    inbox: [inboxItem('b1', 'blocker'), inboxItem('s1', 'signoff'), inboxItem('d0', 'decision', 'resolved'), inboxItem('d1', 'decision')],
  });
  assert.equal(resolveSelection('inbox', null, d), 'd1');
  assert.equal(resolveSelection('inbox', 'd0', d), 'd1', 'a resolved item is not in the list');
});

test('context defaults to the first session; plan and settings have no selection', () => {
  const d = data({ sessions: [session('s1'), session('s2')], tasks: [task('t', 'ready')] });
  assert.equal(resolveSelection('context', null, d), 's1');
  assert.equal(resolveSelection('context', 's2', d), 's2');
  assert.equal(resolveSelection('plan', 't', d), null);
  assert.equal(resolveSelection('settings', 's1', d), null);
});

test('list grouping follows the explicit group orders and drops empty groups', () => {
  assert.deepEqual(
    groupTasks([task('a', 'merged'), task('b', 'pr_open'), task('c', 'verifying')]).map((g) => [g.label, g.tasks.map((t) => t.id)]),
    [
      ['Awaiting Merge', ['b']],
      ['In Progress', ['c']],
      ['Merged', ['a']],
    ],
  );
  assert.deepEqual(
    groupDocs([doc('t', 'tech'), doc('s', 'spec')]).map((g) => g.kind.id),
    ['spec', 'tech'],
  );
  assert.deepEqual(
    groupInbox([inboxItem('b', 'blocker'), inboxItem('d', 'decision'), inboxItem('x', 'signoff', 'dismissed')]).map((g) => g.label),
    ['Decisions', 'Blockers'],
  );
  assert.deepEqual(openInbox([inboxItem('a', 'decision'), inboxItem('b', 'decision', 'resolved')]).map((i) => i.id), ['a']);
});

// ---- Studio list, grouped by state ----

const ini = (id: string, over: Partial<Initiative> = {}) => ({ id, phase: 'scope', status: 'framing', ...over }) as Initiative;
const taskOf = (initiativeId: string, id: string, status: TaskStatus) => ({ id, status, initiativeId }) as Task;
const item = (entityType: InboxItem['entityType'], entityId: string, status: InboxItem['status'] = 'open') =>
  ({ id: `${entityType}:${entityId}`, kind: 'decision', status, entityType, entityId }) as InboxItem;
const inFlight = (initiativeId: string) => ({ turnId: `t:${initiativeId}`, initiativeId }) as Turn;
const ownDoc = (id: string, initiativeId: string | null) => ({ id, kind: 'spec', initiativeId }) as BlueprintDoc;
const group = (
  initiatives: Initiative[],
  over: { tasks?: Task[]; inbox?: InboxItem[]; turns?: Turn[]; docs?: BlueprintDoc[] } = {},
) => groupInitiatives(initiatives, over.tasks ?? [], over.inbox ?? [], over.turns ?? [], over.docs ?? []).map((g) => [g.label, g.initiatives.map((i) => i.id)]);
const building = { phase: 'build' as const };

test('initiative groups: Working while a turn is in flight or a task runs', () => {
  assert.deepEqual(group([ini('a'), ini('b')], { turns: [inFlight('b')] }), [['Working', ['b']], ['Planning', ['a']]]);
  for (const status of ['building', 'verifying', 'reviewing'] as const) {
    assert.deepEqual(group([ini('a', building)], { tasks: [taskOf('a', 't', status)] }), [['Working', ['a']]], status);
  }
  for (const status of ['backlog', 'ready', 'pr_open', 'blocked'] as const) {
    assert.deepEqual(group([ini('a', building)], { tasks: [taskOf('a', 't', status)] }), [['In Build', ['a']]], status);
  }
  assert.deepEqual(group([ini('a')], { turns: [inFlight('a')], inbox: [item('initiative', 'a')] }), [['Working', ['a']]], 'before Needs you');
});

test('initiative groups: Needs you for an open item on it, its tasks or its documents', () => {
  assert.deepEqual(group([ini('a')], { inbox: [item('initiative', 'a')] }), [['Needs you', ['a']]]);
  for (const type of ['task', 'pr'] as const) {
    assert.deepEqual(group([ini('a', building)], { tasks: [taskOf('a', 't', 'pr_open')], inbox: [item(type, 't')] }), [['Needs you', ['a']]], type);
  }
  assert.deepEqual(group([ini('a')], { docs: [ownDoc('d', 'a')], inbox: [item('blueprint', 'd')] }), [['Needs you', ['a']]]);
  assert.deepEqual(group([ini('a')], { docs: [ownDoc('d', null)], inbox: [item('blueprint', 'd')] }), [['Planning', ['a']]], 'another document');
  assert.deepEqual(group([ini('a')], { inbox: [item('initiative', 'a', 'resolved'), item('initiative', 'b'), item('session', 'a')] }), [['Planning', ['a']]]);
  assert.deepEqual(
    group([ini('a', building)], { tasks: [taskOf('a', 't', 'merged')], inbox: [item('task', 't')] }),
    [['Needs you', ['a']]],
    'before Done',
  );
});

test('initiative groups: Done once every task is merged (or it shipped), In Build until then, Planning otherwise', () => {
  const merged = [taskOf('a', 't1', 'merged'), taskOf('a', 't2', 'merged')];
  assert.deepEqual(group([ini('a', building)], { tasks: merged }), [['Done', ['a']]]);
  assert.deepEqual(group([ini('a', building)], { tasks: [...merged, taskOf('a', 't3', 'ready')] }), [['In Build', ['a']]]);
  assert.deepEqual(group([ini('a', { ...building, status: 'shipped' })], { tasks: [taskOf('a', 't', 'backlog')] }), [['Done', ['a']]]);
  assert.deepEqual(group([ini('a', { ...building, status: 'shipped' })]), [['In Build', ['a']]], 'no task');
  assert.deepEqual(group([ini('a', building)]), [['In Build', ['a']]]);
  for (const phase of ['scope', 'architecture', 'design'] as const) {
    assert.deepEqual(group([ini('a', { phase })], { tasks: merged }), [['Planning', ['a']]], phase);
  }
});

test('initiative groups: display order, list order inside a group, and Studio’s default follows them', () => {
  const initiatives = [ini('done', building), ini('build', building), ini('plan1'), ini('plan2'), ini('work'), ini('you')];
  const over = { tasks: [taskOf('done', 't', 'merged')], inbox: [item('initiative', 'you')], turns: [inFlight('work')] };
  assert.deepEqual(group(initiatives, over), [
    ['Needs you', ['you']],
    ['Working', ['work']],
    ['Planning', ['plan1', 'plan2']],
    ['In Build', ['build']],
    ['Done', ['done']],
  ]);
  assert.equal(resolveSelection('studio', null, data({ initiatives, ...over })), 'you');
  assert.equal(resolveSelection('studio', 'done', data({ initiatives, ...over })), 'done');
  assert.equal(resolveSelection('studio', null, data({ initiatives: [ini('done', building)], tasks: over.tasks })), 'done');
});

test('fullestSession picks the highest fillRatio; fillColor follows the handoff threshold', () => {
  assert.equal(fullestSession([]), null);
  assert.equal(fullestSession([session('a', 0.2), session('b', 0.5), session('c', 0.5)])?.sessionId, 'b');
  assert.equal(fillColor({ fillRatio: 0.7, handoffThreshold: 0.65 }), 'var(--danger)');
  assert.equal(fillColor({ fillRatio: 0.53, handoffThreshold: 0.65 }), 'var(--draft)');
  assert.equal(fillColor({ fillRatio: 0.1, handoffThreshold: 0.65 }), 'var(--approved)');
});
