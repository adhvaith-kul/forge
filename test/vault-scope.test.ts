import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import type { RuntimeTier } from '#shared';
import { openDatabase, Store, type Db } from '#store';
import { ContextEngine } from '#context';
import { createApp } from '../apps/server/src/app.ts';

// Vault entries belong to the session that captured them; a side chat's are its own.

const BIG = (word: string) => Array.from({ length: 200 }, (_, i) => `${word} line ${i}`).join('\n');

/** The offline runtime; keeps the last request. */
function recordingRuntime(tier: RuntimeTier = 'owned') {
  const real = new DefaultRuntimeRegistry();
  const calls: RuntimeTurnRequest[] = [];
  const during: { run: ((req: RuntimeTurnRequest) => Promise<void>) | null } = { run: null };
  const runtime: RuntimeRegistry = {
    detectProviders: () => real.detectProviders(),
    tierOf: () => tier,
    familyOf: (p) => real.familyOf(p),
    runTurn: async (req) => {
      calls.push(req);
      await during.run?.(req);
      return new FakeRuntime().runTurn(req);
    },
  };
  return { runtime, calls, during };
}

async function setup(tier: RuntimeTier = 'owned') {
  const recorded = recordingRuntime(tier);
  const instance = createApp({ dbPath: ':memory:', runtime: recorded.runtime });
  const { store, studio, context } = instance;
  const project = store.createProject({ name: 'V', repoPath: '/tmp/al-vault-nonexistent' });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'I', intent: 'x' });
  const [a, b] = [studio.createSideChat(initiative.id, 'pm'), studio.createSideChat(initiative.id, 'pm')];
  await studio.sendMessage({ initiativeId: initiative.id, text: 'hi', targets: ['pm'] });
  for (const chat of [a, b]) await studio.sendSideMessage({ sideChatId: chat.id, text: 'hi' });
  const sessionOf = (scopeType: string, scopeId: string, role: string) => store.findSession(project.id, scopeType, scopeId, role)!;
  const sessions = { main: sessionOf('initiative', initiative.id, 'studio:pm'), a: sessionOf('side_chat', a.id, 'side:pm'), b: sessionOf('side_chat', b.id, 'side:pm') };
  const capture = (sessionId: string | null, word: string) =>
    context.vault.captureIfLarge({ projectId: project.id, sessionId, sourceTool: 't', label: `${word} log`, rawContent: BIG(word) }).handle!;
  const handles = { none: capture(null, 'COMMONWORD'), main: capture(sessions.main.id, 'COMMONWORD main'), a: capture(sessions.a.id, 'COMMONWORD sidea'), b: capture(sessions.b.id, 'COMMONWORD sideb') };
  return { ...instance, ...recorded, project, initiative, chats: { a, b }, sessions, handles };
}

const found = (text: string, handles: Record<string, string>) => Object.entries(handles).filter(([, h]) => text.includes(h)).map(([k]) => k).sort();

test('a side chat’s vault entries are there for its own sessions only, by handle and by search', async () => {
  const { context, project, chats, handles } = await setup();
  const search = (sideChatId?: string | null) => found(context.vault.query(project.id, { query: 'COMMONWORD' }, sideChatId), handles);
  assert.deepEqual(search(), ['main', 'none'], 'without a side chat: none of theirs');
  assert.deepEqual(search(null), ['main', 'none']);
  assert.deepEqual(search(chats.a.id), ['a', 'main', 'none']);
  assert.deepEqual(search(chats.b.id), ['b', 'main', 'none']);
  const reads = (handle: string, sideChatId?: string) => !context.vault.query(project.id, { handle }, sideChatId).includes('not found');
  for (const [asking, readable] of [[undefined, ['main', 'none']], [chats.a.id, ['a', 'main', 'none']], [chats.b.id, ['b', 'main', 'none']]] as const) {
    assert.deepEqual(Object.entries(handles).filter(([, h]) => reads(h, asking)).map(([k]) => k).sort(), readable);
  }
});

