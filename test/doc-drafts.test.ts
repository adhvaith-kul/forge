import assert from 'node:assert/strict';
import test from 'node:test';
import { docBlocked, runDocOp, runSync, subscribeBlueprintOps, syncBlocked } from '../apps/web/src/shell/blueprintOps.ts';
import { dropDocDraft, failDocDraft, getDocDraft, keepDocDraft, subscribeDocDrafts } from '../apps/web/src/shell/docDrafts.ts';

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('an unsaved document edit is kept per document until it is dropped, and views are told', () => {
  let changes = 0;
  const stop = subscribeDocDrafts(() => changes++);
  assert.equal(getDocDraft('a'), undefined);
  keepDocDraft('a', { content: 'one', baseVersion: 1 });
  keepDocDraft('b', { content: 'two', baseVersion: 4 });
  keepDocDraft('a', { content: 'one more', baseVersion: 1 });
  assert.deepEqual(getDocDraft('a'), { content: 'one more', baseVersion: 1 });
  dropDocDraft('a');
  assert.equal(getDocDraft('a'), undefined);
  assert.deepEqual(getDocDraft('b'), { content: 'two', baseVersion: 4 });
  dropDocDraft('b');
  assert.equal(changes, 5);
  dropDocDraft('b');
  assert.equal(changes, 5, 'nothing dropped, nothing reported');
  stop();
});

test('a finished save clears only the draft it saved', () => {
  keepDocDraft('a', { content: 'saved text', baseVersion: 1 });
  const saved = getDocDraft('a')!;
  keepDocDraft('a', { content: 'typed later', baseVersion: 1 });
  dropDocDraft('a', saved);
  assert.equal(getDocDraft('a')?.content, 'typed later');
  failDocDraft('a', saved, 'too late to matter');
  assert.equal(getDocDraft('a')?.saveError, undefined);

  const latest = getDocDraft('a')!;
  failDocDraft('a', latest, 'server down');
  assert.deepEqual(getDocDraft('a'), { content: 'typed later', baseVersion: 1, saveError: 'server down' });
  dropDocDraft('a', getDocDraft('a')!);
  assert.equal(getDocDraft('a'), undefined);
});

test('Blueprint mutations: one per document, and Sync excludes them all, in every view of the project', async () => {
  let changes = 0;
  const stop = subscribeBlueprintOps(() => changes++);
  const save = deferred();
  const saving = runDocOp('p1', 'd1', () => save.promise);
  assert.equal(changes, 1);
  assert.equal(docBlocked('p1', 'd1'), true);
  assert.equal(docBlocked('p1', 'd2'), false, 'another document is free');
  assert.equal(docBlocked('p2', 'd1'), false, 'another project is free');
  assert.equal(syncBlocked('p1'), true);
  await assert.rejects(runDocOp('p1', 'd1', async () => {}), /being saved/);
  await assert.rejects(runSync('p1', async () => {}), /being saved/);

  const other = deferred();
  const savingOther = runDocOp('p1', 'd2', () => other.promise);
  save.resolve();
  await saving;
  assert.equal(docBlocked('p1', 'd1'), false);
  assert.equal(syncBlocked('p1'), true, 'the other document is still saving');
  other.reject(new Error('boom'));
  await assert.rejects(savingOther, /boom/);
  assert.equal(syncBlocked('p1'), false, 'a failed save releases its lock');

  const sync = deferred();
  const syncing = runSync('p1', () => sync.promise);
  assert.equal(docBlocked('p1', 'd1'), true);
  assert.equal(docBlocked('p1', 'd2'), true);
  sync.resolve();
  await syncing;
  assert.equal(docBlocked('p1', 'd1'), false);
  stop();
});
