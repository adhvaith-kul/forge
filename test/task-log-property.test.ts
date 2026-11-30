import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskEvent, TaskEventPage } from '#shared';
import { createTaskEvents } from '../apps/web/src/shell/taskEvents.ts';

// Every interleaving of a task's events being written, announced live, announcements being lost with the stream, the
// stream opening again, the server dropping the oldest events, and page requests being answered (with the log as it was
// when they were sent, or as it is when they are answered). Whatever happens, what is shown has no gap, and it ends
// with the whole log.

const PAGE = 2;

function event(seq: number): TaskEvent {
  return { id: `e${seq}`, projectId: 'p1', taskId: 't1', seq, run: 1, at: '2026-01-01T00:00:00.000Z', level: 'info', kind: 'log', text: '', data: {} };
}

type Op =
  | { op: 'open' }
  | { op: 'write' }
  | { op: 'announce' }
  | { op: 'drop' }
  | { op: 'reconnect' }
  /** The server keeps no more than the newest two. */
  | { op: 'trim' }
  /** `fresh`: the server read its log only now. */
  | { op: 'answer'; request: number; fresh: boolean };

interface Log {
  first: number;
  last: number;
}

interface Request {
  after: number;
  limit: number;
  /** The log when it was sent. */
  sent: Log;
  answer: (page: TaskEventPage) => void;
}

const flush = () => new Promise<void>((r) => setImmediate(r));

class World {
  written = 0;
  first = 1;
  trims = 0;
  /** Announced by the server, not yet received. */
  channel: number[] = [];
  received: number[] = [];
  connected = true;
  drops = 0;
  opened = false;
  requests: Request[] = [];
  readonly store = createTaskEvents(
    (_taskId, { after, limit }) => new Promise((answer) => this.requests.push({ after, limit, sent: this.log, answer })),
    { page: PAGE, maxTasks: 2 },
  );

  get log(): Log {
    return { first: this.first, last: this.written };
  }

  private page({ first, last }: Log, { after, limit }: Request): TaskEventPage {
    const from = Math.max(after + 1, first);
    const rest = Array.from({ length: Math.max(0, last - from + 1) }, (_, i) => event(from + i));
    return { events: rest.slice(0, limit), hasMore: rest.length > limit, firstSeq: last > 0 ? first : 0, lastSeq: last };
  }

  async step(op: Op): Promise<void> {
    switch (op.op) {
      case 'open':
        this.opened = true;
        void this.store.open('t1');
        break;
      case 'write':
        this.written += 1;
        if (this.connected) this.channel.push(this.written);
        break;
      case 'announce': {
        const seq = this.channel.shift()!;
        this.received.push(seq);
        this.store.onEvent(event(seq));
        break;
      }
      case 'drop':
        this.connected = false;
        this.channel = [];
        this.drops += 1;
        break;
      case 'trim':
        this.first = this.written - 1;
        this.trims += 1;
        break;
      case 'reconnect':
        this.connected = true;
        this.store.reopened();
        break;
      case 'answer': {
        const [request] = this.requests.splice(op.request, 1);
        request!.answer(this.page(op.fresh ? this.log : request!.sent, request!));
        await flush();
        break;
      }
    }
    await flush();
  }

  /** What may happen next. */
  choices(events: number, drops: number, trims: number): Op[] {
    const out: Op[] = [];
    if (!this.opened) out.push({ op: 'open' });
    if (this.written < events) out.push({ op: 'write' });
    if (this.channel.length > 0) out.push({ op: 'announce' });
    if (this.connected && this.drops < drops && this.opened) out.push({ op: 'drop' });
    if (!this.connected) out.push({ op: 'reconnect' });
    if (this.trims < trims && this.written - 1 > this.first) out.push({ op: 'trim' });
    this.requests.forEach((r, request) => {
      out.push({ op: 'answer', request, fresh: true });
      if (r.sent.last !== this.written || r.sent.first !== this.first) out.push({ op: 'answer', request, fresh: false });
    });
    return out;
  }

  get seqs(): number[] {
    return this.store.get('t1').events.map((e) => e.seq);
  }

  /** Two worlds that look the same from here on. */
  key(): string {
    const { loaded, complete, loadingOlder } = this.store.get('t1');
    const ahead = this.received.filter((s) => s > (this.seqs.at(-1) ?? 0));
    return JSON.stringify([
      this.log, this.trims, this.channel, this.connected, this.drops, this.opened, this.requests.map((r) => [r.after, r.sent]),
      this.seqs, ahead, loaded, complete, loadingOlder,
    ]);
  }

  check(trail: string): void {
    const { seqs } = this;
    const { complete, loaded } = this.store.get('t1');
    seqs.forEach((s, i) => assert.equal(s, seqs[0]! + i, `a gap is shown: ${seqs} after ${trail}`));
    if (loaded && complete && seqs.length > 0) assert.ok(seqs[0]! <= this.first, `shown as complete without its start: ${seqs} after ${trail}`);
    // A complete, empty log says that nothing has happened: nothing may be waiting for what is before it.
    if (loaded && complete && seqs.length === 0) assert.ok(this.requests.length > 0 || !this.received.length, `events are held back for ever after ${trail}`);
  }
}

async function replay(trail: Op[]): Promise<World> {
  const world = new World();
  for (const op of trail) await world.step(op);
  return world;
}

const name = (op: Op) => (op.op === 'answer' ? `answer#${op.request}${op.fresh ? '' : ' (as sent)'}` : op.op);

/** Walks every interleaving; equal worlds are walked once. Returns how many there are. */
async function explore(events: number, drops: number, trims: number): Promise<number> {
  const seen = new Set<string>();
  const open: Op[][] = [[]];
  while (open.length > 0) {
    const trail = open.pop()!;
    const world = await replay(trail);
    const key = world.key();
    if (seen.has(key)) continue;
    seen.add(key);
    const told = trail.map(name).join(', ');
    world.check(told);
    const choices = world.choices(events, drops, trims);
    assert.ok(trail.length < 80, `does not settle: ${told}`);
    if (choices.length > 0) {
      for (const op of choices) open.push([...trail, op]);
      continue;
    }
    // Nothing is left to happen: the newest events are there, and asking for the older ones gives all of them.
    assert.equal(world.seqs.at(-1) ?? 0, events, `ends at ${world.seqs} of ${events} after ${told}`);
    const all = world.store.loadAll('t1');
    await flush();
    for (let i = 0; i < 40 && world.requests.length > 0; i++) await world.step({ op: 'answer', request: 0, fresh: true });
    await all;
    // Older events than the server keeps may still be shown.
    const start = trims === 0 ? 1 : (world.seqs[0] ?? 1);
    assert.deepEqual(world.seqs, Array.from({ length: events === 0 ? 0 : events - start + 1 }, (_, i) => start + i), `after ${told}`);
    const { loaded, complete, error } = world.store.get('t1');
    assert.deepEqual([loaded, complete, error], [true, true, null], `after ${told}`);
  }
  return seen.size;
}

for (let events = 0; events <= 6; events++) {
  test(`every interleaving of a log of ${events} events ends complete`, async () => {
    const states = await explore(events, 2, 0);
    assert.ok(states > events, `${states} states`);
  });
}

for (const events of [3, 4, 5]) {
  test(`every interleaving of a log of ${events} events that drops its oldest ends complete`, async () => {
    await explore(events, 1, 1);
  });
}
