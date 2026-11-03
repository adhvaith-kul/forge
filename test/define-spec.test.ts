// Define's Spec view on the server: the room's explicit document (groups.document_id), the sections each version
// changed (recorded with the version), and the changed-sections list since the approved version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setup } from './helpers.ts';
import { bootRooms } from './app-helpers.ts';
import { MIGRATIONS } from '../server/db/migrations.ts';
import { Store } from '../server/core/store.ts';
import { Artifacts, changedSections, findSection } from '../server/core/artifacts.ts';

const SPEC = `# Spec

## Goals
Adaptive quizzes.

## Data model
### Questions
Questions are versioned.

### Attempts
Attempts are append-only.

## Scoring
At submission.
`;

test('changedSections compares each section\'s own text exactly: a subsection change marks the subsection only', () => {
  assert.deepEqual(changedSections(SPEC, SPEC), []);
  assert.deepEqual(changedSections(SPEC, SPEC.replace('append-only', 'immutable')), [{ path: 'Spec > Data model > Attempts', change: 'edited' }]);
  assert.deepEqual(changedSections(SPEC, SPEC.replace('## Scoring\nAt submission.\n', '## Scoring\nAt submission.\n\n## Risks\nNone.\n')),
    [{ path: 'Spec > Risks', change: 'added' }]);
  // A renamed heading is one section removed and one added (no similarity matching).
  assert.deepEqual(changedSections(SPEC, SPEC.replace('## Scoring', '## Grading')),
    [{ path: 'Spec > Grading', change: 'added' }, { path: 'Spec > Scoring', change: 'removed' }]);
  assert.deepEqual(changedSections('Intro.\n\n# A\nx\n', 'Intro changed.\n\n# A\nx\n'), [{ path: '', change: 'edited' }]);
});

test('every version records the sections it changed: the agent\'s target, or the exact comparison for owner edits', () => {
  const t = setup();
  const artifacts = new Artifacts(t.db);
  const { artifact, version } = artifacts.create({ projectId: t.project.id, groupId: t.group.id, title: 'Spec', content: SPEC, authorKind: 'agent' });
  assert.deepEqual(version.sections, [], 'the first version changed nothing');
  // Agent edit of a parent section that only changes a child: the recorded section is the one the agent targeted.
  const dm = findSection(SPEC, 'Spec > Data model')!;
  const v2 = artifacts.agentEdit({ artifactId: artifact.id, sectionPath: dm.path, baseHash: dm.hash, participantId: t.gpt.id, runId: 'r1',
    newText: dm.text.replace('versioned', 'immutable and versioned') });
  assert.deepEqual(v2.sections, [{ path: 'Spec > Data model', change: 'edited' }]);
  // Renaming the edited section's heading records its new path.
  const sc = findSection(v2.content, 'Spec > Scoring')!;
  const v3 = artifacts.agentEdit({ artifactId: artifact.id, sectionPath: sc.path, baseHash: sc.hash, participantId: t.gpt.id, runId: 'r2',
    newText: '## Scoring and grading\nAt submission; re-scored on rubric changes.\n' });
  assert.deepEqual(v3.sections, [{ path: 'Spec > Scoring and grading', change: 'edited' }]);
  // Owner edits (and restores) record the exact per-section comparison with the parent.
  const v4 = artifacts.ownerEdit(artifact.id, v3.content.replace('Adaptive quizzes.', 'Adaptive quizzes with feedback.'));
  assert.deepEqual(v4.sections, [{ path: 'Spec > Goals', change: 'edited' }]);
  const v5 = artifacts.restore(version.id);
  assert.deepEqual(v5.sections?.map(s => s.path).sort(), ['Spec > Data model > Questions', 'Spec > Goals', 'Spec > Scoring', 'Spec > Scoring and grading']);
  assert.deepEqual(artifacts.version(v2.id)!.sections, v2.sections, 'stored with the version');
});

