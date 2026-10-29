import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';
import { Roadmap, derive, type Actor } from '../server/core/roadmap.ts';
import { boot } from './app-helpers.ts';

const owner: Actor = { kind: 'owner' };
const model = (discussionId = 'd1', participantId = 'gpt'): Actor => ({ kind: 'model', participantId, discussionId, runId: 'r1' });
function fresh() {
  const db = openDb(':memory:');
  const p = new Store(db).createProject({ name: 'Learning Platform' });
  return { rm: new Roadmap(db), pid: p.id, db };
}
/** Phase 1 › Feature A › {step1, step2}; Phase 2 › Feature B */
function seed() {
  const t = fresh();
  const p1 = t.rm.add(t.pid, owner, { level: 'phase', title: 'Foundations' });
  const fa = t.rm.add(t.pid, owner, { parentId: p1.id, level: 'feature', title: 'Question bank' });
  const sa = t.rm.add(t.pid, owner, { parentId: fa.id, level: 'subfeature', title: 'Versioning' });
  const s1 = t.rm.add(t.pid, owner, { parentId: sa.id, level: 'step', title: 'Immutable versions' });
  const s2 = t.rm.add(t.pid, owner, { parentId: sa.id, level: 'step', title: 'Rubric versioning' });
  const p2 = t.rm.add(t.pid, owner, { level: 'phase', title: 'Scoring' });
  const fb = t.rm.add(t.pid, owner, { parentId: p2.id, level: 'feature', title: 'Scoring API' });
  return { ...t, p1, fa, sa, s1, s2, p2, fb };
}

test('derived status rules for parents', () => {
  assert.equal(derive(['dropped', 'dropped']), 'dropped');
  assert.equal(derive(['done', 'dropped']), 'done');
  assert.equal(derive(['done', 'planned']), 'in_progress');
  assert.equal(derive(['in_review', 'planned']), 'in_progress');
  assert.equal(derive(['specified', 'ready']), 'specified');
  assert.equal(derive(['ready', 'dropped']), 'ready');
});

test('levels nest exactly one step down; tree has derived statuses and progress', () => {
  const t = seed();
  assert.throws(() => t.rm.add(t.pid, owner, { parentId: t.p1.id, level: 'step', title: 'x' }), /children of a phase are features/);
  assert.throws(() => t.rm.add(t.pid, owner, { level: 'feature', title: 'x' }), /Top-level items must be phases/);
  t.rm.setStatus(t.s1.id, owner, 'done');
  const [p1] = t.rm.tree(t.pid);
  assert.equal(p1.derived, true);
  assert.equal(p1.effectiveStatus, 'in_progress');
  assert.deepEqual(p1.progress, { done: 1, total: 2 });
  assert.throws(() => t.rm.setStatus(t.sa.id, owner, 'done'), /derived from them/);
  t.rm.setStatus(t.s2.id, owner, 'dropped');
  assert.equal(t.rm.tree(t.pid)[0].effectiveStatus, 'done');
  assert.deepEqual(t.rm.tree(t.pid)[0].progress, { done: 1, total: 1 });
});

test('discussion models: add/edit planned work, mark specified only with acceptance + spec link, never Ready/Done/Dropped', () => {
  const t = seed();
  const m = model();
  const f = t.rm.add(t.pid, m, { parentId: t.p2.id, level: 'feature', title: 'Re-scoring job' });
  assert.equal(f.status, 'planned');
  assert.throws(() => t.rm.add(t.pid, m, { parentId: t.p2.id, level: 'feature', title: 'x', status: 'ready' }), /start as planned/);
  assert.throws(() => t.rm.setStatus(f.id, m, 'specified'), /acceptance criteria/);
  t.rm.update(f.id, m, { acceptance: ['Re-scores keep the original score'] });
  assert.throws(() => t.rm.setStatus(f.id, m, 'specified'), /spec section/);
  t.rm.addLink(f.id, m, { type: 'spec', ref: 'art_1', section: 'Scoring', version: 3 });
  assert.equal(t.rm.setStatus(f.id, m, 'specified').status, 'specified');
  for (const s of ['ready', 'in_progress', 'done', 'dropped'] as const) assert.throws(() => t.rm.setStatus(f.id, m, s), /owner/);
  assert.equal(t.rm.setStatus(f.id, m, 'planned').status, 'planned');
  t.rm.setStatus(f.id, owner, 'ready');
  assert.throws(() => t.rm.update(f.id, m, { title: 'renamed' }), /because it is ready/);
  assert.throws(() => t.rm.move(f.id, m, { afterId: null }), /because it is ready/);
  assert.throws(() => t.rm.addLink(f.id, m, { type: 'pr', ref: 'x' }), /Only the orchestrator/);
});

