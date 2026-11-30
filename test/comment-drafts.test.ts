import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommentDrafts, type CommentAnchor } from '../apps/web/src/shell/commentDrafts.ts';
import { DRAFTS_KEY, DRAFT_LIMITS } from '../apps/web/src/shell/draftStorage.ts';
import { utf8Bytes } from '../apps/web/src/shell/utf8.ts';

const at = (line: number, start = line, over: Partial<CommentAnchor> = {}): CommentAnchor => ({
  taskId: 't1',
  baseSha: 'b1',
  headSha: 'h1',
  file: 'a.ts',
  side: 'additions',
  lineStart: start,
  lineEnd: line,
  excerpt: `line ${start}-${line}`,
  ...over,
});

/** Windows of one browser: they share `localStorage`, and a write is announced to the others when `deliver` says so. */
function browser(initial: string | null = null) {
  let raw = initial;
  let ids = 0;
  let clock = 0;
  const windows: Array<{ drafts: ReturnType<typeof createCommentDrafts>; queue: Array<string | null>; failing: boolean }> = [];
  const open = () => {
    const self = { queue: [] as Array<string | null>, failing: false, drafts: null as never as ReturnType<typeof createCommentDrafts> };
    self.drafts = createCommentDrafts({
      storage: () => ({
        getItem: (key) => (key === DRAFTS_KEY ? raw : null),
        setItem: (key, value) => {
          assert.equal(key, DRAFTS_KEY);
          if (self.failing) throw new Error('QuotaExceededError');
          raw = value;
          for (const other of windows) if (other !== self) other.queue.push(value);
        },
      }),
      newId: () => `d${(ids += 1)}`,
      now: () => (clock += 1),
    });
    windows.push(self);
    return self;
  };
  return {
    open,
    get raw() {
      return raw;
    },
    stored: () => (raw === null ? null : (JSON.parse(raw) as { version: number; drafts: Array<{ id: string; body: string }>; removed: unknown[] })),
    /** Every announcement, until nothing more is written. */
    deliver: () => {
      let rounds = 0;
      while (windows.some((w) => w.queue.length > 0)) {
        assert.ok((rounds += 1) < 2_000, 'windows keep answering each other');
        for (const w of windows) {
          const next = w.queue.shift();
          if (next !== undefined) w.drafts.storageChanged(next);
        }
      }
    },
  };
}

const bodies = (drafts: ReturnType<typeof createCommentDrafts>, task = 't1') => drafts.list(task).map((d) => d.body);

// ---------------------------------------------------------------------------
// Anchors
// ---------------------------------------------------------------------------

test('a draft belongs to its exact lines of its exact diff, and keeps them', () => {
  const { drafts } = browser().open();
  const id = drafts.begin(at(5));
  drafts.edit(id, 'typed');
  assert.equal(drafts.begin(at(5)), id, 'the whole anchor matches: it is opened again');
  const others = [
    at(5, 3), // another range that ends on the same line
    at(5, 5, { headSha: 'h2' }),
    at(5, 5, { baseSha: 'b2' }),
    at(5, 5, { side: 'deletions' }),
    at(5, 5, { file: 'b.ts' }),
    at(5, 5, { excerpt: 'other text' }),
    at(6),
  ];
  for (const anchor of others) {
    const other = drafts.begin(anchor);
    assert.notEqual(other, id, JSON.stringify(anchor));
    assert.deepEqual([drafts.get(id)!.lineStart, drafts.get(id)!.excerpt, drafts.get(id)!.headSha, drafts.get(id)!.body], [5, 'line 5-5', 'h1', 'typed']);
  }
  assert.notEqual(drafts.begin(at(5, 5, { taskId: 't2' })), id);
  assert.deepEqual(bodies(drafts, 't2'), ['']);
});

test('a new editor on a line takes the place of an untouched one there, never of text', () => {
  const { drafts } = browser().open();
  drafts.begin(at(5));
  const range = drafts.begin(at(5, 3));
  assert.deepEqual(drafts.list('t1').map((d) => d.id), [range]);
  drafts.edit(range, 'x');
  drafts.begin(at(5));
  assert.deepEqual(drafts.list('t1').map((d) => [d.lineStart, d.body]), [[3, 'x'], [5, '']]);
});

