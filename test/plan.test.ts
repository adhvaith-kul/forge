// Plan stage (docs/DESIGN.md → Plan): readiness of every item in one call (gates, Path to Ready, blocked by / blocks, the
// fixed views), Mark Ready for one or many items through the gates, Undo only where the server accepts it, and the
// dependency rule that ticket creation honours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';
import { Roadmap, type Actor } from '../server/core/roadmap.ts';
import { renderWaiting } from '../server/core/roadmapTools.ts';
import { Artifacts } from '../server/core/artifacts.ts';
import { Tickets } from '../server/orchestrator/tickets.ts';
import { boot } from './app-helpers.ts';

const owner: Actor = { kind: 'owner' };
const model: Actor = { kind: 'model', participantId: 'tl', discussionId: 'd1', runId: 'r1' };

/** Phase › Feature › Sub › steps a…e; an approved spec, a draft design and an approved technical design. */
function fresh() {
  const db = openDb(':memory:');
  const pid = new Store(db).createProject({ name: 'Learning Platform' }).id;
  const artifacts = new Artifacts(db);
  const spec = artifacts.create({ projectId: pid, title: 'Spec', content: '# Spec\n\n## Scoring\n\nScores.\n\n### Partial credit\n\nx\n', authorKind: 'owner' });
  artifacts.approveVersion(spec.version.id);
  const design = artifacts.create({ projectId: pid, title: 'Screens', kind: 'design', content: '# Screens\n', authorKind: 'agent' });
  const tech = artifacts.create({ projectId: pid, title: 'Tech design', kind: 'tech', content: '# Tech\n\n## Storage\n', authorKind: 'agent' });
  artifacts.approveVersion(tech.version.id);
  const rm = new Roadmap(db);
  const ph = rm.add(pid, owner, { level: 'phase', title: 'Phase' });
  const ft = rm.add(pid, owner, { parentId: ph.id, level: 'feature', title: 'Feature' });
  const sf = rm.add(pid, owner, { parentId: ft.id, level: 'subfeature', title: 'Sub' });
  const step = (title: string) => rm.add(pid, owner, { parentId: sf.id, level: 'step', title });
  /** Acceptance criteria and a link to the approved spec. */
  const prep = (id: string) => {
    rm.update(id, owner, { acceptance: ['works'] });
    rm.addLink(id, owner, { type: 'spec', ref: spec.artifact.id, section: 'Scoring' });
  };
  return { db, pid, rm, artifacts, spec, design, tech, ph, ft, sf, step, prep };
}

test('readiness: gates (spec · design · tech), the Path to Ready steps and what fixes each, from explicit fields', () => {
  const t = fresh();
  const a = t.step('Bare');
  const b = t.step('Clear');
  t.prep(b.id);
  const c = t.step('UI, design not approved');
  t.prep(c.id);
  t.rm.update(c.id, owner, { hasUi: true });
  t.rm.addLink(c.id, owner, { type: 'design', ref: t.design.artifact.id });
  const d = t.step('Needs tech');
  t.prep(d.id);
  t.rm.update(d.id, owner, { needsTechDesign: true });
  const r = t.rm.readiness(t.pid);

  assert.deepEqual(r[a.id].gates, { spec: 'fail', design: 'na', tech: 'na' });
  assert.deepEqual(r[a.id].steps.map(s => [s.key, s.passed, s.pending, s.fix, s.ownerOnly]), [
    ['acceptance', false, false, 'edit_acceptance', false],
    ['spec_link', false, false, 'link_spec', false],
    ['spec_approved', false, true, 'approve_spec', true],
  ]);
  assert.equal(r[a.id].steps[0].missing, 'acceptance criteria', 'the gate\'s own words');

  assert.deepEqual(r[b.id].gates, { spec: 'pass', design: 'na', tech: 'na' });
  assert.equal(r[b.id].canMarkReady, true);
  assert.ok(r[b.id].steps.every(s => s.passed && s.missing === undefined));

  assert.deepEqual(r[c.id].gates, { spec: 'pass', design: 'fail', tech: 'na' });
  const approve = r[c.id].steps.find(s => s.key === 'design_approved')!;
  assert.deepEqual([approve.passed, approve.ownerOnly, approve.documentId, approve.missing], [false, true, t.design.artifact.id, 'an approved version of the design "Screens"']);
  assert.equal(r[c.id].canMarkReady, false);

  assert.deepEqual(r[d.id].gates, { spec: 'pass', design: 'na', tech: 'fail' });
  assert.equal(r[d.id].steps.find(s => s.key === 'tech_link')!.fix, 'link_tech');
  t.rm.addLink(d.id, owner, { type: 'tech', ref: t.tech.artifact.id });
  assert.deepEqual(t.rm.readiness(t.pid)[d.id].gates.tech, 'pass');

  // Parents have no steps or gates; a link to a document of the wrong kind names it.
  assert.deepEqual(r[t.sf.id].steps, []);
  t.rm.addLink(a.id, owner, { type: 'design', ref: t.spec.artifact.id });
  t.rm.update(a.id, owner, { hasUi: true });
  assert.equal(t.rm.readiness(t.pid)[a.id].steps.find(s => s.key === 'design_link')!.missing, 'a design document ("Spec" is a spec document)');
});

