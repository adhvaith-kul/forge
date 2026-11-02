// The Design stage's approval sets, notes on screens and what waits for the owner (docs/ARCHITECTURE.md §6.5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { bootRooms } from './app-helpers.ts';
import { MIGRATIONS } from '../server/db/migrations.ts';
import { renderDesignContext } from '../server/core/design.ts';
import { noteMessage } from '../server/core/mockupNotes.ts';
import { screenLinks } from '../server/core/mockups.ts';
import type { Actor } from '../server/core/roadmap.ts';

const PAGE = (body: string) => `<!doctype html><html><head><style>body{font:16px system-ui}</style></head><body>${body}</body></html>`;

/** A project with its rooms and a design document in the Design room with two screens (owner-made: no agent run needed). */
async function withDesign() {
  const t = await bootRooms(() => ({ text: 'ok' }));
  const room = await t.room('design');
  const { artifact } = t.app.artifacts.create({ projectId: t.project.id, groupId: room.group.id, discussionId: room.current.id, kind: 'design',
    title: 'Practice design', content: '# Practice design\n\n## Screens\n- List\n- Question', authorKind: 'owner' });
  const by = { documentId: artifact.id, authorKind: 'owner' as const };
  t.app.mockups.create({ ...by, screen: 'list', title: 'List', html: PAGE('<a data-screen="question">Start</a> <a data-screen="list">Self</a> <a data-screen="Bad Slug">x</a>') });
  t.app.mockups.create({ ...by, screen: 'question', title: 'Question', html: PAGE('<button data-screen="list">Back</button>') });
  const inbox = async () => (await t.api(`/projects/${t.project.id}/inbox`)).body.items.filter((i: any) => i.kind === 'design_version');
  const preview = async () => (await t.api(`/documents/${artifact.id}/design-approval`)).body;
  const approve = async (extra: Record<string, unknown> = {}) => {
    const p = await preview();
    return t.api(`/documents/${artifact.id}/design-approval`, { method: 'POST', body: { versionId: p.head.id, screens: p.screens.map((s: any) => ({ screen: s.screen, version: s.version })), ...extra } });
  };
  return { t, room, doc: artifact, inbox, preview, approve };
}

