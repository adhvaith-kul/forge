// Undo for one-click actions (docs/DESIGN.md → Undo; A5) and notes on document sections (→ Notes on sections; B4). Undo
// reverts exactly one recorded approval or chapter confirmation, only inside its window, and refuses with the reason
// when something newer depends on it. Section notes are the owner's, by exact heading path; the lead sees the open ones
// in its turn note and resolves them with resolve_note; the owner can resolve and reopen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootRooms } from './app-helpers.ts';
import type { TurnRequest } from '../server/providers/types.ts';
import { UNDO_GRACE_MS, UNDO_WINDOW_MS } from '../server/core/approvals.ts';
import { notesContext } from '../server/core/sectionNotes.ts';

const SPEC = '# Spec\n\n## Goals\nAdaptive quizzes.\n\n## Data model\nAttempts are immutable.\n';
const ok = async () => ({ text: 'ok' });
const mkDoc = (t: { app: { artifacts: any } }, a: Record<string, unknown>) => t.app.artifacts.create({ authorKind: 'agent', ...a }).artifact as { id: string };

async function withSpec(script: (who: 'gpt' | 'claude', req: TurnRequest) => Promise<{ text: string }> = ok) {
  const t = await bootRooms(script);
  try {
    const room = await t.room('define');
    const doc = mkDoc(t, { projectId: t.project.id, groupId: room.id, discussionId: room.current.id, title: 'Spec', content: SPEC, kind: 'spec' });
    return { t, room, doc };
  } catch (e) { await t.close(); throw e; }
}

test('approve returns its approval id; Undo restores exactly what it replaced (none, then the earlier version)', async () => {
  const { t, doc } = await withSpec();
  try {
    const v1 = t.app.artifacts.head(doc.id);
    const r1 = await t.api(`/documents/${doc.id}/versions/${v1.id}/approve`, { method: 'POST' });
    assert.equal(r1.status, 200);
    assert.match(r1.body.approvalId, /^apr_/);
    // Undo the first approval: nothing approved again, v1 back to draft.
    const u1 = await t.api(`/documents/${doc.id}/approvals/${r1.body.approvalId}/undo`, { method: 'POST' });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.approved, null);
    assert.equal(t.app.artifacts.get(doc.id)!.approvedVersionId, null);
    assert.equal(t.app.artifacts.version(v1.id)!.status, 'draft');
    assert.equal((await t.api(`/documents/${doc.id}/approvals/${r1.body.approvalId}/undo`, { method: 'POST' })).status, 409, 'already undone');
    // Approve v1, then v2; undoing v2 brings v1 back as the approved version (v1 keeps its approved status).
    const a1 = (await t.api(`/documents/${doc.id}/versions/${v1.id}/approve`, { method: 'POST' })).body.approvalId;
    assert.ok(a1);
    const v2 = t.app.artifacts.ownerEdit(doc.id, SPEC + '\n## Risks\nNone.\n');
    const a2 = (await t.api(`/documents/${doc.id}/versions/${v2.id}/approve`, { method: 'POST' })).body.approvalId;
    assert.equal((await t.api(`/documents/${doc.id}/approvals/${a1}/undo`, { method: 'POST' })).status, 409, 'another version was approved since');
    const u2 = await t.api(`/documents/${doc.id}/approvals/${a2}/undo`, { method: 'POST' });
    assert.equal(u2.status, 200);
    assert.equal(u2.body.approved.id, v1.id);
    assert.equal(t.app.artifacts.get(doc.id)!.approvedVersionId, v1.id);
    assert.equal(t.app.artifacts.version(v2.id)!.status, 'draft');
    assert.equal(t.app.artifacts.version(v1.id)!.status, 'approved');
    assert.equal((await t.api(`/documents/${doc.id}/approvals/apr_nope/undo`, { method: 'POST' })).status, 404);
  } finally { await t.close(); }
});

