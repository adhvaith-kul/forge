import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './app-helpers.ts';
import { openDb } from '../server/db/index.ts';
import { ARG_FIELD_CHARS, ActivityRecorder, RunActivity, RUN_ACTIVITY_CHARS, type ActivityUpdate } from '../server/core/activity.ts';
import { readableReasoning } from '../server/providers/openrouter/adapter.ts';

test('a reply streams and keeps its activity: reasoning, tool calls and results, in order; never sent back as context', async () => {
  const t = await boot((who, req) => {
    const last = req.input.at(-1)!.text;
    if (who === 'gpt' && last.includes('plan it')) {
      return { reasoning: ['Reading ', 'the roadmap first.'], toolCalls: [{ name: 'roadmap_read', arguments: {} }], text: 'Planned.' };
    }
    return { text: 'ok' };
  });
  const live: ActivityUpdate[] = [];
  t.app.bus.subscribe(e => { if (e.event.type === 'run.activity') live.push(e.event.update); });
  try {
    await t.say('@GPT plan it');
    const view = (await t.api(`/discussions/${t.discussion.id}`)).body;
    const reply = view.messages.find((m: any) => m.authorKind === 'agent');
    assert.equal(reply.text, 'Planned.');
    // Live: an empty reasoning entry, two appended deltas, then the tool call and its result.
    assert.deepEqual(live.map(u => [u.seq, u.kind, u.append ?? false]),
      [[1, 'reasoning', false], [1, 'reasoning', true], [1, 'reasoning', true], [2, 'tool_call', false], [3, 'tool_result', false]]);
    // Stored: reasoning coalesced into one entry; listed by run; counted per run in the discussion view.
    const act = (await t.api(`/runs/${reply.runId}/activity`)).body.entries;
    assert.deepEqual(act.map((e: any) => [e.seq, e.kind]), [[1, 'reasoning'], [2, 'tool_call'], [3, 'tool_result']]);
    assert.equal(act[0].text, 'Reading the roadmap first.');
    assert.equal(act[1].name, 'roadmap_read');
    assert.deepEqual(act[1].input, {});
    assert.deepEqual([act[1].label.verb, act[1].label.object], ['read', 'roadmap'], 'labelled from the tool\'s describe()');
    assert.equal(act[2].ok, true);
    assert.equal(act[2].callId, act[1].callId);
    assert.equal(view.activity[reply.runId], 3);
    assert.deepEqual((await t.api(`/runs/${reply.runId}/activity?after=2`)).body.entries.map((e: any) => e.seq), [3]);
    // The next turn's context carries the reply, never its reasoning.
    await t.say('@GPT and next?');
    const ctx = t.gpt.calls.at(-1)!.req;
    assert.ok(!JSON.stringify(ctx.input).includes('Reading the roadmap first'), 'activity is display only');
    assert.ok(!ctx.instructions.includes('Reading the roadmap first'));
  } finally { await t.close(); }
});

test('a failed reply keeps its activity (e.g. the tool limit), so the owner sees where it went', async () => {
  const t = await boot(() => ({ reasoning: ['Adding items.'], toolCalls: [{ name: 'roadmap_read', arguments: {} }], error: { code: 'tool_rounds_exceeded', message: 'limit' } }));
  try {
    await t.say('@GPT go');
    const reply = (await t.api(`/discussions/${t.discussion.id}`)).body.messages.find((m: any) => m.authorKind === 'agent');
    assert.equal(reply.status, 'failed');
    const act = (await t.api(`/runs/${reply.runId}/activity`)).body.entries;
    assert.deepEqual(act.map((e: any) => e.kind), ['reasoning', 'tool_call', 'tool_result']);
    assert.equal(act[0].text, 'Adding items.');
  } finally { await t.close(); }
});