test('approval sets: the design is approved as a set; a changed screen is approved without a new document version; each screen once per set', async () => {
  const { t, doc, inbox, preview, approve } = await withDesign();
  try {
    // Never approved: one Inbox item for the design (document and both screens), Design's documents count it as never approved.
    let items = await inbox();
    assert.equal(items.length, 1);
    assert.deepEqual([items[0].stage, items[0].documentChanged, items[0].screens, items[0].where], ['design', true, 2, ['Practice design v1 · 2 screens to approve']]);
    let p = await preview();
    assert.deepEqual([p.nothingNew, p.documentChanged, p.screens.map((s: any) => s.state)], [false, true, ['new', 'new']]);

    // What the owner approves must be what they saw.
    const stale = await t.api(`/documents/${doc.id}/design-approval`, { method: 'POST', body: { versionId: p.head.id, screens: [{ screen: 'list', version: 1 }] } });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error ?? stale.body.message ?? JSON.stringify(stale.body), /screens changed while you were reviewing/);
    const r1 = await approve();
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.deepEqual([r1.body.set.number, r1.body.set.screens.map((m: any) => [m.screen, m.version])], [1, [['list', 1], ['question', 1]]]);
    assert.deepEqual(await inbox(), []);
    let mk = (await t.api(`/documents/${doc.id}/mockups`)).body;
    assert.deepEqual(mk.screens.map((s: any) => [s.screen, s.state, s.links]), [['list', 'approved', ['question']], ['question', 'approved', ['list']]]);
    assert.equal(mk.approved.number, 1);
    let stages = (await t.api(`/projects/${t.project.id}/stages`)).body.design;
    assert.deepEqual([stages.documents, stages.screensChanged], [{ approved: 1, changed: 0, never: 0 }, 0]);

    // The Designer changes one screen: the design waits for the owner again, by screens only.
    t.app.mockups.update({ documentId: doc.id, screen: 'question', html: PAGE('<button data-screen="list">Back</button><progress></progress>'), summary: 'Progress bar', authorKind: 'agent' });
    items = await inbox();
    assert.deepEqual([items.length, items[0].documentChanged, items[0].screens, items[0].where], [1, false, 1, ['Practice design · 1 screen to approve']]);
    mk = (await t.api(`/documents/${doc.id}/mockups`)).body;
    assert.deepEqual(mk.screens.map((s: any) => [s.screen, s.version, s.approvedVersion, s.state]), [['list', 1, 1, 'approved'], ['question', 2, 1, 'changed']]);
    stages = (await t.api(`/projects/${t.project.id}/stages`)).body.design;
    assert.deepEqual([stages.documents, stages.screensChanged], [{ approved: 0, changed: 1, never: 0 }, 1]);
    p = await preview();
    assert.deepEqual([p.nothingNew, p.documentChanged, p.approved.number, p.head.number], [false, false, 1, 1]);

    // Approving it: a new set for the same document version (no new version), each screen exactly once.
    const r2 = await approve();
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.deepEqual([r2.body.set.number, r2.body.set.screens.map((m: any) => [m.screen, m.version])], [1, [['list', 1], ['question', 2]]]);
    assert.equal(t.app.artifacts.head(doc.id).number, 1, 'no document version was added');
    assert.deepEqual(await inbox(), []);
    const coverage = (await t.api(`/documents/${doc.id}/versions/${p.head.id}/mockups`)).body;
    assert.deepEqual(coverage.mockups.map((m: any) => [m.screen, m.version]), [['list', 1], ['question', 2]]);

    // Nothing new: refused; approving the same document version again through the documents' route adds no set.
    const again = await approve();
    assert.equal(again.status, 409);
    const before = t.app.mockups.latestSet(doc.id)!.id;
    assert.equal((await t.api(`/documents/${doc.id}/versions/${p.head.id}/approve`, { method: 'POST', body: {} })).status, 200);
    assert.equal(t.app.mockups.latestSet(doc.id)!.id, before);

    // The Build-time Designer reviewer reads the latest approved set (with or without a version on the link).
    for (const link of [{ type: 'design', ref: doc.id }, { type: 'design', ref: doc.id, version: 1 }]) {
      const ctx = renderDesignContext({ links: [link] }, { artifacts: t.app.artifacts, mockups: t.app.mockups });
      assert.match(ctx, /Mockup "question" — "Question" v2/);
      assert.doesNotMatch(ctx, /"question" — "Question" v1/);
    }

    // A new document version is approved with the screens current then, through the same sheet.
    const head = t.app.artifacts.head(doc.id);
    t.app.artifacts.ownerEdit(doc.id, `${head.content}\n- Results\n`);
    items = await inbox();
    assert.deepEqual([items[0].documentChanged, items[0].screens, items[0].where], [true, 0, ['Practice design v2']]);
    const r3 = await approve();
    assert.equal(r3.body.set.number, 2);
    assert.equal(t.app.artifacts.get(doc.id)!.approvedVersionId, t.app.artifacts.head(doc.id).id);
  } finally { await t.close(); }
});

test('Approve design… lists the roadmap items it unblocks and marks the chosen ones Designed through the gate', async () => {
  const { t, doc, preview, approve } = await withDesign();
  try {
    const rm = t.app.roadmap;
    const owner: Actor = { kind: 'owner' };
    const spec = t.app.artifacts.create({ projectId: t.project.id, kind: 'spec', title: 'Spec', content: '# Spec\n\n## Practice\nx', authorKind: 'owner' }).artifact;
    const phase = rm.add(t.project.id, owner, { level: 'phase', title: 'MVP', reason: 'test' });
    const feature = rm.add(t.project.id, owner, { level: 'feature', parentId: phase.id, title: 'Practice', reason: 'test' });
    const sub = rm.add(t.project.id, owner, { level: 'subfeature', parentId: feature.id, title: 'Session', reason: 'test' });
    const mk = (title: string, linkDesign: boolean) => {
      const s = rm.add(t.project.id, owner, { level: 'step', parentId: sub.id, title, acceptance: ['Works'], reason: 'test' });
      rm.update(s.id, owner, { hasUi: true }, 'test');
      rm.addLink(s.id, owner, { type: 'spec', ref: spec.id, section: 'Practice' }, 'test');
      if (linkDesign) rm.addLink(s.id, owner, { type: 'design', ref: doc.id }, 'test');
      rm.setStatus(s.id, owner, 'specified', 'test');
      return s;
    };
    const linked = mk('Question screen', true);
    const other = mk('Settings screen', false);
    const items = (await t.api(`/projects/${t.project.id}/design-items`)).body;
    assert.deepEqual(items.needsDesign.map((i: any) => [i.title, i.designDocuments]), [['Question screen', [doc.id]], ['Settings screen', []]]);
    const p = await preview();
    assert.deepEqual(p.items.map((i: any) => [i.title, i.missing]), [['Question screen', []]], 'only items linked to this design; the approval itself is not missing');
    assert.equal((await approve({ markDesigned: [other.id] })).status, 400, 'an item this design does not unblock');
    const r = await approve({ markDesigned: [linked.id] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.designed, r.body.refused], [[linked.id], []]);
    assert.equal(rm.item(linked.id)!.status, 'designed');
    assert.equal(rm.item(other.id)!.status, 'specified');
    const after = (await t.api(`/projects/${t.project.id}/design-items`)).body;
    assert.deepEqual(after.designed.map((i: any) => i.title), ['Question screen']);
  } finally { await t.close(); }
});

