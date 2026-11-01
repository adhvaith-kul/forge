// The conversation map (docs/DESIGN.md → Shell → RoomConversation → Conversation map): one tick per message the owner
// sent across every chapter of a room, ⌥↑ / ⌥↓ between them, and GET /rooms/:id/map that feeds the past chapters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootRooms } from './app-helpers.ts';
import { buildMap, firstLine, ownerTurns, stepTurn, turnCount, type ChapterTurns } from '../web/src/conversationMap.ts';
import { firstLine as serverFirstLine } from '../server/core/rooms.ts';
import { is, keysOf, type Keys } from '../web/src/shortcuts.ts';
import type { ChapterView, Message } from '../web/src/types.ts';

const ch = (o: Partial<ChapterView>): ChapterView => ({
  id: 'c', n: 1, title: '', state: 'closed', summary: '', proposedTitle: null, proposedSummary: null, createdAt: '2026-10-29T09:00:00',
  closedAt: '2026-10-30T09:00:00', messageCount: 4, documents: [], decisions: 0, knowledge: 0, roadmapChanges: 0, proposalError: null, ...o,
});
const msg = (o: Partial<Message>): Message => ({
  id: 'm', discussionId: 'cur', seq: 1, authorKind: 'owner', participantId: null, kind: 'chat', targets: [], replyToId: null, causeId: null,
  rootId: null, runId: null, status: 'complete', text: 'hi', meta: {} as Message['meta'], clientId: null, createdAt: '2026-11-01T10:46:00', ...o,
});

test('firstLine: leading whitespace dropped, cut at the first newline, at most 120 characters; the server uses the same rule', () => {
  const cases = ['How should we store attempts?\nSecond line', '\n\n  Leading blank lines\nmore', 'x'.repeat(200), '', 'one line'];
  for (const c of cases) assert.equal(firstLine(c), serverFirstLine(c), JSON.stringify(c));
  assert.equal(firstLine('How should we store attempts?\nSecond line'), 'How should we store attempts?');
  assert.equal(firstLine('\n\n  Leading blank lines\nmore'), 'Leading blank lines');
  assert.equal(firstLine('x'.repeat(200)).length, 120);
  assert.ok(firstLine('x'.repeat(200)).endsWith('…'));
  assert.equal(firstLine('x'.repeat(120)), 'x'.repeat(120), 'exactly 120 is not cut');
});

test('the map: every chapter in the room\'s order; the current one from its live messages (owner only, no notices), the others from the server', () => {
  const chapters = [ch({ id: 'a', n: 1 }), ch({ id: 'b', n: 2 }), ch({ id: 'cur', n: 3, state: 'open', closedAt: null })];
  const fetched: ChapterTurns[] = [
    { id: 'a', turns: [{ id: 'a1', seq: 1, createdAt: 'x', firstLine: 'first' }, { id: 'a2', seq: 4, createdAt: 'x', firstLine: 'second' }] },
    { id: 'b', turns: [] },
    { id: 'cur', turns: [{ id: 'stale', seq: 1, createdAt: 'x', firstLine: 'stale' }] },
  ];
  const live = [
    msg({ id: 'o1', seq: 1, text: 'Question one\nmore' }),
    msg({ id: 'r1', seq: 2, authorKind: 'agent', participantId: 'p' }),
    msg({ id: 'n1', seq: 3, authorKind: 'owner', kind: 'notice' }),
    msg({ id: 's1', seq: 4, authorKind: 'system' }),
    msg({ id: 'o2', seq: 5, text: 'Question two' }),
  ];
  const map = buildMap(chapters, 'cur', live, fetched);
  assert.deepEqual(map.map(c => [c.chapter.id, c.current, c.turns.map(t => t.id)]),
    [['a', false, ['a1', 'a2']], ['b', false, []], ['cur', true, ['o1', 'o2']]]);
  assert.equal(map[2].turns[0].firstLine, 'Question one');
  assert.equal(turnCount(map), 4);
  // Before the server's map has loaded, past chapters have no ticks yet.
  assert.equal(turnCount(buildMap(chapters, 'cur', live, null)), 2);
  assert.deepEqual(ownerTurns([msg({ id: 'x', authorKind: 'agent' })]), []);
});

