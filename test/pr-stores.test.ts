import assert from 'node:assert/strict';
import test from 'node:test';
import { createKeyedLoads } from '../apps/web/src/shell/keyedLoads.ts';
import { createPref } from '../apps/web/src/shell/prefs.ts';
import { createRequests } from '../apps/web/src/shell/requests.ts';
import { createTaskActions } from '../apps/web/src/shell/taskActions.ts';
import { createTaskPages } from '../apps/web/src/shell/taskPages.ts';
import { createTextDrafts } from '../apps/web/src/shell/textDrafts.ts';

const tick = () => new Promise((r) => setImmediate(r));

/** Loads whose answers the test gives, in any order. */
function heldLoads(max = 10) {
  const calls: Array<{ key: string; ok: (v: string) => void; fail: (m: string) => void }> = [];
  const loads = createKeyedLoads<string>(
    (key) => new Promise((resolve, reject) => calls.push({ key, ok: resolve, fail: (m) => reject(new Error(m)) })),
    { max },
  );
  return { calls, loads };
}

test('an answer lands on the record it was asked for, whichever comes first', async () => {
  const { calls, loads } = heldLoads();
  void loads.load('a');
  void loads.load('b');
  assert.equal(loads.get('a').loading, true);
  calls[1]!.ok('B');
  calls[0]!.ok('A');
  await tick();
  assert.deepEqual([loads.get('a'), loads.get('b')], [
    { value: 'A', loading: false, error: null },
    { value: 'B', loading: false, error: null },
  ]);
});

test('an older answer never replaces a newer one, and loading ends with the last of them', async () => {
  const { calls, loads } = heldLoads();
  const first = loads.load('a');
  const second = loads.load('a');
  calls[1]!.ok('new');
  await tick();
  assert.deepEqual(loads.get('a'), { value: 'new', loading: true, error: null });
  calls[0]!.ok('old');
  assert.deepEqual([await first, await second], [false, true]);
  assert.deepEqual(loads.get('a'), { value: 'new', loading: false, error: null });
});

test('a failed load keeps the value; only the newest load’s failure is shown', async () => {
  const { calls, loads } = heldLoads();
  void loads.load('a');
  calls[0]!.ok('A');
  await tick();
  void loads.load('a');
  void loads.load('a');
  calls[1]!.fail('old');
  await tick();
  assert.equal(loads.get('a').error, null);
  calls[2]!.fail('new');
  await tick();
  assert.deepEqual(loads.get('a'), { value: 'A', loading: false, error: 'new' });
});

test('something newer than a load in flight drops that load’s answer and its failure', async () => {
  const { calls, loads } = heldLoads();
  void loads.load('a');
  loads.set('a', () => 'event');
  calls[0]!.ok('stale');
  await tick();
  assert.deepEqual(loads.get('a'), { value: 'event', loading: false, error: null });
  void loads.load('a');
  loads.set('a', (v) => `${v}!`);
  calls[1]!.fail('boom');
  await tick();
  assert.deepEqual(loads.get('a'), { value: 'event!', loading: false, error: null });
  loads.set('b', () => null);
  assert.equal(loads.get('b').value, null);
});

test('an answer that is no longer wanted when it arrives changes nothing', async () => {
  const { calls, loads } = heldLoads();
  loads.set('a', () => 'shown');
  const done = loads.load('a', (next, current) => `${current}→${next}` !== 'shown→other');
  calls[0]!.ok('other');
  assert.equal(await done, false);
  assert.deepEqual(loads.get('a'), { value: 'shown', loading: false, error: null });
  void loads.load('a');
  calls[1]!.ok('other');
  await tick();
  assert.equal(loads.get('a').value, 'other');
});

test('records are bounded, and one that is loading is never forgotten', async () => {
  const { calls, loads } = heldLoads(2);
  void loads.load('a'); // stays in flight
  loads.set('b', () => 'B');
  loads.set('c', () => 'C');
  assert.equal(loads.get('b').value, null);
  assert.equal(loads.get('a').loading, true);
  calls[0]!.ok('A');
  await tick();
  assert.equal(loads.get('a').value, 'A');
});

