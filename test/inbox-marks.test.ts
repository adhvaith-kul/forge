// Inbox snooze and dismiss (B5, server/core/inboxMarks.ts) and the all-projects Inbox (B1, GET /inbox): explicit marks by
// an item's stable id, a fixed per-kind table of what may be dismissed, and every project's counts from its own Inbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootRooms } from './app-helpers.ts';
import { DISMISSABLE } from '../server/core/inboxMarks.ts';
import { INBOX_KINDS } from '../server/http/api-inbox.ts';

const quiet = async () => ({ text: 'ok' });

test('the dismiss table: approvals, merges and blocking questions can never be dismissed; notices can', () => {
  assert.deepEqual(Object.keys(DISMISSABLE).sort(), [...INBOX_KINDS].sort(), 'every kind has an explicit entry');
  for (const k of ['chapter_title', 'document_version', 'design_version', 'knowledge', 'decision', 'cto_question', 'worker_input', 'merge', 'ticket_escalated'] as const) {
    assert.equal(DISMISSABLE[k], false, k);
  }
  for (const k of ['agent_failed', 'account', 'budget'] as const) assert.equal(DISMISSABLE[k], true, k);
});

test('snooze: the item leaves the list and the counts, waits in snoozed with its time, and returns when the time comes or on unsnooze', async () => {
  const t = await bootRooms(quiet);
  try {
    const k = t.app.kb.create({ projectId: t.project.id, kind: 'decision', title: 'Attempts are append-only', proposedBy: 'agent', discussionId: null });
    const id = `knowledge:${k.id}`;
    const inbox = async () => (await t.api(`/projects/${t.project.id}/inbox`)).body;
    assert.equal((await inbox()).items[0].dismissable, false, 'each item says whether it may be dismissed');

    const until = new Date(Date.now() + 3 * 3600_000).toISOString();
    const snoozed = await t.api(`/projects/${t.project.id}/inbox/snooze`, { method: 'POST', body: { itemId: id, until } });
    assert.equal(snoozed.status, 200);
    assert.deepEqual(snoozed.body.items, []);
    assert.equal(snoozed.body.counts.total, 0, 'a snoozed item is not counted');
    assert.deepEqual(snoozed.body.snoozed.map((i: any) => [i.id, i.snoozedUntil]), [[id, until]]);

    // Refusals: a time in the past, an unknown item.
    assert.equal((await t.api(`/projects/${t.project.id}/inbox/snooze`, { method: 'POST', body: { itemId: id, until: new Date(Date.now() - 1000).toISOString() } })).status, 400);
    assert.equal((await t.api(`/projects/${t.project.id}/inbox/snooze`, { method: 'POST', body: { itemId: 'knowledge:nope', until } })).status, 404);

    const back = await t.api(`/projects/${t.project.id}/inbox/unsnooze`, { method: 'POST', body: { itemId: id } });
    assert.deepEqual(back.body.items.map((i: any) => i.id), [id]);
    assert.deepEqual(back.body.snoozed, []);

    // The time comes: the item is back in the list and the mark is gone.
    t.app.db.prepare('INSERT INTO inbox_marks (project_id, item_id, snoozed_until, dismissed_at, created_at) VALUES (?, ?, ?, NULL, ?)')
      .run(t.project.id, id, new Date(Date.now() - 1000).toISOString(), new Date().toISOString());
    const due = await inbox();
    assert.deepEqual(due.items.map((i: any) => i.id), [id]);
    assert.equal(t.app.db.prepare('SELECT COUNT(*) AS n FROM inbox_marks').get()!.n, 0);

    // An approval can't be dismissed.
    const refused = await t.api(`/projects/${t.project.id}/inbox/dismiss`, { method: 'POST', body: { itemId: id } });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /can't be dismissed/);
  } finally { await t.close(); }
});

test('dismiss: a notice leaves while it keeps waiting; once it clears and comes back it shows again', async () => {
  const t = await bootRooms(quiet);
  try {
    await t.rooms();
    const gpt = t.app.providers.find(p => p.id === 'chatgpt')!;
    gpt.status = async () => ({ provider: 'chatgpt', ready: false, detail: 'Signed out' });
    const inbox = async () => (await t.api(`/projects/${t.project.id}/inbox`)).body;
    assert.deepEqual((await inbox()).items.map((i: any) => [i.id, i.dismissable]), [['account:chatgpt', true]]);
    const gone = await t.api(`/projects/${t.project.id}/inbox/dismiss`, { method: 'POST', body: { itemId: 'account:chatgpt' } });
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.body.items, []);
    assert.deepEqual(gone.body.snoozed, []);
    assert.deepEqual((await inbox()).items, [], 'still dismissed while it waits');
    gpt.status = async () => ({ provider: 'chatgpt', ready: true });
    assert.deepEqual((await inbox()).items, []);
    gpt.status = async () => ({ provider: 'chatgpt', ready: false, detail: 'Signed out' });
    assert.deepEqual((await inbox()).items.map((i: any) => i.id), ['account:chatgpt'], 'it came back: shown again');
  } finally { await t.close(); }
});

test('all projects: every project\'s items name their project; byProject is each project\'s own Inbox total', async () => {
  const t = await bootRooms(quiet);
  try {
    const other = (await t.api('/projects', { method: 'POST', body: { name: 'Billing' } })).body;
    t.app.kb.create({ projectId: t.project.id, kind: 'decision', title: 'A', proposedBy: 'agent', discussionId: null });
    const b1 = t.app.kb.create({ projectId: other.id, kind: 'decision', title: 'B', proposedBy: 'agent', discussionId: null });
    t.app.kb.create({ projectId: other.id, kind: 'constraint', title: 'C', proposedBy: 'agent', discussionId: null });
    const all = (await t.api('/inbox')).body;
    assert.deepEqual(all.byProject, { [t.project.id]: 1, [other.id]: 2 });
    assert.equal(all.counts.total, 3);
    assert.deepEqual(all.items.map((i: any) => [i.projectId, i.title]).sort(), [[t.project.id, 'A'], [other.id, 'B'], [other.id, 'C']].sort());
    for (const p of [t.project.id, other.id]) assert.equal((await t.api(`/projects/${p}/inbox`)).body.counts.total, all.byProject[p], 'the same counting');
    // A snooze in one project lowers only its count.
    await t.api(`/projects/${other.id}/inbox/snooze`, { method: 'POST', body: { itemId: `knowledge:${b1.id}`, until: new Date(Date.now() + 86_400_000).toISOString() } });
    const after = (await t.api('/inbox')).body;
    assert.deepEqual(after.byProject, { [t.project.id]: 1, [other.id]: 1 });
    assert.deepEqual(after.snoozed.map((i: any) => i.projectId), [other.id]);
  } finally { await t.close(); }
});