test('changesSince lists each changed section once since the approved version, with the versions that changed it', () => {
  const t = setup();
  const artifacts = new Artifacts(t.db);
  const { artifact, version } = artifacts.create({ projectId: t.project.id, title: 'Spec', content: SPEC, authorKind: 'owner' });
  assert.equal(artifacts.changesSince(artifact.id), undefined, 'nothing approved yet');
  artifacts.approveVersion(version.id);
  const edit = (path: string, fn: (s: string) => string) => {
    const sec = findSection(artifacts.head(artifact.id).content, path)!;
    return artifacts.agentEdit({ artifactId: artifact.id, sectionPath: sec.path, baseHash: sec.hash, newText: fn(sec.text), participantId: t.gpt.id, runId: null });
  };
  edit('Spec > Scoring', s => s.replace('At submission.', 'At submission, partial credit per option.'));
  edit('Spec > Goals', s => s.replace('Adaptive', 'Adaptive, timed'));
  edit('Spec > Scoring', s => s.replace('per option', 'per correct option'));
  artifacts.ownerEdit(artifact.id, artifacts.head(artifact.id).content + '\n## Risks\nNone.\n');
  const c = artifacts.changesSince(artifact.id)!;
  assert.equal(c.fromNumber, 1);
  assert.equal(c.toNumber, 5);
  assert.deepEqual(c.sections, [
    { path: 'Spec > Goals', change: 'edited', versions: [3], inHead: true },
    { path: 'Spec > Scoring', change: 'edited', versions: [2, 4], inHead: true },
    { path: 'Spec > Risks', change: 'added', versions: [5], inHead: true },
  ], 'in the head\'s order');
  assert.deepEqual(c.unrecorded, []);
  // Since a later version.
  const since3 = artifacts.changesSince(artifact.id, artifacts.versionByNumber(artifact.id, 3)!.id)!;
  assert.deepEqual(since3.sections.map(s => s.path), ['Spec > Scoring', 'Spec > Risks']);
});

test('a room\'s document is explicit: the first document created in it, until the owner chooses another', () => {
  const t = setup();
  const artifacts = new Artifacts(t.db);
  const first = artifacts.create({ projectId: t.project.id, groupId: t.group.id, title: 'Assessment spec', content: SPEC, authorKind: 'agent' }).artifact;
  const second = artifacts.create({ projectId: t.project.id, groupId: t.group.id, discussionId: t.discussion.id, title: 'Attempt log spec', content: SPEC, authorKind: 'agent' }).artifact;
  assert.equal(artifacts.roomDocumentId(t.group.id), first.id);
  assert.equal(artifacts.forDiscussion(t.discussion.id)!.id, first.id, 'not the document created in this discussion');
  artifacts.setRoomDocument(t.group.id, second.id);
  assert.equal(artifacts.forDiscussion(t.discussion.id)!.id, second.id);
  const other = t.store.createProject({ name: 'Other' });
  const foreign = artifacts.create({ projectId: other.id, title: 'Foreign', content: SPEC, authorKind: 'owner' }).artifact;
  assert.throws(() => artifacts.setRoomDocument(t.group.id, foreign.id), /another project/);
  const g2 = t.store.createGroup({ projectId: t.project.id, name: 'Design' });
  const theirs = artifacts.create({ projectId: t.project.id, groupId: g2.id, title: 'Design doc', content: SPEC, authorKind: 'owner' }).artifact;
  assert.throws(() => artifacts.setRoomDocument(t.group.id, theirs.id), /another room/);
  assert.equal(artifacts.roomDocumentId(g2.id), theirs.id);
});

test('migration: existing rooms get the document the old lookup chose (their stage\'s kind first, then the oldest)', () => {
  const at = MIGRATIONS.findIndex(m => m.includes('ADD COLUMN document_id'));
  assert.ok(at > 0, 'the room-document migration exists');
  const db = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
  const store = new Store(db);
  // The project row as the schema of that time holds it (today's Store also writes later columns, e.g. icon).
  db.exec(`INSERT INTO projects (id, name, created_at) VALUES ('p_old', 'P', '2026-01-01T00:00:00Z')`);
  const p = { id: 'p_old' };
  const define = store.createGroup({ projectId: p.id, name: 'Product' });
  const empty = store.createGroup({ projectId: p.id, name: 'Empty' });
  const insert = (id: string, groupId: string, kind: string, at: string) => db.prepare(`INSERT INTO artifacts (id, project_id, group_id, title, kind, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?)`).run(id, p.id, groupId, id, kind, at, at);
  insert('a_other', define.id, 'other', '2026-01-01T00:00:00Z');
  insert('a_spec_new', define.id, 'spec', '2026-01-03T00:00:00Z');
  insert('a_spec_old', define.id, 'spec', '2026-01-02T00:00:00Z');
  db.prepare(`INSERT INTO artifact_versions (id, artifact_id, number, content, author_kind, note, created_at) VALUES ('v1','a_spec_old',1,'# x','owner','',?)`).run('2026-01-02T00:00:00Z');
  for (const m of MIGRATIONS.slice(at)) db.exec(m);
  const artifacts = new Artifacts(db);
  assert.equal(artifacts.roomDocumentId(define.id), 'a_spec_old');
  assert.equal(artifacts.roomDocumentId(empty.id), null);
  assert.equal(artifacts.version('v1')!.sections, null, 'older versions have no record');
});

