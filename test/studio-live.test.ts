import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContextEngine } from '#context';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry, type RuntimeTurnRequest, type RuntimeTurnResult } from '#runtime';
import { TurnReceiptSchema, type ProviderKind, type ServerEvent, type StudioMessage, type Turn, type TurnReceipt } from '#shared';
import { openDatabase, Store } from '#store';
import { StudioService, buildTurnReceipt } from '#studio';
import WebSocket from 'ws';
import { createApp } from '../apps/server/src/app.ts';
import { formatDuration, formatMessageTime } from '../apps/web/src/shell/duration.ts';
import { followsAfterScroll, isNearBottom } from '../apps/web/src/shell/follow.ts';
import { NO_LIVE, createLiveStore, liveReducer, reloadsProject, type LiveAction, type LiveState } from '../apps/web/src/shell/liveTurns.ts';
import { readReceipt, receiptTokens, receiptTools } from '../apps/web/src/shell/receipt.ts';
import { ReplyFailed, createStudioRequests } from '../apps/web/src/shell/studioRequests.ts';
import { mergeMessages } from '../apps/web/src/shell/thread.ts';
import { sideThreadEvent } from '../apps/web/src/shell/sideLive.ts';
import { threadMessages } from '../apps/web/src/components/chat/chatAdapter.ts';

// ---------------------------------------------------------------------------
// Server: turns in flight
// ---------------------------------------------------------------------------

/** The offline runtime, with each call held until the test lets it go. */
class HeldRuntime implements RuntimeRegistry {
  readonly calls: Array<{ req: RuntimeTurnRequest; go: () => void; fail: (message: string) => void }> = [];
  private readonly real = new DefaultRuntimeRegistry();
  private readonly fake = new FakeRuntime();

  detectProviders() {
    return this.real.detectProviders();
  }
  tier: 'owned' | 'managed_cli' = 'owned';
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
    return this.fake.runTurn(req);
  }
}

const tick = () => new Promise((r) => setImmediate(r));

