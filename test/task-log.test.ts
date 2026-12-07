import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskEvent, TaskEventPage } from '#shared';
import { createTaskEvents } from '../apps/web/src/shell/taskEvents.ts';
import { logRows } from '../apps/web/src/pr/runLog.ts';
import { RunLog } from '../packages/build/src/run-log.ts';
import { openDatabase, Store } from '#store';

const tick = () => new Promise((r) => setImmediate(r));

function event(seq: number, taskId = 't1'): TaskEvent {
  return { id: `e${taskId}${seq}`, projectId: 'p1', taskId, seq, run: 1, at: '2026-01-01T00:00:00.000Z', level: 'info', kind: 'log', text: `line ${seq}`, data: {} };
}

/** A server log, whose answers can be held back and are released in any order. */
function server(initial: number, page = 10) {
  let events = Array.from({ length: initial }, (_, i) => event(i + 1));
  const calls: Array<{ taskId: string; after: number; limit: number }> = [];
  const held: Array<() => void> = [];
  let hold = false;
  let failing = false;
  const answer = (after: number, limit: number): TaskEventPage => {
    const rest = events.filter((e) => e.seq > after);
    return { events: rest.slice(0, limit), hasMore: rest.length > limit, firstSeq: events[0]?.seq ?? 0, lastSeq: events.at(-1)?.seq ?? 0 };
  };
  const store = createTaskEvents(
    async (taskId, { after, limit }) => {
      calls.push({ taskId, after, limit });
      const result = answer(after, limit); // read when the server handles it, answered when released
      const fail = failing;
      if (hold) await new Promise<void>((resolve) => held.push(resolve));
      if (fail) throw new Error('boom');
      return result;
    },
    { page, maxTasks: 3 },
  );
  return {
    store,
    calls,
    held,
    /** Adds events on the server; returns them as the live events they cause. */
    add: (n: number) => {
      const from = (events.at(-1)?.seq ?? 0) + 1;
      const added = Array.from({ length: n }, (_, i) => event(from + i));
      events = [...events, ...added];
      return added;
    },
    trimTo: (first: number) => {
      events = events.filter((e) => e.seq >= first);
    },
    replace: (n: number) => {
      events = Array.from({ length: n }, (_, i) => event(i + 1));
    },
    setHold: (v: boolean) => {
      hold = v;
    },
    setFailing: (v: boolean) => {
      failing = v;
    },
  };
}

const seqs = (s: ReturnType<typeof server>) => s.store.get('t1').events.map((e) => e.seq);
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

test('a short log is loaded whole with one request', async () => {
  const s = server(7);
  await s.store.open('t1');
  assert.deepEqual(seqs(s), range(1, 7));
  assert.equal(s.store.get('t1').complete, true);
  assert.equal(s.calls.length, 1);
  await s.store.open('t1');
  assert.equal(s.calls.length, 1, 'opening it again asks for nothing');
});

test('a long log starts with its newest page; older pages come on request until it is complete', async () => {
  const s = server(35);
  await s.store.open('t1');
  assert.deepEqual(seqs(s), range(26, 35));
  assert.equal(s.store.get('t1').complete, false);
  await Promise.all([s.store.loadOlder('t1'), s.store.loadOlder('t1')]);
  assert.deepEqual(seqs(s), range(16, 35), 'two requests at once load one page');
  await s.store.loadAll('t1');
  assert.deepEqual(seqs(s), range(1, 35));
  assert.equal(s.store.get('t1').complete, true);
  const before = s.calls.length;
  await s.store.loadOlder('t1');
  assert.equal(s.calls.length, before, 'a complete log is not asked for more');
});

test('an empty log is complete, and its first live event is shown', async () => {
  const s = server(0);
  await s.store.open('t1');
  assert.deepEqual([s.store.get('t1').loaded, s.store.get('t1').complete], [true, true]);
  for (const e of s.add(2)) s.store.onEvent(e);
  assert.deepEqual(seqs(s), [1, 2]);
});

test('an empty log knows its first event: a later one waits for those before it', async () => {
  const s = server(0);
  await s.store.open('t1');
  const added = s.add(3);
  s.store.onEvent(added[2]!); // 3 first
  assert.deepEqual(seqs(s), [], 'nothing is shown past the gap');
  await tick();
  assert.deepEqual(seqs(s), [1, 2, 3]);
  assert.equal(s.store.get('t1').complete, true);
});