test('HTTP: the room document, the changed-sections list, and edit chips carry the sections a reply changed', async () => {
  let docId = '';
  const t = await bootRooms(async (_who, req) => {
    const last = req.input.at(-1)!.text;
    const call = async (name: string, args: unknown) => (await req.executeTool!({ id: name, name, arguments: args })).output;
    if (last.includes('draft the spec')) {
      await call('create_document', { title: 'Assessment spec', markdown: SPEC });
      return { text: 'Drafted.' };
    }
    if (last.includes('fix scoring')) {
      const read = await call('read_document', { document_id: docId, section: 'Spec > Scoring' });
      const hash = /hash:? ?([0-9a-f]{12})/.exec(read)?.[1] ?? '';
      await call('edit_document', { document_id: docId, section: 'Spec > Scoring', base_hash: hash, new_markdown: '## Scoring\nPartial credit per option.\n', summary: 'Partial credit' });
      return { text: 'Scoring updated.' };
    }
    return { text: 'ok' };
  });
  try {
    const room = (await t.api(`/projects/${t.project.id}/rooms`)).body.rooms.find((r: any) => r.stage === 'define');
    await t.say('define', '@PM draft the spec');
    const list = (await t.api(`/projects/${t.project.id}/documents?group=${room.group.id}`)).body;
    docId = list.roomDocumentId;
    assert.ok(docId, 'the created document is the room\'s document');
    const d0 = (await t.api(`/documents/${docId}`)).body;
    assert.equal(d0.changes, null, 'nothing approved yet');
    assert.equal((await t.api(`/documents/${docId}/versions/${d0.head.id}/approve`, { method: 'POST' })).status, 200);
    await t.say('define', '@PM fix scoring');
    const d1 = (await t.api(`/documents/${docId}`)).body;
    assert.equal(d1.head.number, 2);
    assert.deepEqual(d1.changes.sections, [{ path: 'Spec > Scoring', change: 'edited', versions: [2], inHead: true }]);
    assert.deepEqual(d1.versions.find((v: any) => v.number === 2).sections, [{ path: 'Spec > Scoring', change: 'edited' }]);
    const msgs = (await t.api(`/discussions/${room.current.id}`)).body.messages;
    const edit = msgs.find((m: any) => m.meta.documentEdits?.some((e: any) => e.number === 2));
    assert.deepEqual(edit.meta.documentEdits[0].sections, ['Spec > Scoring']);
    // The owner makes another document the room's document.
    // The owner cannot create a document (the lead is its only writer); another one in the room comes from an agent.
    const refused = await t.api(`/projects/${t.project.id}/documents`, { method: 'POST', body: { title: 'Attempt log', content: '# Log\n', groupId: room.group.id } });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /written by the stage's lead agent/);
    const other = t.app.artifacts.create({ projectId: t.project.id, groupId: room.group.id, title: 'Attempt log', content: '# Log\n', authorKind: 'agent' });
    assert.equal((await t.api(`/projects/${t.project.id}/documents?group=${room.group.id}`)).body.roomDocumentId, docId, 'a second document does not replace it');
    assert.equal((await t.api(`/groups/${room.group.id}/document`, { method: 'PUT', body: { documentId: other.artifact.id } })).status, 200);
    assert.equal((await t.api(`/discussions/${room.current.id}`)).body.document.id, other.artifact.id);
    assert.equal((await t.api(`/documents/${docId}/changes?since=${d0.head.id}`)).body.changes.sections.length, 1);
  } finally { await t.close(); }
});
