// Attachments (docs/DESIGN.md → Message box → Attachments): files the owner attaches in the message box are uploaded as
// sources of the chat's group, and the message records them (message_sources, migration 31). The agents receiving the
// message are told about them by an app-written line naming each source's title and id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, lastUserText } from './helpers.ts';
import { tmpDir } from './fixtures/docs.ts';
import { buildApi } from '../server/http/api.ts';
import { startServer } from '../server/http/server.ts';
import { registerSourceRoutes, discussionRepoHooks } from '../server/http/api-sources.ts';
import { Sources, MAX_SOURCE_BYTES } from '../server/sources/sources.ts';
import { SUPPORTED_EXTENSIONS } from '../server/sources/extract.ts';
import { Repos } from '../server/repos/repos.ts';
import { MIGRATIONS } from '../server/db/migrations.ts';
import { attachmentsLine } from '../server/core/context.ts';
import { MAX_ATTACHMENTS } from '../server/core/store.ts';
import { MAX_UPLOAD_BYTES, UPLOAD_EXTENSIONS, uploadProblem } from '../web/src/uploads.ts';

const TOKEN = 'test-token-att';

async function boot() {
  const t = setup();
  const sources = new Sources(t.db, tmpDir('al-att-'));
  const repos = new Repos(t.db, tmpDir('al-att-repos-'));
  const router = buildApi({ store: t.store, engine: t.engine, providers: [t.gptP, t.claudeP],
    discussionExtras: discussionRepoHooks(repos), extend: r => registerSourceRoutes(r, { store: t.store, sources, repos }) });
  const srv = await startServer({ port: 0, bus: t.bus, router, token: TOKEN });
  const base = `http://127.0.0.1:${srv.port}/api`;
  const api = (p: string, init: RequestInit = {}) => fetch(base + p, {
    ...init, headers: { 'content-type': 'application/json', 'x-al-token': TOKEN, ...(init.headers ?? {}) } });
  const upload = async (text: string, filename: string, groupId: string | null = t.group.id) => {
    const res = await fetch(`${base}/projects/${t.project.id}/sources`, {
      method: 'POST', body: new TextEncoder().encode(text),
      headers: { 'content-type': 'application/octet-stream', 'x-al-token': TOKEN, 'x-filename': encodeURIComponent(filename), ...(groupId ? { 'x-group-id': groupId } : {}) } });
    return { status: res.status, body: await res.json() as any };
  };
  const send = (body: Record<string, unknown>) => api(`/discussions/${t.discussion.id}/messages`, { method: 'POST', body: JSON.stringify(body) });
  return { t, srv, api, upload, send, sources };
}

test('migration 31 adds message_sources (the explicit message ↔ source link); existing messages keep working', () => {
  const t = setup();
  const cols = (t.db.prepare('PRAGMA table_info(message_sources)').all() as { name: string }[]).map(c => c.name);
  assert.deepEqual(cols, ['message_id', 'source_id', 'ord', 'title', 'filename', 'mime', 'size']);
  assert.match(MIGRATIONS[30], /CREATE TABLE message_sources/, 'migration 31 (position 31 in the append-only list)');
  // A message without attachments has no attachments field (existing data reads as before).
  const { message } = t.engine.postOwnerMessage({ discussionId: t.discussion.id, text: '@GPT hello' });
  assert.equal(t.store.message(message.id)!.attachments, undefined);
  assert.equal(t.store.messages(t.discussion.id)[0].attachments, undefined);
});