test('what was missed while the first page was on its way is loaded after it', async () => {
  const s = server(2);
  s.setHold(true);
  const opening = s.store.open('t1'); // read with 1, 2
  s.add(1); // announced to nobody: the stream was down
  s.store.reopened();
  s.setHold(false);
  s.held.splice(0).forEach((r) => r());
  await opening;
  await tick();
  assert.deepEqual(seqs(s), [1, 2, 3]);
});

test('an older page is complete only where the server keeps nothing older', async () => {
  const s = server(35);
  await s.store.open('t1'); // 26..35
  s.trimTo(20);
  await s.store.loadOlder('t1');
  assert.deepEqual([seqs(s), s.store.get('t1').complete], [range(20, 35), true]);
  const t = server(35);
  await t.store.open('t1');
  t.trimTo(30);
  await t.store.loadOlder('t1');
  assert.deepEqual([seqs(t), t.store.get('t1').complete], [range(26, 35), true], 'what was seen stays');
});

test('live events are merged by seq: repeated ones change nothing, and ones of tasks never opened are ignored', async () => {
  const s = server(3);
  await s.store.open('t1');
  const [four] = s.add(1);
  s.store.onEvent(four!);
  const log = s.store.get('t1');
  s.store.onEvent(four!);
  s.store.onEvent(event(2));
  assert.equal(s.store.get('t1'), log);
  assert.deepEqual(seqs(s), range(1, 4));
  s.store.onEvent(event(1, 'other'));
  assert.deepEqual(s.store.get('other').events, []);
});

test('a gap in seq loads what is missing and keeps the events that came early', async () => {
  const s = server(3);
  await s.store.open('t1');
  const added = s.add(4); // 4..7
  s.store.onEvent(added[3]!); // 7 first
  assert.deepEqual(seqs(s), range(1, 3), 'nothing is shown past the gap');
  await tick();
  assert.deepEqual(seqs(s), range(1, 7));
  assert.equal(s.calls.at(-1)!.after, 3);
});

test('events that arrive while the first page is loading are not lost, and a held page never hides newer ones', async () => {
  const s = server(3);
  s.setHold(true);
  const opening = s.store.open('t1');
  for (const e of s.add(2)) s.store.onEvent(e); // the held answer has 1..3
  s.setHold(false);
  s.held.splice(0).forEach((r) => r());
  await opening;
  await tick();
  assert.deepEqual(seqs(s), range(1, 5));
});

test('answers out of order: an older page that arrives after live events and a reload merges', async () => {
  const s = server(25);
  await s.store.open('t1'); // 16..25
  s.setHold(true);
  const older = s.store.loadOlder('t1'); // 6..15, held
  s.store.reopened(); // newer, held
  const [live] = s.add(1);
  s.store.onEvent(live!);
  assert.deepEqual(seqs(s), range(16, 26));
  s.setHold(false);
  s.held.splice(0).reverse().forEach((r) => r());
  await older;
  await tick();
  assert.deepEqual(seqs(s), range(6, 26));
});

test('the stream opening again loads what came meanwhile, over several pages', async () => {
  const s = server(5);
  await s.store.open('t1');
  s.add(23);
  s.store.reopened();
  await tick();
  await tick();
  await tick();
  await tick();
  assert.deepEqual(seqs(s), range(1, 28));
});

test('a log the server trimmed beyond what was seen starts again at what is left', async () => {
  const s = server(5);
  await s.store.open('t1');
  s.add(10);
  s.trimTo(9);
  s.store.reopened();
  await tick();
  await tick();
  assert.deepEqual(seqs(s), range(9, 15));
  assert.equal(s.store.get('t1').complete, true);
});

test('a log that starts over replaces the old one', async () => {
  const s = server(9);
  await s.store.open('t1');
  s.replace(2);
  s.store.reopened();
  await tick();
  await tick();
  assert.deepEqual(seqs(s), [1, 2]);
});

