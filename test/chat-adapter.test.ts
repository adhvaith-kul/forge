import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage } from '@namay-foundry/chat/runtime';
import type { StudioMessage, Turn } from '#shared';
import { rowOf, storedMessage, threadMessages, type ThreadView } from '../apps/web/src/components/chat/chatAdapter.ts';
import type { SavedDraft } from '../apps/web/src/shell/composerDrafts.ts';
import type { TurnActivity } from '../apps/web/src/shell/liveTurns.ts';
import type { OutgoingEntry } from '../apps/web/src/shell/outgoing.ts';
import type { StudioRequest } from '../apps/web/src/shell/studioRequests.ts';

const T0 = '2026-01-02T03:04:05.000Z';

function stored(id: string, seq: number, over: Partial<StudioMessage> = {}): StudioMessage {
  return {
    id,
    projectId: 'p1',
    initiativeId: 'i1',
    seq,
    authorId: 'agent:pm',
    authorKind: 'agent',
    authorName: 'PM',
    role: 'pm',
    provider: null,
    model: null,
    text: `text of ${id}`,
    meta: {},
    createdAt: T0,
    ...over,
  };
}

const entry = (clientId: string, over: Partial<OutgoingEntry> = {}): OutgoingEntry => ({
  threadId: 'i1',
  clientId,
  text: `sent ${clientId}`,
  targets: ['pm'],
  at: '2026-01-02T03:05:00.000Z',
  ...over,
});

const copy = (rev: string): SavedDraft => ({ threadId: 'i1', rev, over: [], at: 1_700_000_000_000, text: `left ${rev}`, targets: ['pm'] });
const turn = (turnId: string, over: Partial<Turn> = {}): Turn => ({ turnId, initiativeId: 'i1', authorId: 'agent:pm', kind: 'chat', startedAt: T0, ...over });
const act = (over: Partial<TurnActivity> = {}): TurnActivity => ({ text: '', tools: [], replied: false, ...over });
const request = (over: Partial<StudioRequest> = {}): StudioRequest => ({
  kind: 'chat',
  message: null,
  stored: false,
  authorId: 'agent:pm',
  startedAt: T0,
  turnSeen: false,
  ...over,
});

const EMPTY: ThreadView = { messages: [], outgoing: [], copies: [], turns: [], activity: new Map(), request: null };
const view = (over: Partial<ThreadView>): ThreadView => ({ ...EMPTY, ...over });
const kinds = (messages: readonly ChatMessage[]) => messages.map((m) => rowOf(m)?.kind);
const textOf = (m: ChatMessage) => m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');

test('a stored message keeps its id, text and time; its author decides the role', () => {
  const human = storedMessage(stored('m1', 1, { authorKind: 'human', authorId: 'human:owner' }));
  const agent = storedMessage(stored('m2', 2));
  const system = storedMessage(stored('m3', 3, { authorKind: 'system' }));
  assert.deepEqual([human.role, agent.role, system.role], ['user', 'assistant', 'system']);
  assert.equal(agent.id, 'm2');
  assert.deepEqual(agent.parts, [{ type: 'text', text: 'text of m2' }]);
  assert.equal(agent.status, 'complete');
  assert.equal(agent.createdAt, Date.parse(T0));
  assert.equal(storedMessage(stored('m4', 4, { createdAt: 'not a date' })).createdAt, 0);
});

test('the row a message was made from comes back out of it, and only that', () => {
  const m = stored('m1', 1);
  assert.deepEqual(rowOf(storedMessage(m)), { kind: 'stored', message: m });
  assert.equal(rowOf({ id: 'x', role: 'user', parts: [], status: 'complete', createdAt: 0 }), null);
  assert.equal(rowOf({ id: 'x', role: 'user', parts: [], status: 'complete', createdAt: 0, meta: { al: 'nope' } }), null);
});

test('rows come in the order they are shown: stored, not stored, left by another window, in flight', () => {
  const out = threadMessages(
    view({
      messages: [stored('m1', 1), stored('m2', 2)],
      outgoing: [entry('c1')],
      copies: [copy('r1')],
      turns: [turn('t1')],
      activity: new Map([['t1', act({ text: 'Hel' })]]),
    }),
  );
  assert.deepEqual(kinds(out), ['stored', 'stored', 'unsent', 'copy', 'live']);
  assert.deepEqual(
    out.map((m) => m.id),
    ['m1', 'm2', 'out:c1', 'copy:r1', 'live:t1'],
  );
});

test('an empty thread has no rows, and one that is not loaded shows only what it is doing', () => {
  assert.deepEqual(threadMessages(EMPTY), []);
  const notLoaded = threadMessages(
    view({
      messages: null,
      outgoing: [entry('c1'), entry('c2')],
      copies: [copy('r1')],
      request: request({ message: { clientId: 'c2', text: 'sent c2', targets: ['pm'] }, startedAt: T0 }),
    }),
  );
  // Whether the first is stored shows once the thread is loaded; the copy likewise. The one being sent shows now.
  assert.deepEqual(kinds(notLoaded), ['sending', 'live']);
});

