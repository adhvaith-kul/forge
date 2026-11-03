// Image attachments (docs/DESIGN.md → Message box → Attachments → Images): PNG, JPEG, GIF and WebP are accepted as
// sources (exact MIME list + extension, confirmed by the format's signature), stored and listed like any source, never
// chunked or searched, and shown to the agents whose provider and model take images: in the turn's input (the owner's
// attached images) and from read_source. Agents whose model can't are told so, explicitly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setup, lastUserText } from './helpers.ts';
import { tmpDir } from './fixtures/docs.ts';
import { buildApi } from '../server/http/api.ts';
import { startServer } from '../server/http/server.ts';
import { registerSourceRoutes, discussionRepoHooks } from '../server/http/api-sources.ts';
import { Sources } from '../server/sources/sources.ts';
import { sourceTools, IMAGE_UNSUPPORTED } from '../server/sources/tools.ts';
import { detectKind, IMAGE_MIMES, KIND_MIME, MAX_IMAGE_BYTES, SUPPORTED_EXTENSIONS } from '../server/sources/extract.ts';
import { Repos } from '../server/repos/repos.ts';
import { attachmentsLine, imageNote, MAX_TURN_IMAGE_BYTES } from '../server/core/context.ts';
import { outputText, toolProvider, type ToolCtx, type ToolOutput } from '../server/core/tools.ts';
import { createMcpRegistry, newMcpToken } from '../server/mcp/registry.ts';
import { ChatGptAdapter, imageInputOf } from '../server/providers/siwc/adapter.ts';
import { SiwcAuth } from '../server/providers/siwc/oauth.ts';
import { FakeOpenAI, MemoryStore } from './fixtures/fake-openai.ts';
import { FakeOpenRouter, DEFAULT_KEY_DATA } from './fixtures/fake-openrouter.ts';
import { OpenRouterAccount } from '../server/providers/openrouter/account.ts';
import { OpenRouterAdapter } from '../server/providers/openrouter/adapter.ts';
import { ClaudeCliAdapter } from '../server/providers/claude-cli/index.ts';
import { mapCliModels, staticModels } from '../server/providers/claude-cli/models.ts';
import type { ImageData, TurnEvent } from '../server/providers/types.ts';
import { IMAGE_TYPES, IMAGE_MIMES as WEB_IMAGE_MIMES, MAX_IMAGE_BYTES as WEB_MAX_IMAGE_BYTES, UPLOAD_EXTENSIONS, pastedName, uploadProblem } from '../web/src/uploads.ts';

// The smallest real files of each format (their signatures are what the server checks).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('JFIF fake jpeg body')]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x1a, 0, 0, 0]), Buffer.from('WEBPVP8 fake webp body')]);
const TOKEN = 'test-token-img';

async function boot(opts: { image?: boolean } = {}) {
  let sources!: Sources;
  const t = setup(opts.image === false ? {} : { engine: { image: id => { const im = sources.image(id); return im && { mime: im.mime, base64: im.data.toString('base64') }; } } });
  sources = new Sources(t.db, tmpDir('al-img-'));
  const repos = new Repos(t.db, tmpDir('al-img-repos-'));
  const router = buildApi({ store: t.store, engine: t.engine, providers: [t.gptP, t.claudeP],
    discussionExtras: discussionRepoHooks(repos), extend: r => registerSourceRoutes(r, { store: t.store, sources, repos }) });
  const srv = await startServer({ port: 0, bus: t.bus, router, token: TOKEN });
  const base = `http://127.0.0.1:${srv.port}/api`;
  const api = (p: string, init: RequestInit = {}) => fetch(base + p, { ...init, headers: { 'content-type': 'application/json', 'x-al-token': TOKEN, ...(init.headers ?? {}) } });
  const upload = async (data: Buffer, filename: string, groupId: string | null = t.group.id) => {
    const res = await fetch(`${base}/projects/${t.project.id}/sources`, { method: 'POST', body: new Uint8Array(data),
      headers: { 'content-type': 'application/octet-stream', 'x-al-token': TOKEN, 'x-filename': encodeURIComponent(filename), ...(groupId ? { 'x-group-id': groupId } : {}) } });
    return { status: res.status, body: await res.json() as any };
  };
  const send = (body: Record<string, unknown>) => api(`/discussions/${t.discussion.id}/messages`, { method: 'POST', body: JSON.stringify(body) });
  return { t, srv, api, upload, send, sources };
}

