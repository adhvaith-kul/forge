import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup } from './helpers.ts';
import { makePdf, tmpDir } from './fixtures/docs.ts';
import { buildApi } from '../server/http/api.ts';
import { startServer } from '../server/http/server.ts';
import { registerSourceRoutes, discussionRepoHooks } from '../server/http/api-sources.ts';
import { Sources } from '../server/sources/sources.ts';
import { Repos } from '../server/repos/repos.ts';

const TOKEN = 'test-token-123';

async function boot() {
  const t = setup();
  const dataDir = tmpDir('fo-http-');
  const sources = new Sources(t.db, dataDir);
  const repos = new Repos(t.db, dataDir);
  const router = buildApi({ store: t.store, engine: t.engine, providers: [t.gptP, t.claudeP],
    discussionExtras: discussionRepoHooks(repos), extend: r => registerSourceRoutes(r, { store: t.store, sources, repos }) });
  const srv = await startServer({ port: 0, bus: t.bus, router, token: TOKEN });
  const base = `http://127.0.0.1:${srv.port}/api`;
  const api = (p: string, init: RequestInit = {}) => fetch(base + p, {
    ...init, headers: { 'content-type': 'application/json', 'x-fo-token': TOKEN, ...(init.headers ?? {}) } });
  const upload = (data: Buffer, filename: string, headers: Record<string, string> = {}) => fetch(`${base}/projects/${t.project.id}/sources`, {
    method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream', 'x-fo-token': TOKEN, 'x-filename': encodeURIComponent(filename), ...headers } });
  return { t, srv, api, upload, sources, repos, dataDir };
}

test('upload requires the token and application/octet-stream; JSON routes stay JSON-only', async () => {
  const { t, srv, api, upload } = await boot();
  const url = `http://127.0.0.1:${srv.port}/api/projects/${t.project.id}/sources`;
  const body = Buffer.from('# Notes\n\nhello');
  assert.equal((await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream', 'x-filename': 'n.md' } })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream', 'x-filename': 'n.md', 'x-fo-token': 'wrong' } })).status, 401);
  assert.equal((await upload(body, 'n.md', { 'content-type': 'multipart/form-data; boundary=x' })).status, 415);
  assert.equal((await upload(body, 'n.md', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await upload(body, 'n.md', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await upload(body, 'n.md', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await upload(body, '')).status, 400);
  // Other POST routes still refuse octet-stream bodies.
  assert.equal((await api('/projects', { method: 'POST', body: 'x', headers: { 'content-type': 'application/octet-stream' } })).status, 415);
  const ok = await upload(body, 'n.md');
  assert.equal(ok.status, 200);
  await srv.close();
});

test('oversized uploads are rejected with 413', async () => {
  const { srv, upload } = await boot();
  const res = await upload(Buffer.alloc(50 * 1024 * 1024 + 10, 0x61), 'huge.txt');
  assert.equal(res.status, 413);
  await srv.close();
});

test('upload → list → detail → search → download original → delete', async () => {
  const { t, srv, api, upload } = await boot();
  const pdf = makePdf([['Roadmap overview'], ['Tenancy is per school district.']]);
  const res = await upload(pdf, 'Roadmap 2027 – draft.pdf', { 'x-group-id': t.group.id });
  assert.equal(res.status, 200);
  const { source, duplicate } = await res.json() as any;
  assert.equal(duplicate, false);
  assert.equal(source.status, 'ready');
  assert.equal(source.filename, 'Roadmap 2027 – draft.pdf');
  assert.equal(source.groupId, t.group.id);
  assert.equal(source.storedPath, undefined, 'server paths are not exposed');

  const list = await (await api(`/projects/${t.project.id}/sources`)).json() as any;
  assert.equal(list.sources.length, 1);
  const detail = await (await api(`/sources/${source.id}`)).json() as any;
  assert.deepEqual(detail.chunks.map((c: any) => c.locator), ['p. 1', 'p. 2']);
  const chunk = await (await api(`/sources/${source.id}/chunks/${detail.chunks[1].id}`)).json() as any;
  assert.match(chunk.text, /Tenancy/);
  const search = await (await api(`/projects/${t.project.id}/sources/search?q=tenancy`)).json() as any;
  assert.equal(search.results[0].chunk.locator, 'p. 2');
  assert.equal(search.results[0].source.title, 'Roadmap 2027 – draft');

  const dl = await api(`/sources/${source.id}/original`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition')!, /^attachment; filename="Roadmap 2027 _ draft\.pdf"; filename\*=UTF-8''Roadmap%202027%20%E2%80%93%20draft\.pdf$/);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(dl.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), pdf);

  const md = await (await upload(Buffer.from('<script>alert(1)</script>'), 'x.md')).json() as any;
  const dl2 = await api(`/sources/${md.source.id}/original`);
  assert.equal(dl2.headers.get('content-type'), 'application/octet-stream');   // never rendered inline as HTML
  await dl2.arrayBuffer();

  const patched = await (await api(`/sources/${source.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Roadmap', groupId: null }) })).json() as any;
  assert.equal(patched.title, 'Roadmap');
  assert.equal(patched.groupId, null);

  assert.equal((await api(`/sources/${source.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await api(`/sources/${source.id}`)).status, 404);
  await srv.close();
});

test('repos API: connect (wait), list, set on a discussion, sync, delete', async () => {
  const { t, srv, api } = await boot();
  const base = tmpDir('fo-up-');
  const G = ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=F', '-c', 'user.email=f@e.com', '-c', 'commit.gpgsign=false'];
  execFileSync('git', [...G, 'init', '-q', '-b', 'main', base]);
  fs.writeFileSync(path.join(base, 'a.txt'), 'hello\n');
  execFileSync('git', [...G, 'add', '-A'], { cwd: base });
  execFileSync('git', [...G, 'commit', '-qm', 'one'], { cwd: base });

  assert.equal((await api(`/projects/${t.project.id}/repos`, { method: 'POST', body: JSON.stringify({ remoteUrl: 'http://insecure/x.git' }) })).status, 400);
  const res = await api(`/projects/${t.project.id}/repos`, { method: 'POST', body: JSON.stringify({ localPath: base, name: 'upstream', wait: true }) });
  const repo = await res.json() as any;
  assert.equal(repo.status, 'ready', repo.error);
  assert.equal(repo.shortSha, repo.syncedSha.slice(0, 7));
  const list = await (await api(`/projects/${t.project.id}/repos`)).json() as any;
  assert.equal(list.repos.length, 1);

  const patched = await (await api(`/discussions/${t.discussion.id}`, { method: 'PATCH', body: JSON.stringify({ repoId: repo.id }) })).json() as any;
  assert.equal(patched.repoId, repo.id);
  const view = await (await api(`/discussions/${t.discussion.id}`)).json() as any;
  assert.equal(view.repo.id, repo.id);
  assert.equal((await api(`/discussions/${t.discussion.id}`, { method: 'PATCH', body: JSON.stringify({ repoId: 'repo_nope' }) })).status, 400);

  const synced = await (await api(`/repos/${repo.id}/sync`, { method: 'POST', body: JSON.stringify({ wait: true }) })).json() as any;
  assert.equal(synced.status, 'ready');
  assert.equal((await api(`/repos/${repo.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(fs.existsSync(repo.clonePath), false);
  const after = await (await api(`/discussions/${t.discussion.id}`)).json() as any;
  assert.equal(after.repoId, null);
  await srv.close();
});
