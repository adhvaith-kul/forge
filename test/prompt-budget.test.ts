import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateTokens } from '#context';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeMessage, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import type { RuntimeTier, StudioMessage } from '#shared';
import { createApp } from '../apps/server/src/app.ts';
import { assemblePrompt, promptBudget } from '../packages/studio/src/prompt-budget.ts';

// ---------------------------------------------------------------------------
// The pure function
// ---------------------------------------------------------------------------

let seq = 0;
const said = (id: string, tokens = 10, authorKind: 'human' | 'agent' = 'human') => {
  const prefix = authorKind === 'human' ? '[Founder]: ' : '[Product Lead (pm)]: ';
  const text = id.padEnd(Math.ceil(tokens * 3.8) - prefix.length - 1, '.');
  const m = { id, seq: ++seq, authorKind, authorName: authorKind === 'human' ? 'Founder' : 'Product Lead', role: authorKind === 'human' ? null : 'pm', text } as StudioMessage;
  assert.equal(estimateTokens(prefix + text), tokens);
  return m;
};
const ids = (messages: RuntimeMessage[]) => messages.map((m) => /^\((\d+) earlier/.exec(m.content)?.[0] ?? (/^Reply to this message:\n/.test(m.content) ? 'again ' : '') + /\]: ([a-z0-9]+)/.exec(m.content)![1]!);
const total = (messages: RuntimeMessage[]) => messages.reduce((n, m) => n + estimateTokens(m.content), 0);

test('the budget is 0.7 of the window less the system prompt', () => {
  assert.equal(promptBudget(1000, ''), 700);
  assert.equal(promptBudget(1000, 'x'.repeat(380)), 600);
  assert.ok(promptBudget(100, 'x'.repeat(10_000)) < 0);
});

test('everything fits: both threads in order, the question last', () => {
  const [m1, m2, s1, q] = [said('m1'), said('m2', 10, 'agent'), said('s1'), said('q')];
  assert.deepEqual(ids(assemblePrompt({ threads: [[m1, m2], [s1, q]], question: q }, 40)), ['m1', 'm2', 's1', 'q'], 'to the last token');
  assert.deepEqual(assemblePrompt({ threads: [[m2], [q]], question: q }, 1000).map((m) => m.role), ['assistant', 'user']);
  assert.deepEqual(ids(assemblePrompt({ threads: [[]], question: q }, 1000)), ['again q']);
});

test('what does not fit is left out, and said: the main thread first, then the side chat, oldest first', () => {
  const main = [said('m1'), said('m2'), said('m3')];
  const q = said('q');
  const side = [said('s1'), said('s2'), q];
  const at = (budget: number) => ids(assemblePrompt({ threads: [main, side], question: q }, budget));
  assert.deepEqual(at(60), ['m1', 'm2', 'm3', 's1', 's2', 'q']);
  assert.deepEqual(at(59), ['(2 earlier', 'm3', 's1', 's2', 'q'], 'the line takes room too');
  for (let budget = 20; budget < 60; budget++) {
    const messages = assemblePrompt({ threads: [main, side], question: q }, budget);
    assert.ok(total(messages) <= budget, `${budget}`);
    const kept = ids(messages);
    const all = ['m1', 'm2', 'm3', 's1', 's2', 'q'];
    assert.deepEqual(kept.slice(1), all.slice(all.length - kept.length + 1), 'the newest, without holes');
    assert.equal(kept[0], `(${all.length - kept.length + 1} earlier`);
    assert.ok(kept.length > 1);
  }
  assert.deepEqual(at(10), ['q'], 'not even room for the line');
});

test('oversized messages are skipped without losing older entries or changing thread order', () => {
  const q = said('q');
  const messages = assemblePrompt({ threads: [[said('m1'), said('m2')], [said('s1'), said('big', 500), said('s3'), q]], question: q }, 100);
  assert.deepEqual(ids(messages), ['(1 earlier', 'm1', 'm2', 's1', 's3', 'q']);
});