test('views by fixed rules: Needs you (only approvals missing), Blocked (a dependency, or a link missing after Planned), Building', () => {
  const t = fresh();
  const clear = t.step('Clear');
  t.prep(clear.id);
  const approval = t.step('Waits on the design approval');
  t.prep(approval.id);
  t.rm.update(approval.id, owner, { hasUi: true });
  t.rm.addLink(approval.id, owner, { type: 'design', ref: t.design.artifact.id });
  const planned = t.step('Still being defined');
  const noLink = t.step('Specified, no tech link');
  t.prep(noLink.id);
  t.rm.setStatus(noLink.id, owner, 'specified');
  t.rm.update(noLink.id, owner, { needsTechDesign: true });
  const dep = t.step('Depends on clear');
  t.prep(dep.id);
  t.rm.update(dep.id, owner, { dependsOn: [clear.id] });
  const built = t.step('Building');
  t.prep(built.id);
  t.rm.setStatus(built.id, owner, 'ready');
  t.rm.setStatus(built.id, owner, 'in_progress');
  const views = (id: string) => t.rm.readiness(t.pid)[id].views;
  assert.deepEqual(views(clear.id), ['needs_you']);
  assert.deepEqual(views(approval.id), ['needs_you'], 'only an approval (the owner\'s) is missing');
  assert.deepEqual(views(planned.id), [], 'Planned and missing acceptance / a link: still in Define');
  assert.deepEqual(views(noLink.id), ['blocked']);
  assert.deepEqual(views(dep.id), ['needs_you', 'blocked'], 'can be marked Ready, and its dependency is unfinished');
  assert.deepEqual(views(built.id), ['building']);
  assert.deepEqual(views(t.sf.id), [], 'parents are in All only');
  // Ready but blocked: Building and Blocked.
  t.rm.setStatus(dep.id, owner, 'ready');
  assert.deepEqual(views(dep.id), ['blocked', 'building']);
});

test('dependencies: blocked by unfinished ones (a parent by its derived status, a dropped one still blocks), removed ones never block; blocks', () => {
  const t = fresh();
  const a = t.step('A');
  const b = t.step('B');
  const c = t.step('C');
  const other = t.rm.add(t.pid, owner, { parentId: t.ft.id, level: 'subfeature', title: 'Other' });
  const o1 = t.rm.add(t.pid, owner, { parentId: other.id, level: 'step', title: 'O1' });
  t.rm.update(c.id, owner, { dependsOn: [a.id, b.id, other.id] });
  let r = t.rm.readiness(t.pid);
  assert.deepEqual(r[c.id].blockedBy, [a.id, b.id, other.id]);
  assert.deepEqual(r[a.id].blocks, [c.id]);
  assert.deepEqual(r[other.id].blocks, [c.id]);
  t.prep(a.id);
  t.rm.setStatus(a.id, owner, 'ready');
  t.rm.setStatus(a.id, { kind: 'orchestrator', runId: 'x' }, 'in_progress');
  t.rm.setStatus(a.id, { kind: 'orchestrator', runId: 'x' }, 'in_review');
  t.rm.setStatus(a.id, { kind: 'orchestrator', runId: 'x' }, 'done', 'merged', { mergeCommit: 'abc', checksPassed: true });
  t.rm.setStatus(b.id, owner, 'dropped');
  t.rm.delete(o1.id, owner);
  r = t.rm.readiness(t.pid);
  assert.deepEqual(r[c.id].blockedBy, [b.id, other.id], 'done: finished; dropped: still blocks; a parent with no live steps is Planned');
  t.rm.delete(b.id, owner);
  t.rm.delete(other.id, owner);
  assert.deepEqual(t.rm.readiness(t.pid)[c.id].blockedBy, [], 'removed dependencies never block');
});