test('records are bounded by what they take; what is needed, or being loaded, is kept', async () => {
  const needed = new Set<string>();
  const answers = new Map<string, (v: string) => void>();
  const loads = createKeyedLoads<string>((key) => new Promise((resolve) => answers.set(key, resolve)), {
    max: 4,
    maxBytes: 10,
    bytesOf: (v) => v.length,
    isNeeded: (key) => needed.has(key),
  });
  const load = async (key: string, value: string) => {
    const done = loads.load(key);
    answers.get(key)!(value);
    await done;
  };
  const kept = () => ['a', 'b', 'c', 'd', 'e', 'f'].filter((k) => loads.get(k).value !== null).join('');
  await load('a', '12345');
  await load('b', '12345');
  assert.equal(kept(), 'ab');
  await load('a', '1234'); // now the one used last
  await load('c', '123456');
  assert.equal(kept(), 'ac');
  await load('d', 'x'.repeat(50)); // alone over the limit: it was asked for, so it is there
  assert.equal(kept(), 'd');
  needed.add('d');
  await load('e', '1');
  assert.equal(kept(), 'de', 'needed, whatever it takes');
  await load('f', '2');
  assert.equal(kept(), 'df');
  needed.clear();
  await load('a', '3');
  assert.equal(kept(), 'af');
  // A record that grows makes others go.
  await load('f', '1234567890');
  assert.equal(kept(), 'f');
  // In flight: not forgotten, and neither is what it has.
  const slow = loads.load('f');
  await load('b', '1234567890');
  assert.equal(kept(), 'bf');
  answers.get('f')!('1');
  await slow;
  assert.equal(kept(), 'f');
  // The count still holds.
  for (const k of ['a', 'b', 'c', 'd', 'e']) await load(k, '1');
  assert.equal(kept(), 'bcde');
});

test('task actions: one at a time per task, whichever it is; a failure stays until dismissed or the next one', async () => {
  const actions = createTaskActions();
  let settle!: (ok: boolean) => void;
  const call = () => new Promise<void>((resolve, reject) => (settle = (ok) => (ok ? resolve() : reject(new Error('boom')))));
  const merging = actions.run('t1', 'merge', call);
  assert.deepEqual(actions.get('t1'), { pending: 'merge', failed: null });
  let called = false;
  for (const other of ['merge', 'run', 'changes', 'resolve'] as const) {
    assert.equal(await actions.run('t1', other, async () => void (called = true)), false, other);
  }
  assert.equal(called, false, 'nothing was asked of the server');
  assert.equal(await actions.run('t2', 'run', async () => {}), true, 'another task is free');
  actions.dismiss('t1');
  assert.equal(actions.get('t1').pending, 'merge');
  settle(false);
  assert.equal(await merging, false);
  assert.deepEqual(actions.get('t1'), { pending: null, failed: { action: 'merge', message: 'boom' } });
  assert.equal(actions.get('t1'), actions.get('t1'));
  const again = actions.run('t1', 'changes', call);
  assert.deepEqual(actions.get('t1'), { pending: 'changes', failed: null });
  settle(true);
  assert.equal(await again, true);
  await actions.run('t1', 'run', () => Promise.reject(new Error('x')));
  actions.dismiss('t1');
  assert.deepEqual(actions.get('t1'), { pending: null, failed: null });
});

test('task actions are bounded, and one in flight is never forgotten', async () => {
  const actions = createTaskActions();
  void actions.run('t0', 'merge', () => new Promise(() => {}));
  for (let i = 1; i <= 300; i++) await actions.run(`t${i}`, 'run', () => Promise.reject(new Error(`e${i}`)));
  assert.equal(actions.get('t0').pending, 'merge');
  assert.equal(actions.get('t1').failed, null);
  assert.equal(actions.get('t300').failed?.message, 'e300');
});

