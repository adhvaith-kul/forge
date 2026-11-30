import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agent, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { ContextEngine } from '#context';
import { DefaultRuntimeRegistry, FakeRuntime, runAcpClientTurn, type RuntimeRegistry, type RuntimeTurnRequest, type RuntimeTurnResult } from '#runtime';
import type { ProviderKind, RuntimeTier, StudioMessage } from '#shared';
import { openDatabase, Store } from '#store';
import { StudioService } from '#studio';
import { createApp } from '../apps/server/src/app.ts';

// What a reply's model call is given: always the message being answered last.

/** Answers `<role> answers <n>`; a call whose `fails` entry is set fails. Managed CLIs keep one session per role. */
class ScriptedRuntime implements RuntimeRegistry {
  readonly calls: RuntimeTurnRequest[] = [];
  readonly tier: RuntimeTier;
  failNext = false;
  /** Runs in the middle of the next call. */
  during: (() => void) | null = null;
  private readonly real = new DefaultRuntimeRegistry();
  constructor(tier: RuntimeTier) {
    this.tier = tier;
  }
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
    this.calls.push(req);
    const role = /Product/.test(req.systemPrompt.slice(0, 200)) ? 'pm' : 'other';
    this.during?.();
    this.during = null;
    if (this.failNext) {
      this.failNext = false;
      throw new Error('provider down');
    }
    const result = await new FakeRuntime(() => `answer ${this.calls.length}`).runTurn(req);
    return { ...result, tier: this.tier, ...(this.tier === 'managed_cli' ? { externalSessionId: `cli-${role}` } : {}) };
  }
}

