// Phase 2 endpoints: review listing (D1) and atomic Finish (C2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './app-helpers.ts';

const SPEC = '# Spec\n\n## Data model\nQuestions are versioned.\n';

/** GPT drafts the document on its first turn; on a wrap-up it proposes two knowledge items. */
function script() {
  return async (who: 'gpt' | 'claude', req: any) => {
    const last = req.input.at(-1)!.text as string;
    if (who === 'gpt' && last.includes('wrap-up')) {
      await req.executeTool({ id: 'k1', name: 'propose_knowledge', arguments: { kind: 'decision', title: 'Versioned questions' } });
      await req.executeTool({ id: 'k2', name: 'propose_knowledge', arguments: { kind: 'question', title: 'Partial credit?' } });
      return { text: '## Conclusions\n- Versioned questions' };
    }
    if (who === 'gpt') {
      await req.executeTool({ id: 'c1', name: 'create_document', arguments: { title: 'Spec', markdown: SPEC } });
      return { text: 'Drafted the spec.' };
    }
    return { text: 'ok' };
  };
}

test('D1: review lists unapproved document versions and proposed knowledge, per project or discussion', async () => {
  const t = await boot(script());
  try {
    await t.say('@GPT draft it');
    await t.say('/wrap');
    const all = (await t.api(`/projects/${t.project.id}/review`)).body;
    assert.equal(all.count, 3);
    assert.equal(all.documents.length, 1);
    assert.equal(all.documents[0].head.number, 1);
    assert.equal(all.documents[0].approved, null);
    assert.equal(all.documents[0].document.discussionTopic, t.discussion.topic);
    assert.deepEqual(all.knowledge.map((k: any) => k.kind).sort(), ['decision', 'question']);
    const other = (await t.api(`/groups/${t.group.id}/discussions`, { method: 'POST', body: { topic: 'Other' } })).body;
    assert.equal((await t.api(`/projects/${t.project.id}/review?discussion=${other.id}`)).body.count, 0);
  } finally { await t.close(); }
});

test('C2: Finish applies only the ticked approvals atomically and ends nothing (chapters end only by New topic / Close chapter); unticked items stay proposed', async () => {
  const t = await boot(script());
  try {
    await t.say('@GPT draft it');
    await t.say('/wrap');
    const review = (await t.api(`/projects/${t.project.id}/review?discussion=${t.discussion.id}`)).body;
    const decision = review.knowledge.find((k: any) => k.kind === 'decision');
    const question = review.knowledge.find((k: any) => k.kind === 'question');

    // A bad version id rejects the whole request; nothing changes.
    const bad = await t.api(`/discussions/${t.discussion.id}/finish`, { method: 'POST', body: { approveKnowledge: [decision.id], approveVersionId: 'ver_nope' } });
    assert.equal(bad.status, 400);
    assert.equal((await t.api(`/knowledge/${decision.id}`)).body.item.status, 'proposed');
    assert.equal((await t.api(`/discussions/${t.discussion.id}`)).body.discussion.status, 'active');

    const res = await t.api(`/discussions/${t.discussion.id}/finish`, { method: 'POST',
      body: { approveKnowledge: [decision.id], approveVersionId: review.documents[0].head.id } });
    assert.equal(res.status, 200);
    assert.equal(res.body.discussion.status, 'active', 'Finish ends nothing');
    assert.equal(res.body.remaining, 1, 'the unticked question is still awaiting review');
    assert.equal((await t.api(`/knowledge/${decision.id}`)).body.item.status, 'approved');
    assert.equal((await t.api(`/knowledge/${question.id}`)).body.item.status, 'proposed');
    assert.equal((await t.api(`/discussions/${t.discussion.id}`)).body.document.approvedNumber, 1);
    assert.equal((await t.api(`/discussions/${t.discussion.id}/finish`, { method: 'POST', body: {} })).status, 200, 'Finish can be used again in the same chapter');
  } finally { await t.close(); }
});

test('a failed wrap-up is recorded on the discussion; a new wrap-up clears it', async () => {
  let fail = true;
  const t = await boot(async (who, req) => {
    if (req.input.at(-1)!.text.includes('wrap-up')) {
      if (fail) return { error: { code: 'usage_limit', message: 'You have hit your usage limit' } };
      return { text: '## Conclusions\n- done' };
    }
    return { text: 'ok' };
  });
  try {
    await t.say('@GPT hi');
    await t.say('/wrap');
    let d = (await t.api(`/discussions/${t.discussion.id}`)).body.discussion;
    assert.equal(d.status, 'active');
    assert.equal(d.synthesisMessageId, null);
    assert.equal(d.wrapError, 'You have hit your usage limit');
    fail = false;
    await t.api(`/discussions/${t.discussion.id}/wrap`, { method: 'POST', body: {} });
    await t.app.engine.waitIdle(t.discussion.id);
    d = (await t.api(`/discussions/${t.discussion.id}`)).body.discussion;
    assert.equal(d.wrapError, null);
    assert.ok(d.synthesisMessageId);
  } finally { await t.close(); }
});

test('source uploads emit sources.updated for live refresh', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  const seen: string[] = [];
  const unsub = t.app.bus.subscribe(e => { if (e.event.type === 'sources.updated') seen.push(e.event.projectId); });
  try {
    const res = await fetch(`http://127.0.0.1:${t.app.http.port}/api/projects/${t.project.id}/sources`, {
      method: 'POST', headers: { 'x-al-token': 'tok', 'content-type': 'application/octet-stream', 'x-filename': 'notes.md' },
      body: '# Notes\n\nHello world.',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [t.project.id]);
  } finally { unsub(); await t.close(); }
});