test('a draft being saved cannot change; a failure keeps the text and says why', () => {
  const { drafts } = browser().open();
  const id = drafts.begin(at(5));
  assert.equal(drafts.send(id), null, 'nothing to send');
  drafts.edit(id, 'text');
  assert.equal(drafts.send(id)?.body, 'text');
  assert.equal(drafts.send(id), null, 'already being sent');
  drafts.edit(id, 'newer');
  assert.equal(drafts.get(id)!.body, 'text');
  drafts.discard(id);
  assert.equal(drafts.get(id)!.body, 'text', 'nor be discarded');
  drafts.failed(id, { message: 'boom', diffChanged: false });
  assert.deepEqual([drafts.get(id)!.error, drafts.get(id)!.saving], ['boom', false]);
  drafts.edit(id, 'newer');
  assert.equal(drafts.get(id)!.error, null);
  drafts.send(id);
  drafts.failed(id, { message: 'changed', diffChanged: true });
  drafts.edit(id, 'more text');
  assert.deepEqual([drafts.get(id)!.diffChanged, drafts.get(id)!.error], [true, null]);
  drafts.diffReloaded('t1', { baseSha: 'b1', headSha: 'h1' });
  assert.deepEqual([drafts.get(id)!.diffChanged, drafts.get(id)!.body], [false, 'more text']);
  drafts.send(id);
  drafts.saved(id);
  assert.deepEqual(drafts.list('t1'), []);
});

test('when another diff is shown, only untouched editors go', () => {
  const { drafts } = browser().open();
  drafts.begin(at(1));
  const typed = drafts.begin(at(2));
  drafts.edit(typed, 'x');
  const onNew = drafts.begin(at(3, 3, { headSha: 'h2' }));
  drafts.diffReloaded('t1', { baseSha: 'b1', headSha: 'h2' });
  assert.deepEqual(drafts.list('t1').map((d) => d.id), [typed, onNew]);
});

test('placing a draft on the shown diff starts a new one there with its text, unless something is written there', () => {
  const b = browser();
  const { drafts } = b.open();
  const old = drafts.begin(at(5));
  drafts.edit(old, 'typed');
  const placed = drafts.place(old, { baseSha: 'b1', headSha: 'h2' })!;
  assert.notEqual(placed, old);
  assert.equal(drafts.get(old), undefined);
  assert.deepEqual([drafts.get(placed)!.headSha, drafts.get(placed)!.body, drafts.get(placed)!.excerpt], ['h2', 'typed', 'line 5-5']);
  const other = drafts.begin(at(5));
  drafts.edit(other, 'second');
  assert.equal(drafts.place(other, { baseSha: 'b1', headSha: 'h2' }), null);
  assert.deepEqual(bodies(drafts), ['typed', 'second']);
  // An untouched editor there is no text.
  drafts.edit(placed, '');
  assert.notEqual(drafts.place(other, { baseSha: 'b1', headSha: 'h2' }), null);
  assert.deepEqual(bodies(drafts), ['second']);
  assert.deepEqual(b.stored()!.drafts.map((d) => d.body), ['second']);
});

// ---------------------------------------------------------------------------
// Kept
// ---------------------------------------------------------------------------

test('what was typed is there when the window opens again; untouched editors are not', () => {
  const b = browser();
  const { drafts } = b.open();
  drafts.begin(at(1));
  const id = drafts.begin(at(2));
  drafts.edit(id, 'kept');
  drafts.edit(drafts.begin(at(3, 3, { taskId: 't2' })), 'also');
  assert.equal(b.stored()!.version, 1);
  assert.deepEqual(b.stored()!.drafts.map((d) => d.body), ['kept', 'also']);
  const again = b.open().drafts;
  assert.deepEqual([bodies(again), bodies(again, 't2')], [['kept'], ['also']]);
  const { id: sameId, rev, ...draft } = again.list('t1')[0]!;
  assert.equal(sameId, id);
  assert.ok(rev > 0);
  assert.deepEqual(draft, { ...at(2), body: 'kept', begunAt: 2, saving: false, error: null, diffChanged: false });
});