test('a message the thread has is not shown twice, whatever else says it is outgoing', () => {
  const out = threadMessages(view({ messages: [stored('m1', 1, { authorKind: 'human', meta: { clientId: 'c1' } })], outgoing: [entry('c1'), entry('c2')] }));
  assert.deepEqual(kinds(out), ['stored', 'unsent']);
  assert.equal(out[1]!.id, 'out:c2');
});

test('the message being sent is a user message in flight, the others could not be sent', () => {
  const sending = entry('c1');
  const out = threadMessages(
    view({
      outgoing: [sending, entry('c2', { was: 'old' })],
      request: request({ message: { clientId: 'c1', text: sending.text, targets: ['pm'] } }),
    }),
  );
  assert.deepEqual(kinds(out.slice(0, 2)), ['sending', 'unsent']);
  assert.deepEqual(
    out.slice(0, 2).map((m) => [m.role, m.status]),
    [
      ['user', 'complete'],
      ['user', 'error'],
    ],
  );
  assert.equal(textOf(out[0]!), 'sent c1');
  assert.equal(out[1]!.createdAt, Date.parse('2026-01-02T03:05:00.000Z'));
});

test('a request under the id an entry had before still sends that entry', () => {
  const e = entry('new', { was: 'old' });
  const out = threadMessages(view({ outgoing: [e], request: request({ message: { clientId: 'old', text: e.text, targets: ['pm'] } }) }));
  assert.equal(rowOf(out[0]!)?.kind, 'sending');
});

test('the same id with other text is not the message being sent', () => {
  const out = threadMessages(view({ outgoing: [entry('c1')], request: request({ message: { clientId: 'c1', text: 'something else', targets: ['pm'] } }) }));
  assert.equal(rowOf(out[0]!)?.kind, 'unsent');
});

test('a copy another window left is a user message that is not sent', () => {
  const [m] = threadMessages(view({ copies: [copy('r1')] }));
  assert.equal(m!.role, 'user');
  assert.equal(m!.status, 'error');
  assert.equal(textOf(m!), 'left r1');
  assert.equal(m!.createdAt, 1_700_000_000_000);
});

test('a turn in flight is a streaming reply: its running tools, then the text so far', () => {
  const [m] = threadMessages(view({ turns: [turn('t1')], activity: new Map([['t1', act({ text: 'Hello **wor', tools: ['read_file', 'grep'] })]]) }));
  assert.equal(m!.role, 'assistant');
  assert.equal(m!.status, 'streaming');
  assert.equal(m!.createdAt, Date.parse(T0));
  assert.deepEqual(
    m!.parts.map((p) => p.type),
    ['tool_call', 'tool_call', 'text'],
  );
  assert.deepEqual(m!.parts[0], { type: 'tool_call', id: 't1:read_file:0', name: 'read_file', status: 'running', startedAt: Date.parse(T0) });
  assert.equal(textOf(m!), 'Hello **wor');
  assert.deepEqual(rowOf(m!), { kind: 'live', turnId: 't1', authorId: 'agent:pm', turn: 'chat', startedAt: T0 });
});

test('a turn has a text part before it has text, so it never counts as having no parts yet', () => {
  for (const text of [null, '']) {
    const [m] = threadMessages(view({ turns: [turn('t1')], activity: new Map([['t1', act({ text })]]) }));
    assert.deepEqual(m!.parts, [{ type: 'text', text: '' }]);
  }
  // A turn the live state does not know yet is quiet.
  assert.deepEqual(threadMessages(view({ turns: [turn('t1')] }))[0]!.parts, [{ type: 'text', text: '' }]);
});

test('a structured turn shows no text: its reply is the plan, not a message', () => {
  const [m] = threadMessages(view({ turns: [turn('t1', { kind: 'structured' })], activity: new Map([['t1', act({ text: 'draft', tools: ['plan'] })]]) }));
  assert.equal(textOf(m!), '');
  assert.equal(m!.parts.filter((p) => p.type === 'tool_call').length, 1);
  const row = rowOf(m!);
  assert.equal(row?.kind === 'live' ? row.turn : null, 'structured');
});

test('the same tool twice is two calls with ids of their own; another tool ending leaves them be', () => {
  const tools = (names: string[]) =>
    threadMessages(view({ turns: [turn('t1')], activity: new Map([['t1', act({ tools: names })]]) }))[0]!.parts.flatMap((p) => (p.type === 'tool_call' ? [p.id] : []));
  assert.deepEqual(tools(['grep', 'read', 'grep']), ['t1:grep:0', 't1:read:0', 't1:grep:1']);
  // `read` ended: the greps are the same calls.
  assert.deepEqual(tools(['grep', 'grep']), ['t1:grep:0', 't1:grep:1']);
});

