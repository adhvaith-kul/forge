// A reply's activity in one line (web/src/activitySummary.ts), Claude Code's "Ran 2 commands, read 2 files ▸": built from
// explicit counts per label verb (server/core/activity.ts RunActivity.summaries), never from text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db/index.ts';
import { ActivityRecorder, RunActivity } from '../server/core/activity.ts';
import { label, VERBS } from '../server/core/toolLabel.ts';
import { summarize, summaryLine } from '../web/src/activitySummary.ts';
import type { ActivityEntry } from '../web/src/types.ts';

test('the line: each verb in first-use order through a fixed phrase table, failures after a dot, "Thought" when it only reasoned', () => {
  assert.equal(summaryLine({ tools: [['run', 2], ['read', 2]], failed: 0, reasoning: 1 }), 'Ran 2 commands, read 2 items');
  assert.equal(summaryLine({ tools: [['read', 1], ['edit', 1], ['search', 1]], failed: 0, reasoning: 0 }), 'Read 1 item, edited 1 item, searched once');
  assert.equal(summaryLine({ tools: [['search', 3], ['load', 1]], failed: 1, reasoning: 0 }), 'Searched 3 times, loaded 1 skill · 1 failed');
  assert.equal(summaryLine({ tools: [['use', 2]], failed: 0, reasoning: 0 }), 'Used 2 tools');
  assert.equal(summaryLine({ tools: [['some_new_verb', 1]], failed: 0, reasoning: 0 }), 'Used 1 tool', 'an unknown verb reads as a tool');
  assert.equal(summaryLine({ tools: [], failed: 0, reasoning: 2 }), 'Thought');
  assert.equal(summaryLine({ tools: [], failed: 0, reasoning: 0 }), '');
  assert.equal(summaryLine(undefined), '');
});

test('every verb a label can use has a phrase (no verb falls back silently)', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../web/src/activitySummary.ts', import.meta.url), 'utf8');
  for (const verb of Object.keys(VERBS)) assert.match(src, new RegExp(`\\b${verb}: \\[`), verb);
});

test('the server counts by stored label verb (first-use order), failures and reasoning; streamed entries count the same way', () => {
  const db = openDb(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');
  const store = new RunActivity(db);
  const describe = (c: { name: string }) => (c.name === 'Bash' ? label('run', { object: 'ls' }) : c.name === 'Read' ? label('read', { object: 'a' }) : label('edit', { object: 'b' }));
  const streamed: ActivityEntry[] = [];
  const rec = new ActivityRecorder({ store, runId: 'r1', emit: u => streamed.push(u as ActivityEntry), describe });
  rec.reasoning('thinking');
  rec.toolCall({ id: 'a', name: 'Read', arguments: {} }); rec.toolResult({ callId: 'a', output: 'x' });
  rec.toolCall({ id: 'b', name: 'Bash', arguments: {} }); rec.toolResult({ callId: 'b', output: 'x', isError: true });
  rec.toolCall({ id: 'c', name: 'Read', arguments: {} }); rec.toolResult({ callId: 'c', output: 'x' });
  rec.toolCall({ id: 'd', name: 'Bash', arguments: {} }); rec.toolResult({ callId: 'd', output: 'x' });
  rec.close();
  // A row recorded before labels existed counts as 'use'.
  store.insert('r2', 1, 'tool_call', { callId: 'z', name: 'old_tool', args: '{}' });
  const s = store.summaries(['r1', 'r2', 'none']);
  assert.deepEqual(s.r1, { tools: [['read', 2], ['run', 2]], failed: 1, reasoning: 1 });
  assert.deepEqual(s.r2, { tools: [['use', 1]], failed: 0, reasoning: 0 });
  assert.equal(s.none, undefined);
  assert.equal(summaryLine(s.r1), 'Read 2 items, ran 2 commands · 1 failed');
  assert.deepEqual(summarize(store.list('r1') as ActivityEntry[]), s.r1, 'the client counts loaded entries the same way');
  assert.deepEqual(store.summaries([]), {});
});
