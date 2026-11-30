import assert from 'node:assert/strict';
import test from 'node:test';
import type { Initiative, InitiativePlanPatch } from '#shared';
import {
  COMPOSER_STORAGE_KEY,
  EMPTY_COMPOSER,
  getComposerDraft,
  parseComposerDrafts,
  persistComposerDrafts,
  serializeComposerDrafts,
  setComposerDraft,
  type ComposerDraft,
} from '../apps/web/src/shell/composerDrafts.ts';
import { LoadGuard, LoadOrder } from '../apps/web/src/shell/loadGuard.ts';
import { applyPlanPatch, createPlanEdits, withPlanEdits } from '../apps/web/src/shell/planEdits.ts';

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
    createdBy: 'human:local',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** A fake server whose answers are released by the test. */
function fakeServer() {
  const calls: Array<{ id: string; patch: InitiativePlanPatch; ok: () => void; fail: (m: string) => void }> = [];
  const save = (id: string, patch: InitiativePlanPatch) =>
    new Promise<Initiative>((resolve, reject) => {
      calls.push({
        id,
        patch,
        ok: () => resolve(applyPlanPatch(initiative({ updatedAt: `2026-01-02T00:00:0${calls.length}.000Z` }), patch)),
        fail: (m) => reject(new Error(m)),
      });
    });
  return { calls, save };
}

const verification = (text: string): InitiativePlanPatch => ({ architectureDraft: { verification: text } });

test('plan edits are saved in order, one at a time, and shown before they are saved', async () => {
  const { calls, save } = fakeServer();
  const edits = createPlanEdits(save);
  let saved = 0;
  edits.add('i1', verification('one'), () => saved++);
  edits.add('i1', { phase: 'design' }, () => saved++);
  assert.equal(calls.length, 1, 'the second waits for the first');
  const shown = withPlanEdits(initiative(), edits.get('i1'));
  assert.equal(shown.architectureDraft!.verification, 'one');
  assert.equal(shown.verificationOracle, 'one');
  assert.equal(shown.phase, 'design');

  const flushed = edits.flush('i1');
  calls[0]!.ok();
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(saved, 1);
  assert.deepEqual(edits.get('i1').unsaved, [{ phase: 'design' }]);
  calls[1]!.ok();
  assert.equal(await flushed, true);
  assert.equal(saved, 2);
  assert.equal(withPlanEdits(initiative(), edits.get('i1')).phase, 'design', 'the returned version shows until the list catches up');
  const newer = initiative({ phase: 'build', updatedAt: '2026-02-01T00:00:00.000Z' });
  assert.equal(withPlanEdits(newer, edits.get('i1')).phase, 'build', 'a newer loaded version wins');
});

test('a failed plan edit stays, blocks what depends on it, and can be retried or discarded', async () => {
  const { calls, save } = fakeServer();
  const edits = createPlanEdits(save);
  edits.add('i1', verification('mine'), () => {});
  const flushed = edits.flush('i1');
  calls[0]!.fail('server down');
  assert.equal(await flushed, false, 'approval must not go ahead');
  assert.equal(edits.get('i1').error, 'server down');
  assert.equal(withPlanEdits(initiative(), edits.get('i1')).verificationOracle, 'mine', 'the text is not lost');
  assert.equal(await edits.flush('i1'), false, 'and stays blocked until it is dealt with');
  assert.equal(calls.length, 1, 'flush does not retry by itself');

  edits.retry('i1');
  assert.equal(edits.get('i1').error, null);
  calls[1]!.fail('still down');
  await tick();
  assert.equal(edits.get('i1').error, 'still down');

  // A new edit is a new attempt, oldest first.
  edits.add('i1', { hasUi: true }, () => {});
  assert.deepEqual(calls[2]!.patch, verification('mine'));
  calls[2]!.ok();
  await tick();
  assert.deepEqual(calls[3]!.patch, { hasUi: true });
  calls[3]!.fail('refused');
  await tick();
  edits.discard('i1');
  assert.deepEqual(edits.get('i1').unsaved, []);
  assert.equal(edits.get('i1').error, null);
  assert.equal(await edits.flush('i1'), true);
});