function setup(tier: RuntimeTier) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-replies-'));
  const store = new Store(openDatabase(':memory:'));
  const runtime = new ScriptedRuntime(tier);
  const studio = new StudioService({ store, runtime, context: new ContextEngine(store) });
  const project = store.createProject({ name: 'R', repoPath: repo });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'INTENT' });
  type Target = 'pm' | 'architect' | 'designer';
  const ask = (text: string, targets: Target[], clientId?: string) => studio.sendMessage({ initiativeId: initiative.id, text, targets, clientId });
  /** What a managed CLI is sent when its session is resumed. */
  const resumed = (req: RuntimeTurnRequest) => (req.resumeMessages ?? req.messages).map((m) => m.content);
  return { store, runtime, studio, project, initiative, ask, resumed, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

const contents = (req: RuntimeTurnRequest) => req.messages.map((m) => m.content);
const reply = (text: string) => `Reply to this message:\n[Founder]: ${text}`;

test('owned loop: each recipient’s request ends with the message being answered', async () => {
  const { runtime, ask, cleanup } = setup('owned');
  try {
    await ask('Q1', ['pm', 'architect']);
    assert.deepEqual(contents(runtime.calls[0]!), ['[Founder]: INTENT', '[Founder]: Q1'], 'nothing came after it: it is not repeated');
    assert.deepEqual(contents(runtime.calls[1]!), ['[Founder]: INTENT', '[Founder]: Q1', '[Product Lead (pm)]: answer 1', reply('Q1')]);
    assert.equal(runtime.calls[1]!.messages.at(-1)!.role, 'user');
  } finally {
    cleanup();
  }
});

test('owned loop: a retry after a newer question answers the original one', async () => {
  const { runtime, ask, cleanup } = setup('owned');
  try {
    runtime.failNext = true;
    const first = await ask('Q1', ['pm'], 'client-0001');
    assert.equal(first.failed!.error, 'provider down');
    await ask('Q2', ['pm']);
    const again = await ask('Q1', ['pm'], 'client-0001');
    assert.equal(again.userMessage.id, first.userMessage.id);
    assert.deepEqual(contents(runtime.calls[2]!), ['[Founder]: INTENT', '[Founder]: Q1', '[Founder]: Q2', '[Product Lead (pm)]: answer 2', reply('Q1')]);
    assert.equal(again.replies[0]!.meta.replyTo, first.userMessage.id);
  } finally {
    cleanup();
  }
});

test('owned loop: the message is there even when the carried history no longer has it', async () => {
  const { store, runtime, initiative, ask, cleanup } = setup('owned');
  try {
    runtime.failNext = true;
    await ask('Q1', ['pm'], 'client-0001');
    for (let i = 0; i < 20; i++) await ask(`later ${i}`, ['architect']);
    await ask('Q1', ['pm'], 'client-0001');
    const given = contents(runtime.calls.at(-1)!);
    assert.equal(given.at(-1), reply('Q1'));
    assert.equal(given.length, 18, 'still bounded: 16 of history and the question, and a line that says so');
    assert.match(given[0]!, /^\(\d+ earlier messages were left out\.\)$/);

    // Nor when a new phase dropped it.
    runtime.failNext = true;
    const { userMessage } = await ask('Q2', ['pm'], 'client-0002');
    store.updateInitiative(initiative.id, { scopeBrief: studioBrief(), phase: 'architecture' });
    await ask('Q2', ['pm'], 'client-0002');
    assert.equal(contents(runtime.calls.at(-1)!).at(-1), reply('Q2'));
    assert.equal(userMessage.meta.phase, 'scope');
  } finally {
    cleanup();
  }
});

function studioBrief() {
  return {
    summary: 's',
    directions: [],
    flaws: [],
    ossTools: [],
    priorities: { v1: ['x'], defer: [] },
    assumptions: [],
    openQuestions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    model: 'm',
  };
}

test('managed CLI: a resumed session gets everything since that author’s own last reply, ending with the question', async () => {
  const { runtime, ask, resumed, cleanup } = setup('managed_cli');
  try {
    await ask('Q1', ['pm', 'architect']);
    assert.equal(runtime.calls[0]!.externalSessionId, undefined);
    assert.equal(runtime.calls[0]!.resumeMessages, undefined, 'a new session gets the history');
    assert.deepEqual(contents(runtime.calls[1]!), ['[Founder]: INTENT', '[Founder]: Q1', '[Product Lead (pm)]: answer 1', reply('Q1')]);

    await ask('Q2', ['pm', 'architect']);
    const [, , pm, architect] = runtime.calls;
    assert.ok(pm!.externalSessionId && architect!.externalSessionId);
    assert.deepEqual(resumed(pm!), ['[Architect (architect)]: answer 2', '[Founder]: Q2']);
    assert.deepEqual(resumed(architect!), ['[Founder]: Q2', '[Product Lead (pm)]: answer 3', reply('Q2')]);
    // A CLI that cannot resume after all still gets the whole history.
    assert.ok(contents(architect!).includes('[Founder]: Q1'));
    assert.equal(contents(architect!).at(-1), reply('Q2'));

    await ask('Q3', ['architect']);
    await ask('Q4', ['pm']);
    assert.deepEqual(resumed(runtime.calls[5]!), ['[Architect (architect)]: answer 4', '[Founder]: Q3', '[Architect (architect)]: answer 5', '[Founder]: Q4']);
  } finally {
    cleanup();
  }
});

test('managed CLI: a retry after a newer question', async () => {
  const { runtime, ask, resumed, cleanup } = setup('managed_cli');
  try {
    await ask('Q0', ['pm']);
    runtime.failNext = true;
    await ask('Q1', ['pm'], 'client-0001');
    await ask('Q2', ['pm']);
    assert.deepEqual(resumed(runtime.calls[2]!), ['[Founder]: Q1', '[Founder]: Q2']);
    await ask('Q1', ['pm'], 'client-0001');
    assert.deepEqual(resumed(runtime.calls[3]!), [reply('Q1')]);
  } finally {
    cleanup();
  }
});

test('managed CLI: what was stored while the author was answering, and another session’s reply in its name, are sent next time', async () => {
  const { store, runtime, project, initiative, ask, resumed, cleanup } = setup('managed_cli');
  try {
    await ask('Q0', ['pm']);
    const post = (text: string, over: Partial<StudioMessage>) =>
      store.appendStudioMessage({ projectId: project.id, initiativeId: initiative.id, authorId: 'human:local', authorKind: 'human', authorName: 'Founder', text, ...over });
    runtime.during = () => void post('MEANWHILE', {});
    await ask('Q1', ['pm']);
    post('SCOPE', { authorId: 'agent:pm', authorKind: 'agent', authorName: 'Product Lead', role: 'scope', meta: { receipt: { sessionId: 'another' } } });
    await ask('Q2', ['pm']);
    assert.deepEqual(resumed(runtime.calls[2]!), ['[Founder]: MEANWHILE', '[Product Lead (scope)]: SCOPE', '[Founder]: Q2']);
  } finally {
    cleanup();
  }
});

test('ACP: a resumed session is sent every message given for it; one that cannot resume gets the history', async () => {
  const prompts: string[] = [];
  const fake = (resume: boolean) =>
    agent({ name: 'fake' })
      .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { sessionCapabilities: resume ? { resume: {} } : {} } }))
      .onRequest('session/new', () => ({ sessionId: 'new' }))
      .onRequest('session/resume', () => ({}))
      .onRequest('session/prompt', (ctx) => {
        prompts.push(ctx.params.prompt.map((p) => (p.type === 'text' ? p.text : '')).join(''));
        return { stopReason: 'end_turn' as const };
      });
  const req: RuntimeTurnRequest = {
    provider: 'claude-acp',
    model: 'm',
    systemPrompt: 'SYS',
    messages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'question' }],
    resumeMessages: [{ role: 'assistant', content: 'theirs' }, { role: 'user', content: 'question' }],
    externalSessionId: 'prev',
  };
  await runAcpClientTurn(fake(true), req, '/tmp');
  await runAcpClientTurn(fake(false), req, '/tmp');
  await runAcpClientTurn(fake(true), { ...req, resumeMessages: undefined }, '/tmp');
  assert.equal(prompts[0], '[ASSISTANT]:\ntheirs\n\n[USER]:\nquestion');
  assert.equal(prompts[1], '<instructions>\nSYS\n</instructions>\n\n[USER]:\nold\n\n[ASSISTANT]:\nreply\n\n[USER]:\nquestion');
  assert.equal(prompts[2], '[USER]:\nold\n\n[ASSISTANT]:\nreply\n\n[USER]:\nquestion', 'all of them');
});

