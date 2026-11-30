import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlueprintDoc, ContextSnapshot, InboxItem, Initiative, MockupScreen, Task, TaskStatus } from '#shared';
import { fillColor, fullestSession } from '../apps/web/src/shell/contextFill.ts';
import { groupDocs, groupInbox, groupTasks, openInbox } from '../apps/web/src/shell/lists.ts';
import { resolveSelection, type SelectionData } from '../apps/web/src/shell/selection.ts';

const task = (id: string, status: TaskStatus) => ({ id, status }) as Task;
const initiative = (id: string) => ({ id }) as Initiative;
const doc = (id: string, kind: BlueprintDoc['kind']) => ({ id, kind }) as BlueprintDoc;
const mockup = (id: string) => ({ id }) as MockupScreen;
const inboxItem = (id: string, kind: InboxItem['kind'], status: InboxItem['status'] = 'open') => ({ id, kind, status }) as InboxItem;
const session = (sessionId: string, fillRatio = 0.1, handoffThreshold = 0.65) =>
  ({ sessionId, fillRatio, handoffThreshold }) as ContextSnapshot;

function data(partial: Partial<SelectionData> = {}): SelectionData {
  return { initiatives: [], tasks: [], docs: [], mockups: [], inbox: [], sessions: [], ...partial };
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

test('fullestSession picks the highest fillRatio; fillColor follows the handoff threshold', () => {
  assert.equal(fullestSession([]), null);
  assert.equal(fullestSession([session('a', 0.2), session('b', 0.5), session('c', 0.5)])?.sessionId, 'b');
  assert.equal(fillColor({ fillRatio: 0.7, handoffThreshold: 0.65 }), 'var(--danger)');
  assert.equal(fillColor({ fillRatio: 0.53, handoffThreshold: 0.65 }), 'var(--draft)');
  assert.equal(fillColor({ fillRatio: 0.1, handoffThreshold: 0.65 }), 'var(--approved)');
});
