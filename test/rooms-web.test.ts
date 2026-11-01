// Rooms with chapters in the web app (pure parts): a stage opens its room, the folded divider's label, the sidebar list,
// the chapter waiting for the owner, ⌥N, and that the old "New discussion / New group chat" entry points are gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stageOfDiscussionView, stageTarget } from '../web/src/routes.ts';
import { chapterListOpen, chapterTitle, dividerParts, pastChapters, pendingChapter } from '../web/src/chapters.ts';
import { findMentions, ownerRecipients } from '../web/src/lib.ts';
import { digitOf, is, keysOf, type Keys } from '../web/src/shortcuts.ts';
import type { ChapterView, Participant } from '../web/src/types.ts';

const rooms = [
  { stage: 'define' as const, group: { id: 'product' }, current: { id: 'p3' } },
  { stage: 'design' as const, group: { id: 'design' }, current: { id: 'd1' } },
  { stage: 'plan' as const, group: { id: 'eng' }, current: { id: 'e2' } },
];

test('clicking a stage opens its room at the current chapter; Build opens Build; nothing before the rooms load', () => {
  assert.deepEqual(stageTarget('define', rooms), { kind: 'room', groupId: 'product', discussionId: 'p3' });
  assert.deepEqual(stageTarget('design', rooms), { kind: 'room', groupId: 'design', discussionId: 'd1' });
  assert.deepEqual(stageTarget('plan', rooms), { kind: 'room', groupId: 'eng', discussionId: 'e2' });
  assert.deepEqual(stageTarget('build', rooms), { kind: 'build' });
  assert.deepEqual(stageTarget('define', null), { kind: 'loading' });
  assert.equal(stageOfDiscussionView('plan'), 'plan');
  assert.equal(stageOfDiscussionView(undefined), 'define');
});

const ch = (o: Partial<ChapterView>): ChapterView => ({
  id: 'c', n: 1, title: '', state: 'closed', summary: '', proposedTitle: null, proposedSummary: null, createdAt: '2026-10-29T09:00:00',
  closedAt: '2026-10-30T09:00:00', messageCount: 4, documents: [], decisions: 0, knowledge: 0, roadmapChanges: 0, proposalError: null, ...o,
});

test('the folded divider: title · date · decisions · document version · roadmap changes, each only when there is one', () => {
  assert.deepEqual(dividerParts(ch({ title: 'Scoring rules' })), ['Scoring rules', '30 Oct']);
  assert.deepEqual(dividerParts(ch({ title: 'Scoring rules', decisions: 2, documents: [{ artifactId: 'a', title: 'Spec', from: 9, to: 11 }], roadmapChanges: 1 })),
    ['Scoring rules', '30 Oct', '2 decisions', 'Spec v11', '1 roadmap change']);
  assert.deepEqual(dividerParts(ch({ title: 'X', decisions: 1 })).slice(2), ['1 decision']);
});

test('titles: the confirmed one; while waiting, the proposal or "Chapter n"; the current chapter is "Chapter n"', () => {
  assert.equal(chapterTitle(ch({ title: 'Scope' })), 'Scope');
  assert.equal(chapterTitle(ch({ n: 3, state: 'closing' })), 'Chapter 3');
  assert.equal(chapterTitle(ch({ n: 3, state: 'proposed', proposedTitle: 'Billing' })), 'Billing');
  assert.equal(chapterTitle(ch({ n: 4, state: 'open' })), 'Chapter 4');
});

test('past chapters are every filed one (the current is not); the confirm bar shows the oldest waiting for the owner', () => {
  const list = [ch({ id: 'a', n: 1 }), ch({ id: 'b', n: 2, state: 'proposed' }), ch({ id: 'c', n: 3, state: 'closing' }), ch({ id: 'd', n: 4, state: 'open' })];
  assert.deepEqual(pastChapters(list).map(c => c.id), ['a', 'b', 'c']);
  assert.equal(pendingChapter(list)?.id, 'b');
  assert.equal(pendingChapter([ch({}), ch({ state: 'open' })]), null);
});

test('sidebar chapter lists: only the shown stage is open by default; the owner\u2019s toggle wins; a chapter waiting for the owner keeps it open', () => {
  assert.equal(chapterListOpen({ current: true, pending: false, toggled: undefined }), true);
  assert.equal(chapterListOpen({ current: false, pending: false, toggled: undefined }), false);
  assert.equal(chapterListOpen({ current: true, pending: false, toggled: false }), false);
  assert.equal(chapterListOpen({ current: false, pending: false, toggled: true }), true);
  assert.equal(chapterListOpen({ current: false, pending: true, toggled: false }), true);
});

test('guests are reached by @mention only: members win a clash, and @all means the room’s members', () => {
  const p = (id: string, handle: string) => ({ id, handle }) as Participant;
  const members = [p('pm', 'PM'), p('tl', 'TechLead')];
  const guests = [p('designer', 'Designer'), p('pm2', 'PM')];
  assert.deepEqual(ownerRecipients('@Designer what do you think?', members, guests), ['designer']);
  assert.deepEqual(ownerRecipients('@PM and you?', members, guests), ['pm']);
  assert.deepEqual(findMentions('thoughts, @all?', members, guests), ['pm', 'tl']);
  assert.deepEqual(ownerRecipients('no mention', members, guests), []);
  // The CTO is passed like a guest (the composer does): reached by @CTO only, never by @all.
  const cto = p('cto', 'CTO');
  assert.deepEqual(ownerRecipients('@all status?', members, [cto]).sort(), ['pm', 'tl']);
  assert.deepEqual(ownerRecipients('@CTO status?', members, [cto]), ['cto']);
});

test('⌥N (Alt+N elsewhere) is New topic, by the key’s position; it is not the stage or project shortcut', () => {
  const k = (o: Partial<Keys>): Keys => ({ key: '˜', code: 'KeyN', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  assert.ok(is('room.newTopic', k({ altKey: true }), true));
  assert.ok(is('room.newTopic', k({ altKey: true }), false));
  assert.ok(!is('room.newTopic', k({ altKey: true, metaKey: true }), true));
  assert.ok(!is('room.newTopic', k({}), true));
  assert.equal(digitOf('app.stage', k({ altKey: true }), true), null);
  assert.equal(keysOf('room.newTopic', true), '⌥N');
});

test('the UI offers no way to create group chats or discussions: chapters start only by New topic / Close chapter', () => {
  const read = (f: string) => fs.readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8');
  const ui = ['App.tsx', 'components/Sidebar.tsx', 'components/Chat.tsx', 'components/Dialogs.tsx', 'store.ts'].map(read).join('\n');
  for (const gone of ['New group chat', 'New discussion', 'New design discussion', 'createGroup(', 'createDiscussion(', 'createDesignGroup(']) {
    assert.ok(!ui.includes(gone), `"${gone}" is still in the UI`);
  }
  const store = read('store.ts');
  // The only chapter boundaries: the owner's two actions (the server checks the same).
  assert.match(store, /export async function newTopic\(\)/);
  assert.match(store, /export async function closeChapter\(\)/);
  assert.equal((store.match(/api\.(newTopic|closeChapter)\(/g) ?? []).length, 2);
});