test('requests: one at a time per key, and a failure stays with its key until dismissed or tried again', async () => {
  const requests = createRequests();
  let release!: (ok: boolean) => void;
  const call = () => new Promise<void>((resolve, reject) => (release = (ok) => (ok ? resolve() : reject(new Error('boom')))));
  const first = requests.run('merge:t1', call);
  assert.equal(await requests.run('merge:t1', call), false, 'refused while it runs');
  assert.equal(requests.anyPending('merge:'), true);
  assert.equal(requests.anyPending('run:'), false);
  requests.dismiss('merge:t1');
  assert.equal(requests.get('merge:t1').pending, true, 'a running call is not forgotten');
  release(false);
  assert.equal(await first, false);
  assert.deepEqual(requests.get('merge:t1'), { pending: false, error: 'boom' });
  assert.deepEqual(requests.get('merge:t2'), { pending: false, error: null });
  const again = requests.run('merge:t1', call);
  assert.equal(requests.get('merge:t1').error, null);
  release(true);
  assert.equal(await again, true);
  await requests.run('merge:t1', () => Promise.reject(new Error('x')));
  requests.dismiss('merge:t1');
  assert.equal(requests.get('merge:t1').error, null);
});

test('text drafts: what was sent is dropped only while nothing newer was typed', () => {
  const drafts = createTextDrafts();
  drafts.set('note:t1', 'first');
  drafts.set('note:t1', 'second');
  drafts.drop('note:t1', 'first');
  assert.equal(drafts.get('note:t1'), 'second');
  drafts.drop('note:t1', 'second');
  assert.equal(drafts.get('note:t1'), undefined);
});

test('a preference ignores values it does not know and works without storage', () => {
  const saved = new Map<string, string>([['k', 'nonsense']]);
  const storage = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) };
  const pref = createPref('k', ['a', 'b'], 'a', () => storage);
  assert.equal(pref.get(), 'a');
  pref.set('b');
  assert.equal(saved.get('k'), 'b');
  assert.equal(createPref('k', ['a', 'b'], 'a', () => storage).get(), 'b');
  const none = createPref<string>('k', null, '', () => {
    throw new Error('no storage');
  });
  assert.equal(none.get(), '');
  none.set('x');
  assert.equal(none.get(), 'x');
});

test('task pages: each comes back as it was left; visited tabs stay visited', () => {
  const pages = createTaskPages();
  assert.deepEqual(pages.get('t1').visited, ['summary']);
  pages.showTab('t1', 'code');
  pages.showTab('t1', 'summary');
  pages.keepScroll('t1', 'code', 120);
  pages.showTab('t2', 'timeline');
  assert.deepEqual([pages.get('t1').tab, pages.get('t1').visited], ['summary', ['summary', 'code']]);
  assert.deepEqual([pages.scrollOf('t1', 'code'), pages.scrollOf('t2', 'code')], [120, 0]);
  assert.equal(pages.get('t2').tab, 'timeline');
});

test('task pages keep what was opened or closed by hand, per page and bounded', () => {
  const pages = createTaskPages();
  const none = pages.folds('t1');
  pages.setFold('t1', 'file:a', true);
  pages.setFold('t2', 'file:a', false);
  assert.deepEqual([pages.folds('t1').get('file:a'), pages.folds('t2').get('file:a')], [true, false]);
  assert.equal(none.size, 0);
  assert.equal(pages.folds('t1'), pages.folds('t1'));
  for (let i = 0; i < 600; i++) pages.setFold('t1', `x${i}`, true);
  assert.equal(pages.folds('t1').size, 500);
  assert.equal(pages.folds('t1').has('file:a'), false);
});

test('a target shows its tab; only the newest one counts as reached', () => {
  const pages = createTaskPages();
  pages.goTo('t1', { tab: 'code', file: 'a.ts', side: 'additions', line: 3 });
  const first = pages.get('t1').target!;
  pages.goTo('t1', { tab: 'summary', section: 'comments' });
  pages.arrived('t1', first);
  assert.equal(pages.get('t1').target!.to.tab, 'summary');
  assert.equal(pages.get('t1').tab, 'summary');
  pages.arrived('t1', pages.get('t1').target!);
  assert.equal(pages.get('t1').target, null);
  pages.goTo('t1', { tab: 'code', file: 'a.ts', side: 'additions', line: 3 });
  pages.showTab('t1', 'timeline');
  assert.equal(pages.get('t1').target, null, 'picking another tab drops it');
});
