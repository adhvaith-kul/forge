import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';
import { Roadmap, derive, stageOf, type Actor } from '../server/core/roadmap.ts';
import { Artifacts } from '../server/core/artifacts.ts';
import { boot } from './app-helpers.ts';

const owner: Actor = { kind: 'owner' };
const model = (discussionId = 'd1', participantId = 'gpt'): Actor => ({ kind: 'model', participantId, discussionId, runId: 'r1' });
function fresh() {
  const db = openDb(':memory:');
  const p = new Store(db).createProject({ name: 'Learning Platform' });
  const artifacts = new Artifacts(db);
  // An approved spec document every gated test can link to.
  const spec = artifacts.create({ projectId: p.id, title: 'Spec', content: '# Spec\n\n## Scoring\n\nScores are stored.\n', authorKind: 'owner' });
  artifacts.approveVersion(spec.version.id);
  const rm = new Roadmap(db);
  /** Owner: acceptance criteria + a link to the approved spec, so the item passes the specified/ready gates. */
  const prep = (id: string) => {
    rm.update(id, owner, { acceptance: ['works'] });
    rm.addLink(id, owner, { type: 'spec', ref: spec.artifact.id, section: 'Scoring', version: 1 });
  };
  return { rm, pid: p.id, db, artifacts, specId: spec.artifact.id, prep };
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
  t.prep(t.s1.id);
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
  t.rm.addLink(f.id, m, { type: 'spec', ref: t.specId, section: 'Scoring', version: 1 });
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
  t.prep(t.s1.id);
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

  t.prep(t.s1.id);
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
  for (const id of [t.s1.id, t.s2.id, st.id]) t.prep(id);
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
    // The discussion pane's Roadmap tab: only the changes made in this discussion.
    const inDiscussion = (await t.api(`/projects/${t.project.id}/roadmap/events?discussion=${t.discussion.id}`)).body.events;
    assert.equal(inDiscussion.length, 3);
    assert.ok(inDiscussion.every((e: any) => e.discussionId === t.discussion.id));
    assert.equal((await t.api(`/projects/${t.project.id}/roadmap/events?discussion=d_none`)).body.events.length, 0);
    await t.api(`/projects/${t.project.id}/roadmap/seen`, { method: 'POST', body: {} });
    assert.equal((await t.api(`/projects/${t.project.id}/roadmap`)).body.unseen.length, 0);
    // Owner: Ready is gated (no spec approved yet, with a specific refusal); the audited override works; undo through the API.
    const fid = rm.tree[0].children[0].id;
    const refused = await t.api(`/roadmap/items/${fid}/status`, { method: 'POST', body: { status: 'ready' } });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /Can't mark "Versioned questions" Ready yet: it needs acceptance criteria and a link to its spec section/);
    assert.deepEqual((await t.api(`/roadmap/items/${fid}/gate?status=ready`)).body.missing, ['acceptance criteria', 'a link to its spec section']);
    assert.equal((await t.api(`/roadmap/items/${fid}/ready-override`, { method: 'POST', body: {} })).status, 400, 'a reason is required');
    assert.equal((await t.api(`/roadmap/items/${fid}/ready-override`, { method: 'POST', body: { reason: 'Prototype spike' } })).body.status, 'ready');
    const ev = (await t.api(`/projects/${t.project.id}/roadmap/events`)).body.events.at(-1);
    assert.equal(ev.action, 'ready_override');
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

test('owner over HTTP: Delete returns its event and Undo restores the item with its sub-items (B2); Move to another parent of the same level (B1)', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    const add = async (b: Record<string, unknown>) => (await t.api(`/projects/${t.project.id}/roadmap/items`, { method: 'POST', body: b })).body;
    const p1 = await add({ level: 'phase', title: 'One' });
    const p2 = await add({ level: 'phase', title: 'Two' });
    const f = await add({ level: 'feature', title: 'Feature', parentId: p1.id });
    const step = await add({ level: 'subfeature', title: 'Sub', parentId: f.id });
    const tree = async () => (await t.api(`/projects/${t.project.id}/roadmap`)).body.tree;

    const del = await t.api(`/roadmap/items/${f.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.match(del.body.eventId, /^rme_/);
    assert.equal((await tree())[0].children.length, 0);
    const undo = await t.api(`/roadmap/events/${del.body.eventId}/undo`, { method: 'POST', body: {} });
    assert.equal(undo.status, 200);
    assert.deepEqual((await tree())[0].children.map((c: any) => [c.title, c.children.map((x: any) => x.title)]), [['Feature', ['Sub']]]);

    // Move to: under another parent of the same level as its current one, appended after that parent's last child.
    assert.equal((await t.api(`/roadmap/items/${f.id}/move`, { method: 'POST', body: { parentId: p2.id, afterId: null } })).status, 200);
    assert.deepEqual((await tree()).map((p: any) => p.children.map((c: any) => c.title)), [[], ['Feature']]);
    const wrong = await t.api(`/roadmap/items/${step.id}/move`, { method: 'POST', body: { parentId: p1.id, afterId: null } });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.error, /only move under a parent of the same level/);
  } finally { await t.close(); }
});

test('gates: specified needs acceptance + spec link; Ready needs the spec approved; refusals list what is missing', () => {
  const t = seed();
  const draft = t.artifacts.create({ projectId: t.pid, title: 'Draft spec', content: '# Draft\n', authorKind: 'owner' });
  assert.throws(() => t.rm.setStatus(t.s1.id, owner, 'specified'), /needs acceptance criteria and a link to its spec section/);
  t.rm.update(t.s1.id, owner, { acceptance: ['a'] });
  t.rm.addLink(t.s1.id, owner, { type: 'spec', ref: draft.artifact.id });
  t.rm.setStatus(t.s1.id, owner, 'specified');
  assert.throws(() => t.rm.setStatus(t.s1.id, owner, 'ready'), /Can't mark "Immutable versions" Ready yet: it needs an approved version of the spec "Draft spec"/);
  assert.throws(() => t.rm.setStatus(t.s1.id, owner, 'done'), /an approved version of the spec/, 'skipping past Ready is gated too');
  t.artifacts.approveVersion(draft.version.id);
  const r = t.rm.setStatus(t.s1.id, owner, 'ready');
  assert.equal(r.status, 'ready');
  const ev = t.rm.events(t.pid).at(-1)!;
  assert.deepEqual(ev.evidence.specApproved, [{ document: draft.artifact.id, version: 1 }], 'the approval relied on is recorded');
  // Backward moves and dropping are never gated.
  assert.equal(t.rm.setStatus(t.s1.id, owner, 'planned').status, 'planned');
  assert.equal(t.rm.setStatus(t.s2.id, owner, 'dropped').status, 'dropped');
  // New items start planned: they cannot have the approvals a later status needs.
  assert.throws(() => t.rm.add(t.pid, owner, { parentId: t.sa.id, level: 'step', title: 'x', status: 'ready' }), /New items start as planned/);
});

test('UI items pass through designed: a design link to an approved design document; models may set designed, never Ready', () => {
  const t = seed();
  const m = model();
  t.prep(t.s1.id);
  t.rm.update(t.s1.id, m, { hasUi: true });
  assert.equal(t.rm.item(t.s1.id)!.hasUi, true);
  t.rm.setStatus(t.s1.id, m, 'specified');
  assert.equal(t.rm.tree(t.pid)[0].children[0].children[0].children[0].stage, 'design', 'specified + UI → Design stage');
  assert.throws(() => t.rm.setStatus(t.s1.id, owner, 'ready'), /needs to be designed first \(it has a UI\)/);
  assert.throws(() => t.rm.setStatus(t.s1.id, m, 'designed'), /needs a link to its design/);
  // A spec document is not a design document.
  t.rm.addLink(t.s1.id, m, { type: 'design', ref: t.specId });
  assert.throws(() => t.rm.setStatus(t.s1.id, m, 'designed'), /needs a design document \("Spec" is a spec document\)/);
  const design = t.artifacts.create({ projectId: t.pid, title: 'Scoring screens', kind: 'design', content: '# Screens\n', authorKind: 'agent' });
  t.rm.addLink(t.s1.id, m, { type: 'design', ref: design.artifact.id });
  assert.throws(() => t.rm.setStatus(t.s1.id, m, 'designed'), /needs an approved version of the design "Scoring screens"/);
  t.artifacts.approveVersion(design.version.id);
  const d = t.rm.setStatus(t.s1.id, m, 'designed');
  assert.equal(d.status, 'designed');
  assert.equal(d.links.find(l => l.ref === design.artifact.id)!.version, 1, 'the approved design version is recorded on the link');
  assert.throws(() => t.rm.setStatus(t.s1.id, m, 'ready'), /owner/);
  assert.throws(() => t.rm.update(t.s1.id, owner, { hasUi: false }), /only change while the item is planned or specified/);
  assert.equal(t.rm.setStatus(t.s1.id, owner, 'ready').status, 'ready');
  assert.equal(stageOf(t.rm.item(t.s1.id)!), 'build');
});

test('items without a UI skip designed; the owner override is explicit, needs a reason and records what was missing', () => {
  const t = seed();
  t.prep(t.s1.id);
  t.rm.setStatus(t.s1.id, owner, 'specified');
  assert.equal(stageOf(t.rm.item(t.s1.id)!), 'plan');
  assert.throws(() => t.rm.setStatus(t.s1.id, owner, 'designed'), /"has a UI" set/);
  assert.equal(t.rm.setStatus(t.s1.id, owner, 'ready').status, 'ready', 'no UI: specified → ready');
  assert.throws(() => t.rm.markReadyWithoutApproval(t.s2.id, '  '), /reason is required/);
  const o = t.rm.markReadyWithoutApproval(t.s2.id, 'Spike: no spec needed');
  assert.equal(o.status, 'ready');
  const ev = t.rm.events(t.pid).at(-1)!;
  assert.equal(ev.action, 'ready_override');
  assert.equal(ev.reason, 'Spike: no spec needed');
  assert.deepEqual(ev.evidence.missing, ['acceptance criteria', 'a link to its spec section']);
  assert.throws(() => t.rm.markReadyWithoutApproval(t.s2.id, 'again'), /already ready/);
});

test('document kinds: spec by default, only spec | design | other, changeable by the owner; migration maps others', () => {
  const t = fresh();
  assert.equal(t.artifacts.get(t.specId)!.kind, 'spec');
  assert.throws(() => t.artifacts.create({ projectId: t.pid, title: 'x', content: '', kind: 'wireframe', authorKind: 'owner' }), /kind must be one of spec, design, tech, other/);
  assert.equal(t.artifacts.setKind(t.specId, 'design').kind, 'design');
  assert.throws(() => t.artifacts.setKind(t.specId, 'plan'), /kind must be one of/);
  // Migration 14 maps any other stored kind to "other".
  t.db.prepare("UPDATE artifacts SET kind='plan' WHERE id=?").run(t.specId);
  t.db.exec("UPDATE artifacts SET kind = 'other' WHERE kind NOT IN ('spec', 'design', 'other');");
  assert.equal(t.artifacts.get(t.specId)!.kind, 'other');
});

test('through the app: design tools (kind, has_ui, design link, designed) and the stage summary', async () => {
  let ids: { step?: string; design?: string } = {};
  const t = await boot(async (_who, req) => {
    const last = req.input.at(-1)!.text;
    const call = async (name: string, args: Record<string, unknown>) => (await req.executeTool!({ id: name, name, arguments: args })).output;
    if (last.includes('design it')) {
      const made = await call('create_document', { title: 'Scoring screens', markdown: '# Screens\n\n## Score page\n\nShows the score.\n', kind: 'design' });
      ids.design = made.match(/\[(art_[0-9a-z]+)\]/)![1];
      assert.match(made, /Created design document/);
      const phase = (await call('roadmap_add_item', { level: 'phase', title: 'MVP', reason: 'r' })).match(/\[(rm_[0-9a-z]+)\]/)![1];
      const feat = (await call('roadmap_add_item', { level: 'feature', parent_id: phase, title: 'Scores', reason: 'r' })).match(/\[(rm_[0-9a-z]+)\]/)![1];
      const sub = (await call('roadmap_add_item', { level: 'subfeature', parent_id: feat, title: 'Score page', reason: 'r' })).match(/\[(rm_[0-9a-z]+)\]/)![1];
      ids.step = (await call('roadmap_add_item', { level: 'step', parent_id: sub, title: 'Render the score', acceptance: ['shows it'], reason: 'r' })).match(/\[(rm_[0-9a-z]+)\]/)![1];
      assert.match(await call('roadmap_update_item', { item_id: ids.step, has_ui: true, reason: 'it is a screen' }), /Updated/);
      assert.match(await call('roadmap_link', { item_id: ids.step, type: 'spec', ref: ids.design, reason: 'r' }), /Linked spec/);
      assert.match(await call('roadmap_set_status', { item_id: ids.step, status: 'specified', reason: 'r' }), /is now specified/);
      assert.match(await call('roadmap_link', { item_id: ids.step, type: 'design', ref: ids.design, section: 'Score page', reason: 'r' }), /Linked design/);
      assert.match(await call('roadmap_set_status', { item_id: ids.step, status: 'designed', reason: 'r' }), /needs an approved version of the design "Scoring screens"/);
      return { text: 'Drafted the design.' };
    }
    if (last.includes('mark designed')) {
      assert.match(await call('roadmap_set_status', { item_id: ids.step!, status: 'designed', reason: 'design approved' }), /is now designed/);
      return { text: 'Designed.' };
    }
    return { text: 'ok' };
  });
  try {
    await t.say('@GPT design it');
    let st = (await t.api(`/projects/${t.project.id}/stages`)).body;
    assert.deepEqual(st.design, { needsDesign: 1, designed: 0, documents: { approved: 0, changed: 0, never: 1 }, screensChanged: 0 });
    assert.equal(st.define.discussions.active, 1);
    assert.equal(st.build.workMode, false);
    // The owner approves the design document (its kind can also be changed explicitly).
    const doc = (await t.api(`/documents/${ids.design}`)).body;
    assert.equal(doc.document.kind, 'design');
    await t.api(`/documents/${ids.design}/versions/${doc.head.id}/approve`, { method: 'POST', body: {} });
    await t.say('@GPT mark designed');
    st = (await t.api(`/projects/${t.project.id}/stages`)).body;
    assert.equal(st.design.designed, 1);
    assert.equal(st.plan.byStatus.designed, 1);
    assert.equal(st.design.documents.approved, 1);
    // Owner marks it Ready: the spec link points at the approved design document here, so both gates pass.
    assert.equal((await t.api(`/roadmap/items/${ids.step}/status`, { method: 'POST', body: { status: 'ready' } })).body.status, 'ready');
    st = (await t.api(`/projects/${t.project.id}/stages`)).body;
    assert.equal(st.plan.ready, 1);
    assert.deepEqual(st.build.tickets, {});
    assert.equal((await t.api(`/documents/${ids.design}`, { method: 'PATCH', body: { kind: 'wireframe' } })).status, 400);
  } finally { await t.close(); }
});

test('roadmap tools: an empty parent_id or after_id means "not given" (some providers send "" for every optional field)', async () => {
  const outputs: string[] = [];
  const t = await boot(async (who, req) => {
    if (req.input.at(-1)!.text.includes('add a phase')) {
      const call = async (name: string, args: Record<string, unknown>) => (await req.executeTool!({ id: name + outputs.length, name, arguments: args })).output;
      outputs.push(await call('roadmap_add_item', { level: 'phase', parent_id: '', after_id: '', title: 'MVP', reason: 'r' }));
      const id = outputs[0].match(/\[(rm_[0-9a-z]+)\]/)?.[1] ?? '';
      outputs.push(await call('roadmap_add_item', { level: 'phase', parent_id: '', after_id: '', title: 'Later', reason: 'r' }));
      outputs.push(await call('roadmap_move_item', { item_id: id, new_parent_id: '', after_id: '', reason: 'r' }));
    }
    return { text: 'ok' };
  });
  try {
    await t.say('@GPT add a phase');
    assert.match(outputs[0], /Added phase \[rm_/);
    assert.match(outputs[1], /Added phase \[rm_/);
    assert.match(outputs[2], /Moved/);
    const rm = (await t.api(`/projects/${t.project.id}/roadmap`)).body;
    assert.deepEqual(rm.tree.map((n: any) => n.title), ['Later', 'MVP'], 'an empty after_id puts the item last');
  } finally { await t.close(); }
});