test('⌥↑ / ⌥↓: relative to the topmost message of yours in view (or the last map jump while still in view)', () => {
  // In view: step from the topmost one.
  assert.equal(stepTurn(['above', 'in', 'in', 'below'], 1), 2);
  assert.equal(stepTurn(['above', 'in', 'in', 'below'], -1), 0);
  // The last jump anchors while it is still in view (scrollToMessage centres it, so the one before may also be in view).
  assert.equal(stepTurn(['above', 'in', 'in', 'below'], 1, 2), 3);
  assert.equal(stepTurn(['above', 'in', 'in', 'below'], 1, 0), 2, 'a last jump out of view is ignored');
  // Nothing of yours in view (reading a long reply): the nearest below / above.
  assert.equal(stepTurn(['above', 'above', 'below', 'below'], 1), 2);
  assert.equal(stepTurn(['above', 'above', 'below', 'below'], -1), 1);
  // Ends.
  assert.equal(stepTurn(['in', 'below'], -1), null);
  assert.equal(stepTurn(['above', 'in'], 1), null);
  assert.equal(stepTurn(['above', 'above'], 1), null);
  assert.equal(stepTurn([], -1), null);
});

test('the shortcuts: ⌥↑ / ⌥↓ on macOS, Alt+↑ / Alt+↓ elsewhere; plain arrows and other modifiers are not', () => {
  const k = (p: Partial<Keys>): Keys => ({ key: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...p });
  assert.equal(is('conv.prevTurn', k({ key: 'ArrowUp', altKey: true })), true);
  assert.equal(is('conv.nextTurn', k({ key: 'ArrowDown', altKey: true })), true);
  assert.equal(is('conv.prevTurn', k({ key: 'ArrowUp' })), false);
  assert.equal(is('conv.prevTurn', k({ key: 'ArrowUp', altKey: true, shiftKey: true })), false);
  assert.equal(is('conv.nextTurn', k({ key: 'ArrowDown', altKey: true, metaKey: true })), false);
  assert.equal(keysOf('conv.prevTurn', true), '⌥↑');
  assert.equal(keysOf('conv.nextTurn', false), 'Alt+↓');
});

test('GET /rooms/:id/map: per chapter in order, the owner\'s messages with id, seq, createdAt and first line', async () => {
  const t = await bootRooms(async () => ({ text: 'ok\nsecond line of a reply' }));
  try {
    await t.say('define', '@PM How should we store attempts?\nWith details on a second line');
    await t.say('define', '@PM ' + 'y'.repeat(150));
    const room = await t.room('define');
    const first = room.current.id;
    const nt = await t.api(`/rooms/${room.group.id}/new-topic`, { method: 'POST' });
    assert.equal(nt.status, 200);
    await t.app.engine.waitIdle(first);
    await t.say('define', '@PM next chapter');
    const after = await t.room('define');
    const res = await t.api(`/rooms/${after.group.id}/map`);
    assert.equal(res.status, 200);
    const chapters = res.body.chapters as ChapterTurns[];
    assert.deepEqual(chapters.map(c => c.id), after.chapters.map((c: ChapterView) => c.id), 'the room\'s chapters, in order');
    assert.deepEqual(chapters.map(c => c.turns.map(x => x.firstLine)), [
      ['@PM How should we store attempts?', firstLine('@PM ' + 'y'.repeat(150))],
      ['@PM next chapter'],
    ]);
    const msgs = (await t.api(`/discussions/${first}`)).body.messages as Message[];
    const owners = msgs.filter(m => m.authorKind === 'owner');
    assert.deepEqual(chapters[0].turns.map(x => [x.id, x.seq, x.createdAt]), owners.map(m => [m.id, m.seq, m.createdAt]));
    assert.ok(chapters[0].turns[1].firstLine.length <= 120);
    assert.equal((await t.api('/rooms/nope/map')).status, 404);
  } finally { await t.close(); }
});