function setup() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-live-'));
  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const runtime = new HeldRuntime();
  const log: string[] = [];
  const studio = new StudioService({
    store,
    runtime,
    context,
    hooks: {
      onTurn: (_p, t, state) => log.push(`${state} ${t.authorId} ${t.kind}`),
      onTool: (_p, t, phase, name) => log.push(`tool ${phase} ${t.authorId} ${name}`),
      onDelta: (_p, t) => log.push(`delta ${t.authorId}`),
      onMessage: (_p, _i, m) => log.push(`message ${m.authorId}`),
    },
  });
  const project = store.createProject({ name: 'Live', repoPath: repo, settings: {} });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });
  return { store, studio, runtime, project, initiative, log, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

test('a chat turn starts before its model call, streams, and ends after its message is stored', async () => {
  const { studio, runtime, project, initiative, log, cleanup } = setup();
  try {
    const sent = studio.sendMessage({ initiativeId: initiative.id, text: 'hi', targets: ['pm', 'architect'] });
    await tick();
    assert.deepEqual(studio.listTurns(project.id).map((t) => [t.initiativeId, t.authorId, t.kind]), [[initiative.id, 'agent:pm', 'chat']]);
    assert.deepEqual(studio.listTurns('another'), [], 'only that project’s turns');
    runtime.calls[0]!.go();
    await tick();
    assert.deepEqual(studio.listTurns(project.id).map((t) => t.authorId), ['agent:architect'], 'one recipient after the other');
    runtime.calls[1]!.go();
    await sent;
    assert.deepEqual(studio.listTurns(project.id), []);
    const turn = (who: string) => [
      `start agent:${who} chat`,
      `tool start agent:${who} context_query`,
      `tool end agent:${who} context_query`,
      `delta agent:${who}`,
      `message agent:${who}`,
      `end agent:${who} chat`,
    ];
    assert.deepEqual(log, ['message human:local', ...turn('pm'), ...turn('architect')]);
  } finally {
    cleanup();
  }
});

test('structured turns never stream their JSON, and a Second Opinion is a turn of its own', async () => {
  const { studio, runtime, initiative, log, cleanup } = setup();
  try {
    const scope = studio.draftScope(initiative.id);
    await tick();
    runtime.calls[0]!.go();
    await scope;
    const draft = studio.draftArchitecture(initiative.id, { secondOpinion: true });
    await tick();
    runtime.calls[1]!.go();
    await tick();
    runtime.calls[2]!.go();
    const result = await draft;
    assert.ok(result.secondOpinion);
    assert.equal(result.messages.length, 2);
    assert.ok(!log.some((l) => l.startsWith('delta')));
    assert.deepEqual(
      log.filter((l) => !l.startsWith('tool')),
      [
        ...['start agent:pm structured', 'message agent:pm', 'end agent:pm structured'],
        ...['start agent:architect structured', 'message agent:architect', 'end agent:architect structured'],
        ...['start agent:second_opinion structured', 'message agent:second_opinion', 'end agent:second_opinion structured'],
      ],
    );
  } finally {
    cleanup();
  }
});

test('a failed turn ends too, and the next one runs', async () => {
  const { studio, runtime, project, initiative, log, cleanup } = setup();
  try {
    const scope = studio.draftScope(initiative.id);
    await tick();
    runtime.calls[0]!.fail('model down');
    await assert.rejects(scope, /model down/);
    assert.deepEqual(studio.listTurns(project.id), []);
    assert.deepEqual(log, ['start agent:pm structured', 'end agent:pm structured']);
    const again = studio.draftScope(initiative.id);
    await tick();
    assert.equal(studio.listTurns(project.id).length, 1);
    runtime.calls[1]!.go();
    await again;
  } finally {
    cleanup();
  }
});

test('a failed reply keeps the message once; sending it again gives only the missing replies', async () => {
  const { store, studio, runtime, initiative, log, cleanup } = setup();
  try {
    const input = { initiativeId: initiative.id, text: 'Hello', targets: ['pm' as const, 'architect' as const], clientId: 'client-0001' };
    const first = studio.sendMessage(input);
    await tick();
    await assert.rejects(studio.sendMessage(input), /MESSAGE_IN_PROGRESS/);
    runtime.calls[0]!.go();
    await tick();
    runtime.calls[1]!.fail('provider down');
    const result = await first;
    assert.deepEqual(result.failed, { authorId: 'agent:architect', error: 'provider down' });
    assert.deepEqual(result.replies.map((m) => m.authorId), ['agent:pm']);
    const humans = () => store.listStudioMessages(initiative.id).filter((m) => m.authorKind === 'human' && m.text === 'Hello');
    assert.equal(humans().length, 1);

    const again = studio.sendMessage(input);
    await tick();
    assert.equal(runtime.calls.length, 3, 'only the Architect is asked again');
    runtime.calls[2]!.go();
    const retried = await again;
    assert.equal(retried.failed, null);
    assert.equal(retried.userMessage.id, result.userMessage.id);
    assert.deepEqual(retried.replies.map((m) => m.authorId), ['agent:pm', 'agent:architect']);
    assert.equal(retried.replies[0]!.id, result.replies[0]!.id);
    assert.ok(retried.replies.every((m) => m.meta.replyTo === retried.userMessage.id));
    assert.equal(humans().length, 1);

    // Answered already: nothing is asked, nothing is stored. Without a clientId every message is new.
    assert.deepEqual((await studio.sendMessage(input)).replies.map((m) => m.id), retried.replies.map((m) => m.id));
    assert.equal(runtime.calls.length, 3);
    const other = studio.sendMessage({ initiativeId: initiative.id, text: 'Hello', targets: ['pm'] });
    await tick();
    runtime.calls[3]!.go();
    await other;
    assert.equal(humans().length, 2);
    assert.ok(log.length > 0);
  } finally {
    cleanup();
  }
});

test('stopping a chat reply gives the call a signal, stores no reply, ends the turn, and skips the recipients still to come', async () => {
  const { store, studio, runtime, project, initiative, log, cleanup } = setup();
  try {
    assert.deepEqual(studio.cancelInitiativeTurn(initiative.id), { cancelled: false }, 'nothing running');
    const sent = studio.sendMessage({ initiativeId: initiative.id, text: 'hello', targets: ['pm', 'architect'], clientId: 'client-0001' });
    await tick();
    const call = runtime.calls[0]!;
    assert.ok(call.req.signal && !call.req.signal.aborted);
    assert.deepEqual(studio.cancelInitiativeTurn(initiative.id), { cancelled: true });
    assert.equal(call.req.signal.aborted, true);
    assert.deepEqual(studio.cancelInitiativeTurn(initiative.id), { cancelled: false }, 'already stopping');
    // A runtime that ignores the signal and answers anyway: its text is not kept.
    call.go();
    const result = await sent;
    assert.match(result.failed!.error, /TURN_CANCELLED/);
    assert.deepEqual(result.replies, []);
    assert.equal(runtime.calls.length, 1, 'the architect was never asked');
    assert.deepEqual(store.listStudioMessages(initiative.id).map((m) => m.authorKind), ['human', 'human'], 'the intent, and the message kept to be answered again');
    assert.deepEqual(studio.listTurns(project.id), []);
    assert.deepEqual(log.filter((l) => l.startsWith('start') || l.startsWith('end')), ['start agent:pm chat', 'end agent:pm chat']);

    // Everything is free again: the same message is answered by the next send.
    const again = studio.sendMessage({ initiativeId: initiative.id, text: 'hello', targets: ['pm', 'architect'], clientId: 'client-0001' });
    await tick();
    assert.equal(runtime.calls[1]!.req.signal!.aborted, false);
    runtime.calls[1]!.go();
    await tick();
    runtime.calls[2]!.go();
    assert.equal((await again).failed, null);
  } finally {
    cleanup();
  }
});

test('a stopped chat reply drops what the runtime still streams and forgets the CLI session it was resumed from', async () => {
  const { store, studio, runtime, project, initiative, log, cleanup } = setup();
  try {
    runtime.tier = 'managed_cli';
    const first = studio.sendMessage({ initiativeId: initiative.id, text: 'one', targets: ['pm'] });
    await tick();
    runtime.calls[0]!.go();
    await first;
    const [session] = store.listSessions(project.id);
    store.updateSession(session!.id, { externalSessionId: 'cli-1' });
    log.length = 0;

    const sent = studio.sendMessage({ initiativeId: initiative.id, text: 'two', targets: ['pm'] });
    await tick();
    const call = runtime.calls[1]!;
    assert.equal(call.req.externalSessionId, 'cli-1', 'resumed while nothing is stopped');
    studio.cancelInitiativeTurn(initiative.id);
    // Late events of a runtime that is slow to stop: none is passed on.
    call.req.onTextDelta?.('late words');
    call.req.onToolEvent?.({ phase: 'start', name: 'late_tool' });
    call.go();
    assert.match((await sent).failed!.error, /TURN_CANCELLED/);
    assert.deepEqual(log.filter((l) => l.startsWith('delta') || l.startsWith('tool')), []);
    assert.equal(store.getSession(session!.id)!.externalSessionId, null, 'the interrupted CLI session is not resumed');

    // The retry starts afresh rather than resuming it.
    const again = studio.sendMessage({ initiativeId: initiative.id, text: 'two', targets: ['pm'] });
    await tick();
    assert.equal(runtime.calls[2]!.req.externalSessionId, undefined);
    runtime.calls[2]!.go();
    assert.equal((await again).failed, null);
  } finally {
    cleanup();
  }
});

test('stopping a pipeline call fails it with TURN_CANCELLED, stores nothing and gives the plan lock back', async () => {
  const { store, studio, runtime, project, initiative, cleanup } = setup();
  try {
    const before = JSON.stringify(store.getInitiative(initiative.id));
    const messagesBefore = store.listStudioMessages(initiative.id).length;
    const scope = studio.draftScope(initiative.id);
    await tick();
    assert.equal(studio.listTurns(project.id).length, 1);
    assert.deepEqual(studio.cancelInitiativeTurn(initiative.id), { cancelled: true });
    // A runtime that rejects on abort, as the real ones do.
    runtime.calls[0]!.fail('aborted');
    await assert.rejects(scope, /TURN_CANCELLED/);
    assert.deepEqual(studio.listTurns(project.id), []);
    assert.equal(JSON.stringify(store.getInitiative(initiative.id)), before);
    assert.equal(store.listStudioMessages(initiative.id).length, messagesBefore);
    // The plan lock is free: the next draft runs.
    const again = studio.draftScope(initiative.id);
    await tick();
    runtime.calls[1]!.go();
    await again;
  } finally {
    cleanup();
  }
});

test('one turn per (initiative, author): a second call is refused before anything is stored', async () => {
  const { store, studio, runtime, project, initiative, log, cleanup } = setup();
  try {
    const other = studio.createInitiative({ projectId: project.id, title: 'B', intent: 'x' });
    const stored = () => store.listStudioMessages(initiative.id).length;
    const before = stored();
    const scope = studio.draftScope(initiative.id);
    await tick();
    const [running] = studio.listTurns(project.id);
    await assert.rejects(studio.sendMessage({ initiativeId: initiative.id, text: 'hi', targets: ['architect', 'pm'] }), /AUTHOR_BUSY/);
    assert.equal(stored(), before);
    assert.deepEqual(studio.listTurns(project.id), [running], 'nothing takes the entry over');
    // Another author, or the same one elsewhere, is free.
    const architect = studio.sendMessage({ initiativeId: initiative.id, text: 'hi', targets: ['architect'] });
    const elsewhere = studio.sendMessage({ initiativeId: other.id, text: 'hi', targets: ['pm'] });
    await tick();
    assert.equal(studio.listTurns(project.id).length, 3);
    for (const call of runtime.calls) call.go();
    await Promise.all([scope, architect, elsewhere]);

    // Every recipient of a message is taken until it has answered, also the one whose turn has not come yet.
    runtime.calls.length = 0;
    const both = studio.sendMessage({ initiativeId: initiative.id, text: 'both', targets: ['pm', 'architect'] });
    await tick();
    assert.deepEqual(studio.listTurns(project.id).map((t) => t.authorId), ['agent:pm']);
    const now = stored();
    await assert.rejects(studio.draftArchitecture(initiative.id), /AUTHOR_BUSY/);
    await assert.rejects(studio.sendMessage({ initiativeId: initiative.id, text: 'me too', targets: ['architect'] }), /AUTHOR_BUSY/);
    await assert.rejects(studio.draftScope(initiative.id), /AUTHOR_BUSY/);
    assert.equal(stored(), now);
    runtime.calls[0]!.go();
    await tick();
    // The PM has answered: it is free, and what it does next is not ended with the older message.
    const pmOnly = studio.sendMessage({ initiativeId: initiative.id, text: 'and you?', targets: ['pm'] });
    await tick();
    assert.deepEqual(studio.listTurns(project.id).map((t) => t.authorId).sort(), ['agent:architect', 'agent:pm']);
    runtime.calls[1]!.fail('provider down');
    await both;
    assert.deepEqual(studio.listTurns(project.id).map((t) => t.authorId), ['agent:pm']);
    await assert.rejects(studio.draftScope(initiative.id), /AUTHOR_BUSY/);
    runtime.calls[2]!.go();
    await pmOnly;
    // Free again, after a failure too; and a refused call left no plan lock behind.
    const again = studio.draftArchitecture(initiative.id);
    await tick();
    runtime.calls[3]!.go();
    await again;
    assert.deepEqual(studio.listTurns(project.id), []);
    assert.equal(log.filter((l) => l.startsWith('start')).length, log.filter((l) => l.startsWith('end')).length);
  } finally {
    cleanup();
  }
});

test('every stored reply names the turn it came from', async () => {
  const { store, studio, runtime, project, initiative, cleanup } = setup();
  try {
    const turnIds: string[] = [];
    const run = async (call: Promise<unknown>, n: number) => {
      for (let i = 0; i < n; i++) {
        await tick();
        turnIds.push(studio.listTurns(project.id)[0]!.turnId);
        runtime.calls.at(-1)!.go();
      }
      await call;
    };
    await run(studio.sendMessage({ initiativeId: initiative.id, text: 'hi', targets: ['pm', 'designer'] }), 2);
    await run(studio.draftScope(initiative.id), 1);
    await run(studio.draftArchitecture(initiative.id, { secondOpinion: true }), 2);
    await run(studio.runDeepenPass(initiative.id), 1);
    const replies = store.listStudioMessages(initiative.id).filter((m) => m.authorKind === 'agent');
    assert.deepEqual(replies.map((m) => m.meta.turnId), turnIds);
    assert.equal(new Set(turnIds).size, 6);
  } finally {
    cleanup();
  }
});

test('the offline simulator answers at once by default', async () => {
  const deltas: string[] = [];
  const tools: string[] = [];
  const started = Date.now();
  const result = await new FakeRuntime().runTurn({
    provider: 'fake',
    model: 'x',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'context_query', description: '', parameters: {}, execute: () => 'never' }],
    onTextDelta: (d) => deltas.push(d),
    onToolEvent: (e) => tools.push(e.name),
  });
  assert.deepEqual(deltas, [result.text]);
  assert.deepEqual(tools, []);
  assert.ok(Date.now() - started < 500);
});

