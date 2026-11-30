import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommentDrafts, draftKey, hasDraftText, type CommentLines } from '../apps/web/src/shell/commentDrafts.ts';
import { createKeyedLoads } from '../apps/web/src/shell/keyedLoads.ts';
import { createPref } from '../apps/web/src/shell/prefs.ts';
import { createRequests } from '../apps/web/src/shell/requests.ts';
import { createTaskPages } from '../apps/web/src/shell/taskPages.ts';
import { createTextDrafts } from '../apps/web/src/shell/textDrafts.ts';

const tick = () => new Promise((r) => setImmediate(r));

/** Loads whose answers the test gives, in any order. */
function heldLoads(max = 10) {
  const calls: Array<{ key: string; ok: (v: string) => void; fail: (m: string) => void }> = [];
  const loads = createKeyedLoads<string>(
    (key) => new Promise((resolve, reject) => calls.push({ key, ok: resolve, fail: (m) => reject(new Error(m)) })),
    max,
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

const at = (line: number, start = line): CommentLines => ({ file: 'a.ts', side: 'additions', lineStart: start, lineEnd: line });

test('comment drafts are kept per task, file, side and line', () => {
  const drafts = createCommentDrafts();
  drafts.begin('t1', at(3), 'three');
  drafts.begin('t1', { ...at(3), side: 'deletions' }, 'old three');
  drafts.begin('t2', at(3), 'three');
  drafts.edit('t1', draftKey(at(3)), 'hello');
  assert.deepEqual(drafts.list('t1').map((d) => [d.side, d.body]), [
    ['additions', 'hello'],
    ['deletions', ''],
  ]);
  assert.deepEqual(drafts.list('t2').map((d) => d.body), ['']);
  assert.equal(drafts.list('t1'), drafts.list('t1'));
});

test('beginning again on a line keeps the text and takes the new range', () => {
  const drafts = createCommentDrafts();
  drafts.begin('t1', at(5), 'five');
  drafts.edit('t1', draftKey(at(5)), 'typed');
  drafts.begin('t1', at(5, 3), 'three\nfour\nfive');
  assert.deepEqual(drafts.list('t1').map((d) => [d.lineStart, d.lineEnd, d.body, d.excerpt]), [[3, 5, 'typed', 'three\nfour\nfive']]);
});

test('a draft being saved cannot change; a failure keeps the text and says why', () => {
  const drafts = createCommentDrafts();
  const key = draftKey(at(5));
  drafts.begin('t1', at(5), 'five');
  assert.equal(drafts.send('t1', key), null, 'nothing to send');
  drafts.edit('t1', key, 'text');
  const sent = drafts.send('t1', key);
  assert.equal(sent?.body, 'text');
  assert.equal(drafts.send('t1', key), null, 'already being sent');
  drafts.edit('t1', key, 'newer');
  drafts.begin('t1', at(5, 2), 'other');
  assert.deepEqual([drafts.get('t1', key)!.body, drafts.get('t1', key)!.lineStart], ['text', 5]);
  drafts.failed('t1', key, { message: 'boom', diffChanged: false });
  assert.deepEqual([drafts.get('t1', key)!.error, drafts.get('t1', key)!.saving], ['boom', false]);
  drafts.edit('t1', key, 'newer');
  assert.equal(drafts.get('t1', key)!.error, null);
});

test('"the diff changed" stays with the draft until the diff is loaded again', () => {
  const drafts = createCommentDrafts();
  const key = draftKey(at(5));
  drafts.begin('t1', at(5), 'five');
  drafts.edit('t1', key, 'text');
  drafts.send('t1', key);
  drafts.failed('t1', key, { message: 'changed', diffChanged: true });
  drafts.edit('t1', key, 'more text');
  assert.deepEqual([drafts.get('t1', key)!.diffChanged, drafts.get('t1', key)!.body], [true, 'more text']);
  drafts.diffReloaded('t1');
  assert.deepEqual([drafts.get('t1', key)!.diffChanged, drafts.get('t1', key)!.body], [false, 'more text']);
});

test('drafts are bounded per task: empty ones make room, typed ones never go', () => {
  const drafts = createCommentDrafts();
  for (let line = 1; line <= 50; line++) drafts.begin('t1', at(line), `${line}`);
  drafts.edit('t1', draftKey(at(7)), 'keep');
  assert.equal(drafts.begin('t1', at(51), '51'), true);
  assert.deepEqual(drafts.list('t1').map((d) => d.lineEnd), [7, 51]);
  for (let line = 52; line <= 99; line++) drafts.begin('t1', at(line), `${line}`);
  for (const d of drafts.list('t1')) drafts.edit('t1', draftKey(d), 'x');
  assert.equal(drafts.begin('t1', at(200), '200'), false);
  assert.equal(drafts.list('t1').length, 50);
});

test('hasDraftText: only text (or a draft being saved) counts', () => {
  const drafts = createCommentDrafts();
  drafts.begin('t1', at(1), '1');
  assert.equal(hasDraftText(drafts.list('t1')), false);
  drafts.edit('t1', draftKey(at(1)), '  ');
  assert.equal(hasDraftText(drafts.list('t1')), false);
  drafts.edit('t1', draftKey(at(1)), 'x');
  assert.equal(hasDraftText(drafts.list('t1')), true);
  drafts.drop('t1', draftKey(at(1)));
  assert.deepEqual(drafts.list('t1'), []);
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