test('POST /discussions/:id/messages with sourceIds records the attachments in order and returns them on the message', async () => {
  const { t, srv, api, upload, send } = await boot();
  const a = (await upload('# Interviews\n\nTeachers want partial credit.', 'teacher interviews.md')).body.source;
  const b = (await upload('Quizlet 7.99', 'pricing.txt')).body.source;
  const res = await send({ text: '@GPT Here are the notes.', sourceIds: [b.id, a.id] });
  assert.equal(res.status, 200);
  const { message } = await res.json() as any;
  assert.deepEqual(message.attachments.map((x: any) => x.sourceId), [b.id, a.id]);
  assert.deepEqual(message.attachments[1], { sourceId: a.id, title: 'teacher interviews', filename: 'teacher interviews.md', mime: 'text/markdown', size: a.size, deleted: false });
  const rows = t.db.prepare('SELECT source_id, ord FROM message_sources WHERE message_id=? ORDER BY ord').all(message.id) as any[];
  assert.deepEqual(rows.map(r => [r.source_id, r.ord]), [[b.id, 0], [a.id, 1]]);
  // The discussion view carries them too (what the UI renders as chips).
  const view = await (await api(`/discussions/${t.discussion.id}`)).json() as any;
  assert.deepEqual(view.messages.find((m: any) => m.id === message.id).attachments.map((x: any) => x.title), ['pricing', 'teacher interviews']);
  // A renamed source shows its current title; a deleted one keeps its snapshot, marked deleted.
  await api(`/sources/${a.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Teacher interviews (Oct)' }) });
  await api(`/sources/${b.id}`, { method: 'DELETE' });
  const after = t.store.message(message.id)!.attachments!;
  assert.deepEqual(after.map(x => [x.title, x.deleted]), [['pricing', true], ['Teacher interviews (Oct)', false]]);
  await t.engine.waitIdle(t.discussion.id);
  await srv.close();
});

test('a message may be attachments only; a command may not carry them', async () => {
  const { t, srv, upload, send } = await boot();
  const a = (await upload('notes', 'notes.txt')).body.source;
  const res = await send({ text: '', sourceIds: [a.id] });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as any).message.attachments.length, 1);
  const empty = await send({ text: '  ' });
  assert.equal(empty.status, 400);
  assert.match(((await empty.json()) as any).error, /Write a message/);
  const cmd = await send({ text: '/stop', sourceIds: [a.id] });
  assert.equal(cmd.status, 400);
  assert.match(((await cmd.json()) as any).error, /without attachments/);
  await t.engine.waitIdle(t.discussion.id);
  await srv.close();
});

test('attachments are checked: the source must exist in this project, be readable by this chat, and appear once', async () => {
  const { t, srv, upload, send } = await boot();
  const mine = (await upload('mine', 'mine.txt')).body.source;
  const wide = (await upload('project-wide', 'wide.txt', null)).body.source;
  const other = t.store.createGroup({ projectId: t.project.id, name: 'Other' });
  const theirs = (await upload('theirs', 'theirs.txt', other.id)).body.source;
  const elsewhere = t.store.createProject({ name: 'Elsewhere' });
  const foreign = (await new Sources(t.db, tmpDir('al-att-x-')).ingest({ data: new TextEncoder().encode('x'), filename: 'x.txt', projectId: elsewhere.id })).source;
  const err = async (body: Record<string, unknown>) => { const r = await send(body); return [r.status, ((await r.json()) as any).error as string] as const; };
  assert.deepEqual((await err({ text: 'hi', sourceIds: ['src_nope'] }))[0], 400);
  assert.match((await err({ text: 'hi', sourceIds: [foreign.id] }))[1], /not in this project/);
  assert.match((await err({ text: 'hi', sourceIds: [theirs.id] }))[1], /another chat's sources/);
  assert.match((await err({ text: 'hi', sourceIds: [mine.id, mine.id] }))[1], /attached twice/);
  assert.match((await err({ text: 'hi', sourceIds: 'src_x' }))[1], /array of source ids/);
  assert.match((await err({ text: 'hi', sourceIds: Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => `src_${i}`) }))[1], /at most 10 files/);
  // Nothing refused was stored.
  assert.equal(t.store.messages(t.discussion.id).length, 0);
  assert.equal((await send({ text: '@GPT both', sourceIds: [mine.id, wide.id] })).status, 200);
  await t.engine.waitIdle(t.discussion.id);
  await srv.close();
});

test('uploads outside what sources support are refused with a clear error, on the server and before upload in the UI', async () => {
  const { srv, upload } = await boot();
  // CSV is not a source type (owner, Nov 2026: images yes, CSV no); a .png without PNG bytes is mislabelled.
  const csv = await upload('a,b\n1,2', 'data.csv');
  assert.equal(csv.status, 415);
  assert.match(csv.body.error, /Unsupported or mislabelled file\. Supported: \.pdf, \.docx, \.md, \.markdown, \.txt, \.text, \.png, \.jpg, \.jpeg, \.gif, \.webp/);
  const png = await upload('\x89PNG\r\n', 'screenshot.png');
  assert.equal(png.status, 415, 'text bytes named .png are refused (the PNG signature is checked)');
  const fakePdf = await upload('not a pdf', 'mockup.pdf');
  assert.equal(fakePdf.status, 415, 'a .pdf without PDF bytes is refused');
  // The UI's early check matches the server's list and limit, and names the file.
  assert.deepEqual(UPLOAD_EXTENSIONS, SUPPORTED_EXTENSIONS);
  assert.equal(MAX_UPLOAD_BYTES, MAX_SOURCE_BYTES);
  assert.match(uploadProblem({ name: 'screen.bmp', size: 10 })!, /^screen\.bmp: unsupported file type\. Use PDF, Word \(\.docx\), Markdown, plain text, or a PNG, JPEG, GIF or WebP image\.$/);
  assert.equal(uploadProblem({ name: 'screen.png', size: 10, type: 'image/png' }), null, 'images are accepted (test/images.test.ts)');
  assert.match(uploadProblem({ name: 'data.csv', size: 10 })!, /unsupported file type/);
  assert.match(uploadProblem({ name: 'big.pdf', size: MAX_SOURCE_BYTES + 1 })!, /^big\.pdf is larger than 50 MB\.$/);
  assert.match(uploadProblem({ name: 'empty.md', size: 0 })!, /is empty/);
  assert.equal(uploadProblem({ name: 'Notes.MD', size: 10 }), null);
  assert.equal(uploadProblem({ name: 'spec.docx', size: MAX_SOURCE_BYTES }), null);
  await srv.close();
});

test('the agents receiving the message are told about its attachments: titles and source ids, from the recorded link', async () => {
  const { t, srv, upload, send } = await boot();
  const a = (await upload('# Interviews\n\nTeachers want partial credit.', 'interviews.md')).body.source;
  const b = (await upload('Quizlet 7.99', 'pricing.txt')).body.source;
  const res = await send({ text: '@GPT What should the first release include?', sourceIds: [a.id, b.id] });
  assert.equal(res.status, 200);
  await t.engine.waitIdle(t.discussion.id);
  const told = lastUserText(t.calls(t.gpt).at(-1)!);
  assert.match(told, new RegExp(`\\[Attached sources — read them with read_source \\{source_id\\} or search_sources: "interviews" \\[${a.id}\\] \\(interviews\\.md\\); "pricing" \\[${b.id}\\] \\(pricing\\.txt\\)\\]`));
  // The line sits inside the owner's message frame, after its text.
  assert.match(told, /What should the first release include\?\n\[Attached sources/);
  // A message without attachments gets no such line; text that merely mentions a source id does not attach it.
  await send({ text: `@GPT see ${a.id}` });
  await t.engine.waitIdle(t.discussion.id);
  const last = t.store.messages(t.discussion.id).filter(m => m.authorKind === 'owner').at(-1)!;
  assert.equal(last.attachments, undefined);
  assert.equal(attachmentsLine(last), '');
  await srv.close();
});

test('editing a message keeps its attachments; the agents see them on the new message', async () => {
  const { t, srv, api, upload, send } = await boot();
  const a = (await upload('notes', 'notes.md')).body.source;
  const { message } = await (await send({ text: '@GPT first', sourceIds: [a.id] })).json() as any;
  await t.engine.waitIdle(t.discussion.id);
  const edited = await (await api(`/messages/${message.id}/edit`, { method: 'POST', body: JSON.stringify({ text: '@GPT second' }) })).json() as any;
  assert.deepEqual(edited.message.attachments.map((x: any) => x.sourceId), [a.id]);
  await t.engine.waitIdle(t.discussion.id);
  assert.match(lastUserText(t.calls(t.gpt).at(-1)!), new RegExp(`second\\n\\[Attached sources[^\\]]*\\[${a.id}\\]`));
  await srv.close();
});
