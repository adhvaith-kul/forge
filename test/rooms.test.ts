// Rooms with chapters (docs/ARCHITECTURE.md §6.7): one room per discussion stage, explicit chapter boundaries, the lead's
// typed chapter_summary proposal, guests by @mention, what a new chapter's context holds, and the migration of old groups.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootRooms } from './app-helpers.ts';
import type { TurnRequest } from '../server/providers/types.ts';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';
import { Artifacts } from '../server/core/artifacts.ts';
import { Knowledge } from '../server/core/knowledge.ts';
import { Rooms } from '../server/core/rooms.ts';
import { Roadmap, type Actor } from '../server/core/roadmap.ts';
import { ownerRecipients } from '../server/core/mentions.ts';

const isChapterRun = (req: TurnRequest) => !!req.tools?.some(t => t.name === 'chapter_summary');
const inputText = (req: TurnRequest) => req.input.map(i => i.text).join('\n');

/** Replies "ok"; on a chapter run the lead proposes a fixed title and summary through the tool. */
function proposing(title = 'Scoring rules', summary = 'We agreed partial credit is out. Scores are stored per attempt.') {
  return async (_who: 'gpt' | 'claude', req: TurnRequest) => {
    if (isChapterRun(req)) {
      await req.executeTool!({ id: 'c', name: 'chapter_summary', arguments: { title, summary } });
      return { text: '' };
    }
    return { text: 'ok' };
  };
}

test('a project gets one room per stage with leads and members from Settings → Defaults; idempotent; members stay editable', async () => {
  const t = await bootRooms(proposing(), async api => {
    const r = await api('/settings/defaults/discussions', { method: 'PATCH', body: { models: {
      chatgpt: { model: 'fake-small', effort: 'low' }, 'claude-cli': { model: 'fake-large', effort: 'high' } } } });
    assert.equal(r.status, 200);
  });
  try {
    const rooms = await t.rooms();
    assert.deepEqual(rooms.map(r => [r.stage, r.name]), [['define', 'Product'], ['design', 'Design'], ['plan', 'Engineering']]);
    const lead = (r: any) => r.participants.find((p: any) => p.id === r.leadId);
    const names = (r: any) => r.participants.map((p: any) => p.name);
    const [product, design, eng] = rooms;
    assert.equal(lead(product).name, 'PM');
    assert.deepEqual([lead(product).provider, lead(product).model, lead(product).effort], ['chatgpt', 'fake-small', 'low'], 'the default ChatGPT model');
    assert.deepEqual(names(product), ['PM', 'Tech Lead']);
    assert.deepEqual([product.participants[1].model, product.participants[1].effort], ['fake-large', 'high'], 'the default Claude model');
    assert.equal(lead(design).name, 'Designer');
    assert.deepEqual(names(design), ['Designer', 'PM']);
    assert.equal(lead(eng).name, 'Tech Lead');
    assert.deepEqual(names(eng), ['Tech Lead', 'PM']);
    assert.match(lead(eng).rolePrompt, /technical design/);
    for (const r of rooms) {
      assert.equal(r.chapters.length, 1);
      assert.equal(r.chapters[0].state, 'open');
      assert.equal(r.current.id, r.chapters[0].id);
    }
    // Idempotent: the same rooms and chapters.
    const again = await t.rooms();
    assert.deepEqual(again.map(r => [r.group.id, r.current.id]), rooms.map(r => [r.group.id, r.current.id]));
    // Members are editable per room (the room is a group).
    const added = await t.api(`/groups/${eng.group.id}/participants`, { method: 'POST', body: { name: 'Reviewer', provider: 'chatgpt', model: 'fake-large' } });
    assert.equal(added.status, 200);
    assert.deepEqual(names(await t.room('plan')), ['Tech Lead', 'PM', 'Reviewer']);
    assert.deepEqual(names(await t.room('define')), ['PM', 'Tech Lead'], 'other rooms are unchanged');
  } finally { await t.close(); }
});