test('many entries of others never hide the ones that may be read', async () => {
  const { context, project, chats, sessions, handles } = await setup();
  for (let i = 0; i < 40; i++) context.vault.captureIfLarge({ projectId: project.id, sessionId: sessions.b.id, sourceTool: 't', label: 'l', rawContent: BIG('COMMONWORD COMMONWORD COMMONWORD') });
  assert.deepEqual(found(context.vault.query(project.id, { query: 'COMMONWORD' }, chats.a.id), handles), ['a', 'main', 'none']);
});

test('context_query asks as its own session', async () => {
  const { studio, calls, initiative, chats, handles } = await setup();
  const query = async (req: RuntimeTurnRequest) => found(await req.tools!.find((t) => t.name === 'context_query')!.execute({ query: 'COMMONWORD' }), handles);
  await studio.sendMessage({ initiativeId: initiative.id, text: 'again', targets: ['pm', 'architect'] });
  assert.deepEqual(await query(calls.at(-1)!), ['main', 'none']);
  await studio.sendSideMessage({ sideChatId: chats.b.id, text: 'again' });
  assert.deepEqual(await query(calls.at(-1)!), ['b', 'main', 'none']);
});

test('the Context space reads an entry as the session it inspects', async () => {
  const { app, project, sessions, handles, store } = await setup();
  const query = async (body: object) => {
    const res = await app.request(`/api/projects/${project.id}/vault/query`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...((await res.json()) as { result?: string; code?: string }) };
  };
  assert.match((await query({ handle: handles.a })).result!, /not found/);
  assert.match((await query({ handle: handles.a, sessionId: sessions.a.id })).result!, /COMMONWORD sidea/);
  assert.match((await query({ handle: handles.a, sessionId: sessions.b.id })).result!, /not found/);
  // A session of another project is no way in.
  const other = store.createProject({ name: 'Other', repoPath: '/tmp/al-vault-nonexistent' });
  assert.equal((await query({ handle: handles.a, sessionId: 'ses_none' })).status, 400);
  const elsewhere = store.createSession({ projectId: other.id, agentRole: 'side:pm', scopeType: 'side_chat', scopeId: 'x', provider: 'fake', model: 'm', tier: 'owned', modelWindow: 1, handoffThreshold: 0.5 });
  assert.equal((await query({ handle: handles.a, sessionId: elsewhere.id })).status, 400);
});

// ---------------------------------------------------------------------------
// Deleting
// ---------------------------------------------------------------------------

const count = (db: Db, sql: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get() as { n: number }).n);
const INDEXES: Array<[string, string]> = [
  ['context_vault_fts', 'handle NOT IN (SELECT handle FROM context_vault)'],
  ['blueprint_fts', 'doc_id NOT IN (SELECT id FROM blueprint_docs)'],
  ['blueprint_approved_fts', 'doc_id NOT IN (SELECT id FROM blueprint_docs WHERE approved_version IS NOT NULL)'],
  ['studio_messages_fts', 'message_id NOT IN (SELECT id FROM studio_messages)'],
];
const orphans = (db: Db) => INDEXES.map(([table, where]) => count(db, `${table} WHERE ${where}`));

test('deleting a side chat removes its sessions, its vault entries and their index rows, and nothing else', async () => {
  const { db, studio, store, context, project, chats, sessions, handles } = await setup();
  studio.deleteSideChat(chats.a.id);
  assert.equal(store.getSession(sessions.a.id), undefined);
  assert.equal(count(db, `context_vault WHERE handle = '${handles.a}'`), 0);
  assert.equal(count(db, `context_vault_fts WHERE handle = '${handles.a}'`), 0);
  assert.deepEqual(orphans(db), [0, 0, 0, 0]);
  assert.equal(count(db, 'context_vault'), 3);
  assert.deepEqual(found(context.vault.query(project.id, { query: 'COMMONWORD' }, chats.b.id), handles), ['b', 'main', 'none']);
});