test('model deletes only its own planned leaf items from the same discussion', () => {
  const t = seed();
  const mine = t.rm.add(t.pid, model('d1'), { parentId: t.p2.id, level: 'feature', title: 'Mine' });
  assert.throws(() => t.rm.delete(mine.id, model('d2')), /only planned items they created in this discussion/);
  assert.throws(() => t.rm.delete(t.fb.id, model('d1')), /only planned items they created/);
  t.rm.delete(mine.id, model('d1'));
  assert.equal(t.rm.item(mine.id)!.deletedAt !== null, true);
});

test('orchestrator moves items only along the pipeline, Done only with evidence', () => {
  const t = seed();
  const o: Actor = { kind: 'orchestrator', runId: 'w1' };
  assert.throws(() => t.rm.setStatus(t.s1.id, o, 'in_progress'), /cannot move an item from planned/);
  t.rm.setStatus(t.s1.id, owner, 'ready');
  t.rm.setStatus(t.s1.id, o, 'in_progress');
  t.rm.setStatus(t.s1.id, o, 'in_review');
  assert.throws(() => t.rm.setStatus(t.s1.id, o, 'done'), /evidence/);
  assert.equal(t.rm.setStatus(t.s1.id, o, 'done', 'merged', { mergeCommit: 'abc123', checksPassed: true }).status, 'done');
  assert.throws(() => t.rm.add(t.pid, o, { parentId: t.p1.id, level: 'feature', title: 'x' }), /only add steps/);
  assert.equal(t.rm.add(t.pid, o, { parentId: t.sa.id, level: 'step', title: 'Implementation sub-task' }).level, 'step');
});

test('undo applies the inverse as a new event; refused if the item changed afterwards; delete undo restores sub-items', () => {
  const t = seed();
  t.rm.update(t.fa.id, owner, { title: 'Question library' }, 'rename');
  const evs = t.rm.events(t.pid);
  const rename = evs.at(-1)!;
  t.rm.undo(rename.id);
  assert.equal(t.rm.item(t.fa.id)!.title, 'Question bank');
  assert.throws(() => t.rm.undo(rename.id), /already undone/);

  t.rm.setStatus(t.s1.id, owner, 'ready');
  const statusEv = t.rm.events(t.pid).at(-1)!;
  t.rm.update(t.s1.id, owner, { summary: 'later change' });
  assert.throws(() => t.rm.undo(statusEv.id), /changed afterwards/);

  t.rm.delete(t.sa.id, owner);
  assert.equal(t.rm.tree(t.pid)[0].children[0].children.length, 0);
  const del = t.rm.events(t.pid).filter(e => e.action === 'delete' && e.itemId === t.sa.id)[0];
  t.rm.undo(del.id);
  assert.equal(t.rm.tree(t.pid)[0].children[0].children[0].children.length, 2, 'steps restored with their subfeature');
  // History is append-only.
  assert.ok(t.rm.events(t.pid).some(e => e.action === 'restore'));
});