test('the browser accepts PNG, JPEG, GIF and WebP by extension and exact MIME type, at most 3.75 MB; the lists equal the server\'s', () => {
  for (const [name, type] of [['shot.png', 'image/png'], ['photo.JPG', 'image/jpeg'], ['photo.jpeg', 'image/jpeg'], ['anim.gif', 'image/gif'], ['pic.webp', 'image/webp']]) {
    assert.equal(uploadProblem({ name, size: 1000, type }), null, name);
  }
  // A mismatched or missing MIME type is refused (never re-typed from the name), and so is anything else (CSV).
  assert.match(uploadProblem({ name: 'shot.png', size: 1000, type: 'image/jpeg' })!, /^shot\.png: unsupported file type/);
  assert.match(uploadProblem({ name: 'shot.png', size: 1000, type: '' })!, /unsupported file type/);
  assert.match(uploadProblem({ name: 'anim.svg', size: 1000, type: 'image/svg+xml' })!, /unsupported file type/);
  assert.match(uploadProblem({ name: 'data.csv', size: 10, type: 'text/csv' })!, /unsupported file type\. Use PDF, Word \(\.docx\), Markdown, plain text, or a PNG, JPEG, GIF or WebP image\./);
  assert.match(uploadProblem({ name: 'big.png', size: WEB_MAX_IMAGE_BYTES + 1, type: 'image/png' })!, /^big\.png is larger than 3\.75 MB/);
  assert.equal(uploadProblem({ name: 'max.png', size: WEB_MAX_IMAGE_BYTES, type: 'image/png' }), null);
  // Documents keep their 50 MB limit.
  assert.equal(uploadProblem({ name: 'spec.pdf', size: 40 * 1024 * 1024, type: 'application/pdf' }), null);
  // Equal to the server's lists.
  assert.deepEqual(UPLOAD_EXTENSIONS, SUPPORTED_EXTENSIONS);
  assert.deepEqual(WEB_IMAGE_MIMES, [...IMAGE_MIMES]);
  assert.equal(WEB_MAX_IMAGE_BYTES, MAX_IMAGE_BYTES);
  assert.equal(MAX_IMAGE_BYTES, 3_932_160, "5 MB once base64-encoded (Claude's per-image limit)");
  for (const [ext, mime] of Object.entries(IMAGE_TYPES)) assert.equal(KIND_MIME[detectKind(`x${ext}`, { '.png': PNG, '.jpg': JPEG, '.jpeg': JPEG, '.gif': GIF, '.webp': WEBP }[ext]!)!], mime, ext);
  // A pasted image is named by its type.
  assert.equal(pastedName('image/png', 1), 'Pasted image 1.png');
  assert.equal(pastedName('image/jpeg', 2), 'Pasted image 2.jpg');
  assert.equal(pastedName('text/plain', 1), undefined);
});

