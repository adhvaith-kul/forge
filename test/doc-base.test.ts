import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlueprintDoc } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

function setup() {
  const { app, store } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'D', repoPath: '/tmp/al-docbase-nonexistent' });
  const save = async (body: object) => {
    const res = await app.request(`/api/projects/${project.id}/blueprint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'spec', slug: 'a', title: 'A', content: '# A', ...body }),
    });
    return { status: res.status, ...((await res.json()) as { doc: BlueprintDoc; code?: string; error?: string }) };
  };
  return { store, project, save };
}

test('a save names the version it was made from; when the doc moved on, nothing is written', async () => {
  const { store, save } = setup();
  const { doc } = await save({});
  assert.equal(doc.version, 1);
  const second = await save({ baseVersion: 1, content: '# two' });
  assert.deepEqual([second.status, second.doc.version], [201, 2]);
  for (const body of [{ baseVersion: 1, content: '# late' }, { baseVersion: 1, content: '# late', approve: true }, { baseVersion: 3, content: '# early' }]) {
    const refused = await save(body);
    assert.deepEqual([refused.status, refused.code], [409, 'DOC_CHANGED']);
    assert.match(refused.error!, /v2/);
  }
  const now = store.getBlueprintDoc(doc.id)!;
  assert.deepEqual([now.version, now.content, now.approvedVersion], [2, '# two', null]);
  assert.equal(store.listBlueprintVersions(doc.id).length, 2);
  // Knowingly on the version that is there now.
  const kept = await save({ baseVersion: 2, content: '# late', approve: true });
  assert.deepEqual([kept.doc.version, kept.doc.approvedVersion], [3, 3]);
});

test('creating a doc never overwrites one', async () => {
  const { store, project, save } = setup();
  const { doc } = await save({});
  const again = await save({ content: '# other' });
  assert.deepEqual([again.status, again.code], [409, 'DOC_EXISTS']);
  assert.equal(store.getBlueprintDoc(doc.id)!.content, '# A');
  assert.equal((await save({ kind: 'design' })).status, 201, 'another kind is another doc');
  const missing = await save({ slug: 'none', baseVersion: 1 });
  assert.deepEqual([missing.status, missing.code], [409, 'DOC_CHANGED']);
  assert.equal(store.listBlueprintDocs(project.id).length, 2);
  for (const baseVersion of [0, -1, 1.5, '1', null]) assert.equal((await save({ baseVersion })).status, 400, String(baseVersion));
  assert.equal((await save({ kind: 'nope' })).status, 400);
});

test('two editors of one version: the second one is told', async () => {
  const { save, store } = setup();
  await save({});
  const results = await Promise.all([save({ baseVersion: 1, content: '# x' }), save({ baseVersion: 1, content: '# y' })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(store.getBlueprintDoc(results.find((r) => r.status === 201)!.doc.id)!.version, 2);
});