test('an @mentioned guest from another room answers in this room, recorded here; membership is unchanged; members win a name clash', async () => {
  const seen: { who: string; key: string }[] = [];
  const t = await bootRooms(async (who, req) => { seen.push({ who, key: req.sessionKey }); return { text: `${who} here` }; });
  try {
    const product = await t.room('define');
    const design = await t.room('design');
    const designer = design.participants.find((p: any) => p.name === 'Designer');
    await t.say('define', '@Designer how should the score screen feel?');
    const msgs = (await t.api(`/discussions/${product.current.id}`)).body.messages as any[];
    const reply = msgs.find(m => m.authorKind === 'agent');
    assert.equal(reply.participantId, designer.id, 'the Design room\'s designer answered');
    assert.equal(reply.discussionId, product.current.id, 'recorded in the Product chapter');
    assert.ok(seen.at(-1)!.key.startsWith(`${product.current.id}:${designer.id}`), 'its own session in this chapter');
    assert.deepEqual((await t.room('define')).participants.map((p: any) => p.name), ['PM', 'Tech Lead'], 'not added to the room');
    assert.equal((await t.api(`/discussions/${design.current.id}`)).body.messages.length, 0, 'nothing in the Design room');
    // @PM in the Product room is the Product room's PM, not the Design room's.
    await t.say('define', '@PM and you?');
    const pm = product.participants.find((p: any) => p.name === 'PM');
    const last = ((await t.api(`/discussions/${product.current.id}`)).body.messages as any[]).filter(m => m.authorKind === 'agent').at(-1);
    assert.equal(last.participantId, pm.id);
    // @all means the room's members; a guest answers only when named (server/core/mentions.ts, as the engine calls it).
    const members = product.participants.map((p: any) => ({ id: p.id, handle: p.handle }));
    assert.deepEqual(ownerRecipients('@all thoughts?', members, [{ id: designer.id, handle: 'Designer' }]).sort(), members.map((m: any) => m.id).sort());
  } finally { await t.close(); }
});

test('@all addresses the room\'s members only — never the CTO (reserved @CTO) or guests; with Work mode off it is not refused', async () => {
  const t = await bootRooms(async who => ({ text: `${who} here` }));
  try {
    const product = await t.room('define');
    const res = await t.say('define', '@all thoughts?');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const replies = ((await t.api(`/discussions/${product.current.id}`)).body.messages as any[]).filter(m => m.authorKind === 'agent');
    assert.deepEqual(replies.map(m => m.participantId).sort(), product.participants.map((p: any) => p.id).sort());
    assert.equal((await t.api(`/discussions/${product.current.id}/messages`, { method: 'POST', body: { text: '@CTO status?' } })).status, 409,
      'the explicit @CTO is still refused while Work mode is off');
  } finally { await t.close(); }
});