test('the server accepts each image type by extension and signature; mislabelled, oversized and other types are refused', async () => {
  const { srv, upload, api } = await boot();
  for (const [data, name, mime] of [[PNG, 'Pasted image 1.png', 'image/png'], [JPEG, 'photo.jpg', 'image/jpeg'], [GIF, 'anim.gif', 'image/gif'], [WEBP, 'pic.webp', 'image/webp']] as const) {
    const r = await upload(data, name);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.source.mime, mime);
    assert.equal(r.body.source.status, 'ready');
    assert.equal(r.body.source.chunkCount, 0, 'an image has no chunks');
    assert.equal(r.body.source.note, null);
  }
  assert.equal((await upload(JPEG, 'lying.png')).status, 415, 'a .png without PNG bytes is refused');
  assert.equal((await upload(PNG, 'notes.csv')).status, 415, 'CSV is not accepted');
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
  const tooBig = await upload(big, 'huge.png');
  assert.equal(tooBig.status, 413);
  assert.match(tooBig.body.error, /Image is larger than 3\.75 MB/);
  await srv.close();
  void api;
});

test('an image is stored and listed in Sources, served inline as its type; a document has no image route', async () => {
  const { t, srv, upload, api } = await boot();
  const img = (await upload(PNG, 'Pasted image 1.png')).body.source;
  const doc = (await upload(Buffer.from('# Notes\n\nhello'), 'notes.md')).body.source;
  const list = (await (await api(`/projects/${t.project.id}/sources`)).json() as any).sources;
  const row = list.find((s: any) => s.id === img.id);
  assert.equal(row.title, 'Pasted image 1');
  assert.equal(row.mime, 'image/png');
  assert.equal(row.storedPath, undefined, 'the stored path never leaves the server');
  const res = await api(`/sources/${img.id}/image`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  assert.equal((await api(`/sources/${doc.id}/image`)).status, 404);
  const detail = await (await api(`/sources/${img.id}`)).json() as any;
  assert.deepEqual(detail.chunks, []);
  await srv.close();
});

test('search_sources skips images by MIME type; list_sources and read_source say what an image is, by what the model can take', async () => {
  const { t, srv, upload, sources } = await boot();
  const img = (await upload(PNG, 'zebra board.png')).body.source;
  await upload(Buffer.from('# Zebra\n\nThe zebra crossing design.'), 'zebra.md');
  // Even a chunk somehow stored for an image row is never a search result: the filter is by MIME type.
  t.db.prepare("INSERT INTO source_chunks (id, source_id, ord, locator, text) VALUES ('chk_img', ?, 0, 'x', 'zebra zebra zebra')").run(img.id);
  const hits = sources.search(t.project.id, 'zebra', { groupId: t.group.id });
  assert.ok(hits.length >= 1);
  assert.ok(hits.every(h => h.source.mime === 'text/markdown'), 'no image in the results');
  t.db.prepare("DELETE FROM source_chunks WHERE id='chk_img'").run();

  const tools = new Map(sourceTools(sources).map(x => [x.spec.name, x]));
  const ctx = (imageResults: boolean): ToolCtx => ({ projectId: t.project.id, groupId: t.group.id, discussionId: t.discussion.id,
    participantId: t.gpt.id, runId: 'run_x', runKind: 'reply', imageResults });
  const searched = outputText(await tools.get('search_sources')!.run({ query: 'zebra' }, ctx(true)));
  assert.doesNotMatch(searched, new RegExp(img.id));

  assert.match(outputText(await tools.get('list_sources')!.run({}, ctx(true))), /"zebra board" \[src_\w+\] PNG image, no text \(view it with read_source\)/);
  assert.match(outputText(await tools.get('list_sources')!.run({}, ctx(false))), /PNG image, no text \(this model can't view images\)/);

  const seen = await tools.get('read_source')!.run({ source_id: img.id }, ctx(true)) as ToolOutput;
  assert.equal(typeof seen, 'object');
  assert.match(seen.text, /the image is attached to this result/);
  assert.deepEqual(seen.images, [{ mime: 'image/png', base64: PNG.toString('base64') }]);
  const blind = await tools.get('read_source')!.run({ source_id: img.id }, ctx(false));
  assert.equal(blind, IMAGE_UNSUPPORTED(sources.get(img.id)!));
  assert.match(blind as string, /This model can't view images/);
  await srv.close();
});

test('an image attached to the owner\'s message goes into the turn of an agent whose model takes images (fake provider)', async () => {
  const { t, srv, upload, send } = await boot();
  const img = (await upload(PNG, 'Pasted image 1.png')).body.source;
  const doc = (await upload(Buffer.from('Quizlet 7.99'), 'pricing.txt')).body.source;
  const res = await send({ text: '@GPT What do you make of this screen?', sourceIds: [img.id, doc.id] });
  assert.equal(res.status, 200);
  await t.engine.waitIdle(t.discussion.id);
  const req = t.calls(t.gpt).at(-1)!;
  const images = req.input.flatMap(i => i.images ?? []);
  assert.deepEqual(images, [{ mime: 'image/png', base64: PNG.toString('base64') }]);
  assert.match(lastUserText(req), new RegExp(`"Pasted image 1" \\[${img.id}\\] \\(Pasted image 1\\.png\\) — image, attached to this message; "pricing" \\[${doc.id}\\] \\(pricing\\.txt\\)\\]`));
  await srv.close();
});

test('an agent whose model can\'t take images gets no image and is told so explicitly', async () => {
  const { t, srv, upload, send } = await boot();
  t.store.updateParticipant(t.gpt.id, { model: 'fake-small' });   // the fake catalog: fake-small has no image input
  const img = (await upload(PNG, 'Pasted image 1.png')).body.source;
  await send({ text: '@GPT Look at this', sourceIds: [img.id] });
  await t.engine.waitIdle(t.discussion.id);
  const req = t.calls(t.gpt).at(-1)!;
  assert.deepEqual(req.input.flatMap(i => i.images ?? []), []);
  assert.match(lastUserText(req), new RegExp(`"Pasted image 1" \\[${img.id}\\] \\(Pasted image 1\\.png\\) — image; this model can't view images\\]`));
  await srv.close();
});

test('images over the per-turn limit are named as not attached; a provider without imageSupport gets none', async () => {
  const msg = (n: number) => ({ attachments: Array.from({ length: n }, (_, i) => ({ sourceId: `src_${i}`, title: `Shot ${i}`, filename: `s${i}.png`, mime: 'image/png', size: 1, deleted: false })) });
  assert.equal(imageNote('over-limit'), ` — image, not attached to this turn (over ${MAX_TURN_IMAGE_BYTES / 1024 / 1024} MB of images); view it with read_source`);
  // Without a turn (search_history's view of a message), an image is just named as one.
  assert.match(attachmentsLine(msg(1) as any), /"Shot 0" \[src_0\] \(s0\.png\) — image\]$/);

  const { t, srv, upload, send } = await boot();
  t.gptP.images = () => ({ input: false, toolResults: false });
  const img = (await upload(PNG, 'a.png')).body.source;
  await send({ text: '@GPT and this', sourceIds: [img.id] });
  await t.engine.waitIdle(t.discussion.id);
  assert.deepEqual(t.calls(t.gpt).at(-1)!.input.flatMap(i => i.images ?? []), []);
  assert.match(lastUserText(t.calls(t.gpt).at(-1)!), /— image; this model can't view images/);
  await srv.close();
});

test('the engine tells the run\'s tools whether the adapter takes image tool results; read_source then returns the image', async () => {
  const seen: (boolean | undefined)[] = [];
  const t = setup({ engine: { tools: { forRun: c => { seen.push(c.imageResults); return undefined; } } } });
  await t.say('@GPT hello');
  t.store.updateParticipant(t.gpt.id, { model: 'fake-small' });
  await t.say('@GPT again');
  assert.deepEqual(seen, [true, false], 'fake-large takes image tool results, fake-small does not');

  const sources = new Sources(t.db, tmpDir('al-img-tp-'));
  const img = (await sources.ingest({ data: PNG, filename: 'board.png', projectId: t.project.id })).source;
  const run = { id: 'run_x', kind: 'reply' } as any;
  const forRun = (imageResults: boolean) => toolProvider(t.store, () => sourceTools(sources))
    .forRun({ run, discussion: t.discussion, participant: t.gpt, projectId: t.project.id, imageResults })!;
  const call = { id: 'c1', name: 'read_source', arguments: { source_id: img.id } };
  const withImages = await forRun(true).execute(call);
  assert.deepEqual(withImages.images, [{ mime: 'image/png', base64: PNG.toString('base64') }]);
  const without = await forRun(false).execute(call);
  assert.equal(without.images, undefined);
  assert.match(without.output, /This model can't view images/);
});

test('Claude CLI: the turn\'s images go to the CLI as base64 image content blocks; MCP tool results carry image content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-claude-img-'));
  const inputs = path.join(dir, 'inputs.jsonl');
  const adapter = new ClaudeCliAdapter({ dataDir: dir, bin: process.execPath, binArgs: [path.resolve(import.meta.dirname, 'fixtures/fake-claude.ts')],
    interruptGraceMs: 300, killGraceMs: 300, env: { FAKE_CLAUDE_INPUTS: inputs } });
  assert.deepEqual(await adapter.imageSupport(), { input: true, toolResults: true });
  const evs: TurnEvent[] = [];
  for await (const e of adapter.runTurn({ sessionKey: 'd:img', model: 'claude-opus-5-5', instructions: 'x',
    input: [{ role: 'user', text: '[Owner]: look', images: [{ mime: 'image/png', base64: PNG.toString('base64') }] }] })) evs.push(e);
  assert.equal(evs.at(-1)!.type, 'done');
  const content = JSON.parse(fs.readFileSync(inputs, 'utf8').trim().split('\n')[0]);
  assert.deepEqual(content, [
    { type: 'text', text: '[Owner]: look' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
  ]);
  // Without images the content stays a plain string (unchanged).
  for await (const _e of adapter.runTurn({ sessionKey: 'd:img', model: 'claude-opus-5-5', instructions: 'x', input: [{ role: 'user', text: '[Owner]: again' }] })) { /* drain */ }
  assert.equal(JSON.parse(fs.readFileSync(inputs, 'utf8').trim().split('\n')[1]), '[Owner]: again');
  await adapter.shutdown();
  // Every Claude model takes images: the catalog says so, from the CLI and from the static fallback.
  assert.equal(mapCliModels([{ value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' }], false).models[0].imageInput, true);
  assert.ok(staticModels(false).every(m => m.imageInput === true));

  // The app's MCP endpoint: a tool result's images become MCP image content.
  const registry = createMcpRegistry({ serverName: 'al-test', serverVersion: '1' });
  const token = newMcpToken();
  registry.register(token, { tools: [{ name: 'read_source', description: 'r', parameters: { type: 'object' } }],
    execute: async c => ({ callId: c.id, output: 'the image', images: [{ mime: 'image/png', base64: 'AAAA' }] }) });
  const server = http.createServer((req, res) => { void registry.handle(req, res); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_source', arguments: {} } }) });
  const json = await r.json() as any;
  assert.deepEqual(json.result.content, [{ type: 'text', text: 'the image' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
  server.close();
});

test('ChatGPT: image input as the catalog reports it (input_modalities); input_image items in the input and in function_call_output', async () => {
  assert.equal(imageInputOf(['text', 'image']), true);
  assert.equal(imageInputOf(['text']), false);
  assert.equal(imageInputOf(undefined), undefined, 'not reported');
  const fake = await new FakeOpenAI({ models: [
    { slug: 'gpt-test-1', display_name: 'GPT Test 1', visibility: 'list', input_modalities: ['text', 'image'] },
    { slug: 'gpt-test-mini', display_name: 'GPT Test Mini', visibility: 'list', input_modalities: ['text'] },
    { slug: 'gpt-test-old', display_name: 'GPT Test Old', visibility: 'list' },
  ] }).start();
  const auth = new SiwcAuth({ secrets: new MemoryStore(), issuer: fake.base, discoveryUrl: fake.discoveryUrl, oauthPort: 0 });
  const adapter = new ChatGptAdapter({ auth, apiBase: fake.apiBase });
  const { authorizeUrl, completion } = await auth.beginSignIn();
  const r1 = await fetch(authorizeUrl, { redirect: 'manual' });
  await (await fetch(r1.headers.get('location')!)).text();
  await completion;
  const models = (await adapter.listModels()).models;
  assert.deepEqual(models.map(m => [m.id, m.imageInput]), [['gpt-test-1', true], ['gpt-test-mini', false], ['gpt-test-old', undefined]]);
  assert.deepEqual(await adapter.imageSupport('gpt-test-1'), { input: true, toolResults: true });
  assert.deepEqual(await adapter.imageSupport('gpt-test-mini'), { input: false, toolResults: false });
  assert.deepEqual(await adapter.imageSupport('gpt-test-old'), { input: false, toolResults: false }, 'not reported = no');

  fake.script = [
    { kind: 'tools', calls: [{ name: 'read_source', args: { source_id: 'src_1' } }] },
    { kind: 'text', chunks: ['A login screen.'] },
  ];
  const data = PNG.toString('base64');
  for await (const _e of adapter.runTurn({ sessionKey: 'd:gpt', model: 'gpt-test-1', instructions: 'x',
    input: [{ role: 'user', text: '[Owner]: look', images: [{ mime: 'image/png', base64: data }] }],
    tools: [{ name: 'read_source', description: 'r', parameters: { type: 'object' } }], maxToolRounds: 3,
    executeTool: async c => ({ callId: c.id, output: 'the image', images: [{ mime: 'image/png', base64: data }] }) })) { /* drain */ }
  const first = fake.responsesRequests[0].body.input as any[];
  assert.deepEqual(first[0].content, [{ type: 'input_text', text: '[Owner]: look' }, { type: 'input_image', image_url: `data:image/png;base64,${data}` }]);
  const second = fake.responsesRequests[1].body.input as any[];
  const out = second.find(i => i.type === 'function_call_output');
  assert.deepEqual(out.output, [{ type: 'input_text', text: 'the image' }, { type: 'input_image', image_url: `data:image/png;base64,${data}` }]);
  await adapter.shutdown();
  await auth.shutdown();
  await fake.stop();
});

test('OpenRouter: image input from architecture.input_modalities; image_url parts in the input; never in tool results', async () => {
  const fake = await new FakeOpenRouter().start();
  fake.keys.set('sk-or-v1-IMGKEY0123456789abcdef', { ...DEFAULT_KEY_DATA });
  fake.models = [
    { id: 'openai/gpt-vision', name: 'OpenAI: GPT Vision', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'image'] } },
    { id: 'meta/text-only', name: 'Meta: Text', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'], architecture: { input_modalities: ['text'] } },
  ];
  const account = new OpenRouterAccount({ secrets: new MemoryStore(), baseUrl: fake.apiBase });
  await account.setKey('sk-or-v1-IMGKEY0123456789abcdef');
  const adapter = new OpenRouterAdapter({ account });
  assert.deepEqual(await adapter.imageSupport('openai/gpt-vision'), { input: true, toolResults: false });
  assert.deepEqual(await adapter.imageSupport('meta/text-only'), { input: false, toolResults: false });
  const data = PNG.toString('base64');
  for await (const _e of adapter.runTurn({ sessionKey: 'd:or', model: 'openai/gpt-vision', instructions: 'x',
    input: [{ role: 'user', text: '[Owner]: look', images: [{ mime: 'image/png', base64: data }] }] })) { /* drain */ }
  const msgs = fake.chats[0].body.messages as any[];
  assert.deepEqual(msgs[1].content, [{ type: 'text', text: '[Owner]: look' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }]);
  await adapter.shutdown();
  await fake.stop();
});
