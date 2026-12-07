import assert from 'node:assert/strict';
import test from 'node:test';
import type { ArchitectureDraft, Initiative, InitiativePlanPatch, ProposedTask, SimplicityCut } from '#shared';
import {
  EMPTY_COMPOSER,
  createComposerDrafts,
  getComposerDraft,
  parseDraft,
  parseOldDrafts,
  setComposerDraft,
  type ComposerDraft,
} from '../apps/web/src/shell/composerDrafts.ts';
import { LoadGuard, LoadOrder } from '../apps/web/src/shell/loadGuard.ts';
import { notifyProjectDeleted, onProjectDeleted } from '../apps/web/src/shell/projectDeleted.ts';
import {
  addTask,
  canApplyEdits,
  createPlanEdits,
  draftEdit,
  lostEdits,
  removeTask,
  serverPlan,
  setCutApplied,
  setTaskEnabled,
  setVerification,
  withPlanEdits,
  type PlanEdit,
} from '../apps/web/src/shell/planEdits.ts';

const tick = () => new Promise((r) => setImmediate(r));

function initiative(over: Partial<Initiative> = {}): Initiative {
  return {
    id: 'i1',
    projectId: 'p1',
    title: 'T',
    intent: 'x',
    status: 'framing',
    phase: 'architecture',
    hasUi: false,
    verificationOracle: 'old',
    scopeBrief: null,
    architectureDraft: { verification: 'old', proposedTasks: [], simplicityCuts: [] } as unknown as Initiative['architectureDraft'],
    deepen: null,
    challenge: null,
    planRevision: 'r0',
    createdBy: 'human:local',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** The Architecture an initiative is shown with. */
function plan(over: { verification?: string; tasks?: Array<Partial<ProposedTask>>; cuts?: Array<Partial<SimplicityCut>> } = {}): ArchitectureDraft {
  return {
    verification: over.verification ?? 'old',
    proposedTasks: (over.tasks ?? []).map((t) => ({ title: t.id, enabled: true, dependsOn: [], track: 'feature', ...t })),
    simplicityCuts: over.cuts ?? [],
  } as unknown as ArchitectureDraft;
}

const conflict = new Error('PLAN_CHANGED');

/** A fake server whose answers are released by the test. Every answer is a newer plan. */
function fakeServer() {
  const calls: Array<{ id: string; patch: InitiativePlanPatch; revision: string; ok: () => Initiative; fail: (m: string) => void; refuse: () => void }> = [];
  let version = 0;
  let now = initiative();
  /** Someone else wrote the plan. */
  const write = (over: Partial<Initiative>) => {
    version += 1;
    now = { ...now, ...over, planRevision: `r${version}`, updatedAt: `2026-01-02T00:00:${String(version).padStart(2, '0')}.000Z` };
    return now;
  };
  const save = (id: string, patch: InitiativePlanPatch, revision: string) =>
    new Promise<Initiative>((resolve, reject) => {
      calls.push({
        id,
        patch,
        revision,
        ok: () => {
          const { architectureDraft, scopeBrief: _s, ...fields } = patch;
          const saved = write({ ...fields, ...(architectureDraft ? { architectureDraft: { ...now.architectureDraft!, ...architectureDraft } as ArchitectureDraft } : {}) });
          resolve({ ...saved, id });
          return saved;
        },
        fail: (m) => reject(new Error(m)),
        refuse: () => reject(conflict),
      });
    });
  const loads: Array<{ id: string; ok: () => void; fail: () => void }> = [];
  const load = (id: string) =>
    new Promise<Initiative>((resolve, reject) => {
      loads.push({ id, ok: () => resolve({ ...now, id }), fail: () => reject(new Error('offline')) });
    });
  return { calls, loads, write, now: () => now, edits: createPlanEdits({ save, load, isChanged: (e) => e === conflict }) };
}

const verification = (text: string) => draftEdit(setVerification(text));
const set = (patch: InitiativePlanPatch): PlanEdit => () => patch;
const none = () => {};

test('plan edits are saved in order, one at a time, each on the plan the one before it returned', async () => {
  const { calls, edits } = fakeServer();
  let saved = 0;
  edits.add('i1', verification('one'), initiative(), () => saved++);
  edits.add('i1', set({ phase: 'design' }), initiative(), () => saved++);
  assert.equal(calls.length, 1, 'the second waits for the first');
  assert.equal(calls[0]!.revision, 'r0', 'the plan on screen');
  const shown = withPlanEdits(initiative(), edits.get('i1'));
  assert.equal(shown.architectureDraft!.verification, 'one');
  assert.equal(shown.verificationOracle, 'one');
  assert.equal(shown.phase, 'design');
  assert.equal(shown.planRevision, 'r0', 'shown, but not saved');

  const flushed = edits.flush('i1');
  calls[0]!.ok();
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.revision, 'r1');
  assert.equal(saved, 1);
  assert.equal(edits.get('i1').unsaved.length, 1);
  calls[1]!.ok();
  assert.deepEqual(await flushed, { saved: true, revision: 'r2' });
  assert.equal(saved, 2);
  assert.equal(withPlanEdits(initiative(), edits.get('i1')).phase, 'design', 'the returned version shows until the list catches up');
  const newer = initiative({ phase: 'build', updatedAt: '2026-02-01T00:00:00.000Z' });
  assert.equal(withPlanEdits(newer, edits.get('i1')).phase, 'build', 'a newer loaded version wins');
  // With nothing to save there is nothing newer than what is on screen.
  assert.deepEqual(await edits.flush('i1'), { saved: true, revision: null });
  edits.add('i1', verification('two'), newer, none);
  assert.equal(calls[2]!.revision, newer.planRevision, 'the next edit is made on what is on screen then');
});

test('a failed plan edit stays, blocks what depends on it, and can be retried or discarded', async () => {
  const { calls, edits } = fakeServer();
  edits.add('i1', verification('mine'), initiative(), none);
  const flushed = edits.flush('i1');
  calls[0]!.fail('server down');
  assert.equal((await flushed).saved, false, 'approval must not go ahead');
  assert.equal(edits.get('i1').error, 'server down');
  assert.equal(edits.get('i1').changedFrom, null);
  assert.equal(withPlanEdits(initiative(), edits.get('i1')).verificationOracle, 'mine', 'the text is not lost');
  assert.equal((await edits.flush('i1')).saved, false, 'and stays blocked until it is dealt with');
  assert.equal(calls.length, 1, 'flush does not retry by itself');

  edits.retry('i1');
  assert.equal(edits.get('i1').error, null);
  assert.equal(calls[1]!.revision, 'r0', 'on the plan it was made on');
  calls[1]!.fail('still down');
  await tick();
  assert.equal(edits.get('i1').error, 'still down');

  // A new edit is a new attempt, oldest first.
  edits.add('i1', set({ hasUi: true }), initiative(), none);
  assert.deepEqual(calls[2]!.patch, { architectureDraft: { verification: 'mine' } });
  calls[2]!.ok();
  await tick();
  assert.deepEqual(calls[3]!.patch, { hasUi: true });
  calls[3]!.fail('refused');
  await tick();
  edits.discard('i1');
  assert.deepEqual(edits.get('i1').unsaved, []);
  assert.equal(edits.get('i1').error, null);
  assert.equal((await edits.flush('i1')).saved, true);
});

test('an edit made in the same moment the queue empties is still saved, and initiatives do not wait for each other', async () => {
  const { calls, edits } = fakeServer();
  const other = initiative({ id: 'i2' });
  edits.add('i1', set({ hasUi: true }), initiative(), () => {
    edits.add('i1', set({ phase: 'design' }), initiative(), none);
  });
  edits.add('i2', set({ hasUi: false }), other, none);
  assert.deepEqual(calls.map((c) => c.id), ['i1', 'i2']);
  calls[0]!.ok();
  await tick();
  assert.deepEqual(calls[2]!.patch, { phase: 'design' });
  calls[2]!.ok();
  await edits.flush('i1');
  edits.add('i1', set({ hasUi: false }), initiative(), none);
  assert.equal(calls.length, 4);

  // Discard while sending keeps the edit that is already on its way.
  const sending = edits.get('i1').unsaved;
  edits.add('i1', set({ title: 'queued' }), initiative(), none);
  edits.discard('i1');
  assert.deepEqual(edits.get('i1').unsaved, sending);
});

test('when the plan changed in another window, the edits stay until the user applies or discards them', async () => {
  const { calls, loads, write, now, edits } = fakeServer();
  const seen = initiative({ architectureDraft: plan({ tasks: [{ id: 'a' }, { id: 'b' }] }) });
  edits.add('i1', draftEdit(setTaskEnabled('a', false)), seen, none);
  edits.add('i1', verification('mine'), seen, none);
  const flushed = edits.flush('i1');
  // The other window's: task b off, Verification rewritten.
  write({ architectureDraft: plan({ verification: 'theirs', tasks: [{ id: 'a' }, { id: 'b', enabled: false }] }) });
  calls[0]!.refuse();
  assert.equal((await flushed).saved, false, 'approval must not go ahead');
  const state = () => edits.get('i1');
  assert.equal(state().error, null);
  assert.equal(state().unsaved.length, 2);
  assert.equal(state().changedFrom, seen.updatedAt);
  assert.equal(calls.length, 1, 'the second edit is not sent either');
  assert.equal(canApplyEdits(seen, state()), false, 'the new plan is not on screen yet');
  edits.apply('i1', seen);
  edits.retry('i1');
  assert.equal(calls.length, 1, 'so it cannot be answered');

  // It is loaded underneath: the edits show on top of it.
  assert.deepEqual(loads.map((l) => l.id), ['i1']);
  loads[0]!.ok();
  await tick();
  assert.equal(canApplyEdits(seen, state()), true);
  const shown = withPlanEdits(seen, state());
  assert.deepEqual(shown.architectureDraft!.proposedTasks.map((t) => [t.id, t.enabled]), [['a', false], ['b', false]], 'what the other window did stays');
  assert.equal(shown.architectureDraft!.verification, 'mine');
  // An edit made meanwhile waits too.
  edits.add('i1', draftEdit(addTask({ id: 'c', title: 'C', track: 'quick' })), serverPlan(seen, state()), none);
  assert.equal(calls.length, 1);

  edits.apply('i1', serverPlan(seen, state()));
  assert.equal(state().changedFrom, null);
  assert.equal(calls[1]!.revision, now().planRevision);
  assert.deepEqual(calls[1]!.patch.architectureDraft!.proposedTasks, [
    { title: 'a', enabled: false, dependsOn: [], track: 'feature', id: 'a' },
    { title: 'b', enabled: false, dependsOn: [], track: 'feature', id: 'b' },
  ]);
  for (const i of [1, 2, 3]) {
    calls[i]!.ok();
    await tick();
  }
  assert.equal(now().architectureDraft!.verification, 'mine');
  assert.deepEqual(now().architectureDraft!.proposedTasks.map((t) => [t.id, t.enabled]), [['a', false], ['b', false], ['c', true]]);
  assert.deepEqual(state().unsaved, []);
});

test('discarding after a change drops the edits and shows the new plan; a project load shows it as well', async () => {
  const { calls, loads, write, edits } = fakeServer();
  edits.add('i1', verification('mine'), initiative(), none);
  const theirs = write({ architectureDraft: plan({ verification: 'theirs' }) });
  calls[0]!.refuse();
  await tick();
  loads[0]!.fail();
  await tick();
  assert.equal(canApplyEdits(initiative(), edits.get('i1')), false);
  assert.equal(canApplyEdits(theirs, edits.get('i1')), true, 'the project load brought it');
  edits.discard('i1');
  assert.equal(edits.get('i1').changedFrom, null);
  assert.equal(withPlanEdits(theirs, edits.get('i1')).architectureDraft!.verification, 'theirs');
  assert.equal((await edits.flush('i1')).saved, true);

  // Changed again while the edits are applied: asked again.
  edits.add('i1', verification('mine'), theirs, none);
  calls[1]!.refuse();
  await tick();
  const second = write({ architectureDraft: plan({ verification: 'second' }) });
  edits.apply('i1', second);
  calls[2]!.refuse();
  await tick();
  assert.equal(edits.get('i1').changedFrom, second.updatedAt);
  assert.equal(edits.get('i1').unsaved.length, 1);
});

test('what an edit changes may be gone from the new plan: it says so, and is dropped when the rest is applied', async () => {
  const { calls, write, edits } = fakeServer();
  const seen = initiative({ architectureDraft: plan({ tasks: [{ id: 'a' }, { id: 'b' }], cuts: [{ id: 'k', applied: true }] }) });
  edits.add('i1', draftEdit(removeTask('a')), seen, none);
  edits.add('i1', draftEdit(setCutApplied('k', false)), seen, none);
  const theirs = write({ architectureDraft: plan({ tasks: [{ id: 'a' }, { id: 'b' }], cuts: [{ id: 'k2', applied: true }] }) });
  calls[0]!.refuse();
  await tick();
  assert.equal(lostEdits(seen, edits.get('i1')), 0);
  assert.equal(lostEdits(theirs, edits.get('i1')), 1);
  edits.apply('i1', theirs);
  assert.deepEqual(calls[1]!.patch, { architectureDraft: { proposedTasks: [{ title: 'b', enabled: true, dependsOn: [], track: 'feature', id: 'b' }] } });
  calls[1]!.ok();
  await tick();
  assert.equal(calls.length, 2, 'nothing is sent for the other one');
  assert.deepEqual(edits.get('i1').unsaved, []);
});

test('the edits of a plan', () => {
  const draft = plan({ tasks: [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }], cuts: [{ id: 'k', applied: true }] });
  const ids = (p: { proposedTasks?: ProposedTask[] } | null) => p?.proposedTasks?.map((t) => t.id);
  assert.deepEqual(removeTask('a')(draft)!.proposedTasks!.map((t) => [t.id, t.dependsOn]), [['b', []]]);
  assert.equal(removeTask('x')(draft), null);
  assert.equal(setTaskEnabled('x', true)(draft), null);
  assert.equal(setCutApplied('x', true)(draft), null);
  assert.equal(setCutApplied('k', false)(draft)!.simplicityCuts![0]!.applied, false);
  assert.deepEqual(setVerification('v')(draft), { verification: 'v' });
  assert.equal(draftEdit(setVerification('v'))(initiative({ architectureDraft: null })), null);
  const c = addTask({ id: 'c', title: 'C', track: 'quick' });
  assert.deepEqual(ids(c(draft)), ['a', 'b', 'c']);
  // The same task once, also when the plan has it already (its answer is on the way); another one under that id gets its own.
  assert.deepEqual(ids(c(plan({ tasks: [{ id: 'a' }, { id: 'c', title: 'C', track: 'quick' }] }))), ['a', 'c']);
  assert.deepEqual(ids(c(plan({ tasks: [{ id: 'c', title: 'Other' }, { id: 'c-2', title: 'x' }] }))), ['c', 'c-2', 'c-3']);
});