test('an edit made in the same moment the queue empties is still saved, and initiatives do not wait for each other', async () => {
  const { calls, save } = fakeServer();
  const edits = createPlanEdits(save);
  edits.add('i1', { hasUi: true }, () => {
    edits.add('i1', { phase: 'design' }, () => {});
  });
  edits.add('i2', { hasUi: false }, () => {});
  assert.deepEqual(calls.map((c) => c.id), ['i1', 'i2']);
  calls[0]!.ok();
  await tick();
  assert.deepEqual(calls[2]!.patch, { phase: 'design' });
  calls[2]!.ok();
  await edits.flush('i1');
  edits.add('i1', { hasUi: false }, () => {});
  assert.equal(calls.length, 4);

  // Discard while sending keeps the edit that is already on its way.
  edits.add('i1', { title: 'queued' }, () => {});
  edits.discard('i1');
  assert.deepEqual(edits.get('i1').unsaved, [{ hasUi: false }]);
});

/** A draft without the id it was given. */
const content = ({ text, targets }: ComposerDraft) => ({ text, targets });

test('unsent messages belong to their initiative', () => {
  setComposerDraft('a', { text: 'for A', targets: ['pm'] });
  assert.equal(getComposerDraft('b'), EMPTY_COMPOSER);
  setComposerDraft('b', { text: 'for B', targets: ['architect'] });
  assert.deepEqual(content(getComposerDraft('a')), { text: 'for A', targets: ['pm'] });
  for (let i = 0; i < 49; i++) setComposerDraft(`n${i}`, { text: 'x', targets: ['pm'] });
  assert.equal(getComposerDraft('a'), EMPTY_COMPOSER, 'the oldest of more than 50 is dropped');
  assert.equal(getComposerDraft('b').text, 'for B');
});

test('unsent messages are saved and come back, next to what another window saved', () => {
  const items = new Map<string, string>();
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  items.set(COMPOSER_STORAGE_KEY, serializeComposerDrafts(new Map([['saved', { text: 'from before', targets: ['designer'] }]])));
  persistComposerDrafts(storage);
  assert.deepEqual(content(getComposerDraft('saved')), { text: 'from before', targets: ['designer'] });

  const elsewhere = parseComposerDrafts(storage.getItem(COMPOSER_STORAGE_KEY));
  elsewhere.set('other window', { text: 'theirs', targets: ['pm'] });
  items.set(COMPOSER_STORAGE_KEY, serializeComposerDrafts(elsewhere));
  setComposerDraft('here', { text: 'mine', targets: ['architect', 'pm'] });
  const saved = parseComposerDrafts(storage.getItem(COMPOSER_STORAGE_KEY));
  assert.deepEqual([...saved].map(([id, draft]) => [id, content(draft)]), [
    ['saved', { text: 'from before', targets: ['designer'] }],
    ['other window', { text: 'theirs', targets: ['pm'] }],
    ['here', { text: 'mine', targets: ['architect', 'pm'] }],
  ]);

  for (let i = 0; i < 60; i++) setComposerDraft(`m${i}`, { text: 'x', targets: ['pm'] });
  const bounded = parseComposerDrafts(storage.getItem(COMPOSER_STORAGE_KEY));
  assert.equal(bounded.size, 50);
  assert.ok(bounded.has('m59') && !bounded.has('m9'));

  persistComposerDrafts({
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  });
  setComposerDraft('blocked', { text: 'kept', targets: ['pm'] });
  assert.equal(getComposerDraft('blocked').text, 'kept', 'in memory');
});

test('saved drafts of another version or shape are dropped', () => {
  const good: ComposerDraft = { text: 'x', targets: ['pm'] };
  const parse = (value: unknown) => [...parseComposerDrafts(JSON.stringify(value)).keys()];
  assert.deepEqual(parse({ version: 1, drafts: [['a', good]] }), ['a']);
  for (const bad of [null, [], 'x', { version: 2, drafts: [['a', good]] }, { version: 1, drafts: { a: good } }]) assert.deepEqual(parse(bad), []);
  assert.deepEqual(
    parse({
      version: 1,
      drafts: [['a', { ...good, targets: [] }], ['b', { ...good, targets: ['boss'] }], ['c', { ...good, targets: ['pm', 'pm'] }], ['d', { targets: ['pm'] }], [1, good], 'x', ['ok', good]],
    }),
    ['ok'],
  );
  assert.equal(parseComposerDrafts('{').size, 0);
  assert.equal(parseComposerDrafts(null).size, 0);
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
