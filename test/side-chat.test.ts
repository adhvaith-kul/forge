import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry, type RuntimeTurnRequest, type RuntimeTurnResult } from '#runtime';
import {
  NEW_SIDE_CHAT_TITLE,
  SIDE_CHAT_LIMITS,
  type ProviderKind,
  type ServerEvent,
  type SideChat,
  type SideChatMessage,
  type SideMessageResult,
  type SideTurn,
  type StudioMessage,
  type Turn,
} from '#shared';
import { ContextEngine } from '#context';
import { Store, openDatabase } from '#store';
import { StudioService } from '#studio';
import WebSocket from 'ws';
import { createApp } from '../apps/server/src/app.ts';
import { EMPTY_COMPOSER, composerDrafts, getComposerDraft, setComposerDraft } from '../apps/web/src/shell/composerDrafts.ts';
import { createLiveStore } from '../apps/web/src/shell/liveTurns.ts';
import { applySideChat } from '../apps/web/src/shell/sideChatRecords.ts';
import { sideThreadEvent, sideThreadTurn } from '../apps/web/src/shell/sideLive.ts';
import { createSideThreads } from '../apps/web/src/shell/sideThreads.ts';
import { createStudioRequests } from '../apps/web/src/shell/studioRequests.ts';

const tick = () => new Promise((r) => setImmediate(r));

/** The offline runtime, with each call held until the test lets it go. */
class HeldRuntime implements RuntimeRegistry {
  readonly calls: Array<{ req: RuntimeTurnRequest; go: () => void; fail: (message: string) => void }> = [];
  tier: 'owned' | 'managed_cli' = 'owned';
  private readonly real = new DefaultRuntimeRegistry();
  private readonly fake = new FakeRuntime();

  detectProviders() {
    return this.real.detectProviders();
  }
  tierOf() {
    return this.tier;
  }
  familyOf(provider: ProviderKind) {
    return this.real.familyOf(provider);
  }
  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    await new Promise<void>((resolve, reject) => {
      this.calls.push({ req, go: resolve, fail: (m) => reject(new Error(m)) });
    });
    req.onToolEvent?.({ phase: 'start', name: 'context_query' });
    req.onToolEvent?.({ phase: 'end', name: 'context_query' });
    return { ...(await this.fake.runTurn(req)), ...(this.tier === 'managed_cli' ? { externalSessionId: 'cli-1' } : {}) };
  }
  /** The call at `index`, once it was made. */
  async call(index: number) {
    for (let i = 0; i < 200 && this.calls.length <= index; i++) await tick();
    return this.calls[index]!;
  }
}