test('receipts count the calls of each tool, up to a bound', () => {
  const result = (names: string[]) =>
    ({
      provider: 'fake',
      model: 'm',
      tier: 'owned',
      family: 'fake',
      text: '',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      durationMs: 5,
      toolCalls: names.map((name) => ({ name, args: {}, result: '' })),
    }) as RuntimeTurnResult;
  const receipt = TurnReceiptSchema.parse(buildTurnReceipt(result(['grep', 'read', 'grep']), 's'));
  assert.deepEqual(receipt.toolsUsed, ['grep', 'read']);
  assert.deepEqual(receipt.toolCounts, { grep: 2, read: 1 });
  const many = buildTurnReceipt(result([...Array.from({ length: 300 }, (_, i) => `t${i}`), 't0']), 's');
  assert.equal(many.toolsUsed.length, 100);
  assert.equal(many.toolCounts!.t0, 2);
});

test('HTTP and WebSocket: turns are listed while in flight and announced with their ids', async () => {
  const runtime = new HeldRuntime();
  const instance = createApp({ dbPath: ':memory:', runtime });
  const running = instance.listen(0, '127.0.0.1');
  const project = instance.store.createProject({ name: 'P', repoPath: '/tmp/al-live-nonexistent', settings: {} });
  const initiative = instance.studio.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    const base = `127.0.0.1:${(running.server.address() as { port: number }).port}`;
    const events: ServerEvent[] = [];
    const ws = new WebSocket(`ws://${base}/ws`);
    ws.on('message', (data) => events.push(JSON.parse(String(data)) as ServerEvent));
    await new Promise((resolve) => ws.once('open', resolve));
    const listed = async () => ((await (await fetch(`http://${base}/api/projects/${project.id}/initiatives`)).json()) as { turns: Turn[] }).turns;

    assert.deepEqual(await listed(), []);
    const sent = fetch(`http://${base}/api/initiatives/${initiative.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hi', targets: ['pm'] }),
    });
    while (runtime.calls.length === 0) await tick();
    const [turn] = await listed();
    assert.equal(turn!.authorId, 'agent:pm');
    const busy = await fetch(`http://${base}/api/initiatives/${initiative.id}/scope`, { method: 'POST' });
    assert.deepEqual([busy.status, ((await busy.json()) as { code: string }).code], [409, 'AUTHOR_BUSY']);
    runtime.calls[0]!.go();
    assert.equal((await sent).status, 200);
    assert.deepEqual(await listed(), []);
    while (!events.some((e) => e.type === 'studio.turn' && e.state === 'end')) await tick();

    const studioEvents = events.filter((e) => e.type.startsWith('studio.'));
    assert.deepEqual(
      studioEvents.map((e) => e.type),
      ['studio.message', 'studio.turn', 'studio.tool', 'studio.tool', 'studio.delta', 'studio.message', 'studio.turn'],
    );
    for (const e of studioEvents) {
      assert.ok('initiativeId' in e && e.initiativeId === initiative.id && e.projectId === project.id);
      if (e.type === 'studio.delta') assert.deepEqual([e.turnId, e.kind, e.authorId], [turn!.turnId, 'chat', 'agent:pm']);
      if (e.type === 'studio.tool') assert.equal(e.turnId, turn!.turnId);
      if (e.type === 'studio.turn') assert.deepEqual(e.turn, turn);
    }
    ws.close();
  } finally {
    await running.close();
    instance.dispose();
  }
});