test('a turn whose reply is stored is not shown, whether the thread or the live state says so', () => {
  const reply = stored('m1', 1, { meta: { turnId: 't1' } });
  assert.deepEqual(kinds(threadMessages(view({ messages: [reply], turns: [turn('t1'), turn('t2')] }))), ['stored', 'live']);
  const replied = threadMessages(view({ turns: [turn('t1')], activity: new Map([['t1', act({ replied: true })]]) }));
  assert.deepEqual(replied, []);
});

test('a call sent before its turn is announced shows the author as working, once', () => {
  const [m] = threadMessages(view({ request: request({ authorId: 'agent:architect', kind: 'structured', startedAt: T0 }) }));
  assert.equal(m!.id, 'live:pending');
  assert.equal(m!.status, 'streaming');
  assert.deepEqual(rowOf(m!), { kind: 'live', turnId: null, authorId: 'agent:architect', turn: 'structured', startedAt: T0 });
  // The turn is announced (or any turn is): the turns say what is happening.
  assert.deepEqual(threadMessages(view({ request: request({ turnSeen: true }) })), []);
  assert.deepEqual(kinds(threadMessages(view({ request: request(), turns: [turn('t1')] }))), ['live']);
  // An approval has no author to wait for.
  assert.deepEqual(threadMessages(view({ request: request({ kind: 'approve', authorId: null }) })), []);
});

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

const image = {
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'image',
  name: 'shot.png',
  mimeType: 'image/png',
  sizeBytes: 2048,
  url: '/api/attachments/00000000-0000-4000-8000-000000000001',
} as const;
const pasted = {
  id: '00000000-0000-4000-8000-000000000002',
  kind: 'pasted-text',
  name: 'Pasted text',
  mimeType: 'text/plain',
  sizeBytes: 12,
  url: '/api/attachments/00000000-0000-4000-8000-000000000002',
  text: 'one\ntwo\nthree',
  lineCount: 3,
} as const;

test('a stored message’s attachments are the chat message’s, in order; one without has none', () => {
  const m = storedMessage(stored('m1', 1, { authorKind: 'human', attachments: [pasted, image] }));
  assert.deepEqual(m.attachments, [pasted, image]);
  assert.equal('attachments' in storedMessage(stored('m2', 2)), false);
  assert.equal('attachments' in storedMessage(stored('m3', 3, { attachments: [] })), false);
});

test('a message being sent and one not sent show their attachments; a copy another window left has none', () => {
  const sending = entry('c1', { attachments: [image] });
  const out = threadMessages(
    view({
      outgoing: [sending, entry('c2', { attachments: [pasted, image] })],
      copies: [copy('r1')],
      request: request({ message: { clientId: 'c1', text: sending.text, targets: ['pm'], attachments: [image] } }),
    }),
  );
  assert.deepEqual(kinds(out.slice(0, 3)), ['sending', 'unsent', 'copy']);
  assert.deepEqual(
    out.slice(0, 3).map((m) => m.attachments?.map((a) => a.id)),
    [[image.id], [pasted.id, image.id], undefined],
  );
  // The request for the same id and text with other attachments is not this message.
  const other = threadMessages(view({ outgoing: [sending], request: request({ message: { clientId: 'c1', text: sending.text, targets: ['pm'] } }) }));
  assert.equal(rowOf(other[0]!)?.kind, 'unsent');
});

test('a message of attachments only has them and an empty text (for which MessageItem draws no bubble)', () => {
  const [m] = threadMessages(view({ messages: [stored('m1', 1, { authorKind: 'human', text: '', attachments: [image] })] }));
  assert.equal(m!.role, 'user');
  assert.equal(textOf(m!), '');
  assert.deepEqual(m!.attachments, [image]);
  const [unsent] = threadMessages(view({ outgoing: [entry('c1', { text: '', attachments: [pasted] })] }));
  assert.deepEqual([textOf(unsent!), unsent!.attachments], ['', [pasted]]);
});

test('an attachment whose bytes are gone says so in its name, and has no url or text, so it opens nothing', () => {
  // A pasted text whose bytes are gone has no text.
  const { text: _text, ...rest } = pasted;
  const gone = { ...rest, unavailable: true as const };
  const m = storedMessage(stored('m1', 1, { authorKind: 'human', attachments: [{ ...image, unavailable: true }, gone] }));
  assert.deepEqual(m.attachments, [
    { id: image.id, kind: image.kind, name: `${image.name} (no longer available)`, mimeType: image.mimeType, sizeBytes: image.sizeBytes },
    { id: pasted.id, kind: pasted.kind, name: 'Pasted text (no longer available)', mimeType: pasted.mimeType, sizeBytes: pasted.sizeBytes, lineCount: pasted.lineCount },
  ]);
  for (const a of m.attachments!) assert.equal('url' in a || 'text' in a, false);
});
