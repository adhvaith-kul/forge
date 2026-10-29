// Phase 1 behaviour through the real composition root (createApp) with fake providers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { FakeProvider, type FakeResponder } from '../server/providers/fake.ts';
import type { TurnRequest } from '../server/providers/types.ts';

async function boot(script: (who: 'gpt' | 'claude', req: TurnRequest) => ReturnType<FakeResponder>) {
  const gpt = new FakeProvider(req => script('gpt', req), 'chatgpt');
  const claude = new FakeProvider(req => script('claude', req), 'claude-cli');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-p1-'));
  const app = await createApp({ config: { dataDir, port: 0 }, providers: [gpt, claude], token: 'tok', staticDir: dataDir });
  const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
      method: init.method ?? 'GET', headers: { 'x-fo-token': 'tok', 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const project = (await api('/projects', { method: 'POST', body: { name: 'Learning Platform' } })).body;
  const g = (await api(`/projects/${project.id}/groups`, { method: 'POST', body: { name: 'Architecture', participants: [
    { name: 'GPT', provider: 'chatgpt', model: 'fake-large', roleTitle: 'Product Manager' },
    { name: 'Claude', provider: 'claude-cli', model: 'fake-large', roleTitle: 'Technical Lead' },
  ] } })).body;
  const discussion = g.discussions[0];
  const say = async (text: string, d = discussion.id) => {
    await api(`/discussions/${d}/messages`, { method: 'POST', body: { text } });
    await app.engine.waitIdle(d);
  };
  return { app, api, project, group: g.group, discussion, gpt, claude, say, close: () => app.close() };
}

const SPEC = '# Assessment engine\n\n## Data model\nQuestions are versioned.\n\n## Risks\nNone yet.\n';

test('B3: one living document per discussion, edited directly; messages record the versions they wrote', async () => {
  let docId = '';
  const t = await boot(async (who, req) => {
    if (who === 'gpt') {
      const out = await req.executeTool!({ id: 'c1', name: 'create_document', arguments: { title: 'Assessment spec', markdown: SPEC } });
      docId = out.output.match(/\[(art_[0-9a-z]+)\]/)![1];
      const again = await req.executeTool!({ id: 'c2', name: 'create_document', arguments: { title: 'Second', markdown: '# x' } });
      assert.match(again.output, /already has its document/);
      return { text: 'Drafted the assessment spec: versioned questions, open risks.' };
    }
    const read = await req.executeTool!({ id: 'r1', name: 'read_document', arguments: { document_id: docId, section: 'Risks' } });
    const hash = read.output.match(/hash ([0-9a-f]{12})/)![1];
    await req.executeTool!({ id: 'e1', name: 'edit_document', arguments: { document_id: docId, section: 'Assessment engine > Risks',
      base_hash: hash, new_markdown: '## Risks\n- Re-scoring after rubric changes\n', summary: 'Added re-scoring risk' } });
    return { text: 'Added a re-scoring risk to the spec.' };
  });
  try {
    await t.say('@GPT design the assessment engine');
    const view1 = (await t.api(`/discussions/${t.discussion.id}`)).body;
    assert.equal(view1.document.title, 'Assessment spec');
    assert.equal(view1.document.headNumber, 1);
    const gptMsg = view1.messages.find((m: any) => m.authorKind === 'agent');
    assert.deepEqual(gptMsg.meta.documentEdits.map((e: any) => [e.title, e.number, e.created]), [['Assessment spec', 1, true]]);

    await t.say('@Claude review the risks');
    const view2 = (await t.api(`/discussions/${t.discussion.id}`)).body;
    assert.equal(view2.document.headNumber, 2);
    assert.equal(view2.document.approvedNumber, null);
    const claudeMsg = view2.messages.filter((m: any) => m.authorKind === 'agent').at(-1);
    assert.deepEqual(claudeMsg.meta.documentEdits.map((e: any) => [e.number, e.created]), [[2, false]]);

    // Every turn tells the model about the document; instructions say how to use it.
    const claudeReq = t.claude.calls[0].req;
    assert.match(claudeReq.input.at(-1)!.text, new RegExp(`Discussion document: "Assessment spec" \\[${docId}\\], v1 \\(draft, never approved\\)`));
    assert.match(claudeReq.instructions, /Do not paste the document's content into the chat/);
    assert.match(t.gpt.calls[0].req.input.at(-1)!.text, /Discussion document: none yet/);

    // Owner approves the version.
    const ver = (await t.api(`/documents/${docId}`)).body.head;
    await t.api(`/documents/${docId}/versions/${ver.id}/approve`, { method: 'POST', body: {} });
    assert.equal((await t.api(`/discussions/${t.discussion.id}`)).body.document.approvedNumber, 2);
  } finally { await t.close(); }
});

test('D2 + no parsing: the synthesizer proposes knowledge via tool calls (decision/question/disagreement only); End adds no model calls', async () => {
  const t = await boot(async (who, req) => {
    const last = req.input.at(-1)!.text;
    if (who === 'gpt' && last.includes('wrap-up')) {
      await req.executeTool!({ id: 'k1', name: 'propose_knowledge', arguments: { kind: 'decision', title: 'Use immutable question versions' } });
      await req.executeTool!({ id: 'k2', name: 'propose_knowledge', arguments: { kind: 'question', title: 'Partial credit rules?' } });
      const refused = await req.executeTool!({ id: 'k3', name: 'propose_knowledge', arguments: { kind: 'discovery', title: 'Scores stored with attempts' } });
      assert.match(refused.output, /only decision, question, disagreement/);
      return { text: '## Conclusions\n- Questions are versioned\n## Proposed decisions\n- Use immutable question versions' };
    }
    return { text: 'idea' };
  });
  try {
    await t.say('@GPT start');
    await t.say('/wrap');
    const before = t.gpt.calls.length + t.claude.calls.length;
    const end = (await t.api(`/discussions/${t.discussion.id}/end`, { method: 'POST', body: {} })).body;
    assert.equal(t.gpt.calls.length + t.claude.calls.length, before);
    assert.equal(end.knowledgeProposals, 2);
    const items = (await t.api(`/projects/${t.project.id}/knowledge`)).body.items;
    assert.deepEqual(items.map((i: any) => [i.kind, i.status]).sort(), [['decision', 'proposed'], ['question', 'proposed']]);

    // Approve all (bulk).
    const bulk = await t.api(`/projects/${t.project.id}/knowledge/bulk`, { method: 'POST', body: { ids: items.map((i: any) => i.id), status: 'approved' } });
    assert.equal(bulk.status, 200);
    assert.ok(bulk.body.items.every((i: any) => i.status === 'approved'));
  } finally { await t.close(); }
});

test('A3: new discussions without a topic get a date-and-time name', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    const d = (await t.api(`/groups/${t.group.id}/discussions`, { method: 'POST', body: { topic: '' } })).body;
    assert.match(d.topic, /^Discussion · \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2}$/);
    assert.match(t.discussion.topic, /^Discussion · /, 'the first discussion of a new group too');
  } finally { await t.close(); }
});
