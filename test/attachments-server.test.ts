// Server-side rules for attachments: the context check, the model's window and what is sent, ACP usage, serving,
// the attachments folder, missing bytes, prompt history and pasted text.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { agent, PROTOCOL_VERSION, type ContentBlock } from '@agentclientprotocol/sdk';
import { getModels } from '@mariozechner/pi-ai';
import { estimateTokens } from '#context';
import {
  DefaultRuntimeRegistry,
  attachmentNotes,
  promptBlocks,
  promptTokens,
  resolvePiModel,
  runAcpClientTurn,
  toPiMessages,
  type RuntimeAttachment,
  type RuntimeRegistry,
  type RuntimeTurnRequest,
} from '#runtime';
import { ATTACHMENT_LIMITS, type MessageAttachment, type SideChat, type SideMessageResult, type StudioMessage, type StudioMessageResult } from '#shared';
import { FOLDER_ID_SETTING, FOLDER_LOCK, FOLDER_MARKER, STRAY_FILE_AGE_MS, Store, openDatabase } from '#store';
import { createApp } from '../apps/server/src/app.ts';
import { attachmentLoader } from '../packages/studio/src/attachments.ts';
import { attachmentTokens } from '../packages/studio/src/prompt-budget.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const utf8 = (s: string) => new TextEncoder().encode(s);

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setup(opts: Parameters<typeof createApp>[0] = {}, settings: Record<string, unknown> = {}) {
  const repo = tempDir('al-att-srv-');
  const instance = createApp({ dbPath: ':memory:', ...opts });
  const { app, store, studio, context } = instance;
  const project = store.createProject({ name: 'A', repoPath: repo, settings });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'attachments' });
  const upload = (name: string, bytes: Uint8Array) => {
    const form = new FormData();
    form.append('file', new File([bytes as Uint8Array<ArrayBuffer>], name));
    return app.request('/api/attachments', { method: 'POST', body: form });
  };
  const uploaded = async (name: string, bytes: Uint8Array) => {
    const res = await upload(name, bytes);
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()) as MessageAttachment;
  };
  const json = async <T>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T & { error: string; code: string } }> => {
    const res = await app.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as T & { error: string; code: string } };
  };
  const pasted = async (text: string) => (await json<MessageAttachment>('POST', '/api/attachments', { kind: 'pasted-text', text })).json;
  const cleanup = async () => {
    await instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  };
  return { instance, app, store, studio, context, project, initiative, upload, uploaded, pasted, json, cleanup };
}

type Setup = ReturnType<typeof setup>;

// ---------------------------------------------------------------------------
// S1: the context check uses the prompt the turn will really have
// ---------------------------------------------------------------------------

/**
 * A role's session that is due for rotation (fill over 0.65 of the fake model's 200k window), with a pinned item of
 * ~50k tokens. Rotation puts that item into the handoff brief and keeps it pinned: what the session carries over
 * grows from ~50k to ~100k tokens.
 */
function dueSession(s: Setup, scope: { agentRole: string; scopeType: string; scopeId: string }) {
  const session = s.context.ensureSession({ projectId: s.project.id, ...scope, provider: 'fake', model: 'fake-studio-v2', tier: s.instance.runtime.tierOf('fake') });
  s.context.recordItem({ sessionId: session.id, category: 'task', label: 'Pinned notes', content: 'n'.repeat(190_000), pinned: true });
  s.context.recordItem({ sessionId: session.id, category: 'conversation', label: 'Earlier talk', content: 'c'.repeat(323_000) });
  assert.ok(s.context.shouldAutoRotate(session.id), 'due for rotation');
  const carried = s.context.buildEpochContext(session.id, { excludeCategories: ['system', 'conversation'] }).text;
  return { session, carriedTokens: estimateTokens(carried) };
}

/** ~65k tokens: fits beside the ~50k carried before rotation (140k budget), not beside the ~100k after it. */
const MIDDLING = 'word '.repeat(49_400);

test('S1 studio: a question that fits only before the due rotation is refused before anything is stored', async () => {
  const s = setup();
  try {
    const { session, carriedTokens } = dueSession(s, { agentRole: 'studio:pm', scopeType: 'initiative', scopeId: s.initiative.id });
    const question = await s.uploaded('q.txt', utf8(MIDDLING));
    const questionTokens = estimateTokens(attachmentNotes.textBlock({ kind: 'text', name: 'q.txt', mimeType: 'text/plain', path: '/x', text: MIDDLING }));
    assert.ok(questionTokens + carriedTokens + 5_000 < 140_000, 'it would fit the session as it is before rotating');

    const before = s.store.listStudioMessages(s.initiative.id).length;
    const url = `/api/initiatives/${s.initiative.id}/messages`;
    const refused = await s.json('POST', url, { text: '', targets: ['pm'], attachments: [question.id] });
    assert.deepEqual([refused.status, refused.json.code], [400, 'MESSAGE_TOO_LONG'], JSON.stringify(refused.json));
    assert.ok(refused.json.error.endsWith('Remove an attachment or shorten the message.'), 'the pre-store wording');
    assert.equal(s.store.listStudioMessages(s.initiative.id).length, before, 'nothing stored');
    assert.equal(s.store.attachments.get(question.id)!.messageId, null, 'left unclaimed');
    assert.equal(s.store.getSession(session.id)!.handoffCount, 1, 'rotated, as the turn would have first');
    assert.equal((await s.app.request(`/api/attachments/${question.id}`, { method: 'DELETE' })).status, 200, 'so it can be removed');
  } finally {
    await s.cleanup();
  }
});

test('S1 studio: a question that fits a due session is answered, rotating once', async () => {
  const s = setup();
  try {
    const { session } = dueSession(s, { agentRole: 'studio:pm', scopeType: 'initiative', scopeId: s.initiative.id });
    const note = await s.pasted('a short note');
    const sent = await s.json<StudioMessageResult>('POST', `/api/initiatives/${s.initiative.id}/messages`, { text: 'hi', targets: ['pm'], attachments: [note.id] });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.equal(sent.json.failed, null);
    assert.equal(sent.json.replies.length, 1);
    const after = s.store.getSession(session.id)!;
    assert.deepEqual([after.handoffCount, after.epoch], [1, 2], 'rotated once, not again by the turn');
  } finally {
    await s.cleanup();
  }
});