test('chapters end only by an explicit owner action: typing continues; New topic on an empty chapter changes nothing; Finish ends nothing', async () => {
  const t = await bootRooms(proposing());
  try {
    const first = (await t.room('define')).current.id;
    assert.equal((await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' })).status, 409, 'nothing to close yet');
    const empty = await t.api(`/rooms/${(await t.room('define')).group.id}/new-topic`, { method: 'POST' });
    assert.equal(empty.body.closed, null);
    assert.equal(empty.body.current.id, first, 'an empty chapter already is a new topic');
    for (const text of ['@PM one', '@PM a completely different subject now', '@TechLead and another', 'let us talk about billing instead']) await t.say('define', text);
    assert.equal((await t.api(`/discussions/${first}/finish`, { method: 'POST', body: {} })).status, 200);
    let room = await t.room('define');
    assert.equal(room.chapters.length, 1, 'no boundary without an owner action');
    assert.equal(room.current.id, first);
    // New topic closes it and opens the next.
    const nt = await t.api(`/rooms/${room.group.id}/new-topic`, { method: 'POST' });
    assert.equal(nt.body.closed.id, first);
    await t.app.engine.waitIdle(first);
    room = await t.room('define');
    assert.equal(room.chapters.length, 2);
    assert.notEqual(room.current.id, first);
    assert.equal(room.chapters[0].state, 'proposed');
    // Close chapter on the new one (after a message).
    await t.say('define', '@PM next');
    const cc = await t.api(`/discussions/${room.current.id}/close-chapter`, { method: 'POST' });
    assert.equal(cc.status, 200);
    assert.equal((await t.api(`/discussions/${room.current.id}/close-chapter`, { method: 'POST' })).status, 409, 'already closed');
    assert.equal((await t.room('define')).chapters.length, 3);
  } finally { await t.close(); }
});

test('chapter_summary: offered only on the lead\'s chapter run; the owner confirms, edits or skips (fallback "Chapter n · date")', async () => {
  const toolsSeen: string[][] = [];
  const t = await bootRooms(async (who, req) => {
    toolsSeen.push((req.tools ?? []).map(x => x.name));
    if (isChapterRun(req)) {
      // A reply run's tool list never has it; a chapter run has nothing else.
      await req.executeTool!({ id: 'c', name: 'chapter_summary', arguments: { title: '  Scoring   rules ', summary: 'Partial credit is out.' } });
      return { text: 'Proposed.' };
    }
    if (who === 'gpt') {
      const r = await req.executeTool!({ id: 'x', name: 'chapter_summary', arguments: { title: 'Sneaky', summary: 'x' } });
      return { text: `tool said ${typeof r === 'string' ? r : JSON.stringify(r)}` };
    }
    return { text: 'ok' };
  });
  try {
    const room = await t.room('define');
    const lead = room.participants.find((p: any) => p.id === room.leadId);
    await t.say('define', '@PM let us scope scoring');
    assert.ok(toolsSeen.every(ts => !ts.includes('chapter_summary')), 'reply runs never get the tool');
    const first = room.current.id;
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    assert.deepEqual(toolsSeen.at(-1), ['chapter_summary'], 'the chapter run has only that tool');
    let ch = (await t.room('define')).chapters[0];
    assert.equal(ch.state, 'proposed');
    assert.equal(ch.proposedTitle, 'Scoring rules');
    assert.equal(ch.proposedSummary, 'Partial credit is out.');
    const msgs = (await t.api(`/discussions/${first}`)).body.messages as any[];
    assert.ok(!msgs.some(m => m.text === 'Proposed.'), 'the chapter run writes no message');
    const runs = t.app.store.runs(first);
    assert.equal(runs.at(-1)!.kind, 'chapter');
    assert.equal(runs.at(-1)!.participantId, lead.id, 'the room\'s lead proposes');
    // Confirm with an edited title; the summary stays the proposal.
    const ok = await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: { title: 'Scoring: no partial credit' } });
    assert.equal(ok.status, 200);
    ch = (await t.room('define')).chapters[0];
    assert.deepEqual([ch.state, ch.title, ch.summary], ['closed', 'Scoring: no partial credit', 'Partial credit is out.']);
    assert.equal((await t.api(`/discussions/${first}`)).body.discussion.status, 'ended');
    assert.equal((await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: {} })).status, 409, 'already closed');

    // Skip: "Chapter n · <date>", no summary.
    await t.say('define', '@TechLead feasibility?');
    const second = (await t.room('define')).current.id;
    await t.api(`/discussions/${second}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(second);
    await t.api(`/discussions/${second}/chapter`, { method: 'POST', body: { skip: true } });
    ch = (await t.room('define')).chapters[1];
    assert.match(ch.title, /^Chapter 2 · \d{1,2} [A-Z][a-z]{2}$/);
    assert.equal(ch.summary, '');
    // Confirm on an open chapter is refused.
    assert.equal((await t.api(`/discussions/${(await t.room('define')).current.id}/chapter`, { method: 'POST', body: {} })).status, 409);
  } finally { await t.close(); }
});

test('a lead that proposes nothing leaves the chapter waiting with the reason; the owner types the title', async () => {
  const t = await bootRooms(async () => ({ text: 'Here is a title: Scoring' }));
  try {
    await t.say('plan', '@TechLead hi');
    const first = (await t.room('plan')).current.id;
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    const ch = (await t.room('plan')).chapters[0];
    assert.equal(ch.state, 'proposed');
    assert.equal(ch.proposedTitle, null, 'its prose is never read as a title');
    assert.match(ch.proposalError, /without proposing a title/);
    await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: { title: 'Kick-off', summary: 'Agreed the scope.' } });
    const done = (await t.room('plan')).chapters[0];
    assert.deepEqual([done.title, done.summary, done.proposalError], ['Kick-off', 'Agreed the scope.', null]);
  } finally { await t.close(); }
});

test('folded divider data: number, title, date and what the chapter produced, from explicit records', async () => {
  const t = await bootRooms(async (who, req) => {
    if (isChapterRun(req)) {
      await req.executeTool!({ id: 'c', name: 'chapter_summary', arguments: { title: 'Spec draft', summary: 'Drafted the spec.' } });
      return { text: '' };
    }
    if (who === 'gpt' && inputText(req).includes('wrap-up')) {
      await req.executeTool!({ id: 'k', name: 'propose_knowledge', arguments: { kind: 'decision', title: 'No partial credit' } });
      return { text: '## Conclusions' };
    }
    if (who === 'gpt' && inputText(req).includes('draft')) {
      await req.executeTool!({ id: 'd', name: 'create_document', arguments: { title: 'Spec', markdown: '# Spec\n\nv1\n' } });
      return { text: 'Drafted.' };
    }
    return { text: 'ok' };
  });
  try {
    await t.say('define', '@PM draft the spec');
    const first = (await t.room('define')).current.id;
    await t.api(`/discussions/${first}/messages`, { method: 'POST', body: { text: '/wrap' } });
    await t.app.engine.waitIdle(first);
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: {} });
    const ch = (await t.room('define')).chapters[0];
    assert.equal(ch.n, 1);
    assert.equal(ch.title, 'Spec draft');
    assert.ok(ch.closedAt);
    assert.equal(ch.decisions, 1);
    assert.equal(ch.documents.length, 1);
    assert.deepEqual([ch.documents[0].title, ch.documents[0].from, ch.documents[0].to], ['Spec', 1, 1]);
    assert.ok(ch.messageCount >= 2);
    // The room's document is the room's, in every chapter.
    const next = (await t.room('define')).current.id;
    assert.equal((await t.api(`/discussions/${next}`)).body.document?.title, 'Spec');
  } finally { await t.close(); }
});

test('a new chapter starts from the briefing plus earlier chapters\' titles and summaries — never their transcripts — for both providers; Claude sessions rotate', async () => {
  const reqs: { who: string; req: TurnRequest }[] = [];
  const t = await bootRooms(async (who, req) => {
    reqs.push({ who, req });
    if (isChapterRun(req)) {
      await req.executeTool!({ id: 'c', name: 'chapter_summary', arguments: { title: 'Scoring rules', summary: 'Partial credit is out.' } });
      return { text: '' };
    }
    return { text: `${who}: noted` };
  });
  try {
    await t.say('define', '@PM SECRET-OLD-TRANSCRIPT one');
    await t.say('define', '@TechLead SECRET-OLD-TRANSCRIPT two');
    await t.say('define', '@TechLead and a follow-up');
    const first = (await t.room('define')).current.id;
    const tl = (await t.room('define')).participants.find((p: any) => p.name === 'Tech Lead');
    const oldClaude = reqs.filter(r => r.who === 'claude').at(-1)!.req;
    assert.ok(!inputText(oldClaude).includes('[Project briefing]'), 'within a chapter Claude gets only the new messages');
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: {} });
    assert.ok(t.claude.closed.some(k => k.startsWith(`${first}:${tl.id}`)), 'the closed chapter\'s Claude session ended');

    await t.say('define', '@PM fresh topic');
    await t.say('define', '@TechLead fresh topic');
    const second = (await t.room('define')).current.id;
    for (const who of ['gpt', 'claude']) {
      const r = reqs.filter(x => x.who === who && !isChapterRun(x.req)).at(-1)!.req;
      const text = inputText(r);
      assert.ok(r.sessionKey.startsWith(`${second}:`), `${who}: a session for the new chapter`);
      assert.match(text, /\[Project briefing\]/, `${who}: briefing`);
      assert.match(text, /## Earlier chapters in this room/, `${who}: earlier chapters`);
      assert.match(text, /Chapter 1: Scoring rules/);
      assert.match(text, /Partial credit is out\./);
      assert.ok(!text.includes('SECRET-OLD-TRANSCRIPT'), `${who}: no earlier transcript`);
    }
    const claudeNew = reqs.filter(x => x.who === 'claude' && !isChapterRun(x.req)).at(-1)!.req;
    assert.notEqual(claudeNew.sessionKey.split(':')[0], oldClaude.sessionKey.split(':')[0], 'Claude rotated to a new session');
  } finally { await t.close(); }
});

test('search covers every chapter of every room', async () => {
  const t = await bootRooms(proposing());
  try {
    await t.say('define', 'zebrafish in chapter one');
    const first = (await t.room('define')).current.id;
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: {} });
    await t.say('define', 'zebrafish in chapter two');
    await t.say('plan', 'zebrafish in engineering');
    const found = (await t.api(`/projects/${t.project.id}/search?q=zebrafish`)).body.results as any[];
    assert.equal(found.length, 3);
    assert.deepEqual(new Set(found.map(r => r.groupName)), new Set(['Product', 'Engineering']));
    assert.ok(found.some(r => r.discussionTopic === 'Scoring rules'), 'the closed chapter is found under its title');
  } finally { await t.close(); }
});

test('migration: existing group chats become the rooms; extra ones are archived with their documents moved; ended discussions are closed chapters', async () => {
  const db = openDb(':memory:');
  const store = new Store(db);
  const artifacts = new Artifacts(db);
  const kb = new Knowledge(db);
  const p = store.createProject({ name: 'Old' });
  const older = store.createGroup({ projectId: p.id, name: 'Architecture', stage: 'define' });
  const a1 = store.addParticipant({ groupId: older.id, name: 'GPT', provider: 'chatgpt', model: 'm' });
  const newer = store.createGroup({ projectId: p.id, name: 'Pricing', stage: 'define' });
  store.addParticipant({ groupId: newer.id, name: 'Claude', provider: 'claude-cli', model: 'm' });
  const oldD = store.createDiscussion({ groupId: older.id, topic: 'Scope' });
  const doc = artifacts.create({ projectId: p.id, groupId: older.id, discussionId: oldD.id, title: 'Spec', content: '# Spec\n', authorKind: 'owner' });
  const ended = store.createDiscussion({ groupId: newer.id, topic: 'Old talk' });
  store.updateDiscussion(ended.id, { status: 'ended', endedAt: '2026-10-01T10:00:00.000Z' });
  const open1 = store.createDiscussion({ groupId: newer.id, topic: 'A' });
  const open2 = store.createDiscussion({ groupId: newer.id, topic: 'B' });
  db.prepare('UPDATE groups SET last_activity_at=? WHERE id=?').run('2026-10-01T00:00:00.000Z', older.id);
  db.prepare('UPDATE groups SET last_activity_at=? WHERE id=?').run('2026-10-20T00:00:00.000Z', newer.id);
  const created: string[] = [];
  const rooms = new Rooms({ store, artifacts, kb,
    modelFor: async () => ({ model: 'm', effort: null }), designer: () => ({ model: 'd', effort: null }),
    requestSummary: id => { created.push(id); }, endDiscussion: async () => {}, changed: () => {} });
  void a1;
  await rooms.ensure(p.id);
  await rooms.ensure(p.id);
  const view = rooms.view(p.id);
  assert.deepEqual(view.map(v => v.name), ['Product', 'Design', 'Engineering']);
  const product = view[0];
  assert.equal(product.group.id, newer.id, 'the most recently active group became the room');
  const other = older.id;
  assert.ok(store.group(other)!.archivedAt, 'the other group is archived (kept, hidden)');
  assert.ok(!store.groups(p.id).some(g => g.id === other));
  assert.equal(artifacts.get(doc.artifact.id)!.groupId, product.group.id, 'its document moved to the room');
  assert.equal(store.discussion(ended.id)!.chapterState, 'closed');
  const open = [open1, open2].map(d => store.discussion(d.id)!);
  assert.equal(open.filter(d => d.chapterState === 'open').length, 1, 'only one open chapter per room');
  assert.equal(product.current.id, open.find(d => d.chapterState === 'open')!.id);
  assert.equal(product.chapters.filter(c => c.state === 'open').length, 1);
  // Re-running keeps the explicit room even if another group of the stage becomes more recent.
  const later = store.createGroup({ projectId: p.id, name: 'New one', stage: 'define' });
  await rooms.ensure(p.id);
  assert.equal(rooms.view(p.id)[0].group.id, product.group.id);
  assert.ok(store.group(later.id)!.archivedAt);
  assert.deepEqual(created, [], 'migration asks no model for anything');
});

test('migration: members named after providers take their role names (by exact role title only); a taken handle is left alone', async () => {
  const db = openDb(':memory:');
  const store = new Store(db);
  const p = store.createProject({ name: 'Old' });
  const g = store.createGroup({ projectId: p.id, name: 'Product', stage: 'define' });
  const pm = store.addParticipant({ groupId: g.id, name: 'GPT', provider: 'chatgpt', model: 'm', roleTitle: 'Product Manager' });
  const tl = store.addParticipant({ groupId: g.id, name: 'Claude', provider: 'claude-cli', model: 'm', roleTitle: 'Technical Lead' });
  const custom = store.addParticipant({ groupId: g.id, name: 'Critic', provider: 'chatgpt', model: 'm', roleTitle: 'Product manager (growth)' });
  const d = store.createGroup({ projectId: p.id, name: 'Design', stage: 'design' });
  store.addParticipant({ groupId: d.id, name: 'Designer', handle: 'Designer', provider: 'chatgpt', model: 'm', roleTitle: 'Brand' });
  const des = store.addParticipant({ groupId: d.id, name: 'Claude', provider: 'claude-cli', model: 'm', roleTitle: 'UI/UX Designer' });
  const rooms = new Rooms({ store, artifacts: new Artifacts(db), kb: new Knowledge(db),
    modelFor: async () => ({ model: 'm', effort: null }), designer: () => ({ model: 'd', effort: null }),
    requestSummary: () => {}, endDiscussion: async () => {}, changed: () => {} });
  await rooms.ensure(p.id);
  await rooms.ensure(p.id);
  const who = (id: string) => { const x = store.participant(id)!; return [x.name, x.handle]; };
  assert.deepEqual(who(pm.id), ['PM', 'PM']);
  assert.deepEqual(who(tl.id), ['Tech Lead', 'TechLead']);
  assert.deepEqual(who(custom.id), ['Critic', 'Critic'], 'a role title that is not an exact match is not renamed');
  assert.deepEqual(who(des.id), ['Claude', 'Claude'], 'the handle @Designer is already taken in that room');
});

test('technical design gate: flagged items need a tech link to an approved tech document; the override still covers it', () => {
  const db = openDb(':memory:');
  const p = new Store(db).createProject({ name: 'P' });
  const artifacts = new Artifacts(db);
  const rm = new Roadmap(db);
  const owner: Actor = { kind: 'owner' };
  const m: Actor = { kind: 'model', participantId: 'tl', discussionId: 'd', runId: 'r' };
  const spec = artifacts.create({ projectId: p.id, title: 'Spec', content: '# Spec\n', authorKind: 'owner' });
  artifacts.approveVersion(spec.version.id);
  const ph = rm.add(p.id, owner, { level: 'phase', title: 'P1' });
  const f = rm.add(p.id, owner, { parentId: ph.id, level: 'feature', title: 'F' });
  const sf = rm.add(p.id, owner, { parentId: f.id, level: 'subfeature', title: 'S' });
  const step = rm.add(p.id, owner, { parentId: sf.id, level: 'step', title: 'Scoring store' });
  const plain = rm.add(p.id, owner, { parentId: sf.id, level: 'step', title: 'Copy tweak' });
  for (const id of [step.id, plain.id]) {
    rm.update(id, owner, { acceptance: ['works'] });
    rm.addLink(id, owner, { type: 'spec', ref: spec.artifact.id });
  }
  // Models may flag it while planned/specified.
  assert.equal(rm.update(step.id, m, { needsTechDesign: true }).needsTechDesign, true);
  assert.throws(() => rm.setStatus(step.id, owner, 'ready'), /technical design/);
  // A spec document is not a tech document.
  rm.addLink(step.id, m, { type: 'tech', ref: spec.artifact.id });
  assert.throws(() => rm.setStatus(step.id, owner, 'ready'), /tech/);
  const tech = artifacts.create({ projectId: p.id, title: 'Scoring design', kind: 'tech', content: '# Design\n', authorKind: 'agent' });
  rm.addLink(step.id, m, { type: 'tech', ref: tech.artifact.id });
  assert.throws(() => rm.setStatus(step.id, owner, 'ready'), /approved version of the technical design "Scoring design"/);
  artifacts.approveVersion(tech.version.id);
  const ready = rm.setStatus(step.id, owner, 'ready');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.links.find(l => l.ref === tech.artifact.id)!.version, 1, 'the approved version is recorded on the link');
  assert.throws(() => rm.update(step.id, owner, { needsTechDesign: false }), /only change while the item is planned or specified/);
  // Unflagged items are not gated by it.
  assert.equal(rm.setStatus(plain.id, owner, 'ready').status, 'ready');
  // Override covers the tech gate too, recording what was missing.
  const flagged = rm.add(p.id, owner, { parentId: sf.id, level: 'step', title: 'Flagged' });
  rm.update(flagged.id, owner, { needsTechDesign: true });
  assert.equal(rm.markReadyWithoutApproval(flagged.id, 'Spike').status, 'ready');
  const ev = rm.events(p.id).at(-1)!;
  assert.ok((ev.evidence.missing as string[]).some(x => /technical design/.test(x)), JSON.stringify(ev.evidence.missing));
});

test('a chat keeps its repository connection across chapters (New topic and Close chapter carry it forward)', async () => {
  const t = await bootRooms(proposing());
  try {
    const room = await t.room('define');
    const first = room.current.id;
    t.app.store.db.prepare("INSERT INTO repos (id, project_id, name, clone_path, status, created_at) VALUES ('repo_x', ?, 'x', '/tmp/x', 'ready', '2026-01-01')").run(room.group.projectId);
    t.app.store.db.prepare("UPDATE discussions SET repo_id = 'repo_x' WHERE id = ?").run(first);
    await t.say('define', '@PM one');
    const nt = await t.api(`/rooms/${room.group.id}/new-topic`, { method: 'POST' });
    const next = nt.body.current.id;
    assert.notEqual(next, first);
    const repoOf = (id: string) => (t.app.store.db.prepare('SELECT repo_id FROM discussions WHERE id = ?').get(id) as { repo_id: string | null }).repo_id;
    assert.equal(repoOf(next), 'repo_x');
    await t.app.engine.waitIdle(first);
    await t.say('define', '@PM two');
    const cc = await t.api(`/discussions/${next}/close-chapter`, { method: 'POST' });
    assert.equal(repoOf(cc.body.current.id), 'repo_x');
  } finally { await t.close(); }
});
