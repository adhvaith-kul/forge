// Projects are fully separate workspaces: nothing from one project is reachable from another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './app-helpers.ts';

const SPEC = '# Zebra spec\n\n## Storage\nZebra attempts are append-only.\n';

test('a model working in project B cannot reach project A\'s history, documents, knowledge or sources', async () => {
  let ids = { message: '', doc: '', kb: '', source: '' };
  const outputs: Record<string, string> = {};
  const t = await boot(async (who, req) => {
    const last = req.input.at(-1)!.text;
    if (last.includes('seed project A')) {
      await req.executeTool!({ id: 'c', name: 'create_document', arguments: { title: 'Zebra spec', markdown: SPEC } });
      await req.executeTool!({ id: 'k', name: 'propose_knowledge', arguments: { kind: 'decision', title: 'Zebra attempts are append-only' } });
      return { text: 'Seeded the zebra project.' };
    }
    if (last.includes('probe from B')) {
      const call = async (name: string, args: unknown) => (await req.executeTool!({ id: name, name, arguments: args })).output;
      outputs.search = await call('search_history', { query: 'zebra' });
      outputs.read = await call('read_messages', { ids: [ids.message] });
      outputs.doc = await call('read_document', { document_id: ids.doc });
      outputs.docs = await call('list_documents', {});
      outputs.kb = await call('read_knowledge', { id: ids.kb });
      outputs.kbList = await call('list_knowledge', { status: 'any' });
      outputs.sources = await call('search_sources', { query: 'zebra' });
      outputs.readSource = await call('read_source', { source_id: ids.source });
      outputs.edit = await call('edit_document', { document_id: ids.doc, section: '', base_hash: 'x', new_markdown: '# hijack', summary: 'x' });
      return { text: 'probed' };
    }
    return { text: 'ok' };
  });
  try {
    // Project A (created by boot): a message, a document, a knowledge item and an uploaded source, all about zebras.
    await t.say('@GPT seed project A with zebra facts');
    const a = (await t.api(`/discussions/${t.discussion.id}`)).body;
    ids.message = a.messages[0].id;
    ids.doc = a.document.id;
    ids.kb = (await t.api(`/projects/${t.project.id}/knowledge`)).body.items[0].id;
    const up = await fetch(`http://127.0.0.1:${t.app.http.port}/api/projects/${t.project.id}/sources`, {
      method: 'POST', headers: { 'x-al-token': 'tok', 'content-type': 'application/octet-stream', 'x-filename': 'zebra.md' },
      body: '# Zebra notes\n\nZebra scoring rules live here.',
    });
    ids.source = (await up.json()).source?.id ?? (await t.api(`/projects/${t.project.id}/sources`)).body.sources[0].id;

    // Project B: its own group and discussion.
    const pb = (await t.api('/projects', { method: 'POST', body: { name: 'Billing Service' } })).body;
    const gb = (await t.api(`/projects/${pb.id}/groups`, { method: 'POST', body: { name: 'Design', participants: [
      { name: 'GPT', provider: 'chatgpt', model: 'fake-large' } ] } })).body;
    const db = gb.discussions[0].id;
    await t.say('@GPT probe from B', db);

    assert.match(outputs.search, /No matching messages/);
    assert.match(outputs.read, /not found in this project/);
    assert.match(outputs.doc, /not found/);
    assert.match(outputs.docs, /No documents yet/);
    assert.match(outputs.kb, /not found/);
    assert.match(outputs.kbList, /No matching knowledge/);
    assert.doesNotMatch(outputs.sources, /Zebra|zebra\.md/);
    assert.match(outputs.readSource, /not found|not available|No source/i);
    assert.match(outputs.edit, /not found/);
    assert.equal((await t.api(`/documents/${ids.doc}`)).body.head.number, 1, 'A\'s document was not edited from B');

    // Owner-facing views of B contain nothing from A.
    const reviewB = (await t.api(`/projects/${pb.id}/review`)).body;
    assert.equal(reviewB.count, 0);
    assert.equal((await t.api(`/projects/${pb.id}/documents`)).body.documents.length, 0);
    assert.equal((await t.api(`/projects/${pb.id}/knowledge`)).body.items.length, 0);
    assert.equal((await t.api(`/projects/${pb.id}/sources`)).body.sources.length, 0);
    assert.equal((await t.api(`/projects/${pb.id}/search?q=zebra`)).body.results.length, 0);
    const briefingB = (await t.api(`/projects/${pb.id}/briefing`)).body.text;
    assert.doesNotMatch(briefingB, /Zebra|zebra|Learning Platform/);
    // The model's context in B never included A's material.
    const bReq = t.gpt.calls.at(-1)!.req;
    assert.doesNotMatch(bReq.instructions + bReq.input.map(i => i.text).join('\n'), /Zebra|zebra (attempts|scoring)|Learning Platform/);
  } finally { await t.close(); }
});

test('projects list carries last activity and active work; archived projects are hidden unless asked for', async () => {
  const t = await boot(() => ({ text: 'ok', chunkDelayMs: 40 }));
  try {
    const pb = (await t.api('/projects', { method: 'POST', body: { name: 'Billing Service' } })).body;
    await t.api(`/discussions/${t.discussion.id}/messages`, { method: 'POST', body: { text: '@GPT working on it' } });
    const live = (await t.api('/projects')).body.projects;
    const a = live.find((p: any) => p.id === t.project.id);
    assert.ok(a.activeRuns >= 1, 'project A shows active work while a reply is running');
    assert.equal(live.find((p: any) => p.id === pb.id).activeRuns, 0);
    await t.app.engine.waitIdle(t.discussion.id);
    assert.equal(live[0].id, t.project.id, 'most recently active first');

    await t.api(`/projects/${pb.id}`, { method: 'PATCH', body: { archived: true } });
    assert.ok(!(await t.api('/projects')).body.projects.some((p: any) => p.id === pb.id));
    assert.ok((await t.api('/projects?include=archived')).body.projects.some((p: any) => p.id === pb.id && p.archivedAt));
    await t.api(`/projects/${pb.id}`, { method: 'PATCH', body: { archived: false } });
    assert.ok((await t.api('/projects')).body.projects.some((p: any) => p.id === pb.id));
  } finally { await t.close(); }
});

test('live events carry the projectId of the discussion they belong to', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  const seen: (string | undefined)[] = [];
  const unsub = t.app.bus.subscribe(e => { if (e.event.type === 'message.created') seen.push(e.event.projectId); });
  try {
    await t.say('@GPT hello');
    assert.ok(seen.length >= 2);
    assert.ok(seen.every(p => p === t.project.id));
  } finally { unsub(); await t.close(); }
});