// ---------------------------------------------------------------------------
// Web: the live state
// ---------------------------------------------------------------------------

const turn = (turnId: string, over: Partial<Turn> = {}): Turn => ({
  turnId,
  initiativeId: 'i1',
  authorId: 'agent:pm',
  kind: 'chat',
  startedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});
const message = (id: string, seq: number, over: Partial<StudioMessage> = {}) =>
  ({ id, seq, projectId: 'p1', initiativeId: 'i1', authorId: 'agent:pm', authorKind: 'agent', text: id, meta: {}, ...over }) as StudioMessage;
const started = (t: Turn, projectId = 'p1'): ServerEvent => ({ type: 'studio.turn', projectId, initiativeId: t.initiativeId, turn: t, state: 'start' });
const ended = (t: Turn, projectId = 'p1'): ServerEvent => ({ type: 'studio.turn', projectId, initiativeId: t.initiativeId, turn: t, state: 'end' });
const delta = (t: Turn, text: string): ServerEvent => ({
  type: 'studio.delta',
  projectId: 'p1',
  initiativeId: t.initiativeId,
  authorId: t.authorId,
  turnId: t.turnId,
  kind: t.kind,
  delta: text,
});
const tool = (t: Turn, phase: 'start' | 'end', name: string): ServerEvent => ({
  type: 'studio.tool',
  projectId: 'p1',
  initiativeId: t.initiativeId,
  turnId: t.turnId,
  phase,
  name,
});
const stored = (m: StudioMessage): ServerEvent => ({ type: 'studio.message', projectId: 'p1', initiativeId: m.initiativeId, message: m });
const play = (state: LiveState, ...steps: Array<ServerEvent | LiveAction>) =>
  steps.reduce<LiveState>((s, step) => liveReducer(s, step.type === 'loaded' || step.type === 'gap' || step.type === 'event' ? step : { type: 'event', event: step }), state);
