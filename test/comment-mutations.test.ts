import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReviewComment } from '#shared';
import { ApiError } from '../apps/web/src/api.ts';
import { commentKey, createCommentMutations } from '../apps/web/src/pr/commentMutations.ts';
import { createCommentDrafts } from '../apps/web/src/shell/commentDrafts.ts';
import { createKeyedLoads } from '../apps/web/src/shell/keyedLoads.ts';
import { createRequests } from '../apps/web/src/shell/requests.ts';
import { createTextDrafts } from '../apps/web/src/shell/textDrafts.ts';

const tick = () => new Promise((r) => setImmediate(r));

function comment(id: string, over: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id, projectId: 'p', taskId: 't1', baseSha: 'b1', headSha: 'h1', file: 'a.ts', side: 'additions', lineStart: 1, lineEnd: 1, excerpt: 'x',
    body: id, authorId: 'human:local', status: 'open', sentRun: null, firstSentRun: null, createdAt: '', updatedAt: '', ...over,
  };
}

interface Call<T> {
  what: string;
  ok: (v: T) => void;
  fail: (e: Error) => void;
}

/** Every request is held until the test answers it. */
function fixture() {
  const lists: Array<Call<ReviewComment[]>> = [];
  const writes: Array<Call<unknown>> = [];
  const held = <T>(calls: Array<Call<T>>, what: string) => new Promise<T>((ok, fail) => calls.push({ what, ok, fail }));
  const comments = createKeyedLoads<ReviewComment[]>((taskId) => held(lists, taskId), { max: 10 });
  let ids = 0;
  const drafts = createCommentDrafts({
    storage: () => ({ getItem: () => null, setItem: () => {} }),
    newId: () => `d${(ids += 1)}`,
    now: () => 1,
  });
  const texts = createTextDrafts();
  const requests = createRequests();
  const api = {
    createComment: (taskId: string, input: object) => held(writes, `create ${taskId} ${JSON.stringify(input)}`),
    updateComment: (id: string, patch: object) => held(writes, `update ${id} ${JSON.stringify(patch)}`),
    deleteComment: (id: string) => held(writes, `delete ${id}`),
  };
  const mutations = createCommentMutations({ api, comments, drafts, texts, requests });
  const draft = () => {
    const id = drafts.begin({ taskId: 't1', baseSha: 'b1', headSha: 'h1', file: 'a.ts', side: 'additions', lineStart: 1, lineEnd: 2, excerpt: 'x\ny' });
    drafts.edit(id, ' why ');
    return id;
  };
  const load = async (list: ReviewComment[]) => {
    const done = comments.load('t1');
    lists.pop()!.ok(list);
    await done;
  };
  const shown = () => comments.get('t1').value?.map((c) => `${c.id}:${c.status}:${c.body}`);
  return { comments, drafts, texts, requests, mutations, lists, writes, draft, load, shown };
}

test('a new comment is shown when the list has it, and its draft is busy until then', async () => {
  const f = fixture();
  await f.load([comment('a')]);
  const id = f.draft();
  let gone = 0;
  const sending = f.mutations.send(id, () => (gone += 1));
  assert.equal(f.writes[0]!.what, `create t1 ${JSON.stringify({ baseSha: 'b1', headSha: 'h1', file: 'a.ts', side: 'additions', lineStart: 1, lineEnd: 2, body: 'why' })}`);
  f.writes[0]!.ok({ comment: comment('new', { body: 'from the answer' }) });
  await tick();
  assert.deepEqual(f.shown(), ['a:open:a'], 'the answer is not merged into the list');
  assert.deepEqual([f.drafts.get(id)!.saving, gone], [true, 0]);
  f.lists[0]!.ok([comment('a'), comment('new', { body: 'why' })]);
  await sending;
  assert.deepEqual(f.shown(), ['a:open:a', 'new:open:why']);
  assert.deepEqual([f.drafts.get(id), gone], [undefined, 1]);
});