test('emptied, saved and discarded drafts leave storage', () => {
  const b = browser();
  const { drafts } = b.open();
  const ids = [1, 2, 3].map((n) => drafts.begin(at(n)));
  for (const id of ids) drafts.edit(id, 'x');
  drafts.edit(ids[0]!, '  ');
  assert.equal(b.stored()!.drafts.length, 2);
  assert.equal(drafts.get(ids[0]!)!.body, '  ', 'the editor stays');
  drafts.send(ids[1]!);
  assert.equal(b.stored()!.drafts.length, 2, 'not before it is saved');
  drafts.saved(ids[1]!);
  drafts.discard(ids[2]!);
  assert.deepEqual(b.stored()!.drafts, []);
  assert.deepEqual(b.open().drafts.list('t1'), []);
});

test('storage that cannot be used, or holds something else, loses nothing that is typed here', () => {
  const b = browser();
  const w = b.open();
  w.failing = true;
  const id = w.drafts.begin(at(1));
  w.drafts.edit(id, 'typed');
  assert.deepEqual([bodies(w.drafts), b.raw], [['typed'], null]);
  assert.equal(w.drafts.isStored(id), false);
  w.failing = false;
  w.drafts.edit(id, 'typed more');
  assert.equal(w.drafts.isStored(id), true);

  for (const raw of ['nonsense', '{}', '{"version":1}', '{"version":1,"drafts":[{"id":5},null,{"id":"x","body":"y"}],"removed":[7]}', '[]']) {
    const other = browser(raw);
    const { drafts } = other.open();
    assert.deepEqual(drafts.list('t1'), [], raw);
    drafts.edit(drafts.begin(at(1)), 'x');
    assert.deepEqual(other.stored()!.drafts.map((d) => d.body), ['x'], raw);
  }
  // Written by a newer build: it is left alone.
  const newer = browser('{"version":2,"things":[1]}');
  const { drafts } = newer.open();
  const kept = drafts.begin(at(1));
  drafts.edit(kept, 'x');
  assert.deepEqual([bodies(drafts), newer.raw, drafts.isStored(kept)], [['x'], '{"version":2,"things":[1]}', false]);
});

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

test('at 200 typed drafts a new editor takes no text until one is saved or discarded; nothing typed is ever dropped', () => {
  const b = browser();
  const { drafts } = b.open();
  const ids: string[] = [];
  for (let n = 1; n <= DRAFT_LIMITS.maxDrafts; n++) {
    const id = drafts.begin(at(n, n, { taskId: `t${n % 60}` }));
    assert.equal(drafts.hasRoom(id), true, `${n}`);
    drafts.edit(id, `text ${n}`);
    ids.push(id);
  }
  const extra = drafts.begin(at(500));
  assert.equal(drafts.hasRoom(extra), false);
  drafts.edit(extra, 'refused');
  assert.equal(drafts.get(extra)!.body, '');
  assert.ok(ids.every((id, i) => drafts.get(id)!.body === `text ${i + 1}`));
  assert.equal(b.stored()!.drafts.length, 200);
  // The others can still be written on.
  drafts.edit(ids[0]!, 'changed');
  assert.equal(drafts.get(ids[0]!)!.body, 'changed');
  drafts.discard(ids[7]!);
  assert.equal(drafts.hasRoom(extra), true);
  drafts.edit(extra, 'now');
  assert.equal(drafts.get(extra)!.body, 'now');
});

test('at 1 MiB a new editor takes no text; what is typed beyond it stays here and says it is not kept', () => {
  const b = browser();
  const { drafts } = b.open();
  const ids: string[] = [];
  const wide = 'é'.repeat(4_000); // 8,000 bytes
  for (let n = 1; n <= DRAFT_LIMITS.maxDrafts; n++) {
    const id = drafts.begin(at(n, n, { excerpt: wide }));
    if (!drafts.hasRoom(id)) break;
    drafts.edit(id, n <= 5 ? 'short' : wide);
    ids.push(id);
  }
  assert.ok(ids.length > 30 && ids.length < 70, `${ids.length}`);
  assert.ok(utf8Bytes(b.raw!) <= DRAFT_LIMITS.maxBytes);
  for (const id of ids) drafts.edit(id, wide);
  assert.ok(ids.every((id) => drafts.get(id)!.body === wide), 'everything typed is still here');
  assert.ok(utf8Bytes(b.raw!) <= DRAFT_LIMITS.maxBytes, `${utf8Bytes(b.raw!)}`);
  const kept = new Map(b.stored()!.drafts.map((d) => [d.id, d.body]));
  assert.deepEqual([...kept.keys()].sort(), [...ids].sort(), 'what was stored is never taken out for something else');
  assert.deepEqual(ids.map((id) => drafts.isStored(id)), ids.map((id) => kept.get(id) === wide));
  assert.ok(ids.some((id) => !drafts.isStored(id)));
});