test('S1 side chat: refused before storing when only the pre-rotation session would hold it; answered with one rotation otherwise', async () => {
  const s = setup();
  try {
    const chat = (await s.json<{ sideChat: SideChat }>('POST', `/api/initiatives/${s.initiative.id}/side-chats`, { role: 'architect' })).json.sideChat;
    const { session } = dueSession(s, { agentRole: 'side:architect', scopeType: 'side_chat', scopeId: chat.id });
    const url = `/api/side-chats/${chat.id}/messages`;
    const question = await s.uploaded('q.txt', utf8(MIDDLING));
    const refused = await s.json('POST', url, { text: '', attachments: [question.id] });
    assert.deepEqual([refused.status, refused.json.code], [400, 'MESSAGE_TOO_LONG'], JSON.stringify(refused.json));
    assert.equal(s.store.sideChats.messages(chat.id).length, 0, 'nothing stored');
    assert.equal(s.store.attachments.get(question.id)!.messageId, null);
    assert.equal((await s.app.request(`/api/attachments/${question.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(s.store.getSession(session.id)!.handoffCount, 1);

    // Another chat whose session is due: a question that fits is answered, and the session rotates once, not twice.
    const other = (await s.json<{ sideChat: SideChat }>('POST', `/api/initiatives/${s.initiative.id}/side-chats`, { role: 'architect' })).json.sideChat;
    const due = dueSession(s, { agentRole: 'side:architect', scopeType: 'side_chat', scopeId: other.id });
    const sent = await s.json<SideMessageResult>('POST', `/api/side-chats/${other.id}/messages`, { text: 'hi' });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.equal(sent.json.failed, null);
    assert.ok(sent.json.reply);
    assert.deepEqual([s.store.getSession(due.session.id)!.handoffCount, s.store.getSession(due.session.id)!.epoch], [1, 2]);
  } finally {
    await s.cleanup();
  }
});

// ---------------------------------------------------------------------------
// S2: the budget follows the resolved model and what is really sent
// ---------------------------------------------------------------------------

test('S2 registry: a pi-ai model window is the one the runtime resolves; other providers have none', () => {
  const registry = new DefaultRuntimeRegistry();
  const gpt4 = getModels('openai').find((m) => m.id === 'gpt-4')!;
  assert.equal(registry.contextWindowOf('pi-openai', 'gpt-4'), gpt4.contextWindow);
  assert.equal(registry.contextWindowOf('pi-openai', 'gpt-4'), 8_192);
  const fallback = resolvePiModel('pi-openai', 'no-such-model')!;
  assert.equal(fallback.id, 'gpt-5.5', "an unknown id resolves to the provider's default");
  assert.equal(registry.contextWindowOf('pi-openai', 'no-such-model'), fallback.contextWindow);
  assert.deepEqual(registry.modelInputOf('pi-openai', 'gpt-4'), { modelId: 'gpt-4', images: false });
  assert.equal(registry.contextWindowOf('claude-acp', 'claude-sonnet-4-6'), null);
  assert.equal(registry.contextWindowOf('fake', 'fake-studio-v2'), null);
  assert.equal(registry.modelInputOf('codex-acp', 'x'), null);
});

/** The real registry's model knowledge, but a turn that only records what it was asked. */
function recordingRegistry(tier?: 'managed_cli') {
  const inner = new DefaultRuntimeRegistry();
  const turns: RuntimeTurnRequest[] = [];
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: (p) => tier ?? inner.tierOf(p),
    contextWindowOf: (p, m) => inner.contextWindowOf(p, m),
    modelInputOf: (p, m) => inner.modelInputOf(p, m),
    runTurn: async (req) => {
      turns.push(req);
      return { text: 'ok', provider: req.provider, model: req.model, tier: 'owned', family: 'openai', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }, toolCalls: [], durationMs: 0 };
    },
  };
  return { runtime, turns };
}

test("S2 studio: the fit check and the session use the resolved model's window (gpt-4: 8,192 tokens)", async () => {
  const { runtime, turns } = recordingRegistry();
  const s = setup({ runtime }, { roles: { pm: { provider: 'pi-openai', model: 'gpt-4' } } });
  try {
    const url = `/api/initiatives/${s.initiative.id}/messages`;
    // ~6,600 tokens: far inside the 200k the model's name would suggest, over 0.7 of 8,192.
    const long = await s.pasted('x'.repeat(25_000));
    const refused = await s.json('POST', url, { text: 'read', targets: ['pm'], attachments: [long.id] });
    assert.deepEqual([refused.status, refused.json.code], [400, 'MESSAGE_TOO_LONG'], JSON.stringify(refused.json));
    assert.equal(turns.length, 0);

    const sent = await s.json<StudioMessageResult>('POST', url, { text: 'short', targets: ['pm'] });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    const session = s.store.findSession(s.project.id, 'initiative', s.initiative.id, 'studio:pm')!;
    assert.equal(session.modelWindow, 8_192, 'the session is accounted against the same window');
  } finally {
    await s.cleanup();
  }
});

test('S2 cost: each attachment counts as what the runtime sends for it', () => {
  const textual: RuntimeAttachment = { kind: 'text', name: 'n.md', mimeType: 'text/markdown', path: '/x/n', text: 'T'.repeat(400) };
  const image: RuntimeAttachment = { kind: 'image', name: 'i.png', mimeType: 'image/png', path: '/x/i', sizeBytes: 10, data: () => assert.fail('not read for a cost') };
  const pdf: RuntimeAttachment = { kind: 'file', name: 's.pdf', mimeType: 'application/pdf', path: '/x/s', sizeBytes: 1536 };
  const note: RuntimeAttachment = { kind: 'note', name: 'gone.txt', text: attachmentNotes.unavailable('gone.txt') };
  const vision = { modelId: 'v', images: true };
  const blind = { modelId: 'b', images: false };

  for (const model of [vision, blind, null]) {
    assert.equal(attachmentTokens(textual, model), estimateTokens(attachmentNotes.textBlock(textual)), 'a text: its whole <attachment> block');
    assert.equal(attachmentTokens(note, model), estimateTokens('[Attachment "gone.txt" is no longer available.]'));
  }
  assert.equal(attachmentTokens(image, vision), ATTACHMENT_LIMITS.imageTokens);
  assert.equal(attachmentTokens(image, blind), estimateTokens(attachmentNotes.imageUnreadable('i.png', 'b')), 'a model without image input gets the note');
  assert.equal(attachmentTokens(image, null), ATTACHMENT_LIMITS.imageTokens, 'not known before the call (ACP): the upper bound');
  assert.equal(attachmentTokens(pdf, vision), estimateTokens(attachmentNotes.pdfUnreadable(pdf)), 'pi-ai: the PDF note');
  assert.equal(attachmentTokens(pdf, null), estimateTokens(`s.pdf ${pathToFileURL('/x/s').href}`), 'ACP: the resource link');
});

function storeWithFiles() {
  const dir = tempDir('al-att-load-');
  const store = new Store(openDatabase(':memory:'), { attachmentsDir: path.join(dir, 'files') });
  return { store, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Counts each attachment's reads by id. */
function countReads(store: Store): Map<string, number> {
  const reads = new Map<string, number>();
  const readIntact = store.attachments.readIntact.bind(store.attachments);
  store.attachments.readIntact = (id, size) => {
    reads.set(id, (reads.get(id) ?? 0) + 1);
    return readIntact(id, size);
  };
  return reads;
}

test('S2 images: one over 5 MB is a note for every runtime; an image is read only when sent as one, and once', () => {
  const { store, cleanup } = storeWithFiles();
  try {
    assert.equal(ATTACHMENT_LIMITS.maxModelImageBytes, 5 * 1024 * 1024);
    const bigBytes = new Uint8Array(ATTACHMENT_LIMITS.maxModelImageBytes + 1);
    bigBytes.set(PNG);
    const big = store.attachments.create({ kind: 'image', name: 'big.png', mimeType: 'image/png', bytes: bigBytes });
    const small = store.attachments.create({ kind: 'image', name: 'small.png', mimeType: 'image/png', bytes: PNG });
    const reads = countReads(store);
    const load = attachmentLoader(store);

    const tooLarge = load(big);
    assert.deepEqual(tooLarge, { kind: 'note', name: 'big.png', text: '[Image "big.png" (5 MB) is too large to send to the model. Tell the user if it matters.]' });
    const messages = [{ role: 'user' as const, content: 'q', attachments: [tooLarge] }];
    const pi = toPiMessages(messages, { id: 'v', input: ['text', 'image'], api: 'anthropic-messages', provider: 'anthropic' });
    assert.deepEqual(pi[0]!.role === 'user' && pi[0]!.content[1], { type: 'text', text: tooLarge.kind === 'note' ? tooLarge.text : '' });
    const acp = promptBlocks({ provider: 'claude-acp', model: 'm', systemPrompt: '', messages } as RuntimeTurnRequest, false, { image: true });
    assert.deepEqual(acp[1], { type: 'text', text: tooLarge.kind === 'note' ? tooLarge.text : '' });

    const image = load(small);
    assert.equal(load(small), image, 'the same attachment once per loader');
    assert.equal(reads.get(small.id) ?? 0, 0, 'not read to be loaded');
    toPiMessages([{ role: 'user', content: 'q', attachments: [image] }], { id: 'b', input: ['text'], api: 'openai-completions', provider: 'openai' });
    promptBlocks({ provider: 'claude-acp', model: 'm', systemPrompt: '', messages: [{ role: 'user', content: 'q', attachments: [image] }] } as RuntimeTurnRequest, false, {});
    assert.equal(reads.get(small.id) ?? 0, 0, 'not read when given as a note');
    const sent = toPiMessages([{ role: 'user', content: 'q', attachments: [image] }], { id: 'v', input: ['text', 'image'], api: 'anthropic-messages', provider: 'anthropic' });
    assert.deepEqual(sent[0]!.role === 'user' && sent[0]!.content[1], { type: 'image', data: Buffer.from(PNG).toString('base64'), mimeType: 'image/png' });
    promptBlocks({ provider: 'claude-acp', model: 'm', systemPrompt: '', messages: [{ role: 'user', content: 'q', attachments: [image] }] } as RuntimeTurnRequest, false, { image: true });
    assert.equal(reads.get(small.id), 1, 'read once, however often it is sent');
    assert.equal(reads.get(big.id) ?? 0, 0);
  } finally {
    cleanup();
  }
});

test('S2 turn: the fresh and the resumed prompt share one read of each attachment', async () => {
  const { runtime, turns } = recordingRegistry('managed_cli');
  const s = setup({ runtime });
  try {
    const reads = countReads(s.store);
    const session = s.context.ensureSession({ projectId: s.project.id, agentRole: 'studio:pm', scopeType: 'initiative', scopeId: s.initiative.id, provider: 'fake', model: 'fake-studio-v2', tier: 'managed_cli' });
    s.store.updateSession(session.id, { externalSessionId: 'cli-session' });
    const note = await s.pasted('notes for the model');
    const image = await s.uploaded('i.png', PNG);
    reads.clear();
    const sent = await s.json<StudioMessageResult>('POST', `/api/initiatives/${s.initiative.id}/messages`, { text: 'see', targets: ['pm'], attachments: [note.id, image.id] });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    const turn = turns.at(-1)!;
    assert.equal(turn.externalSessionId, 'cli-session');
    assert.ok(turn.resumeMessages, 'both prompts were assembled');
    assert.equal(turn.messages.at(-1)!.attachments![0], turn.resumeMessages.at(-1)!.attachments![0], 'one loaded attachment for both');
    // The fit check reads the text once, storing the message once (for its reply), the turn once.
    assert.equal(reads.get(note.id), 3);
    assert.equal(reads.get(image.id) ?? 0, 0, 'an image nobody sent as an image is never read');
  } finally {
    await s.cleanup();
  }
});

// ---------------------------------------------------------------------------
// S3: ACP usage counts attachment blocks
// ---------------------------------------------------------------------------

test('S3 ACP: input tokens count every block sent, including those chosen on resume', async () => {
  const image: RuntimeAttachment = { kind: 'image', name: 'i.png', mimeType: 'image/png', path: '/x/i', sizeBytes: 4, data: () => 'iVBO' };
  const text: RuntimeAttachment = { kind: 'text', name: 't.md', mimeType: 'text/markdown', path: '/x/t', text: 'T'.repeat(500) };
  const pdf: RuntimeAttachment = { kind: 'file', name: 's.pdf', mimeType: 'application/pdf', path: '/x/s', sizeBytes: 10 };
  const blocks: ContentBlock[] = [
    { type: 'text', text: 'abc' },
    { type: 'image', data: 'iVBO', mimeType: 'image/png' },
    { type: 'resource', resource: { uri: 'file:///x/t', text: 'T'.repeat(500) } },
    { type: 'resource_link', uri: 'file:///x/s', name: 's.pdf' },
  ];
  assert.equal(promptTokens(blocks), Math.ceil((3 + 500 + 's.pdf file:///x/s'.length) / 3.8) + ATTACHMENT_LIMITS.imageTokens);

  const sent: ContentBlock[][] = [];
  const app = (resume: boolean) =>
    agent({ name: 'a' })
      .onRequest('initialize', () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true }, sessionCapabilities: resume ? { resume: {} } : {} },
      }))
      .onRequest('session/new', () => ({ sessionId: 'new' }))
      .onRequest('session/resume', () => ({}))
      .onRequest('session/prompt', (ctx) => {
        sent.push(ctx.params.prompt);
        return { stopReason: 'end_turn' };
      });
  const req = {
    provider: 'claude-acp',
    model: 'm',
    systemPrompt: 'SYS',
    messages: [{ role: 'user', content: 'everything', attachments: [text] }],
    resumeMessages: [{ role: 'user', content: 'only this', attachments: [image, text, pdf] }],
    externalSessionId: 'old',
  } as RuntimeTurnRequest;
  const resumed = await runAcpClientTurn(app(true), req, '/tmp');
  assert.deepEqual(sent[0]!.map((b) => b.type), ['text', 'image', 'resource', 'resource_link']);
  assert.equal(resumed.inputTokens, promptTokens(sent[0]!));
  assert.ok(resumed.inputTokens > ATTACHMENT_LIMITS.imageTokens + 500 / 3.8, 'the attachments are counted');
  const fresh = await runAcpClientTurn(app(false), req, '/tmp');
  assert.deepEqual(sent[1]!.map((b) => b.type), ['text', 'resource']);
  assert.equal(fresh.inputTokens, promptTokens(sent[1]!));
});

// ---------------------------------------------------------------------------
// S4: serving opens the file first
// ---------------------------------------------------------------------------

/** Counts `fs.promises.open` calls while `run` runs; `before` runs first in each. */
async function countingOpens<T>(run: () => T | Promise<T>, before?: (file: string) => void): Promise<{ result: T; opens: number }> {
  const open = fs.promises.open;
  let opens = 0;
  fs.promises.open = (async (...args: Parameters<typeof open>) => {
    opens += 1;
    before?.(String(args[0]));
    return open(...args);
  }) as typeof open;
  try {
    return { result: await run(), opens };
  } finally {
    fs.promises.open = open;
  }
}

test('S4 HEAD: the same headers, no body, and no file opened', async () => {
  const s = setup();
  try {
    const png = await s.uploaded('shot.png', PNG);
    const { result: head, opens } = await countingOpens(() => s.app.request(png.url, { method: 'HEAD' }));
    assert.equal(head.status, 200);
    assert.equal(opens, 0, 'nothing opened');
    assert.equal(head.headers.get('content-length'), String(PNG.length));
    assert.equal(head.headers.get('content-type'), 'image/png');
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const { result: get, opens: getOpens } = await countingOpens(() => s.app.request(png.url));
    assert.equal(getOpens, 1);
    assert.deepEqual(new Uint8Array(await get.arrayBuffer()), PNG);
    for (const [k, v] of get.headers) assert.equal(head.headers.get(k), v, k);
  } finally {
    await s.cleanup();
  }
});

test('S4 GET: a file deleted between the row lookup and the open is not found, never a broken 200', async () => {
  const s = setup();
  try {
    const png = await s.uploaded('shot.png', PNG);
    const { result: res } = await countingOpens(
      () => s.app.request(png.url),
      (file) => fs.rmSync(file, { force: true }),
    );
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { code: string }).code, 'ATTACHMENT_NOT_FOUND');
    const head = await s.app.request(png.url, { method: 'HEAD' });
    assert.equal(head.status, 404);
  } finally {
    await s.cleanup();
  }
});

// ---------------------------------------------------------------------------
// S5: one attachments folder per database
// ---------------------------------------------------------------------------

test('S5 folder: an empty folder is adopted with a marker naming the database', () => {
  const dir = tempDir('al-att-folder-');
  try {
    const db = openDatabase(':memory:');
    const files = path.join(dir, 'files');
    const store = new Store(db, { attachmentsDir: files });
    assert.equal(store.attachments.folder, 'owned');
    const id = store.getSetting<string | null>(FOLDER_ID_SETTING, null);
    assert.ok(id);
    assert.equal(fs.readFileSync(path.join(files, FOLDER_MARKER), 'utf8').trim(), id);
    assert.equal(new Store(db, { attachmentsDir: files }).attachments.folder, 'owned', 'and recognised next time');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S5 folder: two databases pointed at one folder never delete each other’s files', async () => {
  const data = tempDir('al-att-two-');
  const shared = path.join(data, 'shared');
  const errors: unknown[][] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const first = createApp({ dbPath: path.join(data, 'state.sqlite'), attachmentsDir: shared });
    const form = new FormData();
    form.append('file', new File([PNG], 'a.png'));
    const res = await first.app.request('/api/attachments', { method: 'POST', body: form });
    assert.equal(res.status, 201);
    const mine = ((await res.json()) as MessageAttachment).id;
    const old = new Date(Date.now() - STRAY_FILE_AGE_MS - 60_000);
    fs.utimesSync(path.join(shared, mine), old, old);

    // Another database: the folder is not its own. It refuses uploads and removes nothing it does not name.
    const second = createApp({ dbPath: path.join(data, 'state.db'), attachmentsDir: shared });
    assert.equal(second.store.attachments.folder, 'foreign');
    assert.equal(errors.filter((e) => String(e[0]).includes('belongs to another database')).length, 1, 'logged once');
    second.store.attachments.sweep(Date.now() + ATTACHMENT_LIMITS.unclaimedTtlMs * 2);
    assert.ok(fs.existsSync(path.join(shared, mine)), "the first database's file is kept");
    assert.ok(fs.existsSync(path.join(shared, FOLDER_MARKER)));
    const refusedForm = new FormData();
    refusedForm.append('file', new File([PNG], 'b.png'));
    const refused = await second.app.request('/api/attachments', { method: 'POST', body: refusedForm });
    const body = (await refused.json()) as { code: string; error: string };
    assert.equal(refused.status, 503);
    assert.equal(body.code, 'ATTACHMENTS_FOLDER_MISMATCH');
    assert.ok(body.error.endsWith('The attachments folder belongs to another database. Move it or set attachmentsDir.'));
    const pastedRefused = await second.app.request('/api/attachments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'pasted-text', text: 'x' }) });
    assert.equal(pastedRefused.status, 503);
    assert.deepEqual(fs.readdirSync(shared).filter((f) => !f.startsWith(FOLDER_LOCK)).sort(), [FOLDER_MARKER, mine].sort(), 'nothing written by the second');

    // The first still owns it: it still reads and sweeps (its own row, unclaimed and expired, goes with its file).
    assert.equal((await first.app.request(`/api/attachments/${mine}`)).status, 200);
    await second.dispose();
    await first.dispose();
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S5 folder: a marker missing from a folder with files, or another id, refuses uploads; existing attachments still read', async () => {
  const data = tempDir('al-att-mark-');
  const consoleError = console.error;
  console.error = () => {};
  try {
    const dbPath = path.join(data, 'demo.sqlite');
    const first = createApp({ dbPath });
    const folder = path.join(data, 'demo.sqlite.attachments');
    assert.equal(first.store.attachments.dir, folder);
    const form = new FormData();
    form.append('file', new File([PNG], 'a.png'));
    const id = ((await (await first.app.request('/api/attachments', { method: 'POST', body: form })).json()) as MessageAttachment).id;
    await first.dispose();

    fs.writeFileSync(path.join(folder, FOLDER_MARKER), 'someone-else\n');
    const other = createApp({ dbPath });
    assert.equal(other.store.attachments.folder, 'foreign');
    assert.equal((await other.app.request(`/api/attachments/${id}`)).status, 200, 'reading still works');
    await other.dispose();

    fs.rmSync(path.join(folder, FOLDER_MARKER));
    const unmarked = createApp({ dbPath });
    assert.equal(unmarked.store.attachments.folder, 'foreign', 'not empty and no marker');
    assert.ok(!fs.existsSync(path.join(folder, FOLDER_MARKER)), 'not adopted');
    await unmarked.dispose();
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S6: a row whose bytes are gone
// ---------------------------------------------------------------------------

test('S6 send: an upload whose file is missing or the wrong size cannot be claimed', async () => {
  const s = setup();
  try {
    const url = `/api/initiatives/${s.initiative.id}/messages`;
    const missing = await s.uploaded('a.txt', utf8('aaaa'));
    fs.rmSync(s.store.attachments.pathOf(missing.id));
    const gone = await s.json('POST', url, { text: 'x', attachments: [missing.id] });
    assert.deepEqual([gone.status, gone.json.code], [409, 'ATTACHMENT_GONE']);
    const cut = await s.uploaded('b.txt', utf8('bbbb'));
    fs.writeFileSync(s.store.attachments.pathOf(cut.id), 'b');
    const short = await s.json('POST', url, { text: 'x', attachments: [cut.id] });
    assert.deepEqual([short.status, short.json.code], [409, 'ATTACHMENT_GONE']);
    assert.ok(short.json.error.endsWith('An attachment is no longer on the server. Remove it and attach it again.'));
  } finally {
    await s.cleanup();
  }
});

test('S6 stored: a sent attachment whose bytes are gone is listed unavailable, 404s, and is a note for the model', async () => {
  const s = setup();
  try {
    const text = await s.pasted('the pasted words');
    const image = await s.uploaded('i.png', PNG);
    const file = await s.uploaded('n.md', utf8('# notes'));
    const sent = await s.json<StudioMessageResult>('POST', `/api/initiatives/${s.initiative.id}/messages`, { text: 'see', attachments: [text.id, image.id, file.id] });
    assert.equal(sent.status, 200);
    fs.rmSync(s.store.attachments.pathOf(text.id));
    fs.rmSync(s.store.attachments.pathOf(image.id));
    fs.writeFileSync(s.store.attachments.pathOf(file.id), '#');

    const thread = await s.json<{ messages: StudioMessage[] }>('GET', `/api/initiatives/${s.initiative.id}`);
    assert.equal(thread.status, 200, 'the thread still loads');
    const listed = thread.json.messages.find((m) => m.id === sent.json.userMessage.id)!.attachments!;
    assert.deepEqual(
      listed.map((a) => [a.id, a.unavailable, 'text' in a]),
      [
        [text.id, true, false],
        [image.id, true, false],
        [file.id, true, false],
      ],
    );
    for (const a of [text, image, file]) assert.equal((await s.app.request(a.url)).status, 404, a.name);

    const load = attachmentLoader(s.store);
    for (const a of listed) assert.deepEqual(load(a), { kind: 'note', name: a.name, text: `[Attachment "${a.name}" is no longer available.]` });
    // Even without the mark (a file gone since it was listed).
    const fresh = attachmentLoader(s.store);
    assert.deepEqual(fresh({ ...listed[2]!, unavailable: undefined }), { kind: 'note', name: 'n.md', text: '[Attachment "n.md" is no longer available.]' });
  } finally {
    await s.cleanup();
  }
});

// ---------------------------------------------------------------------------
// S7: history does not read old pasted texts
// ---------------------------------------------------------------------------

test('S7 prompt: building a prompt reads no attachment but the question’s; the thread still shows pasted text', async () => {
  const s = setup();
  try {
    const url = `/api/initiatives/${s.initiative.id}/messages`;
    const old = await s.pasted('an old paste');
    assert.equal((await s.json('POST', url, { text: 'first', attachments: [old.id] })).status, 200);
    const chat = (await s.json<{ sideChat: SideChat }>('POST', `/api/initiatives/${s.initiative.id}/side-chats`, { role: 'pm' })).json.sideChat;
    const sideOld = await s.pasted('an old side paste');
    assert.equal((await s.json('POST', `/api/side-chats/${chat.id}/messages`, { text: 'side first', attachments: [sideOld.id] })).status, 200);

    const dir = s.store.attachments.dir!;
    const readFileSync = fs.readFileSync;
    const read: string[] = [];
    fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === 'string' && file.startsWith(dir)) read.push(path.basename(file));
      return (readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync;
    let question: MessageAttachment;
    let sideQuestion: MessageAttachment;
    try {
      question = await s.pasted('the new paste');
      read.length = 0;
      assert.equal((await s.json('POST', url, { text: 'second', attachments: [question.id] })).status, 200);
      assert.deepEqual([...new Set(read)], [question.id], 'only the question’s attachment');
      sideQuestion = await s.pasted('the new side paste');
      read.length = 0;
      assert.equal((await s.json('POST', `/api/side-chats/${chat.id}/messages`, { text: 'side second', attachments: [sideQuestion.id] })).status, 200);
      assert.deepEqual([...new Set(read)], [sideQuestion.id]);
    } finally {
      fs.readFileSync = readFileSync;
    }

    const thread = (await s.json<{ messages: StudioMessage[] }>('GET', `/api/initiatives/${s.initiative.id}`)).json.messages;
    assert.equal(thread.flatMap((m) => m.attachments ?? []).find((a) => a.id === old.id)!.text, 'an old paste');
    const side = (await s.json<{ messages: StudioMessage[] }>('GET', `/api/side-chats/${chat.id}/messages`)).json.messages;
    assert.equal(side.flatMap((m) => m.attachments ?? []).find((a) => a.id === sideOld.id)!.text, 'an old side paste');
    assert.equal(s.store.listStudioMessages(s.initiative.id, { pastedText: false }).flatMap((m) => m.attachments ?? []).find((a) => a.id === old.id)!.text, undefined);
  } finally {
    await s.cleanup();
  }
});

// ---------------------------------------------------------------------------
// S8: pasted text must be well-formed
// ---------------------------------------------------------------------------

test('S8 paste: text with U+0000 or a lone surrogate is refused', async () => {
  const s = setup();
  try {
    for (const text of ['a\u0000b', 'a\ud800b', '\udc00']) {
      const res = await s.json('POST', '/api/attachments', { kind: 'pasted-text', text });
      assert.deepEqual([res.status, res.json.code], [415, 'ATTACHMENT_CONTENT'], JSON.stringify(text));
      assert.ok(res.json.error.endsWith("The pasted text contains characters that can't be stored."));
    }
    assert.equal((await s.json('POST', '/api/attachments', { kind: 'pasted-text', text: 'emoji 😀 ok' })).status, 201);
    assert.deepEqual(fs.readdirSync(s.store.attachments.dir!).filter((f) => !f.startsWith(FOLDER_LOCK)).length, 2, 'the marker and the one accepted');
  } finally {
    await s.cleanup();
  }
});

// ---------------------------------------------------------------------------
// S9: uploads a browser still holds are kept (POST /api/attachments/keep)
// ---------------------------------------------------------------------------

test('S9 keep: a kept upload outlives the TTL from its upload, and expires one TTL after its last keep', async () => {
  const s = setup();
  try {
    const ttl = ATTACHMENT_LIMITS.unclaimedTtlMs;
    const draft = await s.pasted('a draft I still have');
    const other = await s.pasted('never kept');
    const uploadedAt = Date.parse(s.store.attachments.get(draft.id)!.createdAt);

    const answer = await s.json<{ kept: string[]; claimed: string[] }>('POST', '/api/attachments/keep', { ids: [draft.id] });
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    assert.deepEqual(answer.json, { kept: [draft.id], claimed: [] });

    const keptAt = uploadedAt + ttl / 2;
    assert.deepEqual(s.store.attachments.keep([draft.id], keptAt), { kept: [draft.id], claimed: [] });
    assert.equal(s.store.attachments.get(draft.id)!.keptAt, new Date(keptAt).toISOString());
    assert.equal(s.store.attachments.sweep(uploadedAt + ttl + 60_000).rows, 1, 'only the upload never kept');
    assert.equal(s.store.attachments.get(other.id), undefined);
    assert.ok(s.store.attachments.get(draft.id), 'the kept one outlives a TTL counted from its upload');
    assert.equal(s.store.attachments.sweep(keptAt + ttl).rows, 0, 'not before one TTL after its last keep');
    assert.equal(s.store.attachments.sweep(keptAt + ttl + 1).rows, 1);
    assert.equal(s.store.attachments.get(draft.id), undefined);
    assert.ok(!fs.existsSync(path.join(s.store.attachments.dir!, draft.id)), 'with its file');
  } finally {
    await s.cleanup();
  }
});

test('S9 keep: ids a message holds are claimed; unknown, missing-file and repeated ids are handled; over 1000 is refused', async () => {
  const s = setup();
  try {
    const sent = await s.pasted('sent');
    const free = await s.pasted('free');
    const broken = await s.pasted('broken');
    fs.rmSync(path.join(s.store.attachments.dir!, broken.id));
    const message = await s.json<StudioMessageResult>('POST', `/api/initiatives/${s.initiative.id}/messages`, { text: '', targets: ['pm'], attachments: [sent.id] });
    assert.equal(message.status, 200, JSON.stringify(message.json));

    const unknown = crypto.randomUUID();
    const answer = await s.json<{ kept: string[]; claimed: string[] }>('POST', '/api/attachments/keep', { ids: [unknown, sent.id, free.id, broken.id, free.id] });
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    assert.deepEqual(answer.json, { kept: [free.id], claimed: [sent.id] }, 'unknown and missing-file ids are left out');
    assert.equal(s.store.attachments.get(sent.id)!.keptAt, null, 'a claimed one is not kept');
    assert.equal(s.store.attachments.get(broken.id)!.keptAt, null);

    const many = Array.from({ length: ATTACHMENT_LIMITS.maxKeepIds + 1 }, () => crypto.randomUUID());
    const refused = await s.json('POST', '/api/attachments/keep', { ids: many });
    assert.deepEqual([refused.status, refused.json.code], [400, 'INVALID_INPUT']);
    const most = await s.json('POST', '/api/attachments/keep', { ids: many.slice(1) });
    assert.equal(most.status, 200, '1000 is allowed');
    assert.equal((await s.json('POST', '/api/attachments/keep', { ids: ['not-a-uuid'] })).status, 400);

    const foreign = await s.app.request('/api/attachments/keep', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ ids: [free.id] }),
    });
    assert.equal(foreign.status, 403, 'the Origin check applies');
  } finally {
    await s.cleanup();
  }
});

test('S9 keep: a database from before the column gets it, and opening it again changes nothing', () => {
  const dir = tempDir('al-att-keptat-');
  try {
    const dbPath = path.join(dir, 'old.sqlite');
    const db = openDatabase(dbPath);
    db.exec('ALTER TABLE attachments DROP COLUMN kept_at');
    db.close();
    const reopened = openDatabase(dbPath);
    const cols = reopened.prepare('PRAGMA table_info(attachments)').all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === 'kept_at'));
    reopened.close();
    openDatabase(dbPath).close(); // idempotent
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S10: the sweep never deletes a file it cannot vouch for
// ---------------------------------------------------------------------------

/** Uploads a file through an app and returns its id. */
async function uploadTo(instance: ReturnType<typeof createApp>, name = 'a.png'): Promise<string> {
  const form = new FormData();
  form.append('file', new File([PNG], name));
  const res = await instance.app.request('/api/attachments', { method: 'POST', body: form });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as MessageAttachment).id;
}

function makeOld(file: string): void {
  const old = new Date(Date.now() - STRAY_FILE_AGE_MS - 60_000);
  fs.utimesSync(file, old, old);
}

test('S10 snapshot: an earlier copy of the database opened against the folder deletes none of the newer files', async () => {
  const data = tempDir('al-att-snap-');
  const shared = path.join(data, 'files');
  const consoleError = console.error;
  console.error = () => {};
  try {
    const live = createApp({ dbPath: path.join(data, 'live.sqlite'), attachmentsDir: shared });
    addInitiative(live, data);
    const before = await uploadTo(live);
    live.db.exec(`VACUUM INTO '${path.join(data, 'snapshot.sqlite')}'`);
    const newer = await uploadTo(live, 'b.png');
    makeOld(path.join(shared, newer));
    const liveId = live.store.getSetting<string>(FOLDER_ID_SETTING, '');
    await live.dispose();

    const snapshot = createApp({ dbPath: path.join(data, 'snapshot.sqlite'), attachmentsDir: shared });
    assert.equal(snapshot.store.attachments.folder, 'owned', 'the same marker id');
    assert.equal(snapshot.store.attachments.busy, false);
    assert.equal(snapshot.store.attachments.get(newer), undefined, 'the snapshot has no row for the newer upload');
    assert.deepEqual(snapshot.store.attachments.sweep(Date.now()), { rows: 0, files: 0 });
    assert.ok(fs.existsSync(path.join(shared, newer)), 'a complete file without a row is kept');
    assert.ok(fs.existsSync(path.join(shared, before)));
    await snapshot.dispose();

    // On a marker that names another database, nothing is swept: no row, no file. Claims and keep are refused.
    fs.writeFileSync(path.join(shared, FOLDER_MARKER), 'someone-else\n');
    const mismatched = createApp({ dbPath: path.join(data, 'live.sqlite'), attachmentsDir: shared });
    assert.equal(mismatched.store.attachments.folder, 'foreign');
    const part = path.join(shared, `${crypto.randomUUID()}.part`);
    fs.writeFileSync(part, 'x');
    makeOld(part);
    assert.deepEqual(mismatched.store.attachments.sweep(Date.now() + ATTACHMENT_LIMITS.unclaimedTtlMs * 2), { rows: 0, files: 0 });
    for (const file of [before, newer]) {
      assert.ok(mismatched.store.attachments.get(file), 'the expired rows are kept');
      assert.ok(fs.existsSync(path.join(shared, file)), 'with their files');
    }
    assert.ok(fs.existsSync(part), 'and a .part file too');
    await assertNotAuthoritative(mismatched, before, 'ATTACHMENTS_FOLDER_MISMATCH');
    await mismatched.dispose();

    // With the marker put right, the same rows answer.
    fs.writeFileSync(path.join(shared, FOLDER_MARKER), `${liveId}\n`);
    const corrected = createApp({ dbPath: path.join(data, 'live.sqlite'), attachmentsDir: shared });
    assert.equal(corrected.store.attachments.folder, 'owned');
    assert.equal((await corrected.app.request(`/api/attachments/${newer}`)).status, 200);
    await corrected.dispose();
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

/**
 * What a server that is not the folder's owner refuses (`code`), on a database with an initiative: a message with an
 * attachment (nothing is stored) and keep. A message without attachments is sent, and the attachment `id` still reads.
 */
async function assertNotAuthoritative(instance: ReturnType<typeof createApp>, id: string, code: string): Promise<void> {
  const [initiative] = instance.store.listProjects().flatMap((p) => instance.store.listInitiatives(p.id));
  assert.ok(initiative, 'an initiative to send to');
  const url = `/api/initiatives/${initiative.id}/messages`;
  const post = (path: string, body: unknown) =>
    instance.app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const count = () => instance.store.listStudioMessages(initiative.id).length;
  const before = count();
  const send = await post(url, { text: 'see this', targets: ['pm'], attachments: [id] });
  const sendBody = (await send.json()) as { code: string };
  assert.deepEqual([send.status, sendBody.code], [503, code], 'a message with an attachment is refused');
  assert.equal(count(), before, 'and nothing of it is stored');
  assert.equal(instance.store.attachments.get(id)!.messageId, null, 'the upload is not claimed');
  const keep = await post('/api/attachments/keep', { ids: [id] });
  const keepBody = (await keep.json()) as { code: string };
  assert.deepEqual([keep.status, keepBody.code], [503, code], 'keep is refused');
  const plain = await post(url, { text: 'no attachments', targets: ['pm'] });
  assert.equal(plain.status, 200, await plain.clone().text());
  assert.ok(count() > before, 'a message without attachments is sent');
  assert.equal((await instance.app.request(`/api/attachments/${id}`)).status, 200, 'reading works');
  assert.equal((await instance.app.request(`/api/attachments/${id}`, { method: 'HEAD' })).status, 200);
}

/** A project with an initiative on this server's database. */
function addInitiative(instance: ReturnType<typeof createApp>, repo: string): void {
  const project = instance.store.createProject({ name: 'A', repoPath: repo, settings: {} });
  instance.studio.createInitiative({ projectId: project.id, title: 'A', intent: 'attachments' });
}

/** The pid the folder's lock file names; readable only once no server holds the lock. */
function lockHolderPid(folder: string): number {
  const db = new DatabaseSync(path.join(folder, FOLDER_LOCK), { readOnly: true });
  try {
    return Number((db.prepare('SELECT pid FROM holder').get() as { pid: number }).pid);
  } finally {
    db.close();
  }
}

test('S10 lock: a second server sees the folder as busy: it refuses uploads, claims and keep, sweeps nothing, still reads', async () => {
  const data = tempDir('al-att-busy-');
  const errors: unknown[][] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const first = createApp({ dbPath });
    addInitiative(first, data);
    const folder = first.store.attachments.dir!;
    assert.equal(first.store.attachments.busy, false);
    const id = await uploadTo(first);
    const part = path.join(folder, `${crypto.randomUUID()}.part`);
    fs.writeFileSync(part, 'x');
    makeOld(part);
    // A lock file of the earlier format, written after the first server started: only a lock holder removes it.
    fs.writeFileSync(path.join(folder, '.lock'), `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);

    const second = createApp({ dbPath });
    assert.equal(second.store.attachments.busy, true);
    assert.equal(second.store.attachments.folder, 'owned');
    assert.equal(errors.filter((e) => String(e[0]).includes('Another Assembly Line server is using the attachments folder')).length, 1, 'logged');
    const form = new FormData();
    form.append('file', new File([PNG], 'b.png'));
    const refused = await second.app.request('/api/attachments', { method: 'POST', body: form });
    const body = (await refused.json()) as { code: string; error: string };
    assert.deepEqual([refused.status, body.code], [503, 'ATTACHMENTS_FOLDER_BUSY']);
    assert.ok(body.error.endsWith('Another Assembly Line server is using the attachments folder. Stop it, or set attachmentsDir.'));
    assert.deepEqual(second.store.attachments.sweep(Date.now() + ATTACHMENT_LIMITS.unclaimedTtlMs * 2), { rows: 0, files: 0 }, 'nothing deleted');
    assert.ok(second.store.attachments.get(id), 'not even the expired row');
    assert.ok(fs.existsSync(part));
    assert.equal((await second.app.request(`/api/attachments/${id}`, { method: 'DELETE' })).status, 503, 'nor a removal');
    await assertNotAuthoritative(second, id, 'ATTACHMENTS_FOLDER_BUSY');
    await second.dispose();
    assert.ok(fs.existsSync(path.join(folder, '.lock')), 'the busy one leaves the earlier lock file');

    await first.dispose();
    assert.equal(lockHolderPid(folder), process.pid, 'the lock file names its holder');
    const third = createApp({ dbPath });
    assert.equal(third.store.attachments.busy, false, 'free once the first stopped');
    assert.ok(!fs.existsSync(path.join(folder, '.lock')), 'the holder removes the earlier lock file');
    await third.dispose();
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

const LOCK_FIXTURE = fileURLToPath(new URL('./fixtures/attachment-folder-lock.ts', import.meta.url));
const APP_FIXTURE = fileURLToPath(new URL('./fixtures/attachment-app.ts', import.meta.url));

/**
 * A fixture in its own process. Its own lines start with `@` (`next` gives them, without it); its other stdout lines
 * are kept in `logs`, its stderr in `stderr()`.
 */
function fixtureProcess(fixture: string, args: string[]) {
  const child = spawn(process.execPath, [fixture, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  let exitCode: number | null = null;
  const exited = new Promise<void>((resolve) =>
    child.once('exit', (code) => {
      exitCode = code;
      resolve();
    }),
  );
  const logs: string[] = [];
  const lines = readline.createInterface({ input: child.stdout });
  const queued: string[] = [];
  const waiting: Array<(line: string) => void> = [];
  lines.on('line', (line) => {
    if (!line.startsWith('@')) return void logs.push(line);
    const own = line.slice(1);
    if (waiting.length > 0) waiting.shift()!(own);
    else queued.push(own);
  });
  const next = () =>
    new Promise<string>((resolve, reject) => {
      if (queued.length > 0) return resolve(queued.shift()!);
      waiting.push(resolve);
      void exited.then(() => reject(new Error(`The process exited: ${stderr}`)));
    });
  const ready = next().then((line) => assert.equal(line, 'ready'));
  return {
    ready,
    next,
    logs,
    stderr: () => stderr,
    exitCode: () => exitCode,
    send: (line: string) => void child.stdin.write(`${line}\n`),
    /** Opens the store or starts the app; what it found. */
    async open(): Promise<{ busy: boolean; folder: string }> {
      const answer = next();
      child.stdin.write('go\n');
      return JSON.parse(await answer) as { busy: boolean; folder: string };
    },
    /** Stops it as a server stops: the lock is released, then it exits. */
    async stop(): Promise<void> {
      child.stdin.end();
      await exited;
    },
    async kill(): Promise<void> {
      if (exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}

/** A server's attachments store in its own process (fixtures/attachment-folder-lock.ts). */
function lockProcess(dbPath: string, folder: string, retryMs?: number) {
  return fixtureProcess(LOCK_FIXTURE, retryMs === undefined ? [dbPath, folder] : [dbPath, folder, String(retryMs)]);
}

/** A whole server in its own process (fixtures/attachment-app.ts); its attachments folder is `folder` when given. */
function appProcess(dbPath: string, retryMs?: number, folder?: string) {
  const args = [dbPath, retryMs === undefined ? '' : String(retryMs)];
  return fixtureProcess(APP_FIXTURE, folder === undefined ? args : [...args, folder]);
}

test('S10 lock: the folder lock is held by a process; another is read-only until it ends, however it ends', async () => {
  const data = tempDir('al-att-oslock-');
  const consoleError = console.error;
  console.error = () => {};
  const dbPath = path.join(data, 'state.sqlite');
  const folder = path.join(data, 'files');
  const children: Array<ReturnType<typeof lockProcess>> = [];
  const start = async () => {
    const child = lockProcess(dbPath, folder);
    children.push(child);
    await child.ready;
    return child;
  };
  try {
    openDatabase(dbPath).close();
    const first = await start();
    assert.deepEqual(await first.open(), { busy: false, folder: 'owned' });
    const second = await start();
    assert.deepEqual(await second.open(), { busy: true, folder: 'owned' }, 'read-only while the first holds the lock');
    await second.stop();

    // In this process too, while the first holds it.
    const here = createApp({ dbPath, attachmentsDir: folder });
    assert.equal(here.store.attachments.busy, true);
    await here.dispose();

    await first.kill(); // SIGKILL: no release ran
    const next = await start();
    assert.deepEqual(await next.open(), { busy: false, folder: 'owned' }, 'the next start takes the lock');
    await next.stop();
    const after = createApp({ dbPath, attachmentsDir: folder });
    assert.equal(after.store.attachments.busy, false, 'and a stop releases it');
    await uploadTo(after);
    await after.dispose();
  } finally {
    await Promise.all(children.map((c) => c.kill()));
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S10 lock: of servers that first start together on a new database, exactly one takes the lock, and the folder id is its', async () => {
  const data = tempDir('al-att-race-');
  const consoleError = console.error;
  console.error = () => {};
  const children: Array<ReturnType<typeof lockProcess>> = [];
  try {
    for (let round = 0; round < 3; round += 1) {
      const dbPath = path.join(data, `state-${round}.sqlite`);
      const folder = path.join(data, `files-${round}`);
      openDatabase(dbPath).close(); // the schema only: no folder id yet
      const racers = [lockProcess(dbPath, folder), lockProcess(dbPath, folder), lockProcess(dbPath, folder)];
      children.push(...racers);
      await Promise.all(racers.map((r) => r.ready));
      const found = await Promise.all(racers.map((r) => r.open()));
      assert.equal(found.filter((f) => !f.busy).length, 1, `exactly one holds the lock: ${JSON.stringify(found)}`);
      assert.equal(found.find((f) => !f.busy)!.folder, 'owned');
      await Promise.all(racers.map((r) => r.stop()));

      const db = openDatabase(dbPath);
      const id = new Store(db).getSetting<string | null>(FOLDER_ID_SETTING, null);
      db.close();
      assert.ok(id, 'an id is stored');
      assert.equal(fs.readFileSync(path.join(folder, FOLDER_MARKER), 'utf8').trim(), id, 'the marker holds the stored id');
      const restarted = createApp({ dbPath, attachmentsDir: folder });
      assert.equal(restarted.store.attachments.folder, 'owned', 'and the folder is this database’s on the next start');
      await restarted.dispose();
    }
  } finally {
    await Promise.all(children.map((c) => c.kill()));
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S12: the folder always has one owner, and only while it holds the lock
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves once `ready()` holds; fails after `timeoutMs`. */
async function until(ready: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!ready()) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
    await sleep(25);
  }
}

const BUSY_LOG = 'Another Assembly Line server is using the attachments folder';
const OWNER_LOG = "this server now holds the folder's lock";

/** What a request answered: its status and error code. */
async function answer(res: Response): Promise<[number, string | undefined]> {
  return [res.status, ((await res.json()) as { code?: string }).code];
}

test('S12 handover: once A is disposed and B has the folder, A refuses every write and still reads; B uploads', async () => {
  const data = tempDir('al-att-handover-');
  const consoleError = console.error;
  console.error = () => {};
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const a = createApp({ dbPath });
    addInitiative(a, data);
    const id = await uploadTo(a);
    await a.dispose();
    const b = createApp({ dbPath });
    try {
      assert.equal(b.store.attachments.busy, false, 'B holds the lock');
      assert.equal(a.store.attachments.busy, true, 'A does not');

      const form = new FormData();
      form.append('file', new File([PNG], 'late.png'));
      assert.deepEqual(await answer(await a.app.request('/api/attachments', { method: 'POST', body: form })), [503, 'ATTACHMENTS_FOLDER_BUSY'], 'an upload');
      const json = (url: string, body: unknown) =>
        a.app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.deepEqual(await answer(await json('/api/attachments', { kind: 'pasted-text', text: 'x' })), [503, 'ATTACHMENTS_FOLDER_BUSY'], 'a pasted text');
      assert.deepEqual(await answer(await json('/api/attachments/keep', { ids: [id] })), [503, 'ATTACHMENTS_FOLDER_BUSY'], 'a keep');
      assert.deepEqual(await answer(await a.app.request(`/api/attachments/${id}`, { method: 'DELETE' })), [503, 'ATTACHMENTS_FOLDER_BUSY'], 'a removal');
      const [initiative] = a.store.listProjects().flatMap((p) => a.store.listInitiatives(p.id));
      const claim = await json(`/api/initiatives/${initiative!.id}/messages`, { text: 'see this', targets: ['pm'], attachments: [id] });
      assert.deepEqual(await answer(claim), [503, 'ATTACHMENTS_FOLDER_BUSY'], 'a claim');
      assert.throws(
        () => a.store.attachments.create({ kind: 'file', name: 'x.txt', mimeType: 'text/plain', bytes: utf8('x') }),
        (err: Error & { code?: string }) => err.code === 'ATTACHMENTS_FOLDER_BUSY',
        'a write through the store itself',
      );
      assert.deepEqual(a.store.attachments.sweep(Date.now() + ATTACHMENT_LIMITS.unclaimedTtlMs * 2), { rows: 0, files: 0 }, 'a sweep');
      assert.ok(b.store.attachments.get(id), 'the row is still there');
      assert.equal(b.store.attachments.get(id)!.messageId, null, 'and not claimed');
      assert.equal((await a.app.request(`/api/attachments/${id}`)).status, 200, 'A still reads');

      await uploadTo(b, 'b.png');
    } finally {
      await b.dispose();
    }
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S12 handover: an upload under way when dispose() starts finishes before the lock is given up; new ones are refused', async () => {
  const data = tempDir('al-att-drain-');
  const consoleError = console.error;
  console.error = () => {};
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const a = createApp({ dbPath });
    const boundary = 'al-test-boundary';
    const head = utf8(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.txt"\r\nContent-Type: text/plain\r\n\r\n`);
    const tail = utf8(`hello\r\n--${boundary}--\r\n`);
    let reading!: () => void;
    const started = new Promise<void>((resolve) => (reading = resolve));
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    let step = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (step++ === 0) {
            controller.enqueue(head);
            reading();
            return;
          }
          await finished;
          controller.enqueue(tail);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const slow = a.app.request('/api/attachments', {
      method: 'POST',
      body,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      duplex: 'half',
    } as RequestInit);
    await started; // its body is being read: it was admitted

    let disposed = false;
    const disposing = a.dispose().then(() => void (disposed = true));
    const form = new FormData();
    form.append('file', new File([PNG], 'new.png'));
    assert.deepEqual(await answer(await a.app.request('/api/attachments', { method: 'POST', body: form })), [503, 'ATTACHMENTS_FOLDER_BUSY'], 'a new upload is refused');
    await sleep(100);
    assert.equal(disposed, false, 'dispose waits for the upload under way');
    assert.equal(a.store.attachments.busy, false, 'and still holds the lock');
    const other = createApp({ dbPath });
    assert.equal(other.store.attachments.busy, true, 'which no other server can take meanwhile');
    await other.dispose();

    finish();
    const res = await slow;
    assert.equal(res.status, 201, await res.clone().text());
    const { id } = (await res.json()) as MessageAttachment;
    await disposing;
    assert.equal(a.store.attachments.busy, true, 'given up once the upload finished');

    const b = createApp({ dbPath });
    assert.equal(b.store.attachments.busy, false);
    assert.equal(b.store.attachments.get(id)?.sizeBytes, 5, 'the upload is stored whole');
    assert.equal((await b.app.request(`/api/attachments/${id}`)).status, 200);
    await b.dispose();
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S12 handover: stopping waits for an operation only so long; after the lock is given up it cannot write', async () => {
  const dir = tempDir('al-att-bound-');
  try {
    const store = new Store(openDatabase(':memory:'), { attachmentsDir: path.join(dir, 'files') });
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    const late = store.attachments.admit(async () => {
      await gate;
      return store.attachments.create({ kind: 'file', name: 'x.txt', mimeType: 'text/plain', bytes: utf8('x') });
    });
    store.attachments.stopAccepting();
    await assert.rejects(store.attachments.admit(async () => 1), (err: Error & { code?: string }) => err.code === 'ATTACHMENTS_FOLDER_BUSY');
    const t0 = Date.now();
    await store.attachments.drained(150);
    assert.ok(Date.now() - t0 >= 140, 'waited up to the bound');
    store.attachments.release();
    go();
    await assert.rejects(late, (err: Error & { code?: string }) => err.code === 'ATTACHMENTS_FOLDER_BUSY', 'refused once the lock is given up');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'files')).filter((f) => !f.startsWith(FOLDER_LOCK) && f !== FOLDER_MARKER), [], 'nothing written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S12 start: a start that fails gives the lock back, so the next one takes it', () => {
  const data = tempDir('al-att-failstart-');
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const folder = path.join(data, 'files');
    fs.mkdirSync(path.join(folder, FOLDER_MARKER), { recursive: true }); // a directory where the marker goes
    assert.throws(
      () => createApp({ dbPath, attachmentsDir: folder }),
      (err: Error & { code?: string; cause?: NodeJS.ErrnoException }) => err.code === 'ATTACHMENTS_FOLDER_MARKER' && err.cause?.code === 'EISDIR',
    );
    fs.rmdirSync(path.join(folder, FOLDER_MARKER));
    const retry = createApp({ dbPath, attachmentsDir: folder });
    assert.equal(retry.store.attachments.busy, false, 'the retry gets the lock');
    assert.equal(retry.store.attachments.folder, 'owned');
    void retry.dispose();
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S12 start: a blank marker left by a first start that ended is replaced in a folder without attachments, only there', async () => {
  const data = tempDir('al-att-blank-');
  const consoleError = console.error;
  console.error = () => {};
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const folder = path.join(data, 'files');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, FOLDER_MARKER), '');
    const cutShort = path.join(folder, `${crypto.randomUUID()}.part`);
    fs.writeFileSync(cutShort, 'x'); // an upload cut short: not an attachment
    const first = createApp({ dbPath, attachmentsDir: folder });
    assert.equal(first.store.attachments.folder, 'owned');
    const id = first.store.getSetting<string | null>(FOLDER_ID_SETTING, null);
    assert.equal(fs.readFileSync(path.join(folder, FOLDER_MARKER), 'utf8'), `${id}\n`, 'replaced by the whole id');
    assert.deepEqual(
      fs.readdirSync(folder).filter((f) => !f.startsWith(FOLDER_LOCK)).sort(),
      [FOLDER_MARKER, path.basename(cutShort)].sort(),
      'no temporary file is left',
    );
    await first.dispose();

    // A folder with an attachment in it: the blank marker is a mismatch, and is left as it is.
    const other = path.join(data, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, FOLDER_MARKER), '');
    fs.writeFileSync(path.join(other, crypto.randomUUID()), 'someone’s file');
    const second = createApp({ dbPath: path.join(data, 'other.sqlite'), attachmentsDir: other });
    assert.equal(second.store.attachments.folder, 'foreign');
    assert.equal(fs.statSync(path.join(other, FOLDER_MARKER)).size, 0, 'not replaced');
    await second.dispose();
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S12 retry: a reader holding the lock file for a second at the start does not leave the folder without an owner', async () => {
  const data = tempDir('al-att-reader-');
  const consoleError = console.error;
  const consoleLog = console.log;
  const logged: string[] = [];
  console.error = () => {};
  console.log = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  let reader: DatabaseSync | null = null;
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const first = createApp({ dbPath });
    const folder = first.store.attachments.dir!;
    await first.dispose();

    reader = new DatabaseSync(path.join(folder, FOLDER_LOCK));
    reader.exec('BEGIN');
    reader.prepare('SELECT * FROM holder').all(); // a read lock, held until the transaction ends
    const t0 = Date.now();
    const server = createApp({ dbPath });
    try {
      assert.equal(server.store.attachments.busy, true, 'read-only at first');
      setTimeout(() => reader!.exec('COMMIT'), Math.max(0, 1000 - (Date.now() - t0)));
      await until(() => !server.store.attachments.busy, 5000, 'the server holds the lock');
      assert.ok(Date.now() - t0 >= 1000, 'once the reader ended');
      assert.equal(server.store.attachments.folder, 'owned');
      assert.equal(logged.filter((l) => l.includes(OWNER_LOG)).length, 1, 'logged once');
      await uploadTo(server);
    } finally {
      await server.dispose();
    }
  } finally {
    reader?.close();
    console.error = consoleError;
    console.log = consoleLog;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S12 retry: a read-only server takes the folder once its owner is killed, and uploads', async () => {
  const data = tempDir('al-att-takeover-');
  const dbPath = path.join(data, 'state.sqlite');
  const children: Array<ReturnType<typeof fixtureProcess>> = [];
  try {
    const owner = appProcess(dbPath);
    children.push(owner);
    await owner.ready;
    assert.deepEqual(await owner.open(), { busy: false, folder: 'owned' });
    const waiting = appProcess(dbPath, 300);
    children.push(waiting);
    await waiting.ready;
    assert.deepEqual(await waiting.open(), { busy: true, folder: 'owned' }, 'read-only while the owner runs');
    await sleep(5_300); // past its first five seconds: it now tries every 300 ms (30 s outside tests)

    const promoted = waiting.next();
    await owner.kill(); // SIGKILL: nothing of it runs; the read-only server keeps running
    assert.equal(await promoted, 'owner');
    waiting.send('upload');
    assert.equal(await waiting.next(), 'upload 201');
    assert.equal(waiting.logs.filter((l) => l.includes(OWNER_LOG)).length, 1, 'logged once');
    await waiting.stop();
    assert.equal(waiting.exitCode(), 0);
  } finally {
    await Promise.all(children.map((c) => c.kill()));
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S12 bootstrap: three servers that start together on a database file that does not exist yet all start; one owns the folder', async () => {
  const data = tempDir('al-att-boot-');
  const children: Array<ReturnType<typeof fixtureProcess>> = [];
  try {
    for (let round = 0; round < 10; round += 1) {
      const dbPath = path.join(data, `round-${round}`, 'state.sqlite');
      const racers = [appProcess(dbPath), appProcess(dbPath), appProcess(dbPath)];
      children.push(...racers);
      await Promise.all(racers.map((r) => r.ready));
      assert.ok(!fs.existsSync(dbPath), 'no database yet');
      const found = await Promise.all(racers.map((r) => r.open()));
      const owners = found.filter((f) => !f.busy);
      assert.equal(owners.length, 1, `round ${round}: exactly one holds the lock: ${JSON.stringify(found)}`);
      assert.equal(owners[0]!.folder, 'owned');
      await Promise.all(racers.map((r) => r.stop()));
      for (const r of racers) {
        assert.equal(r.exitCode(), 0, r.stderr());
        const errors = r.stderr().split('\n').filter((line) => line.trim() !== '' && !line.includes(BUSY_LOG));
        assert.deepEqual(errors, [], `round ${round}: no errors`);
      }
    }
  } finally {
    await Promise.all(children.map((c) => c.kill()));
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S11: the model a message was checked against is the one that answers it
// ---------------------------------------------------------------------------

/** The real registry's model knowledge; each turn waits until it is let go, and records what it was asked. */
function gatedRegistry() {
  const inner = new DefaultRuntimeRegistry();
  const turns: RuntimeTurnRequest[] = [];
  const waiting: Array<() => void> = [];
  let started: () => void = () => {};
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: (p) => inner.tierOf(p),
    contextWindowOf: (p, m) => inner.contextWindowOf(p, m),
    modelInputOf: (p, m) => inner.modelInputOf(p, m),
    runTurn: async (req) => {
      turns.push(req);
      started();
      await new Promise<void>((resolve) => waiting.push(resolve));
      return { text: 'ok', provider: req.provider, model: req.model, tier: 'owned', family: 'openai', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }, toolCalls: [], durationMs: 0 };
    },
  };
  /** Resolves once `n` turns have started. */
  const startedCount = (n: number) =>
    new Promise<void>((resolve) => {
      const check = () => (turns.length >= n ? resolve() : (started = check));
      check();
    });
  const letGo = () => waiting.splice(0).forEach((go) => go());
  return { runtime, turns, startedCount, letGo };
}

const BIG = { provider: 'pi-openai', model: 'gpt-5' } as const;
const SMALL = { provider: 'pi-openai', model: 'gpt-4' } as const;

test('S11 studio: a recipient whose model changes while an earlier one answers still answers with the model checked', async () => {
  const gate = gatedRegistry();
  const s = setup({ runtime: gate.runtime }, { roles: { pm: BIG, architect: BIG } });
  try {
    // ~6,600 tokens: fits gpt-5, not gpt-4 (8,192).
    const long = await s.pasted('x'.repeat(25_000));
    const sending = s.studio.sendMessage({ initiativeId: s.initiative.id, text: 'read', targets: ['pm', 'architect'], attachments: [long.id] });
    await gate.startedCount(1);
    s.store.updateProject(s.project.id, { settings: { roles: { pm: BIG, architect: SMALL } } });
    gate.letGo();
    // Before the fix, the second reply failed without a model call.
    await Promise.race([gate.startedCount(2), sending]);
    gate.letGo();
    const result = await sending;
    assert.equal(result.failed, null, JSON.stringify(result.failed));
    assert.equal(result.replies.length, 2);
    assert.deepEqual(gate.turns.map((t) => t.model), ['gpt-5', 'gpt-5'], 'the second reply uses the model it was checked against');
    const session = s.store.findSession(s.project.id, 'initiative', s.initiative.id, 'studio:architect')!;
    assert.equal(session.model, 'gpt-5');
    assert.equal(session.modelWindow, s.instance.runtime.contextWindowOf!('pi-openai', 'gpt-5'));

    // The next message is checked against the model set now.
    const next = await s.pasted('y'.repeat(25_000));
    await assert.rejects(
      s.studio.sendMessage({ initiativeId: s.initiative.id, text: 'again', targets: ['architect'], attachments: [next.id] }),
      { code: 'MESSAGE_TOO_LONG' },
    );
  } finally {
    gate.letGo();
    await s.cleanup();
  }
});

test('S11 busy: a competing request refused as busy has changed no session', async () => {
  const gate = gatedRegistry();
  const s = setup({ runtime: gate.runtime }, { roles: { pm: BIG, architect: BIG } });
  try {
    const sending = s.studio.sendMessage({ initiativeId: s.initiative.id, text: 'first', targets: ['pm'] });
    await gate.startedCount(1);
    const session = s.store.findSession(s.project.id, 'initiative', s.initiative.id, 'studio:pm')!;
    // A settings change the competing request would apply to the session, were it to get that far.
    s.store.updateProject(s.project.id, { settings: { roles: { pm: SMALL, architect: BIG } } });
    await assert.rejects(s.studio.sendMessage({ initiativeId: s.initiative.id, text: 'second', targets: ['pm'] }), { code: 'AUTHOR_BUSY' });
    assert.deepEqual(s.store.getSession(session.id), session, 'the session is as it was');

    const chat = s.studio.createSideChat(s.initiative.id, 'architect');
    const asking = s.studio.sendSideMessage({ sideChatId: chat.id, text: 'side question' });
    await gate.startedCount(2);
    const side = s.store.findSession(s.project.id, 'side_chat', chat.id, 'side:architect')!;
    s.store.updateProject(s.project.id, { settings: { roles: { pm: SMALL, architect: SMALL } } });
    await assert.rejects(s.studio.sendSideMessage({ sideChatId: chat.id, text: 'another' }), { code: 'AUTHOR_BUSY' });
    assert.deepEqual(s.store.getSession(side.id), side, 'nor the side chat’s');
    gate.letGo();
    assert.equal((await sending).failed, null);
    assert.equal((await asking).failed, null);
  } finally {
    gate.letGo();
    await s.cleanup();
  }
});

// ---------------------------------------------------------------------------
// S13: a foreign database never keeps the folder's lock
// ---------------------------------------------------------------------------

const MISMATCH_LOG = 'The attachments folder belongs to another database';

test('S13 mismatch: a foreign server waiting on the owner’s folder never takes its lock; the owner restarts and owns it', async () => {
  const data = tempDir('al-att-foreign-wait-');
  const children: Array<ReturnType<typeof fixtureProcess>> = [];
  try {
    const dbA = path.join(data, 'a.sqlite');
    const folder = path.join(data, 'a.sqlite.attachments');
    const owner = appProcess(dbA);
    children.push(owner);
    await owner.ready;
    assert.deepEqual(await owner.open(), { busy: false, folder: 'owned' });

    const foreign = appProcess(path.join(data, 'b.sqlite'), 100, folder);
    children.push(foreign);
    await foreign.ready;
    assert.deepEqual(await foreign.open(), { busy: true, folder: 'foreign' });

    await owner.stop(); // disposes: the lock is free
    assert.equal(owner.exitCode(), 0, owner.stderr());
    await sleep(1_000); // the foreign server would have tried the lock several times by now

    const restarted = appProcess(dbA);
    children.push(restarted);
    await restarted.ready;
    assert.deepEqual(await restarted.open(), { busy: false, folder: 'owned' }, 'the owner holds the lock again');
    restarted.send('upload');
    assert.equal(await restarted.next(), 'upload 201');

    assert.equal(foreign.logs.filter((l) => l.includes(OWNER_LOG)).length, 0, 'the foreign server never took the folder');
    assert.equal(foreign.stderr().split(MISMATCH_LOG).length - 1, 1, 'it logged the mismatch once');
    await Promise.all([foreign.stop(), restarted.stop()]);
    assert.equal(foreign.exitCode(), 0, foreign.stderr());
    assert.equal(restarted.exitCode(), 0, restarted.stderr());
  } finally {
    await Promise.all(children.map((c) => c.kill()));
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S13 mismatch: a foreign server that takes the free lock at its start gives it back at once', async () => {
  const data = tempDir('al-att-foreign-start-');
  const children: Array<ReturnType<typeof fixtureProcess>> = [];
  try {
    const dbA = path.join(data, 'a.sqlite');
    const folder = path.join(data, 'files');
    openDatabase(dbA).close();
    const first = lockProcess(dbA, folder);
    children.push(first);
    await first.ready;
    assert.deepEqual(await first.open(), { busy: false, folder: 'owned' });
    await first.stop();

    const dbB = path.join(data, 'b.sqlite');
    openDatabase(dbB).close();
    const foreign = lockProcess(dbB, folder, 100);
    children.push(foreign);
    await foreign.ready;
    assert.deepEqual(await foreign.open(), { busy: true, folder: 'foreign' }, 'it gave the lock back');

    const owner = lockProcess(dbA, folder);
    children.push(owner);
    await owner.ready;
    assert.deepEqual(await owner.open(), { busy: false, folder: 'owned' }, 'the owner takes it while the foreign server runs');
    assert.equal(foreign.stderr().split(MISMATCH_LOG).length - 1, 1, 'logged once');
    await Promise.all([foreign.stop(), owner.stop()]);
  } finally {
    await Promise.all(children.map((c) => c.kill()));
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S13 mismatch: a foreign server that takes the lock on a retry gives it back at once and stops trying', async () => {
  const data = tempDir('al-att-foreign-retry-');
  const children: Array<ReturnType<typeof fixtureProcess>> = [];
  let holder: DatabaseSync | null = null;
  try {
    const dbA = path.join(data, 'a.sqlite');
    const folder = path.join(data, 'files');
    openDatabase(dbA).close();
    const first = lockProcess(dbA, folder);
    children.push(first);
    await first.ready;
    assert.deepEqual(await first.open(), { busy: false, folder: 'owned' });
    await first.stop();
    const marker = path.join(folder, FOLDER_MARKER);
    const markerText = fs.readFileSync(marker, 'utf8');
    fs.rmSync(marker); // put back below: the foreign server starts before the owner's marker is there

    holder = new DatabaseSync(path.join(folder, FOLDER_LOCK));
    holder.exec('BEGIN EXCLUSIVE');
    const dbB = path.join(data, 'b.sqlite');
    openDatabase(dbB).close();
    const foreign = lockProcess(dbB, folder, 100);
    children.push(foreign);
    await foreign.ready;
    assert.deepEqual(await foreign.open(), { busy: true, folder: 'foreign' }, 'without the lock it cannot tell yet, and keeps trying');
    assert.equal(foreign.stderr().split(MISMATCH_LOG).length - 1, 0);

    fs.writeFileSync(marker, markerText);
    holder.exec('COMMIT');
    holder.close();
    holder = null;
    await until(() => foreign.stderr().includes(MISMATCH_LOG), 5_000, 'the foreign server took the lock and found the mismatch');

    const owner = lockProcess(dbA, folder);
    children.push(owner);
    await owner.ready;
    assert.deepEqual(await owner.open(), { busy: false, folder: 'owned' }, 'the lock was given back');
    await sleep(500);
    assert.equal(foreign.stderr().split(MISMATCH_LOG).length - 1, 1, 'logged once');
    assert.equal(foreign.logs.filter((l) => l.includes(OWNER_LOG)).length, 0, 'never the folder’s user');
    await owner.stop();
    await sleep(500); // the foreign server tries no more: the lock stays free
    const again = lockProcess(dbA, folder);
    children.push(again);
    await again.ready;
    assert.deepEqual(await again.open(), { busy: false, folder: 'owned' });
    await Promise.all([foreign.stop(), again.stop()]);
  } finally {
    holder?.close();
    await Promise.all(children.map((c) => c.kill()));
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S14: a start that fails holds nothing, and a marker that cannot be read is never replaced
// ---------------------------------------------------------------------------

test('S14 start: a start that fails after the store is built gives the lock back, so a retry in this process takes it', async () => {
  const data = tempDir('al-att-latefail-');
  try {
    const dbPath = path.join(data, 'state.sqlite');
    assert.throws(() => createApp({ dbPath, allowedOrigins: ['not an origin'] }), /Allowed origin "not an origin"/);
    const retry = createApp({ dbPath });
    try {
      assert.equal(retry.store.attachments.busy, false, 'the retry gets the lock');
      assert.equal(retry.store.attachments.folder, 'owned');
      await uploadTo(retry);
    } finally {
      await retry.dispose();
    }
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('S14 start: a marker that cannot be read stops the start and is left as it is', { skip: process.getuid?.() === 0 ? 'root reads any file' : false }, async () => {
  const data = tempDir('al-att-unreadable-');
  const consoleError = console.error;
  console.error = () => {};
  const marker = () => path.join(data, 'state.sqlite.attachments', FOLDER_MARKER);
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const first = createApp({ dbPath });
    const id = first.store.getSetting<string | null>(FOLDER_ID_SETTING, null);
    await first.dispose();
    fs.chmodSync(marker(), 0o000);
    assert.throws(
      () => createApp({ dbPath }),
      (err: Error & { code?: string }) => err.code === 'ATTACHMENTS_FOLDER_MARKER' && err.message.includes('(EACCES)'),
    );
    fs.chmodSync(marker(), 0o600);
    assert.equal(fs.readFileSync(marker(), 'utf8'), `${id}\n`, 'the marker is not replaced');
    const retry = createApp({ dbPath });
    assert.equal(retry.store.attachments.busy, false, 'the failed start gave the lock back');
    assert.equal(retry.store.attachments.folder, 'owned');
    await retry.dispose();
  } finally {
    if (fs.existsSync(marker())) fs.chmodSync(marker(), 0o600);
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S15: stopping waits for a message that began claiming before it
// ---------------------------------------------------------------------------

/** A request body sent in two parts: `head` at once, `tail` once `finish()` is called. */
function heldBody(head: string, tail: string) {
  let reading!: () => void;
  const started = new Promise<void>((resolve) => (reading = resolve));
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  let step = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (step++ === 0) {
          controller.enqueue(utf8(head));
          reading();
          return;
        }
        await finished;
        controller.enqueue(utf8(tail));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, started, finish };
}

test('S15 drain: a message with attachments whose body is still arriving when dispose() starts claims them; then the lock is given up', async () => {
  const data = tempDir('al-att-msgdrain-');
  const consoleError = console.error;
  console.error = () => {};
  try {
    const dbPath = path.join(data, 'state.sqlite');
    const a = createApp({ dbPath });
    addInitiative(a, data);
    const [initiative] = a.store.listProjects().flatMap((p) => a.store.listInitiatives(p.id));
    const chat = a.studio.createSideChat(initiative!.id, 'architect');
    const held = await uploadTo(a, 'held.png');
    const late = await uploadTo(a, 'late.png');
    const url = `/api/initiatives/${initiative!.id}/messages`;
    const post = (to: string, body: unknown) => a.app.request(to, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    const { body, started, finish } = heldBody('{"text":"see this","targets":["pm"],"attachments":["', `${held}"]}`);
    const slow = a.app.request(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, duplex: 'half' } as RequestInit);
    await started; // it arrived, and its body is being read

    let disposed = false;
    const disposing = a.dispose().then(() => void (disposed = true));
    assert.deepEqual(await answer(await post(url, { text: 'late', targets: ['pm'], attachments: [late] })), [503, 'ATTACHMENTS_FOLDER_BUSY'], 'a message with attachments that arrives now is refused');
    assert.deepEqual(
      await answer(await post(`/api/side-chats/${chat.id}/messages`, { text: 'late', attachments: [late] })),
      [503, 'ATTACHMENTS_FOLDER_BUSY'],
      'so is a side chat’s',
    );
    const plain = await post(url, { text: 'no files', targets: ['pm'] });
    assert.equal(plain.status, 200, 'a message without attachments is not refused');
    const plainSide = await post(`/api/side-chats/${chat.id}/messages`, { text: 'no files' });
    assert.equal(plainSide.status, 200, 'nor a side chat’s');
    await sleep(100);
    assert.equal(disposed, false, 'dispose waits for the message under way');
    assert.equal(a.store.attachments.busy, false, 'and still holds the lock');

    finish();
    const res = await slow;
    assert.equal(res.status, 200, await res.clone().text());
    const { userMessage } = (await res.json()) as StudioMessageResult;
    assert.deepEqual(userMessage.attachments?.map((x) => x.id), [held], 'it claimed its attachment');
    await disposing;
    assert.equal(a.store.attachments.busy, true, 'the lock is given up once the claim is done');
    assert.equal(a.store.attachments.get(late)!.messageId, null, 'the refused ones claimed nothing');

    const b = createApp({ dbPath });
    try {
      assert.equal(b.store.attachments.busy, false, 'the next server takes the lock');
      assert.equal(b.store.attachments.get(held)!.messageId, userMessage.id);
    } finally {
      await b.dispose();
    }
  } finally {
    console.error = consoleError;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S16: a refused send names the attachments that caused it
// ---------------------------------------------------------------------------

test('S16 refusal: ATTACHMENT_IN_USE and ATTACHMENT_GONE carry the ids that caused them', async () => {
  const s = setup();
  try {
    const url = `/api/initiatives/${s.initiative.id}/messages`;
    const taken = await s.uploaded('taken.png', PNG);
    const taken2 = await s.uploaded('taken2.png', PNG);
    const free = await s.uploaded('free.png', PNG);
    const missing = await s.uploaded('missing.png', PNG);
    fs.rmSync(s.store.attachments.pathOf(missing.id));
    const unknown = crypto.randomUUID();
    const sent = await s.json('POST', url, { text: 'first', targets: ['pm'], attachments: [taken.id, taken2.id] });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));

    type Refusal = { attachmentIds: string[] };
    const inUse = await s.json<Refusal>('POST', url, { text: 'again', targets: ['pm'], attachments: [free.id, taken.id, unknown, taken2.id] });
    assert.deepEqual([inUse.status, inUse.json.code], [409, 'ATTACHMENT_IN_USE']);
    assert.deepEqual(inUse.json.attachmentIds, [taken.id, taken2.id], 'every id taken by another message');
    assert.ok(inUse.json.error.length > 0);

    const gone = await s.json<Refusal>('POST', url, { text: 'gone', targets: ['pm'], attachments: [unknown, free.id, missing.id, taken.id] });
    assert.deepEqual([gone.status, gone.json.code], [409, 'ATTACHMENT_GONE']);
    assert.deepEqual(gone.json.attachmentIds, [unknown, missing.id], 'every id the server no longer has');

    const chat = (await s.json<{ sideChat: SideChat }>('POST', `/api/initiatives/${s.initiative.id}/side-chats`, { role: 'architect' })).json.sideChat;
    const side = await s.json<Refusal>('POST', `/api/side-chats/${chat.id}/messages`, { text: 'side', attachments: [taken.id] });
    assert.deepEqual([side.status, side.json.code, side.json.attachmentIds], [409, 'ATTACHMENT_IN_USE', [taken.id]], 'a side chat’s too');
    assert.equal(s.store.attachments.get(free.id)!.messageId, null, 'nothing was claimed by a refused send');
  } finally {
    await s.cleanup();
  }
});