test('deleting an initiative removes its side chats, sessions, vault entries, messages and their index rows', async () => {
  const { db, studio, project, initiative, handles } = await setup();
  const kept = studio.createInitiative({ projectId: project.id, title: 'Kept', intent: 'kept intent' });
  db.prepare('DELETE FROM initiatives WHERE id = ?').run(initiative.id);
  assert.equal(count(db, 'side_chats'), 0);
  assert.equal(count(db, 'agent_sessions'), 0);
  assert.deepEqual(db.prepare('SELECT handle FROM context_vault').all().map((r) => (r as { handle: string }).handle), [handles.none]);
  assert.deepEqual(orphans(db), [0, 0, 0, 0]);
  assert.equal(count(db, `studio_messages_fts WHERE initiative_id = '${kept.id}'`), 1);
});

test('deleting a project leaves no index rows behind, and those of other projects alone', async () => {
  const { db, store, studio, project, initiative } = await setup();
  studio.saveBlueprintDoc({ projectId: project.id, initiativeId: initiative.id, kind: 'design', slug: 'd', title: 'D', content: '# gone', approve: true });
  const other = store.createProject({ name: 'Other', repoPath: '/tmp/al-vault-nonexistent' });
  const there = studio.createInitiative({ projectId: other.id, title: 'T', intent: 'stays' });
  studio.saveBlueprintDoc({ projectId: other.id, initiativeId: there.id, kind: 'design', slug: 'd', title: 'D', content: '# stays', approve: true });
  store.putVaultEntry({ projectId: other.id, sourceTool: 't', label: 'l', summary: 's', rawContent: 'stays' });
  assert.ok(INDEXES.every(([table]) => count(db, `${table} WHERE project_id = '${project.id}'`) > 0));
  store.deleteProject(project.id);
  for (const [table] of INDEXES) {
    assert.equal(count(db, `${table} WHERE project_id = '${project.id}'`), 0, table);
    assert.equal(count(db, `${table} WHERE project_id = '${other.id}'`), 1, table);
  }
  assert.deepEqual(orphans(db), [0, 0, 0, 0]);
});