test('unsent messages belong to their initiative, and none is dropped for another', () => {
  setComposerDraft('a', { text: 'for A', targets: ['pm'] });
  assert.equal(getComposerDraft('b'), EMPTY_COMPOSER);
  setComposerDraft('b', { text: 'for B', targets: ['architect'] });
  const { text, targets } = getComposerDraft('a');
  assert.deepEqual({ text, targets }, { text: 'for A', targets: ['pm'] });
  for (let i = 0; i < 100; i++) setComposerDraft(`n${i}`, { text: 'x', targets: ['pm'] });
  assert.equal(getComposerDraft('a').text, 'for A');
  assert.equal(getComposerDraft('b').text, 'for B');
});

test('with storage blocked, unsent messages stay in memory', () => {
  const blocked = () => {
    throw new Error('blocked');
  };
  const drafts = createComposerDrafts();
  drafts.persist({ length: 0, key: blocked, getItem: blocked, setItem: blocked, removeItem: blocked });
  drafts.set('i', { text: 'kept', targets: ['pm'] });
  assert.equal(drafts.get('i').text, 'kept');
  assert.equal(drafts.keptHere('i'), 'unavailable');
});

test('saved drafts of another version or shape are dropped', () => {
  const old: ComposerDraft = { text: 'x', targets: ['pm'] };
  const parse = (value: unknown) => parseOldDrafts(JSON.stringify(value)).map((d) => d.threadId);
  assert.deepEqual(parse({ version: 1, drafts: [['a', old]] }), ['a']);
  for (const bad of [null, [], 'x', { version: 2, drafts: [['a', old]] }, { version: 1, drafts: { a: old } }]) assert.deepEqual(parse(bad), []);
  assert.deepEqual(
    parse({
      version: 1,
      drafts: [['a', { ...old, targets: [] }], ['b', { ...old, targets: ['boss'] }], ['c', { ...old, targets: ['pm', 'pm'] }], ['d', { targets: ['pm'] }], [1, old], 'x', ['e', null], ['ok', old]],
    }),
    ['ok'],
  );
  assert.deepEqual(parseOldDrafts('{'), []);
  assert.deepEqual(parseOldDrafts(null), []);

  const good = { threadId: 'i', text: 'x', targets: ['pm'], clientId: 'abcdef12', rev: 'abcdef34', over: ['abcdef56'], at: 1 };
  assert.deepEqual(parseDraft(good), good);
  for (const over of [{ threadId: '' }, { threadId: 1 }, { rev: 'x' }, { rev: undefined }, { over: null }, { over: ['x'] }, { over: ['abcdef12', 'abcdef34', 'abcdef56'] }, { at: '1' }, { at: null }, { targets: [] }, { text: 1 }, { clientId: 'x' }, { tried: false }, { home: 'p' }]) {
    assert.equal(parseDraft({ ...good, ...over }), null, JSON.stringify(over));
  }
  for (const bad of [null, 'x', []]) assert.equal(parseDraft(bad), null);
});

