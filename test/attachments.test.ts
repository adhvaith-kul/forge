import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { agent, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { estimateTokens } from '#context';
import {
  FakeRuntime,
  attachmentNotes,
  promptBlocks,
  runAcpClientTurn,
  toPiMessages,
  type RuntimeAttachment,
  type RuntimeMessage,
  type RuntimeTurnRequest,
} from '#runtime';
import {
  ATTACHMENT_LIMITS,
  type MessageAttachment,
  type SideChat,
  type SideChatMessage,
  type SideMessageResult,
  type StudioMessage,
  type StudioMessageResult,
} from '#shared';
import { FOLDER_LOCK, FOLDER_MARKER, STRAY_FILE_AGE_MS, Store, openDatabase, sanitizeAttachmentName } from '#store';
import { createApp, defaultAttachmentsDir } from '../apps/server/src/app.ts';
import { contentDisposition } from '../apps/server/src/attachment-routes.ts';
import type { StoredAttachment } from '../packages/studio/src/attachments.ts';
import { assemblePrompt, assertQuestionFits } from '../packages/studio/src/prompt-budget.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const GIF = new TextEncoder().encode('GIF89a....');
const WEBP = new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ');
const PDF = new TextEncoder().encode('%PDF-1.7\n...');
const utf8 = (s: string) => new TextEncoder().encode(s);

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function storeSetup() {
  const dir = tempDir('al-att-store-');
  const store = new Store(openDatabase(':memory:'), { attachmentsDir: path.join(dir, 'files') });
  const project = store.createProject({ name: 'P', repoPath: dir, settings: {} });
  const initiative = store.createInitiative({ projectId: project.id, title: 'I', intent: 'x' });
  const post = (attachmentIds: string[], text = '') =>
    store.appendStudioMessage({ projectId: project.id, initiativeId: initiative.id, authorId: 'human:local', authorKind: 'human', authorName: 'Founder', text, attachmentIds });
  return { dir, store, project, initiative, post, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('store: an upload is written as a private file, read back, and claimed by a message in the order given', () => {
  const { store, post, initiative, cleanup } = storeSetup();
  try {
    const files = store.attachments.dir!;
    assert.equal(fs.statSync(files).mode & 0o777, 0o700);
    const a = store.attachments.create({ kind: 'image', name: 'a.png', mimeType: 'image/png', bytes: PNG });
    const b = store.attachments.create({ kind: 'file', name: 'b.md', mimeType: 'text/markdown', bytes: utf8('# b\n') });
    const c = store.attachments.create({ kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', bytes: utf8('one\ntwo\n'), lineCount: 2 });
    assert.deepEqual(a, { id: a.id, kind: 'image', name: 'a.png', mimeType: 'image/png', sizeBytes: PNG.length, url: `/api/attachments/${a.id}` });
    assert.deepEqual({ text: c.text, lineCount: c.lineCount }, { text: 'one\ntwo\n', lineCount: 2 });
    assert.equal(fs.statSync(path.join(files, a.id)).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(files).filter((f) => !f.startsWith(FOLDER_LOCK)).sort(), [FOLDER_MARKER, a.id, b.id, c.id].sort(), 'no .part file is left');
    const record = store.attachments.get(a.id)!;
    assert.equal(record.messageId, null);
    assert.match(record.sha256, /^[0-9a-f]{64}$/);

    const message = post([c.id, a.id, b.id], 'see these');
    assert.deepEqual(message.attachments?.map((x) => x.id), [c.id, a.id, b.id], 'the message as stored carries them');
    assert.equal(message.attachments![0]!.text, 'one\ntwo\n');
    assert.equal(store.attachments.get(a.id)!.messageId, message.id);
    assert.equal(store.attachments.get(a.id)!.position, 1);
    const plain = post([], 'nothing attached');
    const listed = store.listStudioMessages(initiative.id);
    assert.deepEqual(listed.find((m) => m.id === message.id)!.attachments, message.attachments);
    assert.equal('attachments' in listed.find((m) => m.id === plain.id)!, false, 'absent when there are none');
    assert.equal('attachments' in plain, false);

    assert.throws(() => post([a.id]), { code: 'ATTACHMENT_IN_USE' });
    assert.throws(() => post([crypto.randomUUID()]), { code: 'ATTACHMENT_GONE' });
    assert.equal(store.listStudioMessages(initiative.id).length, 2, 'a refused claim stores no message');
  } finally {
    cleanup();
  }
});

test('store: the sweep keeps young uploads and attachments of existing messages, and nothing else', () => {
  const { store, post, project, cleanup } = storeSetup();
  try {
    const files = store.attachments.dir!;
    const now = Date.now();
    const young = store.attachments.create({ kind: 'file', name: 'y.txt', mimeType: 'text/plain', bytes: utf8('y') });
    const kept = store.attachments.create({ kind: 'file', name: 'k.txt', mimeType: 'text/plain', bytes: utf8('k') });
    post([kept.id]);
    // A side chat whose message goes with it.
    const initiative = store.createInitiative({ projectId: project.id, title: 'J', intent: 'x' });
    const chat = store.sideChats.create({ projectId: project.id, initiativeId: initiative.id, role: 'pm' });
    const gone = store.attachments.create({ kind: 'file', name: 'g.txt', mimeType: 'text/plain', bytes: utf8('g') });
    const side = store.sideChats.append(chat.id, { authorId: 'human:local', authorKind: 'human', authorName: 'Founder', text: '', attachmentIds: [gone.id] });
    assert.deepEqual(side.attachments?.map((a) => a.id), [gone.id]);
    assert.deepEqual(store.sideChats.messages(chat.id)[0]!.attachments?.map((a) => a.id), [gone.id]);

    const stray = path.join(files, 'stray');
    const oldPart = path.join(files, `${crypto.randomUUID()}.part`);
    const youngPart = path.join(files, `${crypto.randomUUID()}.part`);
    for (const f of [stray, oldPart, youngPart]) fs.writeFileSync(f, 'x');
    const old = new Date(now - STRAY_FILE_AGE_MS - 60_000);
    fs.utimesSync(stray, old, old);
    fs.utimesSync(oldPart, old, old);

    assert.deepEqual(store.attachments.sweep(now), { rows: 0, files: 1 }, 'only the .part file over an hour old');
    assert.ok(!fs.existsSync(oldPart));
    assert.ok(fs.existsSync(youngPart), 'an upload still being written is kept');
    assert.ok(fs.existsSync(stray), 'a complete file without a row is never removed: another database may name it');

    store.sideChats.delete(chat.id);
    assert.deepEqual(store.attachments.sweep(now), { rows: 1, files: 1 }, 'the deleted message’s attachment');
    assert.equal(store.attachments.get(gone.id), undefined);
    assert.ok(!fs.existsSync(path.join(files, gone.id)));

    const later = now + ATTACHMENT_LIMITS.unclaimedTtlMs + 60_000;
    assert.equal(store.attachments.sweep(now + ATTACHMENT_LIMITS.unclaimedTtlMs - 60_000).rows, 0, 'unclaimed but young enough');
    assert.equal(store.attachments.sweep(later).rows, 1, 'unclaimed and too old');
    assert.equal(store.attachments.get(young.id), undefined);
    assert.ok(store.attachments.get(kept.id), 'a sent message keeps its attachments however old');

    store.deleteProject(project.id);
    store.attachments.sweep(now);
    assert.equal(store.attachments.get(kept.id), undefined, 'with the project its messages went');
  } finally {
    cleanup();
  }
});

test('store: names keep what follows the last slash, without control characters, cut with the extension kept', () => {
  assert.equal(sanitizeAttachmentName('C:\\Users\\me\\shot.png'), 'shot.png');
  assert.equal(sanitizeAttachmentName('a/b/c.md'), 'c.md');
  assert.equal(sanitizeAttachmentName('  re\u0000po\u001frt\u007f.txt  '), 'report.txt');
  assert.equal(sanitizeAttachmentName('dir/'), null);
  assert.equal(sanitizeAttachmentName(' \u0001 '), null);
  const long = `${'é'.repeat(300)}.json`;
  const cut = sanitizeAttachmentName(long)!;
  assert.equal(Array.from(cut).length, ATTACHMENT_LIMITS.maxNameChars);
  assert.ok(cut.endsWith('é.json'));
  assert.equal(sanitizeAttachmentName('x'.repeat(250)), 'x'.repeat(200));
});

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function httpSetup(opts: Parameters<typeof createApp>[0] = {}) {
  const repo = tempDir('al-att-http-');
  const instance = createApp({ dbPath: ':memory:', ...opts });
  const { app, store, studio } = instance;
  const project = store.createProject({ name: 'A', repoPath: repo, settings: {} });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'A', intent: 'attachments' });
  const upload = (name: string, bytes: Uint8Array, headers: Record<string, string> = {}) => {
    const form = new FormData();
    form.append('file', new File([bytes as Uint8Array<ArrayBuffer>], name));
    return app.request('/api/attachments', { method: 'POST', body: form, headers });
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
  const cleanup = async () => {
    await instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  };
  return { instance, app, store, studio, project, initiative, upload, uploaded, json, cleanup };
}

test('HTTP: uploads are refused by name, type, emptiness, size and content, with a code each', async () => {
  const { upload, uploaded, app, cleanup } = httpSetup({ attachmentLimits: { maxFileBytes: 1024 } });
  try {
    const png = await uploaded('shot.png', PNG);
    assert.deepEqual(Object.keys(png).sort(), ['id', 'kind', 'mimeType', 'name', 'sizeBytes', 'url']);
    assert.equal(png.kind, 'image');
    assert.equal((await uploaded('a.JPG', JPEG)).mimeType, 'image/jpeg');
    assert.equal((await uploaded('a.gif', GIF)).mimeType, 'image/gif');
    assert.equal((await uploaded('a.webp', WEBP)).mimeType, 'image/webp');
    const pdf = await uploaded('spec.pdf', PDF);
    assert.deepEqual([pdf.kind, pdf.mimeType], ['file', 'application/pdf']);
    assert.deepEqual([(await uploaded('n.ts', utf8('const a = 1;\n'))).mimeType], ['text/typescript']);

    const refused = async (res: Response, status: number, code: string, error?: string) => {
      const body = (await res.json()) as { code: string; error: string };
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal(body.code, code);
      if (error) assert.ok(body.error.endsWith(error), body.error);
    };
    await refused(await upload('fake.png', JPEG), 415, 'ATTACHMENT_CONTENT', 'fake.png is not a valid PNG file.');
    await refused(await upload('fake.webp', utf8('RIFF....WEBX')), 415, 'ATTACHMENT_CONTENT', 'fake.webp is not a valid WebP file.');
    await refused(await upload('fake.pdf', PNG), 415, 'ATTACHMENT_CONTENT', 'fake.pdf is not a valid PDF file.');
    await refused(await upload('bin.txt', new Uint8Array([0xc3, 0x28])), 415, 'ATTACHMENT_CONTENT', 'bin.txt is not a valid text file.');
    await refused(await upload('nul.txt', utf8('a\u0000b')), 415, 'ATTACHMENT_CONTENT');
    await refused(
      await upload('setup.exe', utf8('MZ')),
      415,
      'ATTACHMENT_TYPE',
      "setup.exe can't be attached. Attach images (PNG, JPEG, GIF, WebP), PDFs, or text and code files.",
    );
    await refused(await upload('Makefile', utf8('all:')), 415, 'ATTACHMENT_TYPE');
    await refused(await upload('empty.txt', new Uint8Array()), 400, 'ATTACHMENT_EMPTY');
    await refused(await upload('a/\u0001', utf8('x')), 400, 'ATTACHMENT_NAME');
    await refused(await upload('big.txt', utf8('x'.repeat(1025))), 413, 'ATTACHMENT_TOO_LARGE', 'big.txt is larger than 1 KB. Attach a smaller file.');
    await refused(await upload('huge.txt', utf8('x'.repeat(2 * 1024 * 1024))), 413, 'ATTACHMENT_TOO_LARGE', 'The file is larger than 1 KB. Attach a smaller file.');
    await refused(
      await app.request('/api/attachments', { method: 'POST', body: 'x', headers: { 'Content-Type': 'text/plain' } }),
      415,
      'ATTACHMENT_UPLOAD',
    );
    const two = new FormData();
    two.append('file', new File([PNG], 'a.png'));
    two.append('file', new File([PNG], 'b.png'));
    await refused(await app.request('/api/attachments', { method: 'POST', body: two }), 400, 'ATTACHMENT_FORM');
  } finally {
    await cleanup();
  }
});

test('HTTP: a body over the limit is refused while it is read, before it is all there', async () => {
  const { app, cleanup } = httpSetup({ attachmentLimits: { maxFileBytes: 1024 } });
  try {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.length;
        if (pulled > 64 * 1024 * 1024) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const res = await app.request('/api/attachments', {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'multipart/form-data; boundary=x' },
      duplex: 'half',
    } as RequestInit);
    assert.equal(res.status, 413);
    assert.equal(((await res.json()) as { code: string }).code, 'ATTACHMENT_TOO_LARGE');
    assert.ok(pulled < 4 * 1024 * 1024, `stopped after ${pulled} bytes`);
  } finally {
    await cleanup();
  }
});

test('HTTP: pasted text is stored as UTF-8 with its line count', async () => {
  const { json, cleanup } = httpSetup();
  try {
    const pasted = await json<MessageAttachment>('POST', '/api/attachments', { kind: 'pasted-text', text: 'a\r\nb\rc\n' });
    assert.equal(pasted.status, 201);
    const { id, ...rest } = pasted.json;
    assert.deepEqual(rest, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', sizeBytes: 7, url: `/api/attachments/${id}`, text: 'a\r\nb\rc\n', lineCount: 3 });
    assert.equal((await json<MessageAttachment>('POST', '/api/attachments', { kind: 'pasted-text', text: 'é' })).json.sizeBytes, 2);
    assert.equal((await json<MessageAttachment>('POST', '/api/attachments', { kind: 'pasted-text', text: '\n\n' })).json.lineCount, 2);
    assert.equal((await json('POST', '/api/attachments', { kind: 'pasted-text', text: '' })).status, 400);
    assert.equal((await json('POST', '/api/attachments', { kind: 'pasted-text', text: 'x', name: 'a' })).status, 400);
  } finally {
    await cleanup();
  }
});

test('HTTP: GET serves the bytes with headers that never let a file run as a page', async () => {
  const { app, uploaded, json, cleanup } = httpSetup();
  try {
    const png = await uploaded('Ünïcode "shot".png', PNG);
    const res = await app.request(png.url);
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
    const h = Object.fromEntries(res.headers);
    assert.equal(h['content-type'], 'image/png');
    assert.equal(h['content-disposition'], `inline; filename="_n_code _shot_.png"; filename*=UTF-8''%C3%9Cn%C3%AFcode%20%22shot%22.png`);
    assert.equal(h['x-content-type-options'], 'nosniff');
    assert.equal(h['content-security-policy'], "default-src 'none'; sandbox");
    assert.equal(h['cross-origin-resource-policy'], 'same-origin');
    assert.equal(h['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(h['content-length'], String(PNG.length));

    const html = await uploaded('page.html', utf8('<script>alert(1)</script>'));
    assert.equal(html.mimeType, 'text/html', 'recorded as what it is');
    const served = await app.request(html.url);
    assert.equal(served.headers.get('content-type'), 'text/plain; charset=utf-8', 'served as text');
    assert.ok(served.headers.get('content-disposition')!.startsWith('attachment; filename="page.html"'));
    const pdf = await uploaded('it\'s (1).pdf', PDF);
    const pdfRes = await app.request(pdf.url);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfRes.headers.get('content-disposition'), `attachment; filename="it's (1).pdf"; filename*=UTF-8''it%27s%20%281%29.pdf`);
    const pasted = (await json<MessageAttachment>('POST', '/api/attachments', { kind: 'pasted-text', text: 'hi' })).json;
    const pastedRes = await app.request(pasted.url);
    assert.equal(pastedRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(await pastedRes.text(), 'hi');

    const missing = await app.request(`/api/attachments/${crypto.randomUUID()}`);
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: string }).code, 'ATTACHMENT_NOT_FOUND');
    assert.equal((await app.request('/api/attachments/..%2F..%2Fetc%2Fpasswd')).status, 404);
    assert.equal(contentDisposition('attachment', 'a\\b'), `attachment; filename="a_b"; filename*=UTF-8''a%5Cb`);
  } finally {
    await cleanup();
  }
});

test('HTTP: DELETE removes an unsent upload, keeps a sent one, and knows neither of an unknown one', async () => {
  const { app, uploaded, json, initiative, store, cleanup } = httpSetup();
  try {
    const free = await uploaded('a.txt', utf8('a'));
    const sent = await uploaded('b.txt', utf8('b'));
    const send = await json<StudioMessageResult>('POST', `/api/initiatives/${initiative.id}/messages`, { text: '', attachments: [sent.id] });
    assert.equal(send.status, 200);
    const del = (id: string) => app.request(`/api/attachments/${id}`, { method: 'DELETE' });

    const ok = await del(free.id);
    assert.deepEqual([ok.status, await ok.json()], [200, { ok: true }]);
    assert.equal(fs.readdirSync(store.attachments.dir!).includes(free.id), false, 'its file is gone');
    const inUse = await del(sent.id);
    assert.deepEqual([inUse.status, ((await inUse.json()) as { code: string }).code], [409, 'ATTACHMENT_IN_USE']);
    const unknown = await del(free.id);
    assert.deepEqual([unknown.status, ((await unknown.json()) as { code: string }).code], [404, 'ATTACHMENT_NOT_FOUND']);
  } finally {
    await cleanup();
  }
});

test('HTTP: an upload from another origin is refused like every other API call', async () => {
  const { upload, app, store, cleanup } = httpSetup();
  try {
    const res = await upload('a.png', PNG, { Origin: 'http://evil.example' });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');
    const pasted = await app.request('/api/attachments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:9999', Host: '127.0.0.1:4317' },
      body: JSON.stringify({ kind: 'pasted-text', text: 'x' }),
    });
    assert.equal(pasted.status, 403);
    assert.deepEqual(fs.readdirSync(store.attachments.dir!).filter((f) => !f.startsWith(FOLDER_LOCK)), [FOLDER_MARKER], 'nothing was stored');
    const own = await upload('a.png', PNG, { Origin: 'http://localhost' });
    assert.equal(own.status, 201);
  } finally {
    await cleanup();
  }
});

test('HTTP: the attachments directory sits beside the database, or is temporary for an in-memory one', async () => {
  assert.equal(defaultAttachmentsDir('/data/demo.sqlite'), '/data/demo.sqlite.attachments');
  assert.equal(defaultAttachmentsDir('/data/assembly-line.sqlite'), '/data/assembly-line.sqlite.attachments');
  assert.equal(defaultAttachmentsDir('/data/state.db'), '/data/state.db.attachments', 'state.sqlite and state.db never share one');
  assert.equal(defaultAttachmentsDir(':memory:'), null);
  assert.equal(defaultAttachmentsDir(undefined), null);
  const instance = createApp({ dbPath: ':memory:' });
  const dir = instance.store.attachments.dir!;
  assert.ok(fs.existsSync(dir) && path.basename(dir).startsWith('al-attachments-'));
  await instance.dispose();
  assert.ok(!fs.existsSync(dir), 'removed by dispose');

  const data = tempDir('al-att-db-');
  try {
    const onDisk = createApp({ dbPath: path.join(data, 'demo.sqlite') });
    assert.equal(onDisk.store.attachments.dir, path.join(data, 'demo.sqlite.attachments'));
    await onDisk.dispose();
    assert.ok(fs.existsSync(path.join(data, 'demo.sqlite.attachments')), 'kept');
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

test('studio send: an attachment-only message, retried, mismatched, reused, unknown, and too big to fit', async () => {
  const { uploaded, json, initiative, store, app, cleanup } = httpSetup();
  try {
    const png = await uploaded('diagram.png', PNG);
    const notes = await uploaded('notes.md', utf8(Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n')));
    const url = `/api/initiatives/${initiative.id}/messages`;
    const first = await json<StudioMessageResult>('POST', url, { text: '  ', attachments: [png.id, notes.id], clientId: 'client-0001' });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const { userMessage, replies } = first.json;
    assert.equal(userMessage.text, '', 'stored trimmed');
    assert.deepEqual(userMessage.attachments?.map((a) => a.id), [png.id, notes.id]);
    assert.ok(replies[0]!.text.startsWith('I can see 2 attachments: diagram.png (image), notes.md (text, 12 lines).'), replies[0]!.text);
    assert.equal('attachments' in replies[0]!, false);
    const listed = (await json<{ messages: StudioMessage[] }>('GET', `/api/initiatives/${initiative.id}`)).json.messages;
    assert.deepEqual(listed.find((m) => m.id === userMessage.id)!.attachments, userMessage.attachments);

    const again = await json<StudioMessageResult>('POST', url, { text: '', attachments: [png.id, notes.id], clientId: 'client-0001' });
    assert.equal(again.json.userMessage.id, userMessage.id, 'the same message');
    assert.equal(again.json.replies[0]!.id, replies[0]!.id, 'not answered twice');
    for (const attachments of [[notes.id, png.id], [png.id]]) {
      const other = await json('POST', url, { text: '', attachments, clientId: 'client-0001' });
      assert.deepEqual([other.status, other.json.code], [409, 'MESSAGE_MISMATCH'], JSON.stringify(attachments));
    }
    const textOnly = await json('POST', url, { text: 'x', clientId: 'client-0001' });
    assert.deepEqual([textOnly.status, textOnly.json.code], [409, 'MESSAGE_MISMATCH']);

    const reused = await json('POST', url, { text: 'again', attachments: [png.id] });
    assert.deepEqual([reused.status, reused.json.code], [409, 'ATTACHMENT_IN_USE']);
    assert.ok(reused.json.error.endsWith('An attachment already belongs to another message. Attach the file again.'));
    const unknown = await json('POST', url, { text: 'x', attachments: [crypto.randomUUID()] });
    assert.deepEqual([unknown.status, unknown.json.code], [409, 'ATTACHMENT_GONE']);
    assert.ok(unknown.json.error.endsWith('An attachment is no longer on the server. Remove it and attach it again.'));

    // Over the fake model's window (200k tokens, 0.7 of it for the prompt).
    const huge = await uploaded('huge.txt', utf8('word '.repeat(120_000)));
    const before = store.listStudioMessages(initiative.id).length;
    const tooBig = await json('POST', url, { text: 'read this', attachments: [huge.id] });
    assert.deepEqual([tooBig.status, tooBig.json.code], [400, 'MESSAGE_TOO_LONG']);
    assert.ok(
      tooBig.json.error.endsWith('This message and its attachments do not fit into the model’s context window. Remove an attachment or shorten the message.'),
      tooBig.json.error,
    );
    assert.equal(store.listStudioMessages(initiative.id).length, before, 'nothing stored');
    assert.equal(store.attachments.get(huge.id)!.messageId, null, 'left unclaimed');
    assert.equal((await app.request(`/api/attachments/${huge.id}`, { method: 'DELETE' })).status, 200, 'so it can be removed');
    assert.equal((await json('POST', url, { text: '' })).status, 400, 'neither text nor attachments');
  } finally {
    await cleanup();
  }
});

test('side chat send: the same rules, and deleting the chat removes its attachments', async () => {
  const { uploaded, json, initiative, store, app, cleanup } = httpSetup();
  try {
    const chat = (await json<{ sideChat: SideChat }>('POST', `/api/initiatives/${initiative.id}/side-chats`, { role: 'architect' })).json.sideChat;
    const url = `/api/side-chats/${chat.id}/messages`;
    const pdf = await uploaded('spec.pdf', PDF);
    const sent = await json<SideMessageResult>('POST', url, { text: '', attachments: [pdf.id], clientId: 'side-0001' });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.deepEqual(sent.json.userMessage.attachments?.map((a) => a.id), [pdf.id]);
    assert.ok(sent.json.reply!.text.startsWith('I can see 1 attachment: spec.pdf (PDF).'), sent.json.reply!.text);
    const listed = (await json<{ messages: SideChatMessage[] }>('GET', url)).json.messages;
    assert.deepEqual(listed[0]!.attachments, sent.json.userMessage.attachments);

    const again = await json<SideMessageResult>('POST', url, { text: '', attachments: [pdf.id], clientId: 'side-0001' });
    assert.equal(again.json.userMessage.id, sent.json.userMessage.id);
    const mismatch = await json('POST', url, { text: '', attachments: [], clientId: 'side-0001' });
    assert.equal(mismatch.status, 400, 'no text and no attachments is not a message');
    const other = await uploaded('other.txt', utf8('x'));
    const different = await json('POST', url, { text: '', attachments: [other.id], clientId: 'side-0001' });
    assert.deepEqual([different.status, different.json.code], [409, 'MESSAGE_MISMATCH']);
    const reused = await json('POST', url, { text: 'x', attachments: [pdf.id] });
    assert.deepEqual([reused.status, reused.json.code], [409, 'ATTACHMENT_IN_USE']);
    const unknown = await json('POST', url, { text: 'x', attachments: [crypto.randomUUID()] });
    assert.deepEqual([unknown.status, unknown.json.code], [409, 'ATTACHMENT_GONE']);
    const huge = await uploaded('huge.txt', utf8('word '.repeat(120_000)));
    const tooBig = await json('POST', url, { text: '', attachments: [huge.id] });
    assert.deepEqual([tooBig.status, tooBig.json.code], [400, 'MESSAGE_TOO_LONG']);
    assert.equal((await app.request(`/api/attachments/${huge.id}`, { method: 'DELETE' })).status, 200);

    assert.equal((await json('DELETE', `/api/side-chats/${chat.id}`)).status, 200);
    assert.equal(store.attachments.get(pdf.id), undefined, 'swept with its message');
    assert.equal((await app.request(pdf.url)).status, 404);
    assert.ok(store.attachments.get(other.id), 'an unsent upload stays');
  } finally {
    await cleanup();
  }
});

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

const image: RuntimeAttachment = { kind: 'image', name: 'diagram.png', mimeType: 'image/png', path: '/data/att/1', sizeBytes: 3, data: () => 'iVBO' };
const text: RuntimeAttachment = { kind: 'text', name: 'say "hi".md', mimeType: 'text/markdown', path: '/data/att/2', text: '# Notes' };
const file: RuntimeAttachment = { kind: 'file', name: 'spec.pdf', mimeType: 'application/pdf', path: '/data/att/3', sizeBytes: 1536 };
const withAll: RuntimeMessage[] = [
  { role: 'user', content: 'before' },
  { role: 'assistant', content: 'ok' },
  { role: 'user', content: 'look', attachments: [image, text, file] },
];

test('pi: a user message is its text and a block per attachment, by what the model reads', () => {
  const vision = toPiMessages(withAll, { id: 'vision-1', input: ['text', 'image'], api: 'anthropic-messages', provider: 'anthropic' });
  assert.equal(vision.length, 3);
  assert.equal(vision[1]!.role, 'assistant');
  assert.deepEqual(vision[2]!.role === 'user' && vision[2]!.content, [
    { type: 'text', text: 'look' },
    { type: 'image', data: 'iVBO', mimeType: 'image/png' },
    { type: 'text', text: '<attachment name="say &quot;hi&quot;.md" type="text/markdown">\n# Notes\n</attachment>' },
    { type: 'text', text: '[PDF "spec.pdf" (1.5 KB) was attached, but this model is given only text and images. Tell the user if it matters.]' },
  ]);
  const blind = toPiMessages(withAll, { id: 'text-only-1', input: ['text'], api: 'openai-completions', provider: 'openai' });
  const content = blind[2]!.role === 'user' ? blind[2]!.content : [];
  assert.deepEqual(content[1], { type: 'text', text: '[Image "diagram.png" was attached, but text-only-1 cannot read images. Tell the user if it matters.]' });
  assert.deepEqual(blind[0]!.role === 'user' && blind[0]!.content, [{ type: 'text', text: 'before' }]);
});

test('ACP: the prompt is the transcript, then a block per attachment by what the agent takes', () => {
  const req = { provider: 'claude-acp', model: 'agent-x', systemPrompt: 'SYS', messages: withAll } as RuntimeTurnRequest;
  const full = promptBlocks(req, false, { image: true, embeddedContext: true });
  assert.equal(full[0]!.type, 'text');
  assert.ok(full[0]!.type === 'text' && full[0]!.text.includes('[USER]:\nlook'));
  assert.deepEqual(full.slice(1), [
    { type: 'image', data: 'iVBO', mimeType: 'image/png' },
    { type: 'resource', resource: { uri: pathToFileURL('/data/att/2').href, mimeType: 'text/markdown', text: '# Notes' } },
    { type: 'resource_link', uri: pathToFileURL('/data/att/3').href, name: 'spec.pdf', mimeType: 'application/pdf', size: 1536 },
  ]);
  const baseline = promptBlocks(req, false, {});
  assert.deepEqual(baseline.slice(1), [
    { type: 'text', text: '[Image "diagram.png" was attached, but agent-x cannot read images. Tell the user if it matters.]' },
    { type: 'text', text: '<attachment name="say &quot;hi&quot;.md" type="text/markdown">\n# Notes\n</attachment>' },
    { type: 'resource_link', uri: pathToFileURL('/data/att/3').href, name: 'spec.pdf', mimeType: 'application/pdf', size: 1536 },
  ]);
  assert.deepEqual(promptBlocks(req, false, undefined).slice(1), baseline.slice(1));
  // A resumed session is sent only what it has not seen.
  const resumed = promptBlocks({ ...req, resumeMessages: [{ role: 'user', content: 'only' }] }, true, { image: true });
  assert.equal(resumed.length, 1);
});

test('ACP: the capabilities come from the agent’s initialize answer', async () => {
  const prompts: unknown[] = [];
  const app = agent({ name: 'vision-agent' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { promptCapabilities: { image: true } } }))
    .onRequest('session/new', () => ({ sessionId: 's' }))
    .onRequest('session/prompt', (ctx) => {
      prompts.push(ctx.params.prompt);
      return { stopReason: 'end_turn' };
    });
  const out = await runAcpClientTurn(app, { provider: 'claude-acp', model: 'm', systemPrompt: 'SYS', messages: withAll } as RuntimeTurnRequest, '/tmp');
  const sent = prompts[0] as Array<{ type: string }>;
  assert.deepEqual(sent.map((b) => b.type), ['text', 'image', 'text', 'resource_link']);
  assert.ok(out.prompt.includes('SYS'), 'the transcript is still what usage is counted from');
});

test('fake runtime: a chat reply lists what was attached to the last user message', async () => {
  const fake = new FakeRuntime(undefined, false);
  const lines = { ...text, name: 'notes.md', text: Array.from({ length: 12 }, (_, i) => `${i}`).join('\n') };
  const one = { ...text, name: 'one.txt', text: 'x' };
  const res = await fake.runTurn({ provider: 'fake', model: 'f', systemPrompt: '', messages: [{ role: 'user', content: 'hi', attachments: [image, lines, file, one] }] });
  assert.ok(res.text.startsWith('I can see 4 attachments: diagram.png (image), notes.md (text, 12 lines), spec.pdf (PDF), one.txt (text, 1 line).\n\n'), res.text);
  const none = await fake.runTurn({ provider: 'fake', model: 'f', systemPrompt: '', messages: [{ role: 'user', content: 'hi' }] });
  assert.ok(!none.text.includes('I can see'));
});

// ---------------------------------------------------------------------------
// Prompt budget
// ---------------------------------------------------------------------------

const attached = (id: string, over: Partial<MessageAttachment> = {}): MessageAttachment => ({
  id,
  kind: 'image',
  name: `${id}.png`,
  mimeType: 'image/png',
  sizeBytes: 2048,
  url: `/api/attachments/${id}`,
  ...over,
});
let seq = 0;
const message = (id: string, text: string, attachments?: MessageAttachment[]): StudioMessage =>
  ({ id, seq: ++seq, authorKind: 'human', authorName: 'Founder', role: null, text, meta: {}, ...(attachments ? { attachments } : {}) }) as StudioMessage;
const load = (a: StoredAttachment): RuntimeAttachment =>
  a.kind === 'image'
    ? { kind: 'image', name: a.name, mimeType: a.mimeType, path: `/x/${a.id}`, sizeBytes: a.sizeBytes, data: () => `DATA-${a.id}` }
    : { kind: 'text', name: a.name, mimeType: a.mimeType, path: `/x/${a.id}`, text: 'T'.repeat(380) };

test('prompt budget: earlier messages name their attachments; only the question carries their content', () => {
  const m1 = message('m1', 'here', [attached('a'), attached('b', { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', sizeBytes: 10 })]);
  const q = message('q', '', [attached('c'), attached('d', { kind: 'file', name: 'd.md', mimeType: 'text/markdown' })]);
  const messages = assemblePrompt({ threads: [[m1, q]], question: q }, 100_000, load);
  assert.deepEqual(messages[0], {
    role: 'user',
    content: '[Founder]: here\n[Attached: a.png (image/png, 2 KB)]\n[Attached: Pasted text (text/plain, 10 B)]',
  });
  assert.equal(messages[1]!.content, '[Founder]: ');
  assert.deepEqual(messages[1]!.attachments!.map((a) => a.kind === 'image' ? a.data() : a.kind), ['DATA-c', 'text']);

  // Asked again after later messages: the repeat carries the content, the earlier copy names it.
  const later = message('later', 'meanwhile');
  const repeated = assemblePrompt({ threads: [[q, later]], question: q }, 100_000, load);
  assert.equal(repeated[0]!.content, '[Founder]: \n[Attached: c.png (image/png, 2 KB)]\n[Attached: d.md (text/markdown, 2 KB)]');
  assert.equal(repeated[0]!.attachments, undefined);
  assert.equal(repeated.at(-1)!.content, 'Reply to this message:\n[Founder]: ');
  assert.equal(repeated.at(-1)!.attachments!.length, 2);

  assert.throws(() => assemblePrompt({ threads: [[q]], question: q }, 100_000), { code: 'ATTACHMENTS_UNREADABLE' });
});

test('prompt budget: the question costs its text and what is sent for each attachment', () => {
  const q = message('q', 'x', [attached('c'), attached('d', { kind: 'file', name: 'd.md', mimeType: 'text/markdown' })]);
  const asked = estimateTokens('[Founder]: x');
  const block = estimateTokens(attachmentNotes.textBlock({ kind: 'text', name: 'd.md', mimeType: 'text/markdown', path: '/x/d', text: 'T'.repeat(380) }));
  const needs = asked + ATTACHMENT_LIMITS.imageTokens + block;
  assert.equal(assemblePrompt({ threads: [[q]], question: q }, needs, load).length, 1);
  assert.throws(() => assemblePrompt({ threads: [[q]], question: q }, needs - 1, load), {
    code: 'MESSAGE_TOO_LONG',
    message: /This message no longer fits into the model's context window\. Send a shorter message\./,
  });

  const again = estimateTokens('Reply to this message:\n[Founder]: x');
  const pdf: RuntimeAttachment = { kind: 'file', name: 's.pdf', mimeType: 'application/pdf', path: '/x/s', sizeBytes: 1536 };
  const link = estimateTokens(`s.pdf ${pathToFileURL('/x/s').href}`);
  const textual: RuntimeAttachment = { kind: 'text', name: 't.md', mimeType: 'text/markdown', path: '/x/t', text: 'T'.repeat(380) };
  const all = [image, pdf, textual];
  const room = again + ATTACHMENT_LIMITS.imageTokens + link + estimateTokens(attachmentNotes.textBlock(textual));
  assertQuestionFits('x', room, all);
  assert.throws(() => assertQuestionFits('x', room - 1, all), {
    code: 'MESSAGE_TOO_LONG',
    message: /This message and its attachments do not fit into the model’s context window\. Remove an attachment or shorten the message\./,
  });
  assert.throws(() => assertQuestionFits('x'.repeat(400), 10), { message: /This message does not fit into the model’s context window\. Shorten it\./ });
});