test('a failed load says why, keeps what is there, and can be tried again', async () => {
  const s = server(25);
  await s.store.open('t1');
  s.setFailing(true);
  await s.store.loadAll('t1');
  assert.equal(s.store.get('t1').error, 'boom');
  assert.equal(s.store.get('t1').loadingOlder, false);
  assert.deepEqual(seqs(s), range(16, 25));
  s.setFailing(false);
  await s.store.loadAll('t1');
  assert.equal(s.store.get('t1').error, null);
  assert.deepEqual(seqs(s), range(1, 25));

  // A failure on the way to newer events is tried again by itself.
  s.add(2);
  s.setFailing(true);
  s.store.reopened();
  await tick();
  assert.equal(s.store.get('t1').error, 'boom');
  s.setFailing(false);
  await s.store.retry('t1');
  assert.deepEqual([s.store.get('t1').error, seqs(s).at(-1)], [null, 27]);

  const first = server(2);
  first.setFailing(true);
  await first.store.open('t1');
  assert.deepEqual([first.store.get('t1').loaded, first.store.get('t1').error], [false, 'boom']);
  first.setFailing(false);
  await first.store.retry('t1');
  assert.deepEqual(seqs(first), [1, 2]);
});

test('at most maxTasks logs are kept; the one opened longest ago goes first', async () => {
  const s = server(2);
  for (const id of ['t1', 't2', 't3', 't1', 't4']) await s.store.open(id);
  assert.equal(s.store.get('t2').loaded, false);
  assert.equal(s.store.get('t1').loaded, true);
});

test('the run log keeps the worker\'s reasoning apart from its text, and each tool call with its input, output and status', () => {
  const store = new Store(openDatabase(':memory:'));
  const project = store.createProject({ name: 'Log', repoPath: '/tmp/al-log' });
  const task = store.createTask({ projectId: project.id, title: 'Log it' });
  const emitted: TaskEvent[] = [];
  const log = new RunLog({ store, taskId: task.id, run: 1, emit: (e) => emitted.push(e) });
  log.thought('Let me ');
  log.thought('look.');
  log.tool({ phase: 'start', name: 'Read a.ts', id: 'r1', kind: 'read', input: { path: 'a.ts' } });
  log.tool({ phase: 'end', name: 'Read a.ts', id: 'r1', kind: 'read', input: { path: 'a.ts' }, output: 'x'.repeat(5_000), status: 'completed' });
  log.text('Reading ');
  log.thought('Hmm.');
  log.text('done.');
  log.tool({ phase: 'start', name: 'Edit', id: 'e1', kind: 'edit' });
  log.tool({ phase: 'end', name: 'Edit', id: 'e1', kind: 'edit', status: 'cancelled' });
  log.endAgent();
  log.thought('too late');

  assert.deepEqual(
    emitted.map((e) => [e.kind, e.kind === 'tool' ? `${e.data.phase}:${e.data.status ?? ''}` : e.text, e.level]),
    [
      ['agent_thought', 'Let me look.', 'info'],
      ['tool', 'start:', 'info'],
      ['tool', 'end:completed', 'info'],
      ['agent_text', 'Reading ', 'info'],
      ['agent_thought', 'Hmm.', 'info'],
      ['agent_text', 'done.', 'info'],
      ['tool', 'start:', 'info'],
      ['tool', 'end:cancelled', 'warn'],
    ],
  );
  const end = emitted[2]!;
  assert.ok(end.kind === 'tool');
  assert.equal(end.data.input, '{"path":"a.ts"}');
  assert.equal(end.data.output!.length, 2_000, 'bounded');
  // What is stored reads back the same.
  assert.deepEqual(store.taskEvents.page(task.id, { after: 0, limit: 100 }).events, emitted);

  const rows = logRows(emitted).filter((r) => r.type === 'event').map((r) => (r.type === 'event' ? r.text.split('\n')[0] : ''));
  assert.deepEqual(rows, ['Thinking: Let me look.', 'Read a.ts started', 'Read a.ts finished', 'Reading ', 'Thinking: Hmm.', 'done.', 'Edit started', 'Edit cancelled']);
  const started = logRows(emitted).find((r) => r.type === 'event' && r.text.startsWith('Read a.ts started'));
  assert.ok(started?.type === 'event' && started.text === 'Read a.ts started\n{"path":"a.ts"}', 'a start shows its input');
});