test('a comment that was made is never sent again, also when the list cannot be read', async () => {
  const f = fixture();
  await f.load([]);
  const id = f.draft();
  const sending = f.mutations.send(id, () => {});
  f.writes[0]!.ok({});
  await tick();
  f.lists[0]!.fail(new Error('offline'));
  await sending;
  assert.equal(f.drafts.get(id), undefined);
  assert.deepEqual([f.shown(), f.comments.get('t1').error], [[], 'offline']);
});

test('a refused comment keeps its text and the list as it is', async () => {
  const f = fixture();
  await f.load([comment('a')]);
  const id = f.draft();
  const sending = f.mutations.send(id, () => assert.fail('nothing was saved'));
  f.writes[0]!.fail(new ApiError('changed', 409, 'DIFF_CHANGED'));
  await sending;
  assert.deepEqual([f.drafts.get(id)!.body, f.drafts.get(id)!.saving, f.drafts.get(id)!.diffChanged], [' why ', false, true]);
  assert.deepEqual([f.shown(), f.lists.length], [['a:open:a'], 0]);
});

test('a list asked for before the change never hides it, whichever answer comes last', async () => {
  for (const order of ['older first', 'older last']) {
    const f = fixture();
    await f.load([comment('a')]);
    const older = f.comments.load('t1'); // asked for before
    const resolving = f.mutations.setStatus(comment('a'), 'resolved');
    f.writes[0]!.ok({ comment: comment('a', { status: 'resolved' }) });
    await tick();
    assert.equal(f.lists.length, 2);
    const [before, after] = f.lists;
    if (order === 'older first') before!.ok([comment('a')]);
    after!.ok([comment('a', { status: 'resolved' })]);
    await resolving;
    if (order === 'older last') before!.ok([comment('a')]);
    await older;
    assert.deepEqual(f.shown(), ['a:resolved:a'], order);
  }
});

test('a newer list that is already there is not replaced by the one loaded after the change', async () => {
  const f = fixture();
  await f.load([comment('a')]);
  const removing = f.mutations.remove(comment('a'));
  f.writes[0]!.ok({ ok: true });
  await tick();
  const newer = f.comments.load('t1'); // e.g. announced by the server
  f.lists[1]!.ok([comment('b')]);
  await newer;
  f.lists[0]!.ok([]);
  await removing;
  assert.deepEqual(f.shown(), ['b:open:b']);
});

test('a comment is busy until the list has its change; another one is not', async () => {
  const f = fixture();
  await f.load([comment('a'), comment('b')]);
  f.texts.set(commentKey('a'), 'edited');
  const saving = f.mutations.saveEdit(comment('a'));
  const busy = (id: string) => f.requests.get(commentKey(id)).pending;
  assert.deepEqual([busy('a'), busy('b')], [true, false]);
  f.writes[0]!.ok({ comment: comment('a', { body: 'edited' }) });
  await tick();
  assert.deepEqual([busy('a'), f.texts.get(commentKey('a')), f.shown()![0]], [true, 'edited', 'a:open:a']);
  f.lists[0]!.ok([comment('a', { body: 'edited' }), comment('b')]);
  await saving;
  assert.deepEqual([busy('a'), f.texts.get(commentKey('a')), f.shown()![0]], [false, undefined, 'a:open:edited']);

  // Refused: not busy any more, the text stays, and the reason is the comment's.
  f.texts.set(commentKey('b'), 'mine');
  const refused = f.mutations.saveEdit(comment('b'));
  f.writes[1]!.fail(new Error('sent already'));
  await refused;
  assert.deepEqual([f.requests.get(commentKey('b')), f.texts.get(commentKey('b'))], [{ pending: false, error: 'sent already' }, 'mine']);
});

test('deleting a comment takes it and its unsaved edit away once the list says so', async () => {
  const f = fixture();
  await f.load([comment('a')]);
  f.texts.set(commentKey('a'), 'unsaved');
  const removing = f.mutations.remove(comment('a'));
  f.writes[0]!.ok({ ok: true });
  await tick();
  assert.deepEqual([f.shown(), f.texts.get(commentKey('a'))], [['a:open:a'], 'unsaved']);
  f.lists[0]!.ok([]);
  await removing;
  assert.deepEqual([f.shown(), f.texts.get(commentKey('a'))], [[], undefined]);
});