const ids = (s: LiveState) => s.turns.map((t) => t.turnId);

test('live turns: text and tools belong to their turn, and the stored message replaces them', () => {
  const a = turn('a');
  const b = turn('b', { initiativeId: 'i2', authorId: 'agent:architect' });
  let s = play(NO_LIVE, started(a), started(b), delta(a, 'Hel'), delta(b, 'other'), delta(a, 'lo'), tool(a, 'start', 'grep'), tool(a, 'start', 'read'));
  assert.deepEqual(s.activity.get('a'), { text: 'Hello', tools: ['grep', 'read'], replied: false });
  assert.equal(s.activity.get('b')!.text, 'other');
  s = play(s, tool(a, 'end', 'read'), tool(a, 'end', 'never started'));
  assert.deepEqual(s.activity.get('a')!.tools, ['grep']);

  s = play(s, stored(message('h', 1, { authorId: 'human:local', authorKind: 'human' })));
  assert.equal(s.activity.get('a')!.text, 'Hello', 'someone else’s message changes nothing');
  s = play(s, stored(message('o', 2)), stored(message('p', 3, { meta: { turnId: 'b' }, initiativeId: 'i2' })));
  assert.equal(s.activity.get('a')!.text, 'Hello', 'nor does another turn’s reply, by the same author');
  assert.equal(s.activity.get('b')!.replied, true);
  s = play(s, stored(message('m', 4, { meta: { turnId: 'a' } })), delta(a, ' late'));
  assert.deepEqual(s.activity.get('a'), { text: '', tools: [], replied: true });
  assert.deepEqual(ids(s), ['a', 'b'], 'still in flight until its end');
  s = play(s, ended(a));
  assert.deepEqual(ids(s), ['b']);
  assert.equal(s.activity.has('a'), false);
  assert.equal(play(s, delta(a, 'x'), tool(a, 'start', 'y')).activity.has('a'), false);
});

test('live turns: the list of turns is the same array while only text or tools change', () => {
  const a = turn('a');
  const s = play(NO_LIVE, started(a));
  assert.equal(play(s, delta(a, 'x'), tool(a, 'start', 'grep'), { type: 'task.updated', projectId: 'p1', taskId: 't' }).turns, s.turns);
});

test('live turns: structured turns show no text', () => {
  const a = turn('a', { kind: 'structured' });
  assert.equal(play(NO_LIVE, started(a), delta(a, '{"json":')).activity.get('a')!.text, '');
});

test('live turns: a loaded list adds what was missed and drops what ended unseen', () => {
  const a = turn('a');
  const missed = turn('m', { authorId: 'agent:architect' });
  let s = play(NO_LIVE, started(a));
  s = play(s, { type: 'loaded', projectId: 'p1', turns: [a, missed], since: s.seq });
  assert.deepEqual(ids(s), ['a', 'm']);
  assert.equal(s.activity.get('m')!.text, null, 'its beginning is unknown');
  assert.equal(play(s, delta(missed, 'the end of a sentence')).activity.get('m')!.text, null, 'so no fragment of it is shown');
  s = play(s, { type: 'loaded', projectId: 'p1', turns: [missed], since: s.seq });
  assert.deepEqual(ids(s), ['m']);
});