test('oversized newest evidence cannot hide a smaller earlier file', () => {
  const q = said('q');
  const thread = [said('source'), said('dump', 500), q];
  const result = assemblePrompt({ threads: [thread], question: q }, 40);
  assert.deepEqual(ids(result), ['(1 earlier', 'source', 'q']);
  assert.ok(total(result) <= 40);
});

test('what the caller left out counts too', () => {
  const q = said('q');
  assert.deepEqual(ids(assemblePrompt({ threads: [[said('m1'), q]], question: q, omitted: 7 }, 1000)), ['(7 earlier', 'm1', 'q']);
  assert.match(assemblePrompt({ threads: [[q]], question: q, omitted: 1 }, 1000)[0]!.content, /^\(1 earlier message was left out\.\)$/);
  assert.equal(assemblePrompt({ threads: [[q]], question: q, omitted: 1 }, 1000)[0]!.role, 'user');
});

test('a question with messages after it is repeated at the end, and always kept', () => {
  const q = said('q');
  const messages = assemblePrompt({ threads: [[said('m1')], [q, said('s2', 10, 'agent')]], question: q }, 1000);
  assert.deepEqual(ids(messages), ['m1', 'q', 's2', 'again q']);
  assert.equal(messages.at(-1)!.content, `Reply to this message:\n${messages[1]!.content}`);
  const cost = estimateTokens(messages.at(-1)!.content);
  assert.deepEqual(ids(assemblePrompt({ threads: [[said('m1')], [q, said('s2', 10, 'agent')]], question: q }, cost)), ['again q']);
  assert.throws(() => assemblePrompt({ threads: [[q]], question: q }, 9), /MESSAGE_TOO_LONG/);
  assert.throws(() => assemblePrompt({ threads: [[q]], question: q }, -5), /MESSAGE_TOO_LONG/);
});

// ---------------------------------------------------------------------------
// In chat calls
// ---------------------------------------------------------------------------

function setup(tier: RuntimeTier = 'owned') {
  const real = new DefaultRuntimeRegistry();
  const calls: RuntimeTurnRequest[] = [];
  let reply = 'short';
  const runtime: RuntimeRegistry = {
    detectProviders: () => real.detectProviders(),
    tierOf: () => tier,
    familyOf: (p) => real.familyOf(p),
    runTurn: async (req) => {
      calls.push(req);
      return { ...(await new FakeRuntime(() => reply).runTurn(req)), ...(tier === 'managed_cli' ? { externalSessionId: 'cli' } : {}) };
    },
  };
  const instance = createApp({ dbPath: ':memory:', runtime });
  const { store, studio } = instance;
  // gpt-4o: a 128k window.
  const small = { provider: 'pi-openai' as const, model: 'gpt-4o' };
  const project = store.createProject({ name: 'B', repoPath: '/tmp/al-budget-nonexistent', settings: { roles: { pm: small, architect: small, designer: small } } });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'I', intent: 'INTENT' });
  const post = (url: string, body: object) => instance.app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ...instance, calls, project, initiative, post, replies: (text: string) => (reply = text) };
}
const cost = (req: RuntimeTurnRequest, messages = req.messages) => total(messages) + estimateTokens(req.systemPrompt);

test('main thread: a long history is cut to the budget, newest kept, and the cut is said', async () => {
  const { calls, studio, initiative, replies } = setup();
  replies('R'.repeat(100_000));
  for (let i = 0; i < 6; i++) await studio.sendMessage({ initiativeId: initiative.id, text: `Q${i}`, targets: ['pm'] });
  const last = calls.at(-1)!;
  assert.ok(cost(last) <= 128_000 * 0.7, String(cost(last)));
  assert.equal(last.messages.at(-1)!.content, '[Founder]: Q5');
  assert.match(last.messages[0]!.content, /^\(\d+ earlier messages were left out\.\)$/);
  assert.ok(cost(last) > 128_000 * 0.5, 'as much as fits');
  assert.equal(calls[0]!.messages[0]!.content, '[Founder]: INTENT', 'nothing is said when nothing is left out');
});