test('a message keeps its recipients; a replay with other text or recipients is refused', async () => {
  const { app, store, studio } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'P', repoPath: '/tmp/al-replies-nonexistent' });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });
  const send = async (body: object) => {
    const res = await app.request(`/api/initiatives/${initiative.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { code?: string; userMessage: StudioMessage; replies: StudioMessage[] } };
  };
  const clientId = 'client-0001';
  const first = await send({ text: 'Hello', targets: ['architect', 'pm', 'architect'], clientId });
  assert.deepEqual(first.body.userMessage.meta.targets, ['architect', 'pm']);
  const count = store.listStudioMessages(initiative.id).length;

  for (const other of [{ text: 'Hello!', targets: ['architect', 'pm'] }, { text: 'Hello', targets: ['pm'] }, { text: 'Hello', targets: ['pm', 'architect', 'designer'] }]) {
    const res = await send({ ...other, clientId });
    assert.deepEqual([res.status, res.body.code], [409, 'MESSAGE_MISMATCH']);
  }
  // The same message: whitespace around it, the order of recipients, or leaving them out changes nothing.
  for (const same of [{ text: ' Hello ', targets: ['pm', 'architect'] }, { text: 'Hello' }]) {
    const res = await send({ ...same, clientId });
    assert.equal(res.status, 200);
    assert.equal(res.body.userMessage.id, first.body.userMessage.id);
    assert.deepEqual(res.body.replies.map((r) => r.id), first.body.replies.map((r) => r.id));
  }
  assert.equal(store.listStudioMessages(initiative.id).length, count);

  // Recipients resolved from the text or the phase are kept too, so a later phase changes nothing.
  const lead = await send({ text: 'Who leads?', clientId: 'client-0002' });
  assert.deepEqual(lead.body.userMessage.meta.targets, ['pm']);
  store.updateInitiative(initiative.id, { phase: 'architecture' });
  const replay = await send({ text: 'Who leads?', clientId: 'client-0002' });
  assert.deepEqual(replay.body.replies.map((r) => r.authorId), ['agent:pm']);
  assert.equal(replay.body.replies[0]!.id, lead.body.replies[0]!.id);
  const mentioned = await send({ text: '@designer please' });
  assert.deepEqual(mentioned.body.userMessage.meta.targets, ['designer']);
});