test('live turns: a list loaded before an event does not undo it', () => {
  const a = turn('a');
  const b = turn('b', { authorId: 'agent:architect' });
  let s = play(NO_LIVE, started(a));
  const since = s.seq;
  s = play(s, ended(a), started(b));
  s = play(s, { type: 'loaded', projectId: 'p1', turns: [a], since });
  assert.deepEqual(ids(s), ['b'], 'a stays ended, b stays in flight');
  assert.deepEqual(ids(play(s, started(a))), ['b'], 'a late start of an ended turn is ignored');
});

test('live turns: one project’s list leaves the others alone', () => {
  const a = turn('a');
  const other = turn('o', { initiativeId: 'i9' });
  let s = play(NO_LIVE, started(a), started(other, 'p2'));
  s = play(s, { type: 'loaded', projectId: 'p1', turns: [], since: s.seq });
  assert.deepEqual(ids(s), ['o']);
});

test('live turns: after the stream broke, text with a hole in it is not shown', () => {
  const a = turn('a');
  const s = play(NO_LIVE, started(a), delta(a, 'Hel'), tool(a, 'start', 'grep'), { type: 'gap' }, delta(a, 'lo'));
  assert.deepEqual(s.activity.get('a'), { text: null, tools: [], replied: false });
});

test('live turns: every list and buffer is bounded', () => {
  let s = NO_LIVE;
  for (let i = 0; i < 260; i++) s = play(s, started(turn(`t${i}`, { initiativeId: `i${i}` })));
  assert.equal(s.turns.length, 200);
  assert.equal(s.activity.size, 200);
  for (let i = 0; i < 260; i++) s = play(s, ended(turn(`t${i}`, { initiativeId: `i${i}` })));
  assert.equal(s.ended.length, 200);
  const a = turn('a');
  s = play(s, started(a), delta(a, 'x'.repeat(250_000)));
  assert.equal(s.activity.get('a')!.text!.length, 200_000);
  for (let i = 0; i < 30; i++) s = play(s, tool(a, 'start', `n${i}`));
  assert.equal(s.activity.get('a')!.tools.length, 20);
});

test('only stored changes reload a project', () => {
  const reloads = (type: string) => reloadsProject({ type, projectId: 'p1' } as ServerEvent);
  for (const type of ['project.updated', 'initiative.updated', 'blueprint.updated', 'task.updated', 'inbox.updated', 'context.updated', 'studio.message', 'sidechat.updated', 'sidechat.message']) {
    assert.equal(reloads(type), true, type);
  }
  for (const type of ['studio.delta', 'studio.tool', 'studio.turn', 'sidechat.delta', 'sidechat.tool', 'sidechat.turn', 'build.log']) assert.equal(reloads(type), false, type);
});

test('the live store draws streamed text once per frame and everything else at once', () => {
  const frames: Array<() => void> = [];
  const store = createLiveStore((run) => frames.push(run));
  let drawn = 0;
  const heard: string[] = [];
  store.subscribe(() => drawn++);
  const off = store.onEvent((e) => heard.push(e.type));
  const a = turn('a');
  const send = (event: ServerEvent) => store.dispatch({ type: 'event', event });
  send(started(a));
  assert.equal(drawn, 1);
  send(delta(a, 'a'));
  send(delta(a, 'b'));
  assert.equal(drawn, 1);
  assert.equal(frames.length, 1);
  frames[0]!();
  assert.equal(drawn, 2);
  assert.equal(store.get().activity.get('a')!.text, 'ab');
  assert.deepEqual(heard, ['studio.turn', 'studio.delta', 'studio.delta']);
  off();
  send(ended(a));
  assert.equal(heard.length, 3);
});

// ---------------------------------------------------------------------------
// Web: calls in flight, thread, receipts, times, following
// ---------------------------------------------------------------------------

test('a Studio call and its failure belong to their initiative', async () => {
  const requests = createStudioRequests(() => 'now');
  let answer!: () => void;
  let refuse!: (e: Error) => void;
  const sent = { text: 'hi', targets: ['pm' as const], clientId: 'client-1' };
  const call = { kind: 'chat' as const, message: sent, authorId: 'agent:pm' };
  const a = requests.run('a', call, () => new Promise((resolve) => (answer = resolve)));
  const b = requests.run('b', call, () => new Promise((_, reject) => (refuse = reject)));
  assert.equal(await requests.run('a', call, async () => assert.fail('one at a time')), false);
  assert.deepEqual(requests.get('a').request, { ...call, stored: false, startedAt: 'now', turnSeen: false });
  refuse(new Error('boom'));
  assert.equal(await b, false);
  assert.deepEqual(requests.get('b'), { request: null, error: 'boom', unanswered: null });
  assert.equal(requests.get('a').error, null);
  assert.ok(requests.get('a').request, 'the other one is still running');
  answer();
  assert.equal(await a, true);
  assert.deepEqual(requests.get('a'), { request: null, error: null, unanswered: null });
  requests.dismiss('b');
  assert.deepEqual(requests.get('b'), requests.get('never used'));
});