test('Undo refuses with the reason: after its window, after a later approval in the project, for a design document', async () => {
  const { t, room, doc } = await withSpec();
  try {
    const v1 = t.app.artifacts.head(doc.id);
    const a = (await t.api(`/documents/${doc.id}/versions/${v1.id}/approve`, { method: 'POST' })).body.approvalId;
    const rec = t.app.approvals.get(a)!;
    const late = Date.parse(rec.at) + UNDO_WINDOW_MS + UNDO_GRACE_MS + 1;
    assert.match(t.app.approvals.refusal(rec, late)!.message, /only possible for 10 seconds/);
    assert.equal(t.app.approvals.refusal(rec, Date.parse(rec.at) + UNDO_WINDOW_MS), null, 'inside the window');
    // A later approval of another document in the project depends on the spec being approved.
    const tech = mkDoc(t, { projectId: t.project.id, groupId: room.id, discussionId: null, title: 'Tech', content: '# Tech\n', kind: 'tech' });
    await t.api(`/documents/${tech.id}/versions/${t.app.artifacts.head(tech.id).id}/approve`, { method: 'POST' });
    const r = await t.api(`/documents/${doc.id}/approvals/${a}/undo`, { method: 'POST' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /“Tech” v1 was approved after it/);
    // A design document's approval approves its screens too: never undone here.
    const design = mkDoc(t, { projectId: t.project.id, groupId: room.id, discussionId: null, title: 'Design', content: '# Design\n', kind: 'design' });
    const d = (await t.api(`/documents/${design.id}/versions/${t.app.artifacts.head(design.id).id}/approve`, { method: 'POST' })).body.approvalId;
    const rd = await t.api(`/documents/${design.id}/approvals/${d}/undo`, { method: 'POST' });
    assert.equal(rd.status, 409);
    assert.match(rd.body.error, /approves its screens/);
  } finally { await t.close(); }
});

test('confirming a chapter title can be undone: it waits for confirmation again with its title and summary from before', async () => {
  const t = await bootRooms(async (_who, req) => {
    if (req.tools?.some(x => x.name === 'chapter_summary')) {
      await req.executeTool!({ id: 'c', name: 'chapter_summary', arguments: { title: 'Scoring rules', summary: 'Partial credit is out.' } });
      return { text: '' };
    }
    return { text: 'ok' };
  });
  try {
    let room = await t.room('define');
    const first = room.current.id;
    await t.say('define', '@PM scope scoring');
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    const before = t.app.store.discussion(first)!;
    assert.equal((await t.api(`/discussions/${first}/chapter/undo`, { method: 'POST' })).status, 409, 'not confirmed yet');
    assert.equal((await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: {} })).status, 200);
    assert.equal((await t.room('define')).chapters[0].state, 'closed');
    const u = await t.api(`/discussions/${first}/chapter/undo`, { method: 'POST' });
    assert.equal(u.status, 200);
    room = await t.room('define');
    assert.equal(room.chapters[0].state, 'proposed');
    assert.equal(room.chapters[0].proposedTitle, 'Scoring rules', 'the proposal is unchanged');
    const after = t.app.store.discussion(first)!;
    assert.equal(after.topic, before.topic);
    assert.equal(after.chapterSummary, before.chapterSummary);
    assert.equal((await t.api(`/discussions/${first}/chapter/undo`, { method: 'POST' })).status, 409, 'once');
    // Outside the window the server refuses.
    await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: {} });
    assert.throws(() => t.app.rooms.unconfirm(first, Date.now() + UNDO_WINDOW_MS + UNDO_GRACE_MS + 1), /only possible for 10 seconds/);
  } finally { await t.close(); }
});