test('Mark Ready: agrees with the preview; a UI item is marked Designed then Ready (both recorded), or neither; refusals list every gap', () => {
  const t = fresh();
  const ui = t.step('Screen');
  t.prep(ui.id);
  t.rm.update(ui.id, owner, { hasUi: true });
  t.rm.addLink(ui.id, owner, { type: 'design', ref: t.design.artifact.id });
  assert.throws(() => t.rm.markReady(ui.id), /Can't mark "Screen" Ready yet: it needs an approved version of the design "Screens"\./);
  assert.equal(t.rm.item(ui.id)!.status, 'planned', 'nothing applied');
  t.artifacts.approveVersion(t.design.version.id);
  assert.equal(t.rm.readiness(t.pid)[ui.id].canMarkReady, true);
  const before = t.rm.lastSeq(t.pid);
  assert.equal(t.rm.markReady(ui.id).status, 'ready');
  assert.deepEqual(t.rm.events(t.pid, { afterSeq: before }).map(e => (e.after as { status: string }).status), ['designed', 'ready']);
  assert.throws(() => t.rm.markReady(ui.id), /already Ready/);
  assert.throws(() => t.rm.markReady(t.sf.id), /has sub-items/);

  // A UI item whose Ready gate fails after Designed would pass: nothing is applied.
  const both = t.step('Screen with a tech design');
  t.prep(both.id);
  t.rm.update(both.id, owner, { hasUi: true, needsTechDesign: true });
  t.rm.addLink(both.id, owner, { type: 'design', ref: t.design.artifact.id });
  assert.throws(() => t.rm.markReady(both.id), /it needs a link to its technical design\./);
  assert.equal(t.rm.item(both.id)!.status, 'planned');

  const bare = t.step('Bare');
  assert.throws(() => t.rm.markReady(bare.id), /it needs acceptance criteria and a link to its spec section\./);
  // The preview and the action agree for every item.
  for (const [id, r] of Object.entries(t.rm.readiness(t.pid))) {
    if (!r.steps.length || !['planned', 'specified', 'designed'].includes(t.rm.item(id)!.status)) continue;
    assert.equal(r.steps.every(s => s.passed), r.canMarkReady, t.rm.item(id)!.title);
  }
});

test('Mark Ready for many: each on its own, results in order with the exact refusal; unknown and other projects\' items refused', () => {
  const t = fresh();
  const ok = t.step('Ok');
  t.prep(ok.id);
  const bad = t.step('Bad');
  const elsewhere = new Roadmap(t.db).add(new Store(t.db).createProject({ name: 'Other' }).id, owner, { level: 'phase', title: 'X' });
  const res = t.rm.markReadyMany(t.pid, [ok.id, bad.id, 'rm_nope', elsewhere.id, ok.id]);
  assert.deepEqual(res.map(r => [r.title, r.ok]), [['Ok', true], ['Bad', false], ['', false], ['', false]]);
  assert.equal(res[1].error, 'Can\'t mark "Bad" Ready yet: it needs acceptance criteria and a link to its spec section.');
  assert.equal(t.rm.item(ok.id)!.status, 'ready');
});

test('Undo is offered only where the server accepts it: the item\'s latest change, never Build\'s moves or an undo', () => {
  const t = fresh();
  const s = t.step('S');
  t.prep(s.id);
  t.rm.setStatus(s.id, owner, 'ready');
  t.rm.setStatus(s.id, { kind: 'orchestrator', runId: 'run' }, 'in_progress');
  const evs = t.rm.events(t.pid).filter(e => e.itemId === s.id);
  const can = t.rm.undoable(t.pid, t.rm.events(t.pid));
  assert.deepEqual(evs.map(e => can.has(e.id)), evs.map(() => false), 'the latest is Build\'s; the earlier ones changed afterwards');
  assert.throws(() => t.rm.undo(evs.at(-1)!.id), /came from Build/);
  for (const e of evs.slice(0, -1)) assert.throws(() => t.rm.undo(e.id));

  t.rm.update(t.ph.id, owner, { title: 'Renamed' });
  const rename = t.rm.events(t.pid).at(-1)!;
  assert.equal(t.rm.undoable(t.pid, [rename]).has(rename.id), true);
  t.rm.undo(rename.id);
  const undo = t.rm.events(t.pid).at(-1)!;
  assert.equal(t.rm.undoable(t.pid, [rename, undo]).size, 0, 'undone, and an undo itself');
  assert.throws(() => t.rm.undo(undo.id), /not undone/);
  // An added item with sub-items added since cannot be undone (the server would refuse).
  const create = t.rm.events(t.pid).find(e => e.itemId === t.ph.id && e.action === 'create')!;
  assert.equal(t.rm.undoable(t.pid, [create]).size, 0);
});

test('tickets honour dependencies: refused (naming each unfinished dependency) until they are Done; the CTO sees who waits', () => {
  const t = fresh();
  const first = t.step('Append-only attempt log');
  const second = t.step('Pin rubric version');
  for (const s of [first, second]) { t.prep(s.id); t.rm.setStatus(s.id, owner, 'ready'); }
  t.rm.update(second.id, owner, { dependsOn: [first.id] });
  const tk = new Tickets(t.db, t.rm);
  assert.throws(() => tk.create(t.pid, second.id),
    /"Pin rubric version" depends on unfinished work: "Append-only attempt log" \(ready\)\. Its ticket can be cut once every dependency is Done/);
  assert.match(renderWaiting(t.rm.tree(t.pid)), /Ready but waiting on dependencies[\s\S]*- \[rm_\w+\] Pin rubric version waits on: Append-only attempt log \[rm_\w+\] \(ready\)/);
  assert.deepEqual(t.rm.nextUp(t.pid).map(n => n.title), ['Append-only attempt log'], 'Next up uses the same rule');
  const a = tk.create(t.pid, first.id);
  for (const e of [{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_passed' }, { type: 'review_approved' }]) tk.apply(a.id, e as never, 'run');
  tk.apply(a.id, { type: 'merged', mergeCommit: 'abc', checksPassed: true, by: 'cto' } as never, 'run');
  assert.equal(t.rm.item(first.id)!.status, 'done');
  const done = t.rm.events(t.pid).filter(e => e.itemId === first.id && e.action === 'status').at(-1)!;
  assert.equal(done.evidence.ticketId, a.id, 'Build\'s moves name their ticket explicitly');
  assert.equal(renderWaiting(t.rm.tree(t.pid)), '');
  assert.equal(tk.create(t.pid, second.id).roadmapItemId, second.id);
});

test('through the app: GET roadmap carries readiness, view counts, tickets and undoable; POST ready marks many; link targets list sections', async () => {
  const t = await boot(async () => ({ text: 'ok' }));
  try {
    const pid = t.project.id;
    const add = async (b: Record<string, unknown>) => (await t.api(`/projects/${pid}/roadmap/items`, { method: 'POST', body: b })).body;
    const ph = await add({ level: 'phase', title: 'MVP' });
    const ft = await add({ level: 'feature', parentId: ph.id, title: 'Scoring' });
    const doc = (await t.api(`/projects/${pid}/documents`, { method: 'POST', body: { title: 'Spec', content: '# Spec\n\n## Scoring\n\nx\n' } })).body;
    const full = (await t.api(`/documents/${doc.artifact.id}`)).body;
    await t.api(`/documents/${doc.artifact.id}/versions/${full.head.id}/approve`, { method: 'POST', body: {} });
    await t.api(`/roadmap/items/${ft.id}`, { method: 'PATCH', body: { acceptance: ['Scores stored'] } });
    await t.api(`/roadmap/items/${ft.id}/links`, { method: 'POST', body: { type: 'spec', ref: doc.artifact.id, section: 'Spec > Scoring' } });
    const other = await add({ level: 'feature', parentId: ph.id, title: 'Reports' });

    const rm = (await t.api(`/projects/${pid}/roadmap`)).body;
    assert.equal(rm.readiness[ft.id].canMarkReady, true);
    assert.deepEqual(rm.readiness[ft.id].gates, { spec: 'pass', design: 'na', tech: 'na' });
    assert.deepEqual(rm.views, { needs_you: 1, blocked: 0, building: 0 });
    assert.deepEqual(rm.tickets, {});
    assert.ok(rm.unseen.every((e: any) => typeof e.undoable === 'boolean'));
    const events = (await t.api(`/projects/${pid}/roadmap/events`)).body.events;
    assert.equal(events.filter((e: any) => e.undoable).length, 2, 'the latest change of each item, except adding the phase (it has a feature since)');

    const res = await t.api(`/projects/${pid}/roadmap/ready`, { method: 'POST', body: { ids: [ft.id, other.id] } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.results.map((r: any) => [r.title, r.ok]), [['Scoring', true], ['Reports', false]]);
    assert.match(res.body.results[1].error, /needs acceptance criteria and a link to its spec section/);
    assert.equal((await t.api(`/projects/${pid}/roadmap/ready`, { method: 'POST', body: { ids: [] } })).status, 400);
    const after = (await t.api(`/projects/${pid}/roadmap`)).body;
    assert.deepEqual(after.views, { needs_you: 0, blocked: 0, building: 1 });
    // The sidebar's Plan line: steps to mark Ready (none now), from the same rules.
    assert.equal((await t.api(`/projects/${pid}/stages`)).body.plan.toMarkReady, 0);

    const targets = (await t.api(`/projects/${pid}/roadmap/link-targets`)).body.documents;
    assert.deepEqual(targets.map((d: any) => [d.title, d.kind, d.approvedNumber, d.sections]), [['Spec', 'spec', 1, ['Spec', 'Spec > Scoring']]]);
  } finally { await t.close(); }
});