test('a message being sent is shown until its stored copy arrives', async () => {
  const requests = createStudioRequests();
  let answer!: () => void;
  const sent = { text: 'hi', targets: ['pm' as const], clientId: 'client-1' };
  const run = requests.run('i1', { kind: 'chat', message: sent, authorId: 'agent:pm' }, () => new Promise((resolve) => (answer = resolve)));
  // The same text from elsewhere is another message.
  requests.onEvent(stored(message('x', 1, { authorKind: 'human', text: 'hi', meta: {} })));
  requests.onEvent(stored(message('w', 1, { authorKind: 'human', text: 'hi', meta: { clientId: 'client-2' } })));
  requests.onEvent(stored(message('y', 1, { authorKind: 'human', text: 'hi', initiativeId: 'i2', meta: { clientId: 'client-1' } })));
  assert.equal(requests.get('i1').request!.stored, false);
  requests.onEvent(stored(message('z', 2, { authorKind: 'human', text: 'hi', meta: { clientId: 'client-1' } })));
  requests.onEvent(started(turn('t')));
  assert.equal(requests.get('i1').request!.stored, true);
  assert.equal(requests.get('i1').request!.turnSeen, true);
  answer();
  assert.equal(await run, true);
});

test('a stored message whose reply failed counts as sent and can be answered again', async () => {
  const requests = createStudioRequests();
  const sent = { text: 'hi', targets: ['pm' as const], clientId: 'client-1' };
  const what = { kind: 'chat' as const, message: sent, authorId: 'agent:pm' };
  assert.equal(await requests.run('i1', what, async () => { throw new ReplyFailed('provider down'); }), true);
  assert.deepEqual(requests.get('i1'), { request: null, error: 'provider down', unanswered: sent });
  // The connection broke after the server stored it (its event arrived): sent too.
  let refuse!: (e: Error) => void;
  const run = requests.run('i1', what, () => new Promise((_, reject) => (refuse = reject)));
  assert.equal(requests.get('i1').unanswered, null, 'the next call starts clean');
  requests.onEvent(stored(message('z', 2, { authorKind: 'human', text: 'hi', meta: { clientId: 'client-1' } })));
  refuse(new Error('connection lost'));
  assert.equal(await run, true);
  assert.deepEqual(requests.get('i1').unanswered, sent);
  // Asked to answer it again, and that request is lost: it is still stored.
  assert.equal(await requests.run('i1', { ...what, stored: true }, async () => { throw new Error('connection lost'); }), true);
  assert.deepEqual(requests.get('i1').unanswered, sent);
  // Nothing known to be stored: not sent.
  assert.equal(await requests.run('i1', what, async () => { throw new Error('connection refused'); }), false);
  assert.deepEqual(requests.get('i1'), { request: null, error: 'connection refused', unanswered: null });
});

test('a call in flight is never forgotten for newer failures', async () => {
  const requests = createStudioRequests();
  let answer!: () => void;
  const run = requests.run('busy', { kind: 'structured', message: null, authorId: 'agent:pm' }, () => new Promise((resolve) => (answer = resolve)));
  for (let i = 0; i < 80; i++) requests.fail(`f${i}`, 'boom');
  assert.ok(requests.get('busy').request);
  assert.equal(requests.get('f0').error, null, 'old failures are');
  answer();
  await run;
});

test('a thread merges what was loaded with what arrived meanwhile, in order and once', () => {
  const loaded = [message('a', 1), message('b', 2)];
  const live = [message('c', 3), message('b', 2)];
  assert.deepEqual(mergeMessages(loaded, live).map((m) => m.id), ['a', 'b', 'c']);
  assert.deepEqual(mergeMessages([message('c', 3)], loaded).map((m) => m.id), ['a', 'b', 'c']);
});

test('receipts: one row per tool, counts only when they were recorded', () => {
  const raw = { provider: 'fake', model: 'm', tier: 'owned', sessionId: 's', inputTokens: 100, cacheReadTokens: 300, outputTokens: 20, toolsUsed: ['grep', 'read', 'grep'] };
  const old = readReceipt({ receipt: raw })!;
  assert.deepEqual(receiptTools(old), [{ name: 'grep', calls: null }, { name: 'read', calls: null }]);
  const counted = readReceipt({ receipt: { ...raw, toolCounts: { grep: 2, read: 1, bad: 'x' } } })!;
  assert.deepEqual(receiptTools(counted), [{ name: 'grep', calls: 2 }, { name: 'read', calls: 1 }]);
  assert.deepEqual(receiptTokens(old), { totalIn: 400, cachedPct: 75, out: 20 });
  assert.deepEqual(receiptTokens({ ...old, inputTokens: 0, cacheReadTokens: 0 } as TurnReceipt), { totalIn: 0, cachedPct: 0, out: 20 });
  assert.equal(readReceipt({}), null);
  assert.equal(readReceipt({ receipt: { provider: 'fake' } }), null);
});

test('durations: <1s, Ns, Nm Ns', () => {
  assert.deepEqual([-5, 0, 999, 1000, 32_400, 59_999, 60_000, 130_000, 3_600_000].map(formatDuration), ['<1s', '<1s', '<1s', '1s', '32s', '59s', '1m 0s', '2m 10s', '60m 0s']);
});