test('activity is capped per run with one explicit truncated entry; reasoning is written through on close', () => {
  const db = openDb(':memory:');
  db.exec(`INSERT INTO projects (id, name, description, instructions, created_at) VALUES ('p','P','','','x')`);
  const store = new RunActivity(db);
  // run_activity references runs(id); a bare row is enough for this unit test.
  db.exec('PRAGMA foreign_keys = OFF');
  const shown: ActivityUpdate[] = [];
  let now = 0;
  const rec = new ActivityRecorder({ store, runId: 'r1', emit: u => shown.push(u), flushMs: 1000, now: () => now });
  rec.reasoning('a'.repeat(10));
  assert.equal(store.list('r1')[0].text, '', 'not yet flushed');
  now = 2000; rec.reasoning('b');
  assert.equal(store.list('r1')[0].text, 'a'.repeat(10) + 'b', 'flushed after flushMs');
  rec.toolCall({ id: 'c1', name: 'edit_document', arguments: { text: 'x'.repeat(ARG_FIELD_CHARS + 1) } });
  assert.equal((store.list('r1')[1].input as { text: string }).text.length, ARG_FIELD_CHARS, 'each argument field capped');
  assert.deepEqual(store.list('r1')[1].cut, { text: ARG_FIELD_CHARS + 1 });
  rec.reasoning('z'.repeat(RUN_ACTIVITY_CHARS));
  rec.toolResult({ callId: 'c1', output: 'after the cap' });
  const all = store.list('r1');
  assert.equal(all.at(-1)!.kind, 'truncated');
  assert.equal(all.filter(e => e.kind === 'truncated').length, 1);
  assert.ok(!all.some(e => e.kind === 'tool_result'), 'nothing stored after the cap');
  assert.equal(store.count('r1'), all.length - 1, 'the marker is not counted as activity');
  rec.close();
});

test('OpenRouter reasoning: the plain reasoning delta, else readable reasoning_details; encrypted parts are skipped', () => {
  assert.equal(readableReasoning({ reasoning: 'thinking…', reasoning_details: [{ type: 'reasoning.text', text: 'dup' }] }), 'thinking…');
  assert.equal(readableReasoning({ reasoning_details: [{ type: 'reasoning.text', text: 'a' }, { type: 'reasoning.summary', summary: 'b' }, { type: 'reasoning.encrypted', data: 'x' }] }), 'ab');
  assert.equal(readableReasoning({ content: 'hi' }), '');
});

test('tool-round limit: a per-group setting (1–500, default 40) used for every reply; Settings → Defaults fills new groups', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    assert.equal(t.group.maxToolRounds, 40);
    await t.say('@GPT hi');
    assert.equal(t.gpt.calls.at(-1)!.req.maxToolRounds, 40);
    assert.equal((await t.api(`/groups/${t.group.id}`, { method: 'PATCH', body: { maxToolRounds: 0 } })).status, 400);
    assert.equal((await t.api(`/groups/${t.group.id}`, { method: 'PATCH', body: { maxToolRounds: 501 } })).status, 400);
    assert.equal((await t.api(`/groups/${t.group.id}`, { method: 'PATCH', body: { maxToolRounds: 2.5 } })).status, 400);
    assert.equal((await t.api(`/groups/${t.group.id}`, { method: 'PATCH', body: { maxToolRounds: 12 } })).body.group.maxToolRounds, 12);
    await t.say('@GPT again');
    assert.equal(t.gpt.calls.at(-1)!.req.maxToolRounds, 12, 'the group value reaches the provider');
    // Defaults: copied into new groups only.
    assert.equal((await t.api('/settings/defaults/discussions', { method: 'PATCH', body: { maxToolRounds: 600 } })).status, 400);
    assert.equal((await t.api('/settings/defaults/discussions', { method: 'PATCH', body: { maxToolRounds: 80 } })).status, 200);
    const g2 = (await t.api(`/projects/${t.project.id}/groups`, { method: 'POST', body: { name: 'Later', participants: [] } })).body.group;
    assert.equal(g2.maxToolRounds, 80);
    assert.equal((await t.api(`/groups/${t.group.id}`)).body.group.maxToolRounds, 12, 'existing groups unchanged');
    const g3 = (await t.api(`/projects/${t.project.id}/groups`, { method: 'POST', body: { name: 'Explicit', participants: [], maxToolRounds: 5 } })).body.group;
    assert.equal(g3.maxToolRounds, 5);
  } finally { await t.close(); }
});