test('untouched editors are bounded; the oldest goes', () => {
  const { drafts } = browser().open();
  const typed = drafts.begin(at(1));
  drafts.edit(typed, 'x');
  for (let n = 2; n <= 200; n++) drafts.begin(at(n));
  assert.equal(drafts.list('t1').length, 1 + DRAFT_LIMITS.maxEmpty);
  assert.equal(drafts.get(typed)!.body, 'x');
});

test('utf8Bytes counts what the text takes as UTF-8', () => {
  for (const text of ['', 'abc', 'é', '漢字', '😀', 'a😀é漢', '\ud800', 'x\udc00']) assert.equal(utf8Bytes(text), new TextEncoder().encode(text).length, JSON.stringify(text));
});

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

test('windows follow each other draft by draft', () => {
  const b = browser();
  const [one, two] = [b.open(), b.open()];
  const id = one.drafts.begin(at(1));
  assert.deepEqual(bodies(two.drafts), [], 'an untouched editor is this window’s own');
  one.drafts.edit(id, 'a');
  b.deliver();
  assert.deepEqual(bodies(two.drafts), ['a']);
  two.drafts.edit(id, 'ab');
  b.deliver();
  assert.deepEqual(bodies(one.drafts), ['ab']);
  one.drafts.discard(id);
  b.deliver();
  assert.deepEqual([bodies(one.drafts), bodies(two.drafts), b.stored()!.drafts], [[], [], []]);
});

test('two windows writing at once lose nothing, whichever write comes last', () => {
  const b = browser();
  const [one, two] = [b.open(), b.open()];
  one.drafts.edit(one.drafts.begin(at(1)), 'first');
  two.drafts.edit(two.drafts.begin(at(2)), 'second');
  one.drafts.edit(one.drafts.begin(at(3)), 'third');
  b.deliver();
  assert.deepEqual(bodies(one.drafts), ['first', 'second', 'third']);
  assert.deepEqual(bodies(two.drafts), ['first', 'second', 'third']);
  assert.equal(b.stored()!.drafts.length, 3);
});

test('a write that was overwritten without being seen is written again', () => {
  const b = browser();
  const one = b.open();
  one.drafts.edit(one.drafts.begin(at(1)), 'mine');
  // Another window wrote before it had seen this one's write.
  one.drafts.storageChanged('{"version":1,"drafts":[],"removed":[]}');
  assert.deepEqual([bodies(one.drafts), b.stored()!.drafts.map((d) => d.body)], [['mine'], ['mine']]);
  one.drafts.storageChanged(null); // cleared
  assert.deepEqual(bodies(one.drafts), ['mine']);
});

test('saving or discarding in one window never takes newer text of another', () => {
  const b = browser();
  const [one, two] = [b.open(), b.open()];
  const id = one.drafts.begin(at(1));
  one.drafts.edit(id, 'sent');
  b.deliver();
  one.drafts.send(id);
  two.drafts.edit(id, 'sent, and more');
  b.deliver();
  one.drafts.saved(id);
  b.deliver();
  assert.deepEqual([bodies(one.drafts), bodies(two.drafts)], [['sent, and more'], ['sent, and more']]);
  assert.equal(one.drafts.get(id)!.saving, false);
  // Not heard of yet, discarded here: the other one's newer text stays.
  two.drafts.edit(id, 'typed meanwhile');
  one.drafts.discard(id);
  b.deliver();
  assert.deepEqual([bodies(one.drafts), bodies(two.drafts)], [['typed meanwhile'], ['typed meanwhile']]);
});