test('message times: the time today, with the day before that', () => {
  const now = new Date(2026, 10, 29, 12, 0);
  const at = (d: Date) => formatMessageTime(d.toISOString(), now);
  assert.match(at(new Date(2026, 10, 29, 9, 5)), /^\D*9\D05/);
  assert.match(at(new Date(2026, 10, 28, 9, 5)), /28.*9\D05/);
  assert.ok(!at(new Date(2026, 10, 28, 9, 5)).includes('2026'));
  assert.match(at(new Date(2025, 10, 29, 9, 5)), /2025/);
});

test('the thread follows its bottom only within 80px of it', () => {
  const box = (fromBottom: number, scrollTop = 1000) => ({ scrollTop, clientHeight: 500, scrollHeight: scrollTop + 500 + fromBottom });
  assert.equal(isNearBottom(box(80)), true);
  assert.equal(isNearBottom(box(81)), false);
  assert.equal(followsAfterScroll(true, 1200, box(200)), false, 'scrolled up');
  assert.equal(followsAfterScroll(true, 1000, box(200)), true, 'the content grew, the user did not move');
  assert.equal(followsAfterScroll(false, 900, box(200)), false, 'scrolling down but not there yet');
  assert.equal(followsAfterScroll(false, 900, box(50)), true, 'back at the bottom');
});

test('a turn streams its reasoning apart from its text, and the usage its agent reported sets its session\'s context', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-thought-'));
  try {
    const store = new Store(openDatabase(':memory:'));
    const context = new ContextEngine(store);
    const fake = new FakeRuntime();
    const real = new DefaultRuntimeRegistry();
    const runtime: RuntimeRegistry = {
      detectProviders: () => real.detectProviders(),
      tierOf: () => 'managed_cli',
      familyOf: (p) => real.familyOf(p),
      async runTurn(req) {
        req.onThoughtDelta?.('Weighing ');
        req.onThoughtDelta?.('options.');
        req.onToolEvent?.({ phase: 'start', name: 'context_query', id: 'q1' });
        req.onToolEvent?.({ phase: 'end', name: 'context_query', id: 'q1', status: 'completed' });
        const result = await fake.runTurn(req);
        return { ...result, usage: { ...result.usage, contextUsed: 30_000, contextWindow: 200_000, usageSource: 'reported' } };
      },
    };
    const log: string[] = [];
    const studio = new StudioService({
      store,
      runtime,
      context,
      hooks: {
        onThought: (_p, t, d) => log.push(`thought ${t.authorId} ${d}`),
        onDelta: (_p, t) => log.push(`delta ${t.authorId}`),
      },
    });
    const project = store.createProject({ name: 'Thinking', repoPath: repo, settings: {} });
    const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });
    await studio.sendMessage({ initiativeId: initiative.id, text: 'hi', targets: ['pm'] });
    assert.deepEqual(log, ['thought agent:pm Weighing ', 'thought agent:pm options.', 'delta agent:pm']);
    const session = store.listSessions(project.id).find((s) => s.agentRole.includes('pm'))!;
    const snap = context.snapshot(session.id);
    assert.equal(snap.usageSource, 'reported');
    assert.equal(snap.usedTokens, 30_000);
    assert.equal(snap.modelWindow, 200_000);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('live turns: reasoning belongs to its turn from its start, is shown before the reply, and goes with the reply', () => {
  const a = turn('a');
  const thought = (t: Turn, text: string): ServerEvent => ({ type: 'studio.thought', projectId: 'p1', initiativeId: t.initiativeId, turnId: t.turnId, delta: text });
  let s = play(NO_LIVE, started(a), thought(a, 'Hmm, '), thought(a, 'yes.'), delta(a, 'Hi'));
  assert.deepEqual(s.activity.get('a'), { text: 'Hi', tools: [], replied: false, thought: 'Hmm, yes.' });
  const messages = threadMessages({ messages: [], outgoing: [], copies: [], turns: [a], activity: s.activity, request: null });
  assert.deepEqual(
    messages.at(-1)!.parts.map((p) => [p.type, 'text' in p ? p.text : '']),
    [
      ['thinking', 'Hmm, yes.'],
      ['text', 'Hi'],
    ],
  );
  s = play(s, stored(message('m', 1, { meta: { turnId: 'a' } })), thought(a, 'late'));
  assert.deepEqual(s.activity.get('a'), { text: '', tools: [], replied: true });

  // Joined mid-turn: its reasoning, like its text, is not shown from a middle.
  const b = turn('b');
  s = play(NO_LIVE, { type: 'loaded', projectId: 'p1', turns: [b], since: 0 }, thought(b, 'partial'));
  assert.equal(s.activity.get('b')!.thought, undefined);

  // A side chat's reasoning reads as its own thread's.
  assert.deepEqual(
    sideThreadEvent({ type: 'sidechat.thought', projectId: 'p1', initiativeId: 'i1', sideChatId: 'sc1', turnId: 't', delta: 'x' }),
    { type: 'studio.thought', projectId: 'p1', initiativeId: 'sc1', turnId: 't', delta: 'x' },
  );
});