function setup() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-side-'));
  const runtime = new HeldRuntime();
  const instance = createApp({ dbPath: ':memory:', runtime });
  const { app, store, studio } = instance;
  const project = store.createProject({ name: 'Side', repoPath: repo, settings: {} });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'main thread intent' });
  const http = async <T>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T & { error: string } }> => {
    const res = await app.request(url, {
      method,
      headers: { 'Content-Type': 'application/json', host: 'localhost' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as T & { error: string } };
  };
  const create = async (role?: string) => (await http<{ sideChat: SideChat }>('POST', `/api/initiatives/${initiative.id}/side-chats`, role ? { role } : undefined)).json.sideChat;
  const send = (id: string, body: unknown) => http<SideMessageResult>('POST', `/api/side-chats/${id}/messages`, body);
  const cleanup = async () => {
    await instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  };
  return { instance, store, studio, runtime, project, initiative, http, create, send, cleanup };
}

test('a side chat reads the main thread and its own messages, only looks things up, and writes nothing to the main thread', async () => {
  const { store, studio, runtime, initiative, create, send, cleanup } = setup();
  try {
    const main = () => store.listStudioMessages(initiative.id);
    const before = JSON.stringify(main());
    const updatedAt = store.getInitiative(initiative.id)!.updatedAt;
    const chat = await create();
    assert.equal(chat.role, 'pm', 'the lead of the Scope phase');
    assert.equal(chat.title, NEW_SIDE_CHAT_TITLE);

    const first = send(chat.id, { text: 'First question', role: 'architect', clientId: 'client-0001' });
    const { req, go } = await runtime.call(0);
    go();
    const answered = (await first).json;
    assert.equal(answered.failed, null);
    assert.equal(answered.sideChat.role, 'architect', 'the first question decides who answers');
    assert.equal(answered.reply!.authorId, 'agent:architect');
    assert.equal(answered.reply!.meta.replyTo, answered.userMessage.id);

    assert.equal(req.permissionPolicy, 'read_only');
    assert.deepEqual(req.tools!.map((t) => t.name), ['context_query']);
    assert.equal(req.mcpServerUrl, undefined);
    assert.match(req.systemPrompt, /Principal Architect/);
    assert.match(req.systemPrompt, /## Initiative: A \(phase: scope\)/);
    assert.deepEqual(req.messages.map((m) => m.content), ['[Founder]: main thread intent', '[Founder]: First question']);

    // The main thread moves on; the side chat sees that too, and its own earlier messages after it.
    const asked = studio.sendMessage({ initiativeId: initiative.id, text: 'In the main thread', targets: ['pm'] });
    (await runtime.call(1)).go();
    await asked;
    const second = send(chat.id, { text: 'Second question' });
    const next = await runtime.call(2);
    next.go();
    await second;
    const texts = next.req.messages.map((m) => m.content.replace(/\n[\s\S]*/, ''));
    assert.deepEqual([texts[0], texts[1], texts[3], texts[5]], ['[Founder]: main thread intent', '[Founder]: In the main thread', '[Founder]: First question', '[Founder]: Second question']);
    assert.match(texts[4]!, /^\[Architect \(architect\)\]: /);

    // …and the main thread never sees the side chat.
    const later = studio.sendMessage({ initiativeId: initiative.id, text: 'Again', targets: ['pm'] });
    const mainCall = await runtime.call(3);
    mainCall.go();
    await later;
    assert.ok(!JSON.stringify(mainCall.req.messages).includes('First question'));
    assert.ok(!JSON.stringify(main()).includes('First question'));
    assert.ok(JSON.stringify(main()).startsWith(before.slice(0, -1)));
    assert.ok(store.getInitiative(initiative.id)!.updatedAt >= updatedAt);
  } finally {
    await cleanup();
  }
});

test('writing in a side chat leaves the initiative and its thread untouched', async () => {
  const { store, runtime, initiative, create, send, cleanup } = setup();
  try {
    const chat = await create();
    const rows = () => JSON.stringify([store.getInitiative(initiative.id), store.listStudioMessages(initiative.id), store.listInbox(initiative.projectId, true)]);
    const before = rows();
    const sent = send(chat.id, { text: 'Hello' });
    (await runtime.call(0)).go();
    await sent;
    assert.equal(rows(), before);
    assert.equal(store.sideChats.messages(chat.id).length, 2);
  } finally {
    await cleanup();
  }
});

test('its own agent session per chat and role; a CLI session is never resumed, so nothing said since is missed', async () => {
  const { store, runtime, project, create, send, cleanup } = setup();
  try {
    runtime.tier = 'managed_cli';
    const [a, b] = [await create('designer'), await create('designer')];
    for (const [i, chat] of [a, b, a].entries()) {
      const sent = send(chat.id, { text: `q${i}` });
      const call = await runtime.call(i);
      assert.equal(call.req.externalSessionId, undefined);
      assert.ok(call.req.systemPrompt.length > 0);
      call.go();
      assert.equal((await sent).json.failed, null);
    }
    const sessions = store.listSessions(project.id).filter((s) => s.agentRole === 'side:designer');
    assert.deepEqual(new Set(sessions.map((s) => `${s.scopeType} ${s.scopeId}`)), new Set([`side_chat ${a.id}`, `side_chat ${b.id}`]));
    assert.equal(sessions.length, 2);
  } finally {
    await cleanup();
  }
});

test('the title is the first 60 characters of the first question, unless it was renamed before', async () => {
  const { runtime, http, create, send, cleanup } = setup();
  try {
    const long = `${'😀'.repeat(59)}ab and the rest`;
    const [a, b] = [await create(), await create()];
    const sent = send(a.id, { text: `  ${long}` });
    (await runtime.call(0)).go();
    assert.equal((await sent).json.sideChat.title, `${'😀'.repeat(59)}a`);

    const renamed = await http<{ sideChat: SideChat }>('PATCH', `/api/side-chats/${b.id}`, { title: ' Mine ' });
    assert.equal(renamed.json.sideChat.title, 'Mine');
    const other = send(b.id, { text: 'A question' });
    (await runtime.call(1)).go();
    assert.equal((await other).json.sideChat.title, 'Mine');

    for (const title of ['', '   ', 'x'.repeat(61), 7]) assert.equal((await http('PATCH', `/api/side-chats/${b.id}`, { title })).status, 400);
    assert.equal((await http('PATCH', '/api/side-chats/sdc_none', { title: 'x' })).status, 404);
  } finally {
    await cleanup();
  }
});

test('one turn at a time: sending and deleting wait for it (409), and change nothing', async () => {
  const { store, runtime, http, create, send, cleanup } = setup();
  try {
    const chat = await create();
    const sent = send(chat.id, { text: 'one', clientId: 'client-0001' });
    const held = await runtime.call(0);
    for (const [body, code] of [[{ text: 'two' }, /AUTHOR_BUSY/], [{ text: 'two', role: 'designer' }, /AUTHOR_BUSY|SIDE_CHAT_ROLE/], [{ text: 'one', clientId: 'client-0001' }, /MESSAGE_IN_PROGRESS/]] as const) {
      const refused = await send(chat.id, body);
      assert.equal(refused.status, 409);
      assert.match(refused.json.error, code);
    }
    const deleting = await http('DELETE', `/api/side-chats/${chat.id}`);
    assert.equal(deleting.status, 409);
    assert.match(deleting.json.error, /SIDE_CHAT_BUSY/);
    assert.deepEqual(store.sideChats.messages(chat.id).map((m) => m.text), ['one']);
    // Another side chat is not held up.
    const other = await create();
    const free = send(other.id, { text: 'free' });
    (await runtime.call(1)).go();
    assert.equal((await free).status, 200);
    held.go();
    assert.equal((await sent).json.failed, null);
    assert.equal((await http('DELETE', `/api/side-chats/${chat.id}`)).status, 200);
  } finally {
    await cleanup();
  }
});

test('a stopped side chat reply drops the deltas and tool events that still arrive, and forgets any CLI session of its role', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-side-late-'));
  const store = new Store(openDatabase(':memory:'));
  const runtime = new HeldRuntime();
  runtime.tier = 'managed_cli';
  const seen: string[] = [];
  const studio = new StudioService({
    store,
    runtime,
    context: new ContextEngine(store),
    hooks: {
      onSideDelta: () => seen.push('delta'),
      onSideTool: (_p, _t, phase, name) => seen.push(`tool ${phase} ${name}`),
    },
  });
  try {
    const project = store.createProject({ name: 'Late', repoPath: repo, settings: {} });
    const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });
    const chat = studio.createSideChat(initiative.id);
    const sent = studio.sendSideMessage({ sideChatId: chat.id, text: 'one', clientId: 'client-0001' });
    const held = await runtime.call(0);
    const session = store.listSessions(project.id).find((s) => s.scopeType === 'side_chat')!;
    store.updateSession(session.id, { externalSessionId: 'cli-1' });
    studio.cancelSideChatTurn(chat.id);
    held.req.onTextDelta?.('late words');
    held.req.onToolEvent?.({ phase: 'start', name: 'late_tool' });
    held.go();
    assert.match((await sent).failed!.error, /TURN_CANCELLED/);
    assert.deepEqual(seen, [], 'nothing of a stopped call is passed on');
    assert.equal(store.getSession(session.id)!.externalSessionId, null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('stopping a side chat reply stores no reply, ends the turn and frees the chat; other chats are not stopped', async () => {
  const { store, studio, runtime, project, http, create, send, cleanup } = setup();
  try {
    const chat = await create();
    const other = await create();
    assert.deepEqual((await http('POST', `/api/side-chats/${chat.id}/cancel`)).json, { cancelled: false });
    assert.equal((await http('POST', '/api/side-chats/nope/cancel')).status, 404);

    const sent = send(chat.id, { text: 'one', clientId: 'client-0001' });
    const otherSent = send(other.id, { text: 'two' });
    const held = await runtime.call(0);
    const heldOther = await runtime.call(1);
    assert.equal(studio.listSideTurns(project.id).length, 2);
    assert.deepEqual((await http('POST', `/api/side-chats/${chat.id}/cancel`)).json, { cancelled: true });
    assert.equal(held.req.signal!.aborted, true);
    assert.equal(heldOther.req.signal!.aborted, false);
    held.go();
    const result = (await sent).json;
    assert.match(result.failed!.error, /TURN_CANCELLED/);
    assert.equal(result.reply, null);
    assert.deepEqual(store.sideChats.messages(chat.id).map((m) => m.authorKind), ['human'], 'the question stays, to be asked again');
    heldOther.go();
    assert.equal((await otherSent).json.failed, null);
    assert.deepEqual(studio.listSideTurns(project.id), []);

    // The chat is free, and the same question is answered afresh.
    const again = send(chat.id, { text: 'one', clientId: 'client-0001' });
    const next = await runtime.call(2);
    assert.equal(next.req.signal!.aborted, false);
    next.go();
    assert.equal((await again).json.failed, null);
  } finally {
    await cleanup();
  }
});

test('a failed reply keeps the question once; asking again gives the missing reply, and then the same one', async () => {
  const { store, runtime, create, send, cleanup } = setup();
  try {
    const chat = await create();
    const body = { text: 'Hello', role: 'pm', clientId: 'client-0001' };
    const first = send(chat.id, body);
    (await runtime.call(0)).fail('provider down');
    const failed = (await first).json;
    assert.deepEqual([failed.reply, failed.failed], [null, { authorId: 'agent:pm', error: 'provider down' }]);

    const again = send(chat.id, body);
    (await runtime.call(1)).go();
    const retried = (await again).json;
    assert.equal(retried.userMessage.id, failed.userMessage.id);
    assert.ok(retried.reply);
    assert.deepEqual(store.sideChats.messages(chat.id).map((m) => m.authorKind), ['human', 'agent']);
    assert.equal((await send(chat.id, body)).json.reply!.id, retried.reply!.id);
    assert.equal(runtime.calls.length, 2);
  } finally {
    await cleanup();
  }
});

test('an earlier question asked again is the last message its role sees', async () => {
  const { runtime, create, send, cleanup } = setup();
  try {
    const chat = await create();
    const a = send(chat.id, { text: 'A', clientId: 'client-000A' });
    (await runtime.call(0)).fail('down');
    await a;
    const b = send(chat.id, { text: 'B', clientId: 'client-000B' });
    (await runtime.call(1)).go();
    await b;
    const again = send(chat.id, { text: 'A', clientId: 'client-000A' });
    const call = await runtime.call(2);
    const given = call.req.messages.map((m) => m.content);
    assert.equal(given.at(-1), 'Reply to this message:\n[Founder]: A');
    assert.ok(given.includes('[Founder]: B'), 'what was said since is there too');
    call.go();
    const reply = (await again).json.reply!;
    assert.equal(reply.meta.replyTo, (await send(chat.id, { text: 'A', clientId: 'client-000A' })).json.userMessage.id);
  } finally {
    await cleanup();
  }
});

test('a question keeps its recipient; a replay with other text or another role is refused', async () => {
  const { store, studio, runtime, project, create, send, cleanup } = setup();
  try {
    const chat = await create('pm');
    const body = { text: 'Hello', role: 'designer', clientId: 'client-0001' };
    const sent = send(chat.id, body);
    const call = await runtime.call(0);
    const turnId = studio.listSideTurns(project.id)[0]!.turnId;
    call.go();
    const first = (await sent).json;
    assert.deepEqual(first.userMessage.meta.targets, ['designer']);
    assert.equal(first.reply!.meta.turnId, turnId, 'the reply names its turn');
    for (const other of [{ ...body, text: 'Hello!' }, { ...body, role: 'pm' }]) {
      const refused = await send(chat.id, other);
      assert.equal(refused.status, 409);
      assert.match(refused.json.error, /MESSAGE_MISMATCH/);
    }
    for (const same of [{ ...body, text: ' Hello ' }, { text: 'Hello', clientId: 'client-0001' }]) {
      assert.equal((await send(chat.id, same)).json.reply!.id, first.reply!.id);
    }
    assert.equal(store.sideChats.messages(chat.id).length, 2);
    assert.equal(runtime.calls.length, 1);

    // Another thread may have a message with that id.
    const other = await create('pm');
    const there = send(other.id, { text: 'Something else', clientId: 'client-0001' });
    (await runtime.call(1)).go();
    assert.equal((await there).json.failed, null);
  } finally {
    await cleanup();
  }
});

test('a side chat and the main thread never wait for each other, also for the same role', async () => {
  const { studio, runtime, project, initiative, create, send, cleanup } = setup();
  try {
    const chat = await create('pm');
    const main = studio.sendMessage({ initiativeId: initiative.id, text: 'main', targets: ['pm'] });
    const held = await runtime.call(0);
    const side = send(chat.id, { text: 'side' });
    const sideCall = await runtime.call(1);
    assert.equal(studio.listTurns(project.id).length, 1);
    assert.equal(studio.listSideTurns(project.id).length, 1);
    const again = await send(chat.id, { text: 'again' });
    assert.match(again.json.error, /AUTHOR_BUSY/);
    held.go();
    assert.equal((await main).failed, null);
    assert.equal(studio.listSideTurns(project.id).length, 1, 'the end of one is not the end of the other');
    sideCall.go();
    assert.equal((await side).json.failed, null);
    assert.deepEqual([studio.listTurns(project.id), studio.listSideTurns(project.id)], [[], []]);
  } finally {
    await cleanup();
  }
});

test('a refused first question leaves the side chat as it was', async () => {
  const { store, runtime, create, send, cleanup } = setup();
  try {
    const chat = await create('pm');
    const sent = send(chat.id, { text: 'x', role: 'pm' });
    const call = await runtime.call(0);
    const refused = await send(chat.id, { text: 'y', role: 'designer' });
    assert.equal(refused.status, 409);
    call.go();
    await sent;
    // The refused one did not keep anyone taken.
    const role = await send(chat.id, { text: 'y', role: 'designer' });
    assert.match(role.json.error, /SIDE_CHAT_ROLE/);
    const next = send(chat.id, { text: 'z' });
    (await runtime.call(1)).go();
    assert.equal((await next).json.failed, null);
    assert.deepEqual(store.sideChats.messages(chat.id).filter((m) => m.authorKind === 'human').map((m) => m.text), ['x', 'z']);
  } finally {
    await cleanup();
  }
});

test('who answers is fixed by the first question', async () => {
  const { store, runtime, create, send, cleanup } = setup();
  try {
    const chat = await create('pm');
    const sent = send(chat.id, { text: 'x', role: 'designer' });
    (await runtime.call(0)).go();
    await sent;
    const refused = await send(chat.id, { text: 'y', role: 'pm' });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /SIDE_CHAT_ROLE/);
    assert.equal(store.sideChats.messages(chat.id).length, 2);
    assert.equal(store.sideChats.get(chat.id)!.role, 'designer');
    assert.equal((await send(chat.id, { text: 'z', role: 'worker' })).status, 400);
  } finally {
    await cleanup();
  }
});

test('a side chat neither takes the plan lock nor waits for it, and is no turn of its initiative', async () => {
  const { studio, runtime, project, initiative, create, send, cleanup } = setup();
  try {
    const chat = await create();
    const drafting = studio.draftScope(initiative.id);
    const draft = await runtime.call(0);
    const sent = send(chat.id, { text: 'Meanwhile' });
    (await runtime.call(1)).go();
    assert.equal((await sent).json.failed, null, 'answered while the plan is written');
    draft.go();
    await drafting;

    const held = send(chat.id, { text: 'Now the other way round' });
    const side = await runtime.call(2);
    assert.deepEqual(studio.listTurns(project.id), []);
    assert.deepEqual(studio.listSideTurns(project.id).map((t) => [t.sideChatId, t.authorId]), [[chat.id, 'agent:pm']]);
    const redraft = studio.draftScope(initiative.id);
    (await runtime.call(3)).go();
    await redraft;
    side.go();
    await held;
    assert.deepEqual(studio.listSideTurns(project.id), []);
  } finally {
    await cleanup();
  }
});

test('bounds: 50 side chats per initiative; a question is only taken while it and its reply fit in 200 messages', async () => {
  const { store, initiative, runtime, http, create, send, cleanup } = setup();
  try {
    const chat = await create();
    for (let i = 1; i < SIDE_CHAT_LIMITS.maxPerInitiative; i++) store.sideChats.create({ projectId: initiative.projectId, initiativeId: initiative.id, role: 'pm' });
    const over = await http('POST', `/api/initiatives/${initiative.id}/side-chats`);
    assert.equal(over.status, 409);
    assert.match(over.json.error, /SIDE_CHAT_LIMIT/);

    const add = (text: string) => store.sideChats.append(chat.id, { authorId: 'human:local', authorKind: 'human', authorName: 'Founder', text });
    for (let i = 0; i < 198; i++) add(`m${i}`);
    const last = send(chat.id, { text: 'fits' });
    (await runtime.call(0)).go();
    assert.equal((await last).json.failed, null);
    assert.equal(store.sideChats.get(chat.id)!.messageCount, 200);
    const full = await send(chat.id, { text: 'one more' });
    assert.equal(full.status, 409);
    assert.match(full.json.error, /SIDE_CHAT_FULL/);
    assert.throws(() => add('past the bound'), /SIDE_CHAT_FULL/);
  } finally {
    await cleanup();
  }
});

test('deleting removes its messages and agent sessions, and nothing of other chats', async () => {
  const { store, runtime, project, initiative, http, create, send, cleanup } = setup();
  try {
    const [gone, kept] = [await create(), await create()];
    for (const [i, chat] of [gone, kept].entries()) {
      const sent = send(chat.id, { text: 'x' });
      (await runtime.call(i)).go();
      await sent;
    }
    assert.deepEqual((await http<{ sideChats: SideChat[] }>('GET', `/api/initiatives/${initiative.id}/side-chats`)).json.sideChats.map((c) => c.id), [kept.id, gone.id], 'last used first');
    assert.equal((await http('DELETE', `/api/side-chats/${gone.id}`)).status, 200);
    assert.equal((await http('DELETE', `/api/side-chats/${gone.id}`)).status, 404);
    assert.equal((await http('GET', `/api/side-chats/${gone.id}/messages`)).status, 404);
    assert.equal((await send(gone.id, { text: 'x' })).status, 404);
    assert.deepEqual(store.listSessions(project.id).filter((s) => s.scopeType === 'side_chat').map((s) => s.scopeId), [kept.id]);
    const { json } = await http<{ messages: SideChatMessage[] }>('GET', `/api/side-chats/${kept.id}/messages`);
    assert.deepEqual(json.messages.map((m) => [m.seq, m.authorKind, m.role, m.sideChatId]), [[1, 'human', null, kept.id], [2, 'agent', 'pm', kept.id]]);
    assert.equal((await http('GET', '/api/initiatives/none/side-chats')).status, 404);
    assert.equal((await http('POST', '/api/initiatives/none/side-chats')).status, 404);
  } finally {
    await cleanup();
  }
});

test('a project deleted while a side chat answers: the reply goes nowhere and the request says so', async () => {
  const { store, runtime, project, create, send, cleanup } = setup();
  try {
    const chat = await create();
    const sent = send(chat.id, { text: 'x' });
    const call = await runtime.call(0);
    store.deleteProject(project.id);
    call.go();
    const result = await sent;
    assert.equal(result.status, 200);
    assert.ok(result.json.failed);
  } finally {
    await cleanup();
  }
});

test('HTTP and WebSocket: chats and turns are listed, and events carry their side chat', async () => {
  const { instance, runtime, project, initiative, cleanup } = setup();
  const running = instance.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    const base = `127.0.0.1:${(running.server.address() as { port: number }).port}`;
    const events: ServerEvent[] = [];
    const ws = new WebSocket(`ws://${base}/ws`);
    ws.on('message', (data) => events.push(JSON.parse(String(data)) as ServerEvent));
    await new Promise((resolve) => ws.once('open', resolve));
    const post = (url: string, body: unknown) =>
      fetch(`http://${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const { sideChat } = (await (await post(`/api/initiatives/${initiative.id}/side-chats`, {})).json()) as { sideChat: SideChat };
    const sent = post(`/api/side-chats/${sideChat.id}/messages`, { text: 'hi' });
    const call = await runtime.call(0);
    const listed = (await (await fetch(`http://${base}/api/projects/${project.id}/initiatives`)).json()) as { turns: Turn[]; sideChats: SideChat[]; sideTurns: SideTurn[] };
    assert.deepEqual(listed.turns, []);
    assert.deepEqual(listed.sideChats.map((c) => [c.id, c.title, c.messageCount]), [[sideChat.id, 'hi', 1]]);
    assert.deepEqual(listed.sideTurns.map((t) => t.sideChatId), [sideChat.id]);
    call.go();
    await sent;
    while (!events.some((e) => e.type === 'sidechat.turn' && e.state === 'end')) await tick();

    assert.ok(!events.some((e) => e.type.startsWith('studio.')));
    const side = events.filter((e) => e.type.startsWith('sidechat.'));
    assert.deepEqual(side.map((e) => e.type), [
      'sidechat.updated',
      'sidechat.message',
      'sidechat.turn',
      'sidechat.tool',
      'sidechat.tool',
      'sidechat.delta',
      'sidechat.message',
      'sidechat.turn',
    ]);
    for (const e of side) assert.ok('sideChatId' in e && e.sideChatId === sideChat.id && e.initiativeId === initiative.id && e.projectId === project.id);
    ws.close();
  } finally {
    await running.close();
    await cleanup();
  }
});

test('a database from before side chats gets their tables, and keeps its data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-side-db-'));
  try {
    const file = path.join(dir, 'a.sqlite');
    const old = openDatabase(file);
    const before = new Store(old).createProject({ name: 'Old', repoPath: dir, settings: {} });
    old.exec('DROP TABLE side_chat_messages; DROP TABLE side_chats;');
    old.close();
    const db = openDatabase(file);
    const store = new Store(db);
    assert.equal(store.getProject(before.id)!.name, 'Old');
    const initiative = store.createInitiative({ projectId: before.id, title: 'A', intent: 'x' });
    const chat = store.sideChats.create({ projectId: before.id, initiativeId: initiative.id, role: 'pm' });
    assert.deepEqual(store.sideChats.listForProject(before.id), [chat]);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Web
// ---------------------------------------------------------------------------

const turn: SideTurn = { turnId: 't', initiativeId: 'i1', sideChatId: 'c1', authorId: 'agent:pm', kind: 'chat', startedAt: '2026-01-01T00:00:00.000Z' };
const message = (id: string, seq: number, over: Partial<SideChatMessage> = {}) =>
  ({ id, seq, projectId: 'p1', initiativeId: 'i1', sideChatId: 'c1', authorId: 'agent:pm', authorKind: 'agent', text: id, meta: {}, ...over }) as SideChatMessage;
const base = { projectId: 'p1', initiativeId: 'i1', sideChatId: 'c1' };

test('side-chat events go through the live state as a thread of their own', () => {
  const store = createLiveStore((run) => run());
  const feed = (event: ServerEvent) => {
    const own = sideThreadEvent(event);
    if (own) store.dispatch({ type: 'event', event: own });
  };
  feed({ type: 'sidechat.turn', ...base, turn, state: 'start' });
  assert.deepEqual(store.get().turns.map((t) => [t.initiativeId, t.turnId]), [['c1', 't']]);
  feed({ type: 'sidechat.tool', ...base, turnId: 't', phase: 'start', name: 'grep' });
  feed({ type: 'sidechat.delta', ...base, authorId: 'agent:pm', turnId: 't', delta: 'Hel' });
  feed({ type: 'sidechat.delta', ...base, authorId: 'agent:pm', turnId: 't', delta: 'lo' });
  assert.deepEqual(store.get().activity.get('t'), { text: 'Hello', tools: ['grep'], replied: false });
  feed({ type: 'sidechat.message', ...base, message: message('other', 1) });
  assert.equal(store.get().activity.get('t')!.replied, false);
  feed({ type: 'sidechat.message', ...base, message: message('m', 2, { meta: { turnId: 't' } }) });
  assert.equal(store.get().activity.get('t')!.replied, true);
  feed({ type: 'sidechat.turn', ...base, turn, state: 'end' });
  assert.deepEqual(store.get().turns, []);
  assert.deepEqual(sideThreadTurn(turn), { turnId: 't', initiativeId: 'c1', authorId: 'agent:pm', kind: 'chat', startedAt: turn.startedAt });
  for (const other of [{ type: 'studio.turn' }, { type: 'sidechat.updated' }, { type: 'task.updated' }]) assert.equal(sideThreadEvent(other as ServerEvent), null);
});

test('a question is seen as stored from its event, so a lost answer only leaves it to be answered again', async () => {
  const requests = createStudioRequests();
  let fail!: (e: Error) => void;
  const outgoing = { text: 'hi', targets: ['pm' as const], clientId: 'client-0001' };
  const sent = requests.run('c1', { kind: 'chat', message: outgoing, authorId: 'agent:pm' }, () => new Promise((_, reject) => (fail = reject)));
  requests.onEvent(sideThreadEvent({ type: 'sidechat.message', ...base, message: message('m', 1, { authorKind: 'human', meta: { clientId: 'client-0001' } }) })!);
  fail(new Error('connection lost'));
  assert.equal(await sent, true);
  assert.deepEqual(requests.get('c1').unanswered, outgoing);
});

test('side threads: loads and live messages merge, unknown chats wait for their load, 50 are kept', () => {
  const threads = createSideThreads();
  let changes = 0;
  threads.subscribe(() => changes++);
  const texts = (id: string) => threads.get(id)?.map((m: StudioMessage) => m.id);
  threads.add('c1', [message('m2', 2)]);
  assert.equal(threads.get('c1'), null);
  assert.equal(changes, 0);
  threads.loaded('c1', [message('m1', 1)]);
  threads.add('c1', [message('m3', 3)]);
  threads.loaded('c1', [message('m1', 1), message('m2', 2)]);
  assert.deepEqual(texts('c1'), ['m1', 'm2', 'm3'], 'one that arrived while loading stays');
  assert.equal(threads.get('c1'), threads.get('c1'), 'the same value until it changes');
  for (let i = 0; i < 50; i++) threads.loaded(`x${i}`, []);
  assert.equal(threads.get('c1'), null);
  threads.drop('x49');
  assert.equal(threads.get('x49'), null);
});

test('a side chat’s unsent message has its own empty state, and is dropped with the chat', () => {
  const saved = new Map<string, string>();
  composerDrafts.persist({
    get length() {
      return saved.size;
    },
    key: (i) => [...saved.keys()][i] ?? null,
    getItem: (k) => saved.get(k) ?? null,
    setItem: (k, v) => void saved.set(k, v),
    removeItem: (k) => void saved.delete(k),
  });
  const empty = { text: '', targets: ['designer' as const] };
  assert.equal(getComposerDraft('c1', empty), empty);
  assert.equal(getComposerDraft('c1'), EMPTY_COMPOSER);
  setComposerDraft('i1', { text: 'main', targets: ['pm'] });
  setComposerDraft('c1', { text: 'side', targets: ['designer'] });
  assert.equal(getComposerDraft('c1', empty).text, 'side');
  composerDrafts.drop('c1');
  assert.equal(getComposerDraft('c1', empty), empty);
  assert.deepEqual([...saved.values()].map((v) => (JSON.parse(v) as { text: string }).text), ['main']);
});

// ---------------------------------------------------------------------------
// Late answers
// ---------------------------------------------------------------------------

const record = (id: string, at: number, title = id) => ({ id, title, updatedAt: new Date(at).toISOString() }) as SideChat;

test('a chat record is shown only when it is newer than the one shown, and never brings a deleted chat back', () => {
  const shown = [record('a', 5, 'Renamed'), record('b', 3)];
  assert.equal(applySideChat(shown, record('a', 4, 'Old title')), shown, 'a late answer');
  assert.equal(applySideChat(shown, record('a', 5, 'Same moment')), shown);
  assert.equal(applySideChat(shown, record('gone', 9)), shown, 'deleted meanwhile');
  const newer = applySideChat(shown, record('b', 7, 'Newer'));
  assert.deepEqual(newer.map((c) => c.title), ['Newer', 'Renamed'], 'last used first');
  assert.deepEqual(applySideChat(shown, record('a', 6, 'x')).map((c) => c.id), ['a', 'b']);
  assert.deepEqual(applySideChat(shown, record('b', 4, 'y')).map((c) => c.title), ['Renamed', 'y'], 'where it belongs');
  assert.deepEqual(applySideChat(shown, record('new', 9), true).map((c) => c.id), ['new', 'a', 'b']);
  assert.equal(applySideChat(shown, record('a', 4), true), shown, 'created here, but a newer record of it was loaded already');
});

test('every change of a side chat has a later time than the one before, also within one millisecond', () => {
  const store = new Store(openDatabase(':memory:'));
  const project = store.createProject({ name: 'T', repoPath: '/tmp/al-side-nonexistent' });
  const initiative = store.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });
  const chat = store.sideChats.create({ projectId: project.id, initiativeId: initiative.id, role: 'pm' });
  const times = [chat.updatedAt];
  for (let i = 0; i < 20; i++) {
    store.sideChats.rename(chat.id, `t${i}`);
    times.push(store.sideChats.get(chat.id)!.updatedAt);
    store.sideChats.append(chat.id, { authorId: 'human:local', authorKind: 'human', authorName: 'Founder', text: 'x' });
    times.push(store.sideChats.get(chat.id)!.updatedAt);
  }
  assert.equal(new Set(times).size, times.length);
  assert.deepEqual([...times].sort(), times);
});