test('a resumed session’s messages are cut the same way', async () => {
  const { calls, studio, store, project, initiative } = setup('managed_cli');
  await studio.sendMessage({ initiativeId: initiative.id, text: 'Q0', targets: ['pm'] });
  for (let i = 0; i < 6; i++) store.appendStudioMessage({ projectId: project.id, initiativeId: initiative.id, authorId: 'agent:architect', authorKind: 'agent', authorName: 'Architect', text: 'R'.repeat(100_000) });
  await studio.sendMessage({ initiativeId: initiative.id, text: 'Q1', targets: ['pm'] });
  const last = calls.at(-1)!;
  assert.ok(cost(last, last.resumeMessages) <= 128_000 * 0.7);
  assert.match(last.resumeMessages![0]!.content, /earlier messages were left out/);
  assert.equal(last.resumeMessages!.at(-1)!.content, '[Founder]: Q1');
});

test('side chat: its own messages come before the main thread’s', async () => {
  const { calls, studio, store, project, initiative, replies } = setup();
  for (let i = 0; i < 4; i++) store.appendStudioMessage({ projectId: project.id, initiativeId: initiative.id, authorId: 'human:local', authorKind: 'human', authorName: 'Founder', text: `MAIN${i} ${'m'.repeat(80_000)}`, meta: { phase: 'scope' } });
  const chat = studio.createSideChat(initiative.id, 'pm');
  replies(`SIDE ${'s'.repeat(60_000)}`);
  for (let i = 0; i < 4; i++) await studio.sendSideMessage({ sideChatId: chat.id, text: `S${i}` });
  const last = calls.at(-1)!;
  const texts = last.messages.map((m) => m.content.slice(0, 40));
  assert.ok(cost(last) <= 128_000 * 0.7);
  for (let i = 0; i < 4; i++) assert.ok(texts.some((t) => t.startsWith(`[Founder]: S${i}`)), texts.join('|'));
  assert.equal(texts.filter((t) => t.includes('MAIN')).length, 1);
  assert.ok(texts.some((t) => t.includes('MAIN3')), 'the newest of the main thread');
  assert.match(texts[0]!, /^\(3 earlier messages were left out/);
  assert.equal(texts.at(-1), '[Founder]: S3');
});

test('a question that cannot fit is refused before anything is stored, in both threads', async () => {
  const { store, studio, calls, project, initiative, post } = setup();
  const chat = studio.createSideChat(initiative.id, 'pm');
  // The system prompt alone takes nearly all of the window.
  store.updateInitiative(initiative.id, { verificationOracle: 'v'.repeat(Math.floor((128_000 * 0.7 - 3_000) * 3.8)) });
  const long = 'x'.repeat(19_000);
  const before = [store.listStudioMessages(initiative.id).length, store.listSessions(project.id).length];
  for (const url of [`/api/initiatives/${initiative.id}/messages`, `/api/side-chats/${chat.id}/messages`]) {
    const res = await post(url, url.includes('side') ? { text: long, clientId: 'client-0001' } : { text: long, targets: ['architect', 'pm'], clientId: 'client-0001' });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code: string }).code, 'MESSAGE_TOO_LONG');
  }
  assert.deepEqual([store.listStudioMessages(initiative.id).length, store.listSessions(project.id).length], before);
  assert.equal(store.sideChats.messages(chat.id).length, 0);
  assert.equal(calls.length, 0);
  // Nobody is left taken, and a shorter one goes through.
  assert.equal((await post(`/api/initiatives/${initiative.id}/messages`, { text: 'short', targets: ['pm'], clientId: 'client-0001' })).status, 200);
  assert.equal((await post(`/api/side-chats/${chat.id}/messages`, { text: 'short', clientId: 'client-0001' })).status, 200);
});