test('a database from before: entries get their side chat, orphaned rows go once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-vault-db-'));
  try {
    const file = path.join(dir, 'a.sqlite');
    const old = openDatabase(file);
    const before = new Store(old);
    const project = before.createProject({ name: 'Old', repoPath: dir });
    const initiative = before.createInitiative({ projectId: project.id, title: 'A', intent: 'x' });
    const chat = before.sideChats.create({ projectId: project.id, initiativeId: initiative.id, role: 'pm' });
    const session = (scopeType: string, scopeId: string) =>
      before.createSession({ projectId: project.id, agentRole: scopeType, scopeType, scopeId, provider: 'fake', model: 'm', tier: 'owned', modelWindow: 1, handoffThreshold: 0.5 }).id;
    const put = (sessionId: string | null, rawContent: string) => before.putVaultEntry({ projectId: project.id, sessionId, sourceTool: 't', label: 'l', summary: 's', rawContent }).handle;
    const handles = { side: put(session('side_chat', chat.id), 'WORD'), main: put(session('initiative', initiative.id), 'WORD'), none: put(null, 'WORD'), gone: put(null, 'WORD') };
    // As an earlier build left it: no column, no triggers, an entry of a deleted side chat's session, orphaned index rows.
    for (const { name } of old.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) old.exec(`DROP TRIGGER ${name}`);
    old.exec('ALTER TABLE context_vault DROP COLUMN side_chat_id');
    old.prepare("UPDATE context_vault SET session_id = 'ses_deleted' WHERE handle = ?").run(handles.gone);
    const orphan = (db: Db) => {
      db.prepare("INSERT INTO context_vault_fts (handle, project_id, label, raw_content) VALUES ('vlt_x', 'prj_x', 'l', 'WORD')").run();
      db.prepare("INSERT INTO blueprint_fts (doc_id, project_id, title, content) VALUES ('doc_x', 'prj_x', 't', 'c')").run();
      db.prepare("INSERT INTO blueprint_approved_fts (doc_id, project_id, title, content) VALUES ('doc_x', 'prj_x', 't', 'c')").run();
      db.prepare("INSERT INTO studio_messages_fts (message_id, project_id, initiative_id, text) VALUES ('msg_x', 'prj_x', 'ini_x', 't')").run();
    };
    orphan(old);
    assert.ok(orphans(old).every((n) => n === 1));
    old.close();

    const db = openDatabase(file);
    assert.deepEqual(orphans(db), [0, 0, 0, 0]);
    const { vault } = new ContextEngine(new Store(db));
    assert.deepEqual(found(vault.query(project.id, { query: 'WORD' }), handles), ['main', 'none']);
    assert.deepEqual(found(vault.query(project.id, { query: 'WORD' }, chat.id), handles), ['main', 'none', 'side']);
    // Once: it is no part of every start.
    orphan(db);
    db.close();
    const again = openDatabase(file);
    assert.ok(orphans(again).every((n) => n === 1));
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Managed CLIs in side chats
// ---------------------------------------------------------------------------

test('a managed CLI in a side chat gets context_query, and only that, over MCP', async () => {
  const { app, studio, during, calls, chats, handles, mcpRegistry, store, project } = await setup('managed_cli');
  const seen: Record<string, unknown> = {};
  during.run = async (req) => {
    const rpc = async (method: string, params?: object) => {
      const res = await app.request(new URL(req.mcpServerUrl!).pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${req.mcpBearerToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return (await res.json()) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }> }; error?: { message: string } };
    };
    seen.tools = (await rpc('tools/list')).result!.tools!.map((t) => t.name);
    seen.found = found((await rpc('tools/call', { name: 'context_query', arguments: { query: 'COMMONWORD' } })).result!.content![0]!.text, handles);
    seen.refused = [];
    for (const name of ['request_decision', 'memory_propose', 'blueprint_read', 'blueprint_search']) {
      const res = await rpc('tools/call', { name, arguments: { title: 't', body: 'b', convention: 'c', rationale: 'r', query: 'q' } });
      (seen.refused as string[]).push(res.error?.message ?? 'ALLOWED');
    }
  };
  const result = await studio.sendSideMessage({ sideChatId: chats.a.id, text: 'look it up' });
  during.run = null;
  assert.equal(result.failed, null);
  assert.deepEqual(seen.tools, ['context_query']);
  assert.deepEqual(seen.found, ['a', 'main', 'none']);
  assert.ok((seen.refused as string[]).every((m) => /Unknown tool/.test(m)), JSON.stringify(seen.refused));
  assert.deepEqual(store.listInbox(project.id, true), []);
  assert.equal(mcpRegistry.size, 0, 'revoked when the call ends');
  // The main thread keeps all of them.
  assert.ok(calls[0]!.mcpServerUrl);
});

test('an MCP session says whose it is, and a side chat’s offers nothing but context_query', () => {
  const { mcpRegistry } = createApp({ dbPath: ':memory:' });
  const base = { projectId: 'p', actor: 'agent:pm' };
  assert.throws(() => mcpRegistry.create({ ...base, sideChatId: 's', initiativeId: 'i' }), /MCP_BAD_SCOPE/);
  assert.throws(() => mcpRegistry.create({ ...base, sideChatId: 's' }), /MCP_BAD_TOOLS/);
  assert.throws(() => mcpRegistry.create({ ...base, sideChatId: 's', tools: ['context_query', 'request_decision'] }), /MCP_BAD_TOOLS/);
  mcpRegistry.create({ ...base, sideChatId: 's', tools: ['context_query'] }).revoke();
  mcpRegistry.create({ ...base, taskId: 't' }).revoke();
});