test('Next up: in progress, then in review, then ready with dependencies done, then specified', () => {
  const t = seed();
  const s3 = t.rm.add(t.pid, owner, { parentId: t.fb.id, level: 'subfeature', title: 'API surface' });
  const st = t.rm.add(t.pid, owner, { parentId: s3.id, level: 'step', title: 'Endpoint' });
  t.rm.setStatus(t.s2.id, owner, 'specified');
  t.rm.setStatus(st.id, owner, 'ready');
  t.rm.update(st.id, owner, { dependsOn: [t.s1.id] });
  t.rm.setStatus(t.s1.id, owner, 'in_review');
  assert.deepEqual(t.rm.nextUp(t.pid).map(n => n.title), ['Immutable versions', 'Rubric versioning'], 'ready item waits for its dependency');
  t.rm.setStatus(t.s1.id, owner, 'done');
  assert.deepEqual(t.rm.nextUp(t.pid).map(n => n.title), ['Endpoint', 'Rubric versioning']);
});

test('through the app: model tool calls update the roadmap live, messages carry a change summary, briefing shows the outline, projects stay separate', async () => {
  let phaseId = '';
  const t = await boot(async (who, req) => {
    const last = req.input.at(-1)!.text;
    if (last.includes('plan the roadmap')) {
      const out = (await req.executeTool!({ id: 'a', name: 'roadmap_add_item', arguments: { level: 'phase', title: 'Assessment engine', reason: 'agreed scope' } })).output;
      phaseId = out.match(/\[(rm_[0-9a-z]+)\]/)![1];
      await req.executeTool!({ id: 'b', name: 'roadmap_add_item', arguments: { level: 'feature', parent_id: phaseId, title: 'Versioned questions', reason: 'from spec' } });
      await req.executeTool!({ id: 'c', name: 'roadmap_add_item', arguments: { level: 'feature', parent_id: phaseId, title: 'Scoring API', reason: 'from spec' } });
      const refused = (await req.executeTool!({ id: 'd', name: 'roadmap_set_status', arguments: { item_id: phaseId, status: 'specified', reason: 'x' } })).output;
      assert.match(refused, /derived from them/);
      return { text: 'Added the assessment engine phase with two features to the roadmap.' };
    }
    return { text: 'ok' };
  });
  const seen: string[] = [];
  t.app.bus.subscribe(e => { if (e.event.type === 'roadmap.updated') seen.push(e.event.projectId); });
  try {
    await t.say('@GPT plan the roadmap');
    assert.ok(seen.length >= 3);
    const rm = (await t.api(`/projects/${t.project.id}/roadmap`)).body;
    assert.deepEqual(rm.tree[0].children.map((c: any) => c.title), ['Versioned questions', 'Scoring API']);
    assert.equal(rm.unseen.length, 3);
    const msg = (await t.api(`/discussions/${t.discussion.id}`)).body.messages.find((m: any) => m.authorKind === 'agent');
    assert.deepEqual(msg.meta.roadmapChanges, { count: 3, summary: 'added 1 phase, added 2 features' });
    await t.api(`/projects/${t.project.id}/roadmap/seen`, { method: 'POST', body: {} });
    assert.equal((await t.api(`/projects/${t.project.id}/roadmap`)).body.unseen.length, 0);
    // Owner marks a feature ready; undo through the API.
    const fid = rm.tree[0].children[0].id;
    await t.api(`/roadmap/items/${fid}/status`, { method: 'POST', body: { status: 'ready' } });
    const ev = (await t.api(`/projects/${t.project.id}/roadmap/events`)).body.events.at(-1);
    await t.api(`/roadmap/events/${ev.id}/undo`, { method: 'POST', body: {} });
    assert.equal((await t.api(`/projects/${t.project.id}/roadmap`)).body.tree[0].children[0].status, 'planned');
    // Briefing for the next discussion includes the outline.
    await t.say('@Claude hi');
    assert.match(t.claude.calls.at(-1)!.req.input.map(i => i.text).join('\n'), /## Roadmap[\s\S]*Assessment engine[\s\S]*Versioned questions/);
    // Another project has its own empty roadmap.
    const other = (await t.api('/projects', { method: 'POST', body: { name: 'Billing' } })).body;
    assert.equal((await t.api(`/projects/${other.id}/roadmap`)).body.tree.length, 0);
    assert.equal((await t.api(`/roadmap/items/${phaseId}/move`, { method: 'POST', body: { parentId: null, afterId: null } })).status, 200);
  } finally { await t.close(); }
});