test('section notes: the owner adds them by exact section on the spec or technical design; resolve, reopen, edit, delete', async () => {
  const { t, room, doc } = await withSpec();
  try {
    const add = (section: string, text: string) => t.api(`/documents/${doc.id}/notes/sections`, { method: 'POST', body: { section, text } });
    const n = await add('Spec > Data model', 'Say how long attempts are kept.');
    assert.equal(n.status, 200);
    assert.equal(n.body.status, 'open');
    assert.equal(n.body.versionNumber, 1);
    assert.equal((await add('Spec > Nowhere', 'x')).status, 409, 'the section must be in the latest version');
    assert.equal((await add('Spec > Goals', '   ')).status, 400, 'empty');
    assert.equal((await add('', 'About the whole document.')).status, 200, '"" is the top of the document');
    const design = mkDoc(t, { projectId: t.project.id, groupId: room.id, discussionId: null, title: 'Design', content: '# Design\n', kind: 'design' });
    assert.equal((await t.api(`/documents/${design.id}/notes/sections`, { method: 'POST', body: { section: '', text: 'x' } })).status, 409, 'design has notes on screens');
    assert.equal((await t.api(`/section-notes/${n.body.id}`, { method: 'PATCH', body: { text: 'Say how long raw answers are kept.' } })).body.text, 'Say how long raw answers are kept.');
    const r = await t.api(`/section-notes/${n.body.id}`, { method: 'PATCH', body: { status: 'resolved' } });
    assert.equal(r.body.status, 'resolved');
    assert.equal(r.body.resolvedBy, 'owner');
    assert.equal((await t.api(`/section-notes/${n.body.id}`, { method: 'PATCH', body: { text: 'x' } })).status, 409, 'reopen to change it');
    assert.equal((await t.api(`/section-notes/${n.body.id}`, { method: 'PATCH', body: { status: 'open' } })).body.status, 'open');
    const list = (await t.api(`/documents/${doc.id}/notes/sections`)).body.notes;
    assert.equal(list.length, 2);
    assert.equal((await t.api(`/section-notes/${list[1].id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await t.api(`/documents/${doc.id}/notes/sections`)).body.notes.length, 1);
  } finally { await t.close(); }
});

test('the lead sees the open notes in its turn note and resolves one with resolve_note; anyone else is refused', async () => {
  const seen: { who: string; text: string }[] = [];
  let noteId = '';
  const results: Record<string, string> = {};
  const { t, doc } = await withSpec(async (who, req) => {
    seen.push({ who, text: req.input.map(i => i.text).join('\n') });
    if (noteId && req.tools?.some(x => x.name === 'resolve_note')) {
      const r = await req.executeTool!({ id: 'r', name: 'resolve_note', arguments: { note_id: noteId, resolution: 'Added a retention line.' } });
      results[who] = typeof r === 'string' ? r : (r as { output: string }).output;
    }
    return { text: 'ok' };
  });
  try {
    const room = await t.room('define');
    const lead = room.participants.find((p: any) => p.id === room.leadId);
    const other = room.participants.find((p: any) => p.id !== room.leadId);
    noteId = (await t.api(`/documents/${doc.id}/notes/sections`, { method: 'POST', body: { section: 'Spec > Data model', text: 'Say how long attempts are kept.' } })).body.id;
    assert.match(notesContext('Spec', t.app.sectionNotes.list(doc.id, 'open')), new RegExp(`\\[note ${noteId}\\] section "Spec > Data model" \\(written on v1\\): Say how long attempts are kept\\.`));
    // Someone who is not the writer is refused (and its turn note has no notes).
    await t.say('define', `@${other.handle} have a look`);
    const otherWho = other.provider === 'chatgpt' ? 'gpt' : 'claude';
    assert.ok(!seen.filter(s => s.who === otherWho).at(-1)!.text.includes(noteId), 'only the writer gets the notes');
    assert.doesNotMatch(results[otherWho] ?? '', /^Resolved/);
    assert.equal(t.app.sectionNotes.get(noteId)!.status, 'open');
    // The lead (the document's writer) sees it and resolves it.
    await t.say('define', `@${lead.handle} please handle the notes`);
    const leadWho = lead.provider === 'chatgpt' ? 'gpt' : 'claude';
    assert.ok(seen.filter(s => s.who === leadWho).at(-1)!.text.includes(`[note ${noteId}]`));
    assert.match(results[leadWho], /^Resolved the note on "Spec > Data model"/);
    const n = t.app.sectionNotes.get(noteId)!;
    assert.equal(n.status, 'resolved');
    assert.equal(n.resolvedBy, lead.id);
    assert.equal(n.resolution, 'Added a retention line.');
  } finally { await t.close(); }
});