test('notes on a screen: drafts on a screen version and device, sent to the Designer as one owner message with structured refs', async () => {
  const { t, room, doc } = await withDesign();
  try {
    const add = (body: Record<string, unknown>) => t.api(`/documents/${doc.id}/notes`, { method: 'POST', body });
    assert.equal((await add({ screen: 'question', version: 1, device: 'mobile', text: '  ' })).status, 400);
    assert.equal((await add({ screen: 'question', version: 1, device: 'watch', text: 'x' })).status, 400);
    assert.equal((await add({ screen: 'question', version: 9, device: 'mobile', text: 'x' })).status, 404);
    const a = (await add({ screen: 'question', version: 1, device: 'mobile', text: 'The progress bar is too thin' })).body;
    const b = (await add({ screen: 'question', version: 1, device: 'mobile', text: 'Submit label:\n"Check"?' })).body;
    const c = (await add({ screen: 'list', version: 1, device: 'desktop', text: 'Show the time left' })).body;
    const gone = (await add({ screen: 'list', version: 1, device: 'desktop', text: 'Remove me' })).body;
    assert.equal((await t.api(`/notes/${gone.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await t.api(`/notes/${c.id}`, { method: 'PATCH', body: { text: 'Show the time left per question' } })).body.text, 'Show the time left per question');
    const mk = (await t.api(`/documents/${doc.id}/mockups`)).body;
    assert.deepEqual(mk.screens.map((s: any) => [s.screen, s.draftNotes]), [['list', 1], ['question', 2]]);

    const designer = (await t.api(`/groups/${room.group.id}`)).body.participants.find((x: any) => x.handle === 'Designer');
    const sent = await t.api(`/documents/${doc.id}/notes/send`, { method: 'POST', body: { noteIds: [c.id, a.id, b.id] } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await t.app.engine.waitIdle(room.current.id);
    const msgs = (await t.api(`/discussions/${room.current.id}`)).body.messages;
    const m = msgs.find((x: any) => x.id === sent.body.messageId);
    assert.equal(m.authorKind, 'owner');
    assert.deepEqual(m.targets, [designer.id]);
    assert.deepEqual(m.meta.mockupNotes.map((r: any) => [r.screen, r.title, r.version, r.device, r.text]), [
      ['question', 'Question', 1, 'mobile', 'The progress bar is too thin'],
      ['question', 'Question', 1, 'mobile', 'Submit label:\n"Check"?'],
      ['list', 'List', 1, 'desktop', 'Show the time left per question'],
    ], 'in the order they were written');
    assert.equal(m.text, [
      'My 3 notes on the screens:',
      '**Question** — screen `question` v1, Mobile (390 px)\n1. The progress bar is too thin\n2. Submit label: "Check"?',
      '**List** — screen `list` v1, Desktop (1280 px)\n1. Show the time left per question',
    ].join('\n\n'));
    assert.ok(msgs.some((x: any) => x.authorKind === 'agent' && x.participantId === designer.id), 'the Designer replies');
    const notes = (await t.api(`/documents/${doc.id}/notes`)).body.notes;
    assert.ok(notes.every((n: any) => n.status === 'sent' && n.messageId === m.id));
    assert.equal((await t.api(`/documents/${doc.id}/notes/send`, { method: 'POST', body: { noteIds: [a.id] } })).status, 409, 'a sent note is not sent twice');
    assert.equal((await t.api(`/notes/${a.id}`, { method: 'PATCH', body: { text: 'x' } })).status, 409, 'sent notes stay as sent');
    assert.equal((await t.api(`/documents/${doc.id}/notes/send`, { method: 'POST', body: { noteIds: [] } })).status, 400);
  } finally { await t.close(); }
});

test('noteMessage and screenLinks are fixed formats over explicit fields', () => {
  assert.equal(noteMessage([{ noteId: 'n1', documentId: 'd', screen: 'week', title: 'Week', version: 3, device: 'tablet', text: 'Bigger' }]),
    'My note on the screens:\n\n**Week** — screen `week` v3, Tablet (834 px)\n1. Bigger');
  assert.deepEqual(screenLinks(`<a data-screen="a">x</a><b DATA-SCREEN='b-2'></b><i data-screen="a"></i><i data-screen="No Slug"></i>`), ['a', 'b-2']);
});

test('migration: existing design approvals become one set per approved version, each screen once (its highest bound version)', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const at = MIGRATIONS.findIndex(m => m.includes('CREATE TABLE design_approval_sets'));
  assert.ok(at > 0);
  for (let v = 0; v < at; v++) db.exec(MIGRATIONS[v]);
  const now = '2026-10-01T00:00:00.000Z';
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p', 'P', ?)").run(now);
  db.prepare("INSERT INTO artifacts (id, project_id, title, kind, created_at, updated_at) VALUES ('d', 'p', 'Design', 'design', ?, ?)").run(now, now);
  db.prepare("INSERT INTO artifacts (id, project_id, title, kind, created_at, updated_at) VALUES ('s', 'p', 'Spec', 'spec', ?, ?)").run(now, now);
  const ver = db.prepare("INSERT INTO artifact_versions (id, artifact_id, number, content, author_kind, status, created_at) VALUES (?, ?, ?, '', 'owner', ?, ?)");
  ver.run('v1', 'd', 1, 'approved', '2026-10-01T01:00:00.000Z');
  ver.run('v2', 'd', 2, 'approved', '2026-10-01T02:00:00.000Z');
  ver.run('v3', 'd', 3, 'draft', '2026-10-01T03:00:00.000Z');
  ver.run('sv1', 's', 1, 'approved', '2026-10-01T01:00:00.000Z');
  db.exec("UPDATE artifacts SET head_version_id='v3', approved_version_id='v2' WHERE id='d'");
  const mk = db.prepare("INSERT INTO mockups (id, project_id, document_id, screen, title, html, version, author_kind, created_at) VALUES (?, 'p', 'd', ?, ?, '<p>x</p>', ?, 'agent', ?)");
  mk.run('a1', 'a', 'A', 1, now); mk.run('b1', 'b', 'B', 1, now); mk.run('b2', 'b', 'B', 2, now);
  const bind = db.prepare('INSERT INTO design_approvals (version_id, mockup_id) VALUES (?, ?)');
  bind.run('v1', 'a1'); bind.run('v1', 'b1');
  // The old bug: re-approving v2 after b changed bound both versions of b to v2.
  bind.run('v2', 'a1'); bind.run('v2', 'b1'); bind.run('v2', 'b2');
  db.exec(MIGRATIONS[at]);
  const sets = db.prepare('SELECT id, version_id FROM design_approval_sets ORDER BY rowid').all() as { id: string; version_id: string }[];
  assert.deepEqual(sets.map(s => s.version_id), ['v1', 'v2'], 'approved design versions only, the current approval last');
  const screens = (id: string) => (db.prepare('SELECT screen, mockup_id FROM design_approval_screens WHERE set_id=? ORDER BY screen').all(id) as any[]).map(r => [r.screen, r.mockup_id]);
  assert.deepEqual(screens(sets[0].id), [['a', 'a1'], ['b', 'b1']]);
  assert.deepEqual(screens(sets[1].id), [['a', 'a1'], ['b', 'b2']]);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='design_approvals'").get(), undefined);
  // Later migrations (other stages') still apply on top.
  for (let v = at + 1; v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]);
});