test('a draft being saved is not taken away by another window', () => {
  const b = browser();
  const [one, two] = [b.open(), b.open()];
  const id = one.drafts.begin(at(1));
  one.drafts.edit(id, 'text');
  b.deliver();
  one.drafts.send(id);
  two.drafts.discard(id);
  b.deliver();
  assert.deepEqual(bodies(one.drafts), ['text']);
  one.drafts.failed(id, { message: 'boom', diffChanged: false });
  assert.deepEqual([bodies(one.drafts), one.drafts.get(id)!.error], [['text'], 'boom']);
});

test('what one window emptied is gone in the other; its own editor stays open, and typing again brings it back', () => {
  const b = browser();
  const [one, two] = [b.open(), b.open()];
  const id = one.drafts.begin(at(1));
  one.drafts.edit(id, 'text');
  b.deliver();
  one.drafts.edit(id, '');
  b.deliver();
  assert.deepEqual([bodies(one.drafts), bodies(two.drafts)], [[''], []]);
  one.drafts.edit(id, 'again');
  b.deliver();
  assert.deepEqual([bodies(one.drafts), bodies(two.drafts)], [['again'], ['again']]);
});

test('both windows edit the same draft at once: they end with the same text', () => {
  const b = browser();
  const [one, two] = [b.open(), b.open()];
  const id = one.drafts.begin(at(1));
  one.drafts.edit(id, 'x');
  b.deliver();
  one.drafts.edit(id, 'x one');
  two.drafts.edit(id, 'x two');
  b.deliver();
  assert.equal(bodies(one.drafts)[0], bodies(two.drafts)[0]);
});

test('whatever three windows do, in whatever order they hear of it, they end with the same drafts and the last text typed', () => {
  for (let seed = 1; seed <= 400; seed++) {
    let state = seed;
    const random = (n: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * n);
    };
    const b = browser();
    const windows = [b.open(), b.open(), b.open()];
    for (let step = 0; step < 40; step++) {
      const w = windows[random(3)]!;
      const known = w.drafts.list('t1');
      const d = known[random(Math.max(1, known.length))];
      switch (random(7)) {
        case 0: {
          const id = w.drafts.begin(at(1 + random(30)));
          w.drafts.edit(id, `n${step}`);
          break;
        }
        case 1:
        case 2:
          if (d) w.drafts.edit(d.id, `e${step}`);
          break;
        case 3:
          if (d) w.drafts.edit(d.id, '');
          break;
        case 4:
          if (d) w.drafts.discard(d.id);
          break;
        case 5:
          if (d && w.drafts.send(d.id)) {
            if (random(2) === 0) w.drafts.saved(d.id);
            else w.drafts.failed(d.id, { message: 'x', diffChanged: false });
          }
          break;
        case 6: {
          const next = w.queue.shift();
          if (next !== undefined) w.drafts.storageChanged(next);
          break;
        }
      }
    }
    b.deliver();
    const w = windows[random(3)]!;
    const id = w.drafts.begin(at(100));
    w.drafts.edit(id, 'the last');
    b.deliver();
    const view = (x: (typeof windows)[number]) => x.drafts.list('t1').filter((d) => d.body.trim() !== '').map((d) => [d.id, d.rev, d.body]);
    assert.deepEqual(view(windows[0]!), view(windows[1]!), `seed ${seed}`);
    assert.deepEqual(view(windows[1]!), view(windows[2]!), `seed ${seed}`);
    assert.deepEqual(view(b.open()), view(windows[0]!), `seed ${seed}: stored`);
    assert.ok(view(windows[0]!).some(([i, , body]) => i === id && body === 'the last'), `seed ${seed}`);
  }
});

test('a list is stable until it changes', () => {
  const { drafts } = browser().open();
  const id = drafts.begin(at(1));
  const list = drafts.list('t1');
  assert.equal(drafts.list('t1'), list);
  drafts.begin(at(1, 1, { taskId: 't2' }));
  assert.equal(drafts.list('t1'), list);
  drafts.edit(id, 'x');
  assert.notEqual(drafts.list('t1'), list);
  assert.equal(drafts.list('none'), drafts.list('none'));
});