test('a load started in an earlier visit to the same project is dropped', () => {
  const guard = new LoadGuard();
  assert.equal(guard.begin('A'), null, 'nothing is active yet');
  guard.activate('A');
  const first = guard.begin('A')!;
  guard.activate('B');
  assert.equal(guard.begin('A'), null, 'a project that is not active cannot load');
  const b = guard.begin('B')!;
  guard.activate('A');
  assert.equal(guard.isCurrent(first), false);
  assert.equal(guard.accept(first), false, 'A from the earlier visit');
  assert.equal(guard.accept(b), false, 'B after leaving it');
  const older = guard.begin('A')!;
  const newer = guard.begin('A')!;
  assert.equal(guard.accept(newer), true);
  assert.equal(guard.accept(older), false, 'an older response never replaces a newer one');
  assert.equal(guard.accept(guard.begin('A')!), true);
});

test('an older list never replaces a newer one', () => {
  const order = new LoadOrder();
  const before = order.begin();
  const after = order.begin();
  assert.equal(order.accept(after), true);
  assert.equal(order.accept(before), false);
  assert.equal(order.accept(order.begin()), true);
});

test('a list loaded before a change made here is dropped, a later one is kept', () => {
  const order = new LoadOrder();
  const inFlight = order.begin();
  order.supersede();
  assert.equal(order.accept(inFlight), false);
  assert.equal(order.accept(order.begin()), true);
});

test('a deleted project is announced to everyone listening, until they stop', () => {
  const heard: string[] = [];
  const stop = onProjectDeleted((id) => heard.push(`a:${id}`));
  const other = onProjectDeleted((id) => heard.push(`b:${id}`));
  notifyProjectDeleted('p1');
  stop();
  notifyProjectDeleted('p2');
  other();
  notifyProjectDeleted('p3');
  assert.deepEqual(heard, ['a:p1', 'b:p1', 'b:p2']);
});
