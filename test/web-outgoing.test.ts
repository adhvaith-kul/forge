import assert from 'node:assert/strict';
import test from 'node:test';
import type { ComposerAttachment } from '@namay-foundry/chat/attachments';
import type { Initiative, MessageAttachment, SideChat, StudioMessage, Turn } from '#shared';
import { SILENT, announceReply, createAnnouncer } from '../apps/web/src/shell/announcements.ts';
import { createCallSeqs } from '../apps/web/src/shell/callSeqs.ts';
import { ATTACHMENT_LIMITS } from '#shared';
import { createAttachmentKeeper } from '../apps/web/src/shell/attachmentKeeper.ts';
import { SOURCE_LEASE_MS, type AttachmentSources } from '../apps/web/src/shell/attachmentSources.ts';
import {
  ATTACHMENT_GONE,
  ATTACHMENTS_PREFIX,
  attachmentKey,
  attachmentSendBlock,
  createComposerAttachments,
} from '../apps/web/src/shell/composerAttachments.ts';
import { DRAFT_PREFIX, OLD_DRAFTS_KEY, createComposerDrafts, parseDraft, type SavedDraft } from '../apps/web/src/shell/composerDrafts.ts';
import {
  OLD_OUTGOING_KEY,
  OUTGOING_PREFIX,
  UNAVAILABLE_NOTICE,
  createOutgoing,
  orphanId,
  parseEntry,
  parseOldOutgoing,
  type OutgoingEntry,
} from '../apps/web/src/shell/outgoing.ts';
import { createStudioRequests } from '../apps/web/src/shell/studioRequests.ts';
import { createUnsentThreads } from '../apps/web/src/shell/unsentThreads.ts';
import { createVerificationDrafts } from '../apps/web/src/shell/verificationDrafts.ts';

// ---------------------------------------------------------------------------
// Windows of one browser profile: one storage, whose events reach the other windows (later)
// ---------------------------------------------------------------------------

interface Win {
  drafts: ReturnType<typeof createComposerDrafts>;
  outgoing: ReturnType<typeof createOutgoing>;
  threads: ReturnType<typeof createUnsentThreads>;
  attachments: ReturnType<typeof createComposerAttachments>;
}

/** An upload the test answers: with the attachment the server keeps (`done`), or not (`fail`). */
interface FakeUpload {
  readonly name: string;
  /** What is uploaded (its text, its file). */
  readonly item: ComposerAttachment;
  readonly signal: AbortSignal;
  readonly done: (a: MessageAttachment) => Promise<void>;
  readonly fail: (message: string) => Promise<void>;
}

/** What the sources store keeps of a file: its bytes and times. */
interface KeptSource {
  readonly file: Blob;
  readonly storedAt: number;
  readonly releasedAt?: number;
}
type SourceCall = keyof AttachmentSources;

/**
 * IndexedDB as the store uses it: a map of sources, every call answered later; `refuse`: which calls fail; `wait`:
 * which calls wait until the test lets them go (`go`).
 */
function fakeSources({ refuse = () => false, wait = () => false }: { refuse?: (call: SourceCall) => boolean; wait?: (call: SourceCall) => boolean } = {}) {
  const kept = new Map<string, KeptSource>();
  const held: Array<() => void> = [];
  const later = <T>(call: SourceCall, run: () => T) =>
    new Promise<T>((resolve, reject) => {
      const answer = () => setImmediate(() => (refuse(call) ? reject(new Error('IndexedDB failed')) : resolve(run())));
      if (wait(call)) held.push(answer);
      else answer();
    });
  const change = (id: string, next: (k: KeptSource) => KeptSource | null) => {
    const k = kept.get(id);
    if (k === undefined) return;
    const to = next(k);
    if (to === null) kept.delete(id);
    else kept.set(id, to);
  };
  const sources: AttachmentSources = {
    put: (id, file, at) => later('put', () => void kept.set(id, { file, storedAt: at })),
    get: (id) => later('get', () => kept.get(id)?.file),
    release: (id, at) => later('release', () => change(id, (k) => ({ ...k, releasedAt: at }))),
    hold: (id, at) => later('hold', () => change(id, (k) => ({ file: k.file, storedAt: at }))),
    list: () => later('list', () => [...kept].map(([id, k]) => ({ id, storedAt: k.storedAt, ...(k.releasedAt !== undefined ? { releasedAt: k.releasedAt } : {}) }))),
    collect: (id, before) => later('collect', () => change(id, (k) => ((k.releasedAt ?? k.storedAt) < before ? null : k))),
  };
  /** Lets the held calls go, in order. */
  const go = () => held.splice(0).forEach((answer) => answer());
  return { kept, sources, go };
}

/**
 * `processes`: each window is its own, and reads what another one wrote only once it hears of it. `sources`: where
 * files keep their bytes (IndexedDB).
 */
function browser({ processes = false, sources }: { processes?: boolean; sources?: AttachmentSources } = {}) {
  const items = new Map<string, string>();
  const windows: Array<{ self: Win; view: Map<string, string> }> = [];
  let events: Array<() => void> = [];
  /** Which writes storage refuses (a quota). */
  let blocked: (key: string) => boolean = () => false;
  let clock = 1_000;
  /** Uploads in flight, in every window. */
  const uploads: FakeUpload[] = [];
  /** Every write to storage, in order. */
  const calls: string[] = [];

  function open(): Win {
    const view = processes ? new Map(items) : items;
    const drafts = createComposerDrafts(() => ++clock);
    const attachments = createComposerAttachments({
      upload: (item, signal) =>
        new Promise((resolve, reject) => {
          const tick = () => new Promise<void>((r) => setImmediate(r));
          uploads.push({ name: item.name, item, signal, done: (a) => (resolve(a), tick()), fail: (m) => (reject(new Error(m)), tick()) });
        }),
      edited: (threadId) => drafts.renewId(threadId),
      keepPaste: (threadId, text, targets, home) => drafts.set(threadId, { text: drafts.get(threadId).text + text, targets }, home),
      now: () => clock,
    });
    const outgoing = createOutgoing(drafts, attachments);
    const self: Win = { drafts, outgoing, attachments, threads: createUnsentThreads(drafts, outgoing, () => 'now', attachments) };
    const write = (k: string, v: string | null) => {
      calls.push(`${v === null ? 'remove' : 'set'} ${k}`);
      if (blocked(k)) throw new Error('QuotaExceededError');
      if (v === null && !view.has(k)) return;
      for (const at of new Set([items, view])) {
        if (v === null) at.delete(k);
        else at.set(k, v);
      }
      for (const w of windows) {
        if (w.self === self) continue;
        events.push(() => {
          if (processes) {
            if (v === null) w.view.delete(k);
            else w.view.set(k, v);
          }
          w.self.drafts.follow(k, v);
          w.self.attachments.follow(k, v);
          w.self.outgoing.follow(k, v);
        });
      }
    };
    const storage = {
      get length() {
        return view.size;
      },
      key: (i: number) => [...view.keys()][i] ?? null,
      getItem: (k: string) => view.get(k) ?? null,
      setItem: (k: string, v: string) => write(k, v),
      removeItem: (k: string) => write(k, null),
    };
    drafts.persist(storage);
    attachments.persist(storage, sources);
    outgoing.persist(storage);
    windows.push({ self, view });
    return self;
  }
  const stored = <T>(prefix: string, parse: (v: unknown) => T | null) =>
    [...items].filter(([k]) => k.startsWith(prefix)).map(([, v]) => parse(JSON.parse(v))!);
  const savedDrafts = (): SavedDraft[] => stored(DRAFT_PREFIX, parseDraft).sort((x, y) => x.at - y.at);
  return {
    items,
    uploads,
    calls,
    open,
    /** Moves the clock on. */
    later: (ms: number) => void (clock += ms),
    /** The window is closed: nothing reaches it any more. */
    close: (w: Win) => void windows.splice(windows.findIndex((x) => x.self === w), 1),
    /** Delivers the storage events sent so far. */
    settle: () => {
      while (events.length > 0) {
        const now = events;
        events = [];
        for (const deliver of now) deliver();
      }
    },
    /** `true`: every write is refused; a function: the writes of the keys it names. */
    block: (on: boolean | ((key: string) => boolean)) => {
      blocked = typeof on === 'function' ? on : () => on;
    },
    savedDrafts,
    /** What a window that opens now has in the box. */
    savedDraft: (id: string) => {
      const own = savedDrafts().filter((d) => d.threadId === id);
      return own.filter((d) => d.text !== '').at(-1) ?? own.at(-1);
    },
    savedOutgoing: (): OutgoingEntry[] => stored(OUTGOING_PREFIX, parseEntry).sort((x, y) => (x.at < y.at ? -1 : 1)),
    /** The keys of the attachments of message boxes in storage. */
    attachmentRecords: () => [...items.keys()].filter((k) => k.startsWith(ATTACHMENTS_PREFIX)),
  };
}

const pm = ['pm'] as const;
/** What a window's boxes and outgoing messages hold, as the keeper sees it. */
const holdingOf = (w: Win) => {
  const box = w.attachments.holding();
  const out = w.outgoing.holding();
  return { ids: [...box.ids, ...out.ids], gone: (ids: ReadonlySet<string>) => (box.gone(ids), out.gone(ids)) };
};
const type = (w: Win, text: string, id = 'i1') => w.drafts.set(id, { text, targets: [...pm] });
const human = (clientId: string, text: string, over: Partial<StudioMessage> = {}) =>
  ({ id: `m-${clientId}`, seq: 1, initiativeId: 'i1', authorId: 'human:local', authorKind: 'human', text, meta: { clientId, targets: ['pm'] }, ...over }) as StudioMessage;

test('a draft has one id from its first character until it is sent or emptied', () => {
  const { open, savedDraft } = browser();
  const w = open();
  assert.equal(w.drafts.get('i1').clientId, undefined);
  type(w, 'h');
  const id = w.drafts.get('i1').clientId!;
  assert.match(id, /^[A-Za-z0-9-]{8,64}$/);
  type(w, 'hello');
  w.drafts.set('i1', { text: 'hello', targets: ['pm', 'architect'] });
  assert.equal(w.drafts.get('i1').clientId, id);
  assert.equal(savedDraft('i1')!.clientId, id);
  assert.equal(open().drafts.get('i1').clientId, id, 'also after a reload');
  type(w, '');
  assert.equal(w.drafts.get('i1').clientId, undefined);
  type(w, 'x');
  assert.notEqual(w.drafts.get('i1').clientId, id);
});

test('drafts and messages an earlier build saved are taken over, once', () => {
  const b = browser();
  const { items, open, savedDraft, savedDrafts } = b;
  const message = { threadId: 'i1', clientId: 'abcdef12', text: 'sent', targets: ['pm'], at: 't' };
  items.set(OLD_DRAFTS_KEY, JSON.stringify({ version: 1, drafts: [['i1', { text: 'old', targets: ['pm'] }], ['i2', { text: '', targets: ['designer'] }], ['i3', { text: 'has one', targets: ['pm'], clientId: 'abcdef34', rev: 'abcdef56' }]] }));
  items.set(OLD_OUTGOING_KEY, JSON.stringify({ version: 1, messages: [message] }));
  const w = open();
  const { clientId } = w.drafts.get('i1');
  assert.ok(clientId, 'a draft of an even earlier build gets an id');
  assert.equal(savedDraft('i1')!.clientId, clientId);
  assert.deepEqual(w.drafts.get('i2'), { text: '', targets: ['designer'] });
  assert.equal(w.drafts.get('i3').clientId, 'abcdef34');
  assert.deepEqual(w.outgoing.get(), [message]);
  assert.deepEqual([items.has(OLD_DRAFTS_KEY), items.has(OLD_OUTGOING_KEY)], [false, false]);
  const again = open();
  assert.equal(again.drafts.get('i1').clientId, clientId);
  assert.equal(savedDrafts().length, 3);
  // Next to a draft written since: that one is the newer one.
  type(w, 'newer', 'i1');
  items.set(OLD_DRAFTS_KEY, JSON.stringify({ version: 1, drafts: [['i1', { text: 'from an old window', targets: ['pm'] }]] }));
  const third = open();
  assert.equal(third.drafts.get('i1').text, 'newer');
  assert.deepEqual(third.drafts.left().map((d) => d.text), ['from an old window']);
  // Nothing of it goes while there is no room.
  const full = browser();
  const f = full.open();
  for (let i = 0; i < 50; i++) type(f, 'x', `n${i}`);
  full.items.set(OLD_DRAFTS_KEY, JSON.stringify({ version: 1, drafts: [['i1', { text: 'old', targets: ['pm'] }]] }));
  const g = full.open();
  assert.deepEqual([g.drafts.get('i1').text, g.drafts.keptHere('i1')], ['old', 'full']);
  assert.ok(full.items.get(OLD_DRAFTS_KEY)!.includes('old'));
  type(f, '', 'n0');
  assert.equal(full.open().drafts.keptHere('i1'), null);
  assert.equal(full.items.has(OLD_DRAFTS_KEY), false);
});

test('sending moves the draft out of the box before anything else happens', () => {
  const { open, savedOutgoing, savedDraft } = browser();
  const w = open();
  w.drafts.set('i1', { text: '  hello ', targets: ['architect', 'pm'] });
  const { clientId } = w.drafts.get('i1');
  const entry = w.outgoing.send('i1', 'now')!;
  assert.deepEqual(entry, { threadId: 'i1', clientId, text: 'hello', targets: ['architect', 'pm'], at: 'now' });
  assert.equal(w.drafts.get('i1').text, '');
  assert.deepEqual(w.drafts.get('i1').targets, ['architect', 'pm'], 'the recipients stay for the next one');
  assert.deepEqual(w.outgoing.get(), [entry]);
  assert.deepEqual(savedOutgoing(), [entry]);
  assert.equal(savedDraft('i1')!.text, '');
  assert.equal(w.outgoing.send('i1', 'now'), null, 'there is nothing to send now');
  type(w, '   ');
  assert.equal(w.outgoing.send('i1', 'now'), null);
  assert.equal(w.drafts.get('i1').text, '   ');
});

test('an outgoing message stays until it is known to be stored, also across a reload', () => {
  const b = browser();
  const w = b.open();
  type(w, 'one');
  const one = w.outgoing.send('i1', 't1')!;
  type(w, 'two', 'i2');
  const two = w.outgoing.send('i2', 't2')!;
  const reloaded = b.open();
  assert.deepEqual(reloaded.outgoing.get(), [one, two]);
  // The same text under another id, someone else’s reply, or a message without an id is not it.
  reloaded.outgoing.noteStored(human('other', 'one'));
  reloaded.outgoing.noteStored(human('x', 'one', { meta: {} }));
  reloaded.outgoing.noteStored(human(one.clientId, 'one', { authorKind: 'agent' }));
  assert.equal(reloaded.outgoing.get().length, 2);
  reloaded.outgoing.noteStored(human(one.clientId, 'one'));
  assert.deepEqual(reloaded.outgoing.get(), [two]);
  b.settle();
  assert.deepEqual(w.outgoing.get(), [two], 'in every window');
  // An older server does not say who it was for.
  w.outgoing.noteStored(human(two.clientId, 'two', { meta: { clientId: two.clientId } }));
  assert.deepEqual(b.savedOutgoing(), []);
});

test('Edit moves it back into an empty box only; unchanged it is still the same message, changed it is another', () => {
  const { open, savedDraft } = browser();
  const w = open();
  type(w, 'hello');
  const entry = w.outgoing.send('i1', 't')!;
  type(w, 'something new');
  assert.equal(w.outgoing.edit(entry.clientId), false);
  assert.equal(w.drafts.get('i1').text, 'something new');
  type(w, '');
  w.drafts.set('i1', { text: '', targets: ['designer'] });
  assert.equal(w.outgoing.edit(entry.clientId), true);
  assert.deepEqual(w.outgoing.get(), []);
  assert.deepEqual(w.drafts.get('i1'), { text: 'hello', targets: ['pm'], clientId: entry.clientId });
  assert.equal(w.outgoing.send('i1', 't2')!.clientId, entry.clientId, 'sent again as it was: never stored twice');

  w.outgoing.edit(entry.clientId);
  type(w, 'hello there');
  const changed = w.drafts.get('i1').clientId;
  assert.notEqual(changed, entry.clientId, 'the first one may be stored already');
  type(w, 'hello there!');
  assert.equal(w.drafts.get('i1').clientId, changed);
  assert.equal(savedDraft('i1')!.clientId, changed);

  type(w, '');
  type(w, 'again');
  const third = w.outgoing.send('i1', 't')!;
  w.outgoing.edit(third.clientId);
  w.outgoing.noteStored(human(third.clientId, 'again'));
  assert.equal(w.drafts.get('i1').text, '', 'it turns out to be stored: nothing is left to send');
});

test('Discard drops it; nothing else does', () => {
  const b = browser();
  const w = b.open();
  type(w, 'hello');
  const entry = w.outgoing.send('i1', 't')!;
  w.outgoing.discard('unknown');
  assert.equal(w.outgoing.get().length, 1);
  w.outgoing.discard(entry.clientId);
  assert.deepEqual(w.outgoing.get(), []);
  assert.deepEqual(b.savedOutgoing(), []);
  assert.equal(w.drafts.get('i1').text, '');
});

test('outgoing messages are bounded, and a full list loses nothing', () => {
  const { open } = browser();
  const w = open();
  for (let i = 0; i < 50; i++) {
    type(w, `m${i}`, `i${i}`);
    assert.ok(w.outgoing.send(`i${i}`, 't'));
  }
  assert.equal(w.outgoing.full(), true);
  type(w, 'one more', 'x');
  assert.equal(w.outgoing.send('x', 't'), null);
  assert.equal(w.drafts.get('x').text, 'one more');
  assert.equal(w.outgoing.get()[0]!.text, 'm0');
  w.outgoing.discard(w.outgoing.get()[0]!.clientId);
  assert.equal(w.outgoing.full(), false);
  assert.ok(w.outgoing.send('x', 't'));
});

test('without storage, outgoing messages and drafts live in memory', () => {
  const b = browser();
  const a = b.open();
  const other = b.open();
  b.block(true);
  type(a, 'hello');
  const entry = a.outgoing.send('i1', 't')!;
  b.block(false);
  type(other, 'elsewhere', 'i2');
  other.outgoing.send('i2', 't');
  b.settle();
  assert.ok(a.outgoing.get().some((e) => e.clientId === entry.clientId), 'what never reached storage is not taken as removed there');
  assert.equal(a.outgoing.get().length, 2);
});

test('saved messages of another version or shape are dropped', () => {
  const good = { threadId: 'i', clientId: 'abcdef12', text: 'x', targets: ['pm'], at: 't' };
  const parse = (value: unknown) => parseOldOutgoing(JSON.stringify(value)).map((e) => e.clientId);
  assert.deepEqual(parse({ version: 1, messages: [good] }), ['abcdef12']);
  for (const bad of [null, [], 'x', { version: 2, messages: [good] }, { version: 1, messages: { a: good } }]) assert.deepEqual(parse(bad), []);
  for (const over of [{ threadId: '' }, { clientId: 'no' }, { text: '' }, { targets: [] }, { targets: ['boss'] }, { at: 1 }]) {
    assert.deepEqual(parse({ version: 1, messages: [{ ...good, ...over }] }), [], JSON.stringify(over));
    assert.equal(parseEntry({ ...good, ...over }), null);
  }
  assert.deepEqual(parseEntry(good), good);
  assert.deepEqual(parse({ version: 1, messages: [good, good] }), ['abcdef12'], 'each id once');
  assert.deepEqual(parseOldOutgoing('{'), []);
  assert.deepEqual(parseOldOutgoing(null), []);
  // One that is not a message does not hide the others.
  const b = browser();
  b.items.set(`${OUTGOING_PREFIX}abcdef12`, JSON.stringify(good));
  b.items.set(`${OUTGOING_PREFIX}abcdef99`, '{');
  b.items.set(`${OUTGOING_PREFIX}abcdef98`, JSON.stringify({ ...good, targets: [] }));
  b.items.set('something else', 'x');
  assert.deepEqual(b.open().outgoing.get(), [good]);
});

// ---------------------------------------------------------------------------
// Two windows
// ---------------------------------------------------------------------------

test('windows follow each other’s drafts, back and forth', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  for (const text of ['h', 'he', 'hello']) type(x, text);
  b.settle();
  assert.deepEqual(y.drafts.get('i1'), x.drafts.get('i1'), 'the same message, with the same id');
  type(y, 'hello w');
  type(y, 'hello world');
  b.settle();
  assert.equal(x.drafts.get('i1').text, 'hello world');
  type(x, 'hello world!');
  b.settle();
  assert.equal(y.drafts.get('i1').text, 'hello world!');
  y.drafts.set('i1', { text: 'hello world!', targets: ['designer'] });
  b.settle();
  assert.deepEqual(x.drafts.get('i1').targets, ['designer']);
  type(x, '');
  b.settle();
  assert.equal(y.drafts.get('i1').text, '');
  type(y, 'next');
  b.settle();
  assert.equal(x.drafts.get('i1').text, 'next');
});

for (const processes of [false, true]) {
  const how = processes ? ', also when neither window can read the other’s yet' : '';
  test(`a draft edited in both windows at once: both copies are kept${how}`, () => {
    const b = browser({ processes });
    const [x, y] = [b.open(), b.open()];
    type(x, 'base');
    b.settle();
    type(x, 'base from x');
    type(y, 'base from y');
    b.settle();
    assert.equal(x.drafts.get('i1').text, 'base from x', 'each window goes on with its own');
    assert.equal(y.drafts.get('i1').text, 'base from y');
    assert.deepEqual([x.drafts.left(), y.drafts.left()], [[], []]);
    type(x, 'base from x!');
    b.settle();
    type(y, 'base from y!');
    b.settle();
    assert.equal(x.drafts.get('i1').text, 'base from x!');
    assert.deepEqual(b.savedDrafts().map((d) => d.text), ['base from x!', 'base from y!'], 'one of each');

    // A reload: the newer one is in the box, the other one is listed.
    const z = b.open();
    assert.equal(z.drafts.get('i1').text, 'base from y!');
    assert.deepEqual(z.drafts.left().map((d) => [d.threadId, d.text, d.targets]), [['i1', 'base from x!', ['pm']]]);
    // The window that has it may still be writing.
    type(x, 'base from x!!');
    b.settle();
    assert.deepEqual(z.drafts.left().map((d) => d.text), ['base from x!!']);
    assert.equal(z.drafts.get('i1').text, 'base from y!');
    type(z, 'base from y, in z');
    b.settle();
    assert.equal(x.drafts.get('i1').text, 'base from x!!');
  });

  test(`both windows closed before hearing of each other lose nothing${how}`, () => {
    const b = browser({ processes });
    const [x, y] = [b.open(), b.open()];
    type(x, 'from x');
    type(y, 'from y');
    b.close(x);
    b.close(y);
    const z = b.open();
    assert.deepEqual([z.drafts.get('i1').text, z.drafts.left().map((d) => d.text)], ['from y', ['from x']]);
  });
}

test('a listed copy goes into the empty box with Edit, and away with Discard', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'from x');
  type(y, 'from y');
  b.settle();
  b.close(x);
  b.close(y);
  const z = b.open();
  const other = b.open();
  const { rev, clientId } = z.drafts.left()[0]!;
  assert.equal(z.drafts.editLeft(rev), false, 'the box has text');
  assert.equal(z.drafts.editLeft('unknown-rev'), false);
  type(z, '');
  assert.equal(z.drafts.editLeft(rev), true);
  assert.equal(z.drafts.get('i1').text, 'from x');
  assert.notEqual(z.drafts.get('i1').clientId, clientId, 'a message of its own: the other copy may have been sent under that id');
  assert.deepEqual(z.drafts.left(), []);
  b.settle();
  assert.deepEqual([other.drafts.get('i1').text, other.drafts.left()], ['from x', []]);
  assert.deepEqual(b.savedDrafts().map((d) => d.text), ['from x']);

  type(z, 'a');
  const c = browser();
  const [p, q] = [c.open(), c.open()];
  type(p, 'from p');
  type(q, 'from q');
  c.close(p);
  const r = c.open();
  const s = c.open();
  r.drafts.discardLeft(r.drafts.left()[0]!.rev);
  r.drafts.discardLeft('unknown-rev');
  c.settle();
  assert.deepEqual([r.drafts.left(), s.drafts.left()], [[], []], 'in every window');
  assert.deepEqual(c.savedDrafts().map((d) => d.text), ['from q']);
  assert.equal(r.drafts.get('i1').text, 'from q');
});

test('the same text in both windows is one draft', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'same');
  type(y, 'same');
  const z = b.open();
  assert.deepEqual([z.drafts.get('i1').text, z.drafts.left()], ['same', []]);
  assert.equal(b.savedDrafts().length, 1);
});

test('a copy of a message that is sent goes with it; another text under its id stays', () => {
  const b = browser();
  const [x, y, v] = [b.open(), b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  type(x, 'hello x');
  type(y, 'hello y');
  type(v, 'hello v');
  b.settle();
  const z = b.open();
  assert.deepEqual(z.drafts.left().map((d) => d.text), ['hello x', 'hello y']);
  const sent = x.outgoing.send('i1', 't')!;
  b.settle();
  assert.deepEqual(z.drafts.left().map((d) => d.text), ['hello y']);
  assert.deepEqual(z.outgoing.get().map((e) => e.clientId), [sent.clientId]);
  assert.equal(y.drafts.get('i1').text, 'hello y');
});

test('at the limit a draft stays in its window, and is stored as soon as there is room', () => {
  const b = browser();
  const [w, other] = [b.open(), b.open()];
  for (let i = 0; i < 50; i++) type(w, `m${i}`, `n${i}`);
  type(w, '', 'emptied'); // nothing was there
  w.drafts.set('emptied', { text: '', targets: ['designer'] });
  b.settle();
  assert.equal(w.drafts.keptHere('n49'), null, 'emptied ones do not count');
  for (const id of ['over', 'over2']) {
    type(w, `text of ${id}`, id);
    type(w, `text of ${id}!`, id);
    assert.equal(w.drafts.keptHere(id), 'full');
  }
  b.settle();
  assert.equal(b.savedDrafts().filter((d) => d.text !== '').length, 50);
  for (let i = 0; i < 50; i++) assert.equal(w.drafts.get(`n${i}`).text, `m${i}`, 'nothing is dropped for it');
  assert.equal(w.drafts.get('over').text, 'text of over!');
  assert.equal(other.drafts.get('over').text, '');
  // Editing a stored one is no new one.
  type(w, 'm0 edited', 'n0');
  assert.equal(w.drafts.keptHere('n0'), null);
  // Emptied in another window: the oldest that waited is stored.
  type(other, '', 'n7');
  b.settle();
  assert.deepEqual([w.drafts.keptHere('over'), w.drafts.keptHere('over2')], [null, 'full']);
  b.settle();
  assert.equal(other.drafts.get('over').text, 'text of over!');
  // Sent here: so is the other one.
  assert.ok(w.outgoing.send('n1', 't'));
  assert.equal(w.drafts.keptHere('over2'), null);
  // One that is only here can be sent too.
  type(w, 'last', 'over3');
  assert.equal(w.drafts.keptHere('over3'), 'full');
  assert.equal(w.outgoing.send('over3', 't')!.text, 'last');
  assert.equal(w.drafts.keptHere('over3'), null);
  assert.equal(b.open().outgoing.get().length, 2);
});

test('a draft storage cannot take stays in its window, next to what was stored of it', () => {
  const b = browser();
  const w = b.open();
  type(w, 'stored');
  b.block(true);
  type(w, 'stored and more');
  assert.deepEqual([w.drafts.get('i1').text, w.drafts.keptHere('i1')], ['stored and more', 'unavailable']);
  b.block(false);
  assert.equal(b.open().drafts.get('i1').text, 'stored');
  type(w, 'stored and more!');
  assert.equal(w.drafts.keptHere('i1'), null);
  assert.deepEqual(b.savedDrafts().map((d) => d.text), ['stored and more!']);
});

test('a window closed between storing a draft and removing what it was made from leaves one draft', () => {
  const b = browser();
  const w = b.open();
  type(w, 'one');
  const before = [...b.items];
  type(w, 'one two');
  for (const [k, v] of before) b.items.set(k, v);
  assert.equal(b.savedDrafts().length, 2);
  const again = b.open();
  assert.deepEqual([again.drafts.get('i1').text, again.drafts.left()], ['one two', []]);
  assert.equal(b.savedDrafts().length, 1);
});

test('two windows that send at once lose neither message, also when both are closed before hearing of each other', () => {
  const b = browser({ processes: true });
  const [x, y] = [b.open(), b.open()];
  type(x, 'one', 'i1');
  type(y, 'two', 'i2');
  b.settle();
  x.outgoing.send('i1', 't1');
  y.outgoing.send('i2', 't2');
  b.settle();
  for (const w of [x, y, b.open()]) assert.deepEqual(w.outgoing.get().map((e) => e.text), ['one', 'two']);

  // Two texts of one draft, under one id.
  const at = (p: Win, q: Win) => [p.outgoing.send('i1', 't1')!, q.outgoing.send('i1', 't2')!] as const;
  const c = browser({ processes: true });
  const [p, q] = [c.open(), c.open()];
  type(p, 'hello');
  c.settle();
  type(q, 'hello q');
  const [first, second] = at(p, q);
  assert.equal(first.clientId, second.clientId);
  c.close(p);
  c.close(q);
  const r = c.open();
  const s = c.open();
  assert.deepEqual(r.outgoing.get().map((e) => e.text), ['hello', 'hello q']);
  assert.equal(r.outgoing.get()[0]!.clientId, first.clientId, 'the first one keeps the id');
  assert.notEqual(r.outgoing.get()[1]!.clientId, first.clientId);
  assert.deepEqual(s.outgoing.get(), r.outgoing.get(), 'the other one gets the same new one in every window');
  assert.deepEqual(c.open().outgoing.get(), r.outgoing.get(), 'and keeps it');
  assert.equal(r.drafts.get('i1').text, '');
  assert.deepEqual(r.drafts.left(), []);

  // Alive, they come to the same.
  const d = browser({ processes: true });
  const [u, v] = [d.open(), d.open()];
  type(u, 'hello');
  d.settle();
  type(v, 'hello v');
  const [one] = at(u, v);
  d.settle();
  for (const w of [u, v, d.open()]) {
    assert.deepEqual(w.outgoing.get().map((e) => e.text), ['hello', 'hello v']);
    assert.deepEqual(w.outgoing.get(), u.outgoing.get());
  }
  assert.equal(d.savedOutgoing().length, 2);
  // The server stored the first one: that says nothing about the other.
  u.outgoing.noteStored(human(one.clientId, 'hello'));
  d.settle();
  for (const w of [u, v]) assert.deepEqual(w.outgoing.get().map((e) => e.text), ['hello v']);
});

test('of two messages under one id the server may store either: that one goes, the other stays', () => {
  const b = browser({ processes: true });
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  type(y, 'hello y');
  const { clientId } = x.outgoing.send('i1', 't1')!;
  y.outgoing.send('i1', 't2');
  b.settle();
  // Both were on their way under the one id; the later one was faster.
  for (const w of [x, y]) w.outgoing.noteStored(human(clientId, 'hello y'));
  b.settle();
  for (const w of [x, y, b.open()]) {
    assert.deepEqual(w.outgoing.get().map((e) => e.text), ['hello']);
    assert.notEqual(w.outgoing.get()[0]!.clientId, clientId, 'the id is the other one’s now');
    assert.deepEqual(w.outgoing.get(), x.outgoing.get());
  }
});

test('the same text sent by two windows at once is one message', () => {
  for (const closed of [false, true]) {
    const b = browser({ processes: true });
    const [x, y] = [b.open(), b.open()];
    type(x, 'hello');
    b.settle();
    const { clientId } = x.outgoing.send('i1', 't1')!;
    assert.equal(y.outgoing.send('i1', 't2')!.clientId, clientId);
    if (closed) for (const w of [x, y]) b.close(w);
    b.settle();
    const z = b.open();
    for (const w of closed ? [z] : [x, y, z]) assert.deepEqual(w.outgoing.get().map((e) => [e.clientId, e.text, e.at]), [[clientId, 'hello', 't1']]);
    assert.equal(b.savedOutgoing().length, 1);
    z.outgoing.discard(clientId);
    b.settle();
    assert.deepEqual([b.savedOutgoing(), b.open().outgoing.get()], [[], []]);
  }
});

test('three windows that send one draft at once: the same text is one message, in whichever order they are heard of', () => {
  const texts = ['one', 'two', 'two'];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const at = order.join();
    const b = browser({ processes: true });
    const reader = b.open();
    const senders = texts.map(() => b.open());
    type(senders[0]!, 'draft');
    b.settle();
    const { clientId } = reader.drafts.get('i1');
    texts.forEach((text, i) => type(senders[i]!, text));
    for (const i of order) assert.equal(senders[i]!.outgoing.send('i1', `t${i}`)!.clientId, clientId, at);
    b.settle();
    for (const w of [reader, ...senders, b.open()]) {
      assert.deepEqual(w.outgoing.get().map((e) => [e.text, e.clientId === clientId]), [['one', true], ['two', false]], at);
      assert.deepEqual(w.outgoing.get(), reader.outgoing.get(), at);
    }
    assert.equal(b.savedOutgoing().length, 2, at);
  }
});

test('a message’s place in storage is its own, whatever its id is', () => {
  const b = browser({ processes: true });
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  x.outgoing.send('i1', 't1');
  y.outgoing.send('i1', 't2');
  const keys = [...b.items.keys()].filter((k) => k.startsWith(OUTGOING_PREFIX));
  assert.equal(keys.length, 2);

  // As an earlier build stored it: under its id.
  const old = browser();
  const message = { threadId: 'i1', clientId: 'abcdef1234567890', text: 'old', targets: ['pm'], at: 't1' };
  old.items.set(`${OUTGOING_PREFIX}${message.clientId}`, JSON.stringify(message));
  const w = old.open();
  assert.deepEqual(w.outgoing.get(), [message]);
  w.outgoing.noteStored(human(message.clientId, 'old'));
  assert.deepEqual([w.outgoing.get(), old.savedOutgoing()], [[], []]);
  // And where it is the later one of two.
  old.items.set(`${OUTGOING_PREFIX}${message.clientId}`, JSON.stringify(message));
  old.items.set(`${OUTGOING_PREFIX}11112222333344445555`, JSON.stringify({ ...message, text: 'earlier', at: 't0' }));
  const [v, u] = [old.open(), old.open()];
  assert.deepEqual(v.outgoing.get().map((e) => [e.text, e.clientId === message.clientId]), [['earlier', true], ['old', false]]);
  assert.deepEqual(u.outgoing.get(), v.outgoing.get());
  assert.equal(v.outgoing.edit(v.outgoing.get()[1]!.clientId), true);
  assert.equal(v.drafts.get('i1').text, 'old');
  assert.deepEqual(old.savedOutgoing().map((e) => e.text), ['earlier']);
});

test('no window writes a draft another one wrote', () => {
  const b = browser({ processes: true });
  b.items.set(OLD_DRAFTS_KEY, JSON.stringify({ version: 1, drafts: [['sdc_1', { text: 'side', targets: ['pm'] }]] }));
  const x = b.open();
  const y = b.open();
  const [stored] = [...b.items].filter(([k]) => k.startsWith(DRAFT_PREFIX));
  load(y, 'p1', ['i1'], [['sdc_1', 'i1']]);
  assert.equal(b.items.get(stored![0]), stored![1], 'not even where it belongs');
  assert.deepEqual(y.drafts.details('sdc_1').home, { projectId: 'p1', initiativeId: 'i1' }, 'which it knows');
  load(x, 'p1', ['i1'], [['sdc_1', 'i1']]);
  assert.deepEqual(b.savedDraft('sdc_1')!.home, { projectId: 'p1', initiativeId: 'i1' });
  // Every key says which window wrote it.
  for (const w of [x, y]) type(w, `from ${w === x ? 'x' : 'y'}`, 'i1');
  const writers = [...b.items.keys()].filter((k) => k.startsWith(`${DRAFT_PREFIX}i1:`)).map((k) => k.slice(0, k.lastIndexOf('-')));
  assert.equal(new Set(writers).size, 2);
});

test('a draft sent in one window is cleared in the other; the next one is followed again', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  const entry = x.outgoing.send('i1', 't')!;
  b.settle();
  assert.equal(y.drafts.get('i1').text, '');
  assert.deepEqual(y.outgoing.get(), [entry], 'it is on its way there too');
  x.outgoing.noteStored(human(entry.clientId, 'hello'));
  b.settle();
  assert.deepEqual(y.outgoing.get(), []);
  type(x, 'again');
  b.settle();
  assert.equal(y.drafts.get('i1').text, 'again');
  assert.notEqual(y.drafts.get('i1').clientId, entry.clientId);
  type(y, 'again!');
  b.settle();
  assert.equal(x.drafts.get('i1').text, 'again!');
});

test('an edited copy of a draft sent elsewhere stays, as another message', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  const { clientId } = x.drafts.get('i1');
  type(y, 'hello, edited');
  const entry = x.outgoing.send('i1', 't')!;
  b.settle();
  assert.equal(entry.clientId, clientId);
  assert.equal(y.drafts.get('i1').text, 'hello, edited');
  assert.notEqual(y.drafts.get('i1').clientId, clientId);
  assert.ok(y.drafts.get('i1').clientId);
  assert.equal(x.drafts.get('i1').text, '', 'and does not come back where it was sent');

  // Learned from the server instead (its event may come first).
  const c = browser();
  const [p, q] = [c.open(), c.open()];
  type(p, 'hello');
  c.settle();
  type(q, 'other');
  const sent = p.outgoing.send('i1', 't')!;
  q.outgoing.noteStored(human(sent.clientId, 'hello'));
  assert.equal(q.drafts.get('i1').text, 'other');
  assert.notEqual(q.drafts.get('i1').clientId, sent.clientId);
});

test('two windows sending the same draft send one message', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  const first = x.outgoing.send('i1', 't1')!;
  const second = y.outgoing.send('i1', 't2')!; // before it hears from the other window
  assert.equal(second.clientId, first.clientId);
  b.settle();
  assert.deepEqual(b.savedOutgoing().map((e) => e.clientId), [first.clientId]);
  x.outgoing.noteStored(human(first.clientId, 'hello'));
  b.settle();
  assert.deepEqual([x.outgoing.get(), y.outgoing.get(), b.savedOutgoing()], [[], [], []]);
});

test('two windows sending different texts of the same draft lose neither', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  type(y, 'hello from y');
  const first = x.outgoing.send('i1', 't1')!;
  const second = y.outgoing.send('i1', 't2')!;
  assert.notEqual(second.clientId, first.clientId, 'the storage shows what the other window is sending');
  b.settle();
  x.outgoing.noteStored(human(first.clientId, 'hello'));
  b.settle();
  assert.deepEqual(y.outgoing.get().map((e) => e.text), ['hello from y']);
  // Even when the first one was stored and gone before the second window sent under its id.
  const c = browser();
  const [p, q] = [c.open(), c.open()];
  type(p, 'hello');
  c.settle();
  type(q, 'hello from q');
  const one = p.outgoing.send('i1', 't')!;
  p.outgoing.noteStored(human(one.clientId, 'hello'));
  const two = q.outgoing.send('i1', 't')!;
  assert.equal(two.clientId, one.clientId, 'nothing tells it yet (the server refuses it)');
  q.outgoing.noteStored(human(one.clientId, 'hello'));
  assert.deepEqual(q.outgoing.get().map((e) => e.text), ['hello from q']);
  assert.notEqual(q.outgoing.get()[0]!.clientId, one.clientId, 'so it can be sent');
  c.settle();
  assert.deepEqual(q.outgoing.get().map((e) => e.text), ['hello from q']);
  assert.deepEqual(p.outgoing.get().map((e) => e.text), ['hello from q']);
});

test('drafts and outgoing messages survive a crash between the two writes', () => {
  const b = browser();
  const w = b.open();
  type(w, 'hello');
  const draft = [...b.items];
  w.outgoing.send('i1', 't');
  for (const [k] of b.items) if (k.startsWith(DRAFT_PREFIX)) b.items.delete(k);
  for (const [k, v] of draft) b.items.set(k, v); // the box was not cleared
  const again = b.open();
  assert.equal(again.outgoing.get().length, 1);
  assert.equal(again.drafts.get('i1').text, '', 'the message is there once');
});

// ---------------------------------------------------------------------------
// Side chats: threads like any other
// ---------------------------------------------------------------------------

test('a side chat’s message goes to who its box shows', () => {
  const { open } = browser();
  const w = open();
  // Nothing was written yet: the box shows the chat's role, and the draft has no say.
  type(w, 'question', 'sdc_1');
  const entry = w.outgoing.send('sdc_1', 't', ['architect'])!;
  assert.deepEqual([entry.threadId, entry.targets], ['sdc_1', ['architect']]);
  // Sent by mistake before the first question decided who answers: for another role it is another message.
  w.outgoing.edit(entry.clientId);
  assert.notEqual(w.outgoing.send('sdc_1', 't', ['designer'])!.clientId, entry.clientId);
  const empty = { text: '', targets: ['designer' as const] };
  assert.equal(w.drafts.get('sdc_2', empty), empty);
  assert.equal(w.outgoing.send('sdc_2', 't', ['designer']), null);
  assert.equal(w.drafts.get('sdc_2', empty), empty, 'an empty box leaves nothing behind');
});

test('deleting a side chat drops its draft and its messages, in every window, but not an edit made elsewhere', () => {
  const b = browser();
  const [x, y, z] = [b.open(), b.open(), b.open()];
  type(x, 'main');
  type(x, 'unsent question', 'sdc_1');
  x.outgoing.send('sdc_1', 't');
  type(x, 'another', 'sdc_2');
  x.outgoing.send('sdc_2', 't');
  type(x, 'draft', 'sdc_1');
  b.settle();
  type(z, 'draft, edited', 'sdc_1');
  x.drafts.drop('sdc_1');
  x.outgoing.dropThread('sdc_1');
  b.settle();
  for (const w of [x, y, z]) assert.deepEqual(w.outgoing.get().map((e) => e.threadId), ['sdc_2']);
  assert.deepEqual(b.savedOutgoing().map((e) => e.threadId), ['sdc_2']);
  assert.equal(y.drafts.get('sdc_1').text, '');
  assert.equal(z.drafts.get('sdc_1').text, 'draft, edited');
  assert.equal(b.savedDraft('sdc_1'), undefined);
  for (const w of [x, y, z]) assert.equal(w.drafts.get('i1').text, 'main');
  x.drafts.drop('sdc_1');
  x.outgoing.dropThread('none');
});

/** Writes in a thread of a project: `i1`'s main thread, or a side chat beside it. */
const write = (w: Win, threadId: string, text: string, projectId = 'p1', initiativeId = 'i1') => w.drafts.set(threadId, { text, targets: ['designer'] }, { projectId, initiativeId });
/** A project load, asked for now and applied now (or after `meanwhile`). */
function load(w: Win, projectId: string, initiatives: string[], sideChats: Array<[string, string]> = [], meanwhile = () => {}) {
  const known = w.threads.known();
  meanwhile();
  w.threads.loaded(
    projectId,
    initiatives.map((id) => ({ id })) as Initiative[],
    sideChats.map(([id, initiativeId]) => ({ id, initiativeId })) as SideChat[],
    known,
  );
}

test('drafts and outgoing messages carry where their thread belongs, also when saved', () => {
  const b = browser();
  const w = b.open();
  write(w, 'sdc_1', 'hello');
  assert.deepEqual(b.savedDraft('sdc_1')!.home, { projectId: 'p1', initiativeId: 'i1' });
  type(w, 'hello again', 'sdc_1');
  const entry = w.outgoing.send('sdc_1', 't')!;
  assert.deepEqual(entry.home, { projectId: 'p1', initiativeId: 'i1' });
  assert.deepEqual(b.savedOutgoing()[0]!.home, { projectId: 'p1', initiativeId: 'i1' });
  assert.deepEqual(b.savedDraft('sdc_1')!.home, { projectId: 'p1', initiativeId: 'i1' }, 'also the emptied one');
  const again = b.open();
  again.outgoing.edit(entry.clientId);
  assert.deepEqual(b.savedDraft('sdc_1')!.home, { projectId: 'p1', initiativeId: 'i1' });
  // A home that is not one drops the entry, like any other unknown shape.
  const parse = (home: unknown) => parseEntry(JSON.parse(JSON.stringify({ ...entry, home }))) !== null;
  assert.deepEqual([parse(entry.home), parse(undefined), parse('p1'), parse({ projectId: 'p1' })], [true, true, false, false]);
});

test('what is unsent in a thread that is gone goes when its project was loaded (a side chat’s to its main thread), in every window, and nothing else', () => {
  const b = browser();
  const writer = b.open();
  for (const [id, project, ini] of [['i1', 'p1', 'i1'], ['i_gone', 'p1', 'i_gone'], ['sdc_1', 'p1', 'i1'], ['sdc_gone', 'p1', 'i1'], ['j1', 'p2', 'j1']] as const) {
    write(writer, id, `sent ${id}`, project, ini);
    writer.outgoing.send(id, 't');
    write(writer, id, `draft ${id}`, project, ini);
  }
  type(writer, 'of an earlier build', 'x_gone');
  // Two other windows, which have all of it from storage.
  const [w, other] = [b.open(), b.open()];
  load(w, 'p1', ['i1'], [['sdc_1', 'i1']]);
  b.settle();
  load(other, 'p1', ['i1'], [['sdc_1', 'i1']]);
  b.settle();
  const left = ['i1', 'j1', 'sdc_1'];
  // The side chat's message and its draft are kept in the main thread, once, as messages not sent.
  const kept = (win: Win) => win.outgoing.get().filter((e) => e.gone).map((e) => [e.threadId, e.text]).sort();
  for (const win of [w, other]) {
    assert.deepEqual(win.outgoing.get().filter((e) => !e.gone).map((e) => e.threadId).sort(), left);
    assert.deepEqual(kept(win), [['i1', 'draft sdc_gone'], ['i1', 'sent sdc_gone']]);
    for (const id of left) assert.equal(win.drafts.get(id).text, `draft ${id}`);
    for (const id of ['i_gone', 'sdc_gone']) assert.equal(win.drafts.get(id).text, '');
    assert.equal(win.drafts.get('x_gone').text, 'of an earlier build', 'whose project nobody knows');
  }
  assert.deepEqual(b.savedOutgoing().map((e) => e.threadId).sort(), ['i1', 'i1', 'i1', 'j1', 'sdc_1']);
  assert.deepEqual([b.savedDraft('i_gone'), b.savedDraft('sdc_gone')], [undefined, undefined]);
  // Another project's load says nothing about this one's threads.
  load(w, 'p2', ['j1']);
  load(w, 'p3', []);
  assert.deepEqual(w.outgoing.get().map((e) => e.threadId).sort(), ['i1', 'i1', 'i1', 'j1', 'sdc_1']);
});

test('a load says nothing about a thread this window did not know when it was asked for', () => {
  const b = browser();
  const [w, other] = [b.open(), b.open()];
  load(w, 'p1', ['i1'], [], () => {
    write(other, 'i_new', 'typed in a thread made meanwhile', 'p1', 'i_new');
    write(other, 'sdc_new', 'sent there', 'p1', 'i1');
    other.outgoing.send('sdc_new', 't');
    b.settle();
  });
  b.settle();
  for (const win of [w, other]) {
    assert.equal(win.drafts.get('i_new').text, 'typed in a thread made meanwhile');
    assert.equal(win.outgoing.get().length, 1);
  }
  load(w, 'p1', ['i1', 'i_new'], [['sdc_new', 'i1']]);
  b.settle();
  assert.equal(other.outgoing.get().length, 1);
  load(w, 'p1', ['i1']);
  b.settle();
  assert.equal(b.savedDraft('i_new'), undefined);
});

test('a draft of an earlier build learns where it belongs from the first load that has its thread', () => {
  const b = browser();
  b.items.set(OLD_DRAFTS_KEY, JSON.stringify({ version: 1, drafts: [['i1', { text: 'old', targets: ['pm'] }], ['sdc_1', { text: 'side', targets: ['pm'] }]] }));
  const w = b.open();
  load(w, 'p1', ['i1'], [['sdc_1', 'i1']]);
  assert.deepEqual(b.savedDraft('sdc_1')!.home, { projectId: 'p1', initiativeId: 'i1' });
  assert.deepEqual(b.savedDraft('i1')!.home, { projectId: 'p1', initiativeId: 'i1' });
  assert.equal(w.drafts.get('i1').text, 'old');
  load(b.open(), 'p1', ['i1']);
  assert.equal(b.savedDraft('sdc_1'), undefined);
  assert.equal(b.savedDraft('i1')!.text, 'old');
});

test('text edited here in a side chat deleted elsewhere moves to the main thread as not sent', () => {
  const b = browser();
  const w = b.open();
  const other = b.open();
  write(w, 'sdc_1', '  what about this?  ');
  const { clientId } = w.drafts.get('sdc_1');
  b.settle();
  load(w, 'p1', ['i1']);
  b.settle();
  for (const win of [w, other]) {
    assert.deepEqual(
      win.outgoing.get().map(({ clientId: _id, ...e }) => e),
      [{ threadId: 'i1', text: 'what about this?', targets: ['designer'], at: 'now', home: { projectId: 'p1', initiativeId: 'i1' }, gone: true }],
    );
  }
  const entry = w.outgoing.get()[0]!;
  assert.notEqual(entry.clientId, clientId, 'it was never sent here');
  assert.equal(w.drafts.get('sdc_1').text, '');
  assert.equal(b.savedDraft('sdc_1'), undefined);
  // Once; also across a reload; and loads leave it alone.
  load(w, 'p1', ['i1']);
  const again = b.open();
  load(again, 'p1', ['i1']);
  assert.deepEqual(again.outgoing.get(), [entry]);
  // Edit puts it into the main thread's box, as a message of its own.
  type(again, 'mine', 'i1');
  assert.equal(again.outgoing.edit(entry.clientId), false);
  type(again, '', 'i1');
  assert.equal(again.outgoing.edit(entry.clientId), true);
  assert.equal(again.drafts.get('i1').text, 'what about this?');
  assert.deepEqual(again.drafts.get('i1').targets, ['designer']);
  const sent = again.outgoing.send('i1', 't')!;
  assert.deepEqual([sent.threadId, sent.gone], ['i1', undefined], 'and can be sent from there');
});

test('text typed in any window moves, once, and only to a thread that is there', () => {
  const b = browser();
  const typed = b.open();
  write(typed, 'sdc_1', 'typed there');
  const w = b.open();
  load(w, 'p1', ['i1']);
  assert.deepEqual([w.outgoing.get().map((e) => [e.threadId, e.text, e.gone]), w.drafts.get('sdc_1').text], [[['i1', 'typed there', true]], ''], 'from another window too');
  // The window it was typed in finds it gone too: the same message, kept once.
  load(typed, 'p1', ['i1'], [], () => b.settle());
  b.settle();
  for (const win of [w, typed]) assert.deepEqual(win.outgoing.get().map((e) => e.text), ['typed there']);
  assert.deepEqual(b.savedOutgoing().map((e) => e.text), ['typed there']);
  w.outgoing.discard(w.outgoing.get()[0]!.clientId);
  b.settle();
  write(w, 'sdc_2', '   ');
  load(w, 'p1', ['i1']);
  write(w, 'sdc_3', 'x', 'p1', 'i_gone');
  load(w, 'p1', ['i1']);
  write(w, 'i2', 'x', 'p1', 'i2');
  load(w, 'p1', ['i1']);
  assert.equal(w.outgoing.get().length, 0, 'nothing written, or no main thread left');
  for (const id of ['sdc_2', 'sdc_3', 'i2']) assert.equal(w.drafts.get(id).text, '');
});

test('with no room in the list the text stays where it is until there is', () => {
  const b = browser();
  const w = b.open();
  for (let i = 0; i < 50; i++) {
    write(w, `i${i}`, 'x', 'p2', `i${i}`);
    w.outgoing.send(`i${i}`, 't');
  }
  write(w, 'sdc_1', 'kept');
  load(w, 'p1', ['i1']);
  assert.equal(w.drafts.get('sdc_1').text, 'kept');
  w.outgoing.discard(w.outgoing.get()[0]!.clientId);
  load(w, 'p1', ['i1']);
  assert.equal(w.drafts.get('sdc_1').text, '');
  assert.ok(w.outgoing.get().some((e) => e.threadId === 'i1' && e.text === 'kept'));
});

test('a side chat deleted here takes its text along, whatever is loaded meanwhile; a deletion that fails takes nothing', async () => {
  const b = browser();
  const w = b.open();
  write(w, 'sdc_1', 'sent');
  w.outgoing.send('sdc_1', 't');
  write(w, 'sdc_1', 'typed');
  let fail!: (e: Error) => void;
  const failing = w.threads.discard('sdc_1', () => new Promise((_, reject) => (fail = reject)));
  fail(new Error('offline'));
  await assert.rejects(failing, /offline/);
  assert.deepEqual([w.drafts.get('sdc_1').text, w.outgoing.get().length], ['typed', 1]);

  let done!: () => void;
  const deleting = w.threads.discard('sdc_1', () => new Promise<void>((resolve) => (done = resolve)));
  load(w, 'p1', ['i1']); // the list without it comes before the answer
  assert.equal(w.outgoing.get().filter((e) => e.gone).length, 0);
  done();
  await deleting;
  assert.deepEqual([w.drafts.get('sdc_1').text, w.outgoing.get().length], ['', 0]);
  assert.deepEqual([b.savedDraft('sdc_1'), b.savedOutgoing()], [undefined, []]);
  load(w, 'p1', ['i1']);
  assert.equal(w.outgoing.get().length, 0);
});

test('emptied drafts of many side chats never push out one with text', () => {
  const b = browser();
  const w = b.open();
  type(w, 'mine');
  for (let i = 0; i < 80; i++) {
    type(w, 'x', `sdc_${i}`);
    type(w, '', `sdc_${i}`);
  }
  assert.equal(w.drafts.get('i1').text, 'mine');
  assert.equal(b.savedDraft('i1')!.text, 'mine');
  assert.equal(b.open().drafts.get('i1').text, 'mine');
  assert.ok(b.savedDrafts().filter((d) => d.text === '').length <= 50);
  assert.equal(w.drafts.get('sdc_79').targets[0], 'pm', 'the newest emptied ones keep their recipients');
});

test('emptying a side chat’s box in one window empties it in the other', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello', 'sdc_1');
  b.settle();
  type(y, '', 'sdc_1');
  b.settle();
  assert.equal(x.drafts.get('sdc_1').text, '');
  type(x, 'next', 'sdc_1');
  b.settle();
  assert.equal(y.drafts.get('sdc_1').text, 'next');
});

test('the reason a message was not sent goes with the message', async () => {
  const requests = createStudioRequests();
  const message = { text: 'hi', targets: ['pm' as const], clientId: 'client-1' };
  const fail = async () => {
    throw new Error('offline');
  };
  await requests.run('i1', { kind: 'chat', message, authorId: 'agent:pm' }, fail);
  requests.dismissMessage('i1', 'another');
  assert.equal(requests.get('i1').error, 'offline');
  requests.dismissMessage('i1', 'client-1');
  assert.equal(requests.get('i1').error, null);
  await requests.run('i1', { kind: 'chat', message, authorId: 'agent:pm' }, fail);
  await requests.run('i1', { kind: 'structured', message: null, authorId: 'agent:pm' }, fail);
  requests.dismissMessage('i1', 'client-1');
  assert.equal(requests.get('i1').error, 'offline', 'a newer failure of something else stays');
});

// ---------------------------------------------------------------------------
// Verification, the panel's sequence of a call, announcements
// ---------------------------------------------------------------------------

test('an unsaved Verification belongs to its initiative and waits there', () => {
  const drafts = createVerificationDrafts();
  assert.equal(drafts.shown('i1', 'saved'), 'saved');
  drafts.keep('i1', 'mine', 'saved');
  assert.equal(drafts.shown('i1', 'saved'), 'mine');
  assert.equal(drafts.unsaved('i1', 'saved'), 'mine');
  assert.equal(drafts.shown('i2', 'saved'), 'saved');
  // An agent rewrote it meanwhile: the edit stays an edit of the new one.
  assert.equal(drafts.shown('i1', 'redrafted'), 'mine');
  assert.equal(drafts.unsaved('i1', 'redrafted'), 'mine');
  assert.equal(drafts.unsaved('i1', ' mine '), null, 'it is what is saved now');
  drafts.drop('i1');
  assert.equal(drafts.shown('i1', 'redrafted'), 'redrafted');

  // Only whitespace was typed: that is no edit, so a new value shows.
  drafts.keep('i1', 'saved ', 'saved');
  assert.equal(drafts.shown('i1', 'saved'), 'saved ');
  assert.equal(drafts.unsaved('i1', 'saved'), null);
  assert.equal(drafts.shown('i1', 'redrafted'), 'redrafted');
  assert.equal(drafts.unsaved('i1', 'redrafted'), null);
  // An edit stays one of the value it was begun on, and says when that was replaced.
  drafts.drop('i3');
  drafts.keep('i3', 'mine', 'one');
  assert.equal(drafts.overtaken('i3', 'one'), false);
  assert.equal(drafts.overtaken('i3', 'two'), true);
  drafts.keep('i3', 'mine!', 'two');
  assert.equal(drafts.overtaken('i3', 'two'), true, 'also after the next key');
  assert.equal(drafts.overtaken('i3', ' mine! '), false, 'there is nothing to save any more');
  drafts.drop('i3');
  drafts.keep('i3', 'again', 'two');
  assert.equal(drafts.overtaken('i3', 'two'), false);
  drafts.keep('i3', 'two', 'two');
  drafts.keep('i3', 'two.', 'three');
  assert.equal(drafts.overtaken('i3', 'three'), false, 'typed back to what it was: the next edit is begun anew');
  assert.equal(drafts.overtaken('none', 'x'), false);

  // Emptied: not something that can be saved, but still what was typed.
  drafts.keep('i1', '', 'redrafted');
  assert.equal(drafts.shown('i1', 'redrafted'), '');
  assert.equal(drafts.unsaved('i1', 'redrafted'), null);

  let heard = 0;
  const off = drafts.subscribe(() => heard++);
  drafts.keep('i1', 'a', 'x');
  drafts.drop('i1');
  drafts.drop('i1');
  assert.equal(heard, 2);
  off();
  for (let i = 0; i < 60; i++) drafts.keep(`n${i}`, 'x', '');
  assert.equal(drafts.shown('n0', ''), '', 'bounded');
  assert.equal(drafts.shown('n59', ''), 'x');
});

const structured = (initiativeId: string): Turn => ({ turnId: 't', initiativeId, authorId: 'agent:architect', kind: 'structured', startedAt: 'now' });
const initiatives = (...ids: string[]) => ids.map((id) => ({ id })) as Initiative[];

test('a pipeline call’s panel sequence is kept until its answer', () => {
  const seqs = createCallSeqs();
  assert.equal(seqs.get('i1'), undefined);
  seqs.start('i1', 4);
  seqs.watch('i1'); // its turn starts
  assert.equal(seqs.get('i1'), 4);
  seqs.over('i1');
  assert.equal(seqs.get('i1'), undefined);
});

test('…or until a project load that shows its turn is over, also when the answer was lost', () => {
  const seqs = createCallSeqs();
  const before = seqs.asking();
  seqs.start('i1', 4);
  seqs.loaded(seqs.asking(), initiatives('i1'), []);
  assert.equal(seqs.get('i1'), 4, 'its turn has not started yet');
  seqs.watch('i1');
  seqs.loaded(before, initiatives('i1'), []);
  assert.equal(seqs.get('i1'), 4, 'asked for before its turn started');
  const during = seqs.asking();
  const after = seqs.asking();
  seqs.watch('i1'); // the Second Opinion’s turn, or the lost answer
  seqs.loaded(during, initiatives('i1'), [structured('i1')]);
  assert.equal(seqs.get('i1'), 4, 'still running');
  seqs.loaded(after, initiatives('i2'), []);
  assert.equal(seqs.get('i1'), 4, 'another project’s load');
  seqs.loaded(after, initiatives('i1'), [{ ...structured('i1'), kind: 'chat' }, structured('i2')]);
  assert.equal(seqs.get('i1'), undefined);

  // A call the server never ran: over with the next load after it failed.
  seqs.start('i1', 5);
  const early = seqs.asking();
  seqs.watch('i1');
  seqs.loaded(early, initiatives('i1'), []);
  assert.equal(seqs.get('i1'), 5);
  seqs.loaded(seqs.asking(), initiatives('i1'), []);
  assert.equal(seqs.get('i1'), undefined);

  // A new call is not ended by a load that belongs to the one before it.
  seqs.start('i1', 6);
  seqs.watch('i1');
  const old = seqs.asking();
  seqs.start('i1', 7);
  seqs.watch('i1');
  seqs.loaded(old, initiatives('i1'), []);
  assert.equal(seqs.get('i1'), 7);
  for (let i = 0; i < 60; i++) seqs.start(`n${i}`, i);
  assert.equal(seqs.get('n0'), undefined, 'bounded');
});

const reply = (id: string, text: string, over: Partial<StudioMessage> = {}) => ({ id, text, authorKind: 'agent', initiativeId: 'i1', ...over }) as StudioMessage;

test('each reply is announced once, with its author and at most 300 characters', () => {
  let said = announceReply(SILENT, reply('a', ' Hello '), 'PM');
  assert.deepEqual(said.items, [{ id: 'a', text: 'PM replied: Hello' }]);
  const same = said;
  said = announceReply(said, reply('a', 'Hello'), 'PM');
  assert.equal(said, same);
  said = announceReply(said, reply('h', 'mine', { authorKind: 'human' }), 'You');
  assert.equal(said, same, 'only replies');
  said = announceReply(said, reply('b', 'x'.repeat(1000)), 'Architect');
  const text = said.items.at(-1)!.text;
  assert.ok(text.startsWith('Architect replied: xxx') && text.endsWith('…'));
  assert.equal(text.length - 'Architect replied: '.length, 300);
  for (let i = 0; i < 100; i++) said = announceReply(said, reply(`m${i}`, 'x'), 'PM');
  assert.ok(said.items.length <= 3 && said.heard.length <= 50, 'what was said does not pile up');
});

test('only threads on screen say anything, each its own, and start silent every time they are shown', () => {
  const announcer = createAnnouncer();
  const texts = (id: string) => announcer.get(id).items.map((i) => i.id);
  let heard = 0;
  announcer.subscribe(() => heard++);
  announcer.announce('i1', reply('before', 'x'), 'PM');
  assert.deepEqual(texts('i1'), []);
  const hideMain = announcer.show('i1');
  const hideSide = announcer.show('sdc_1');
  // A side chat's messages carry its initiative's id: the thread is what counts.
  announcer.announce('sdc_1', reply('s', 'side'), 'PM');
  announcer.announce('i1', reply('m', 'main'), 'PM');
  assert.deepEqual([texts('i1'), texts('sdc_1')], [['m'], ['s']]);
  const changes = heard;
  announcer.announce('i1', reply('m', 'main'), 'PM');
  assert.equal(heard, changes);
  assert.equal(announcer.get('i1'), announcer.get('i1'), 'the same value until it changes');
  hideMain();
  hideMain();
  assert.deepEqual([texts('i1'), texts('sdc_1')], [[], ['s']]);
  hideSide();
  announcer.show('i1');
  assert.deepEqual(texts('i1'), []);
});

// ---------------------------------------------------------------------------
// Attachments: they go with the message, and come back with it
// ---------------------------------------------------------------------------

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const file = (n: number, over: Partial<MessageAttachment> = {}): MessageAttachment => ({
  id: uuid(n),
  kind: 'file',
  name: `notes${n}.md`,
  mimeType: 'text/markdown',
  sizeBytes: 10 + n,
  url: `/api/attachments/${uuid(n)}`,
  ...over,
});
/** The thread's box holds these, uploaded (as a message that was put back would). */
const attach = (w: Win, threadId: string, ...list: MessageAttachment[]) => w.attachments.restore(threadId, list);
const attached = (w: Win, threadId = 'i1') => w.attachments.get(threadId).map((i) => i.id);

test('a message of attachments only is sent, saved and read back; one with nothing is not', () => {
  const b = browser();
  const w = b.open();
  attach(w, 'i1', file(1), file(2));
  const entry = w.outgoing.send('i1', 't')!;
  assert.deepEqual(entry.attachments, [file(1), file(2)]);
  assert.equal(entry.text, '');
  assert.deepEqual(attached(w), [], 'the box is empty: the message has them now');
  assert.equal([...b.items.keys()].some((k) => k.startsWith(ATTACHMENTS_PREFIX)), false);
  assert.deepEqual(b.savedOutgoing(), [entry]);
  assert.deepEqual(b.open().outgoing.get(), [entry], 'also after a reload');
  assert.equal(w.outgoing.send('i1', 't'), null, 'nothing left to send');

  // Text and attachments together; the attachments in the order they are shown.
  type(w, 'look', 'i2');
  attach(w, 'i2', file(4), file(3));
  const both = w.outgoing.send('i2', 't')!;
  assert.deepEqual([both.text, both.attachments!.map((a) => a.id)], ['look', [uuid(4), uuid(3)]]);
  // Without attachments the field is not there at all.
  type(w, 'plain', 'i3');
  assert.equal('attachments' in w.outgoing.send('i3', 't')!, false);
});

test('a saved message with attachments is read only when they are exactly attachments', () => {
  const good = { threadId: 'i', clientId: 'abcdef12', text: '', targets: ['pm'], at: 't', attachments: [file(1)] };
  assert.deepEqual(parseEntry(good), good);
  assert.deepEqual(parseEntry({ ...good, text: 'x' }), { ...good, text: 'x' });
  const pasted = file(2, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text: 'a\nb', lineCount: 2 });
  assert.deepEqual(parseEntry({ ...good, attachments: [pasted] })?.attachments, [pasted]);
  // More than a message takes (what a side chat that is gone kept), up to a bound.
  const many = Array.from({ length: 100 }, (_, i) => file(i));
  assert.deepEqual(parseEntry({ ...good, attachments: many })?.attachments, many);
  for (const attachments of [
    [],
    'x',
    [file(1), file(1)],
    Array.from({ length: 101 }, (_, i) => file(i)),
    [{ ...file(1), extra: true }],
    [{ ...file(1), id: 'not-a-uuid' }],
    [{ ...file(1), url: 'https://elsewhere.example/x' }],
    [{ ...file(1), kind: 'video' }],
    [{ ...file(1), sizeBytes: -1 }],
    [{ ...file(1), name: '' }],
    [{ ...file(1), text: 'only pasted text has text' }],
    [{ ...pasted, lineCount: 1.5 }],
    [null],
  ]) {
    assert.equal(parseEntry({ ...good, attachments }), null, JSON.stringify(attachments));
  }
  const { attachments: _none, ...bare } = good;
  assert.equal(parseEntry(bare), null, 'no text and no attachments is no message');
});

test('nothing is sent while an attachment uploads or failed', async () => {
  const b = browser();
  const w = b.open();
  type(w, 'with a file');
  w.attachments.addPastedText('i1', 'x'.repeat(2000));
  assert.equal(w.attachments.get('i1')[0]!.status, 'uploading');
  assert.equal(w.outgoing.send('i1', 't'), null);
  assert.equal(w.drafts.get('i1').text, 'with a file', 'the box keeps everything');
  await b.uploads[0]!.fail('Too large');
  assert.equal(w.attachments.get('i1')[0]!.status, 'error');
  assert.equal(w.outgoing.send('i1', 't'), null);
  w.attachments.retry('i1', w.attachments.get('i1')[0]!.id);
  await b.uploads[1]!.done(file(7, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text: 'x'.repeat(2000), lineCount: 1 }));
  const entry = w.outgoing.send('i1', 't')!;
  assert.deepEqual([entry.text, entry.attachments!.map((a) => a.id)], ['with a file', [uuid(7)]]);
});

test('Edit puts the text and the attachments back into an empty box; unchanged it is the same message, changed another', () => {
  const b = browser();
  const w = b.open();
  type(w, 'see these');
  attach(w, 'i1', file(1), file(2));
  const entry = w.outgoing.send('i1', 't')!;
  attach(w, 'i1', file(3));
  assert.equal(w.outgoing.edit(entry.clientId), false, 'the box has an attachment');
  w.attachments.remove('i1', uuid(3));
  assert.equal(w.outgoing.edit(entry.clientId), true);
  assert.deepEqual([w.drafts.get('i1').text, attached(w)], ['see these', [uuid(1), uuid(2)]]);
  assert.deepEqual(w.outgoing.get(), []);
  assert.deepEqual(b.open().attachments.get('i1').map((i) => i.id), [uuid(1), uuid(2)], 'kept across a reload');
  assert.equal(w.outgoing.send('i1', 't')!.clientId, entry.clientId, 'sent again as it was: never stored twice');

  // Another attachment makes it another message.
  w.outgoing.edit(entry.clientId);
  w.attachments.remove('i1', uuid(2));
  const changed = w.outgoing.send('i1', 't')!;
  assert.notEqual(changed.clientId, entry.clientId);
  assert.deepEqual(changed.attachments, [file(1)]);

  // Attachments only: the same, and the empty box after it is no message of its own.
  attach(w, 'i2', file(5));
  const only = w.outgoing.send('i2', 't')!;
  w.outgoing.edit(only.clientId);
  assert.equal(w.drafts.get('i2').clientId, only.clientId);
  assert.equal(w.outgoing.send('i2', 't')!.clientId, only.clientId);
  assert.equal(w.drafts.get('i2').clientId, undefined);
  attach(w, 'i2', file(6));
  assert.notEqual(w.outgoing.send('i2', 't')!.clientId, only.clientId);
});

test('Discard drops the message in every window; its attachments are not deleted on the server (they expire there)', () => {
  const b = browser();
  const w = b.open();
  attach(w, 'i1', file(1), file(2));
  const entry = w.outgoing.send('i1', 't')!;
  const other = b.open();
  other.outgoing.discard(entry.clientId);
  b.settle();
  assert.deepEqual([w.outgoing.get(), b.savedOutgoing()], [[], []]);
});

test('a stored message is the entry only with the same attachments in the same order', () => {
  const b = browser();
  const w = b.open();
  type(w, 'two files');
  attach(w, 'i1', file(1), file(2));
  const entry = w.outgoing.send('i1', 't')!;
  w.outgoing.noteStored(human(entry.clientId, 'two files', { attachments: [file(2), file(1)] }));
  w.outgoing.noteStored(human(entry.clientId, 'two files', { attachments: [file(1)] }));
  w.outgoing.noteStored(human(entry.clientId, 'two files'));
  assert.equal(w.outgoing.get().length, 1);
  assert.notEqual(w.outgoing.get()[0]!.clientId, entry.clientId, 'another message has its id: it needs its own');
  w.outgoing.noteStored(human(entry.clientId, 'two files', { attachments: [file(1), file(2)] }));
  assert.deepEqual(w.outgoing.get(), [], 'stored under the id it was begun with');
});

test('an Edit that turns out to be stored leaves an empty box, attachments too', () => {
  const b = browser();
  const w = b.open();
  attach(w, 'i1', file(1));
  const entry = w.outgoing.send('i1', 't')!;
  w.outgoing.edit(entry.clientId);
  // For someone else it is another message: the box keeps it, under an id of its own.
  w.outgoing.noteStored(human(entry.clientId, '', { attachments: [file(1)], meta: { clientId: entry.clientId, targets: ['designer'] } }));
  assert.deepEqual(attached(w), [uuid(1)]);
  assert.notEqual(w.drafts.get('i1').clientId, entry.clientId);
  attach(w, 'i2', file(2));
  const again = w.outgoing.send('i2', 't')!;
  w.outgoing.edit(again.clientId);
  w.outgoing.noteStored(human(again.clientId, '', { attachments: [file(2)], meta: { clientId: again.clientId, targets: again.targets } }));
  assert.deepEqual([w.drafts.get('i2').text, attached(w, 'i2')], ['', []]);
});

test('the attachments of a side chat deleted elsewhere move with its text; deleted here they go, not deleted on the server', async () => {
  const b = browser();
  const w = b.open();
  attach(w, 'sdc_1', file(1));
  w.attachments.addPastedText('sdc_1', 'y'.repeat(3000));
  await b.uploads[0]!.done(file(2, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', lineCount: 1 }));
  write(w, 'sdc_1', 'with files');
  load(w, 'p1', ['i1']);
  const [moved] = w.outgoing.get();
  assert.deepEqual([moved!.threadId, moved!.text, moved!.attachments!.map((a) => a.id)], ['i1', 'with files', [uuid(1), uuid(2)]]);
  assert.deepEqual(attached(w, 'sdc_1'), []);

  attach(w, 'sdc_2', file(3));
  write(w, 'sdc_2', 'sent');
  w.outgoing.send('sdc_2', 't');
  attach(w, 'sdc_2', file(4));
  await w.threads.discard('sdc_2', async () => undefined);
  assert.deepEqual([attached(w, 'sdc_2'), w.outgoing.get().filter((e) => e.threadId === 'sdc_2'), b.attachmentRecords()], [[], [], []]);
});

test('sending stores the message with its attachments before they leave the box', () => {
  const b = browser();
  const w = b.open();
  type(w, 'with files');
  attach(w, 'i1', file(1), file(2));
  const before = b.calls.length;
  const entry = w.outgoing.send('i1', 't')!;
  const calls = b.calls.slice(before);
  const stored = calls.findIndex((c) => c.startsWith(`set ${OUTGOING_PREFIX}`));
  const removed = [uuid(1), uuid(2)].map((id) => calls.indexOf(`remove ${attachmentKey('i1', id)}`));
  assert.ok(stored >= 0 && removed.every((i) => i > stored), calls.join('\n'));
  assert.deepEqual(entry.attachments, [file(1), file(2)]);
  assert.deepEqual(attached(w), []);

  // The same when a side chat that is gone keeps them in its main thread.
  const home = { projectId: 'p1', initiativeId: 'i1' };
  w.attachments.restore('sdc_1', [file(3)], home);
  write(w, 'sdc_1', 'kept');
  const then = b.calls.length;
  load(w, 'p1', ['i1']);
  const orphan = b.calls.slice(then);
  const kept = orphan.findIndex((c) => c.startsWith(`set ${OUTGOING_PREFIX}`));
  assert.ok(kept >= 0 && orphan.indexOf(`remove ${attachmentKey('sdc_1', uuid(3))}`) > kept, orphan.join('\n'));
});

test('more attachments than a message takes, after windows attached at once, are not sent', () => {
  const b = browser();
  const [w, other] = [b.open(), b.open()];
  type(w, 'many');
  attach(w, 'i1', ...Array.from({ length: 6 }, (_, i) => file(i + 1)));
  attach(other, 'i1', ...Array.from({ length: 5 }, (_, i) => file(i + 11)));
  b.settle();
  assert.equal(attached(w).length, 11);
  assert.equal(w.outgoing.send('i1', 't'), null);
  assert.deepEqual([w.drafts.get('i1').text, attached(w).length, w.outgoing.get()], ['many', 11, []], 'the box keeps everything');
  w.attachments.remove('i1', uuid(1));
  assert.equal(w.outgoing.send('i1', 't')!.attachments!.length, 10);
});

test('a box of attachments only in a side chat deleted elsewhere is kept in the main thread, whichever window attached them', async () => {
  const b = browser();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  const w = b.open();
  w.attachments.addPastedText('sdc_1', 'z'.repeat(3000), home);
  await b.uploads[0]!.done(file(1, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', lineCount: 1 }));
  assert.equal(w.drafts.details('sdc_1').home, undefined, 'no draft says where it belongs');
  load(w, 'p1', ['i1']);
  const [moved] = w.outgoing.get();
  assert.deepEqual([moved!.threadId, moved!.text, moved!.gone, moved!.attachments!.map((a) => a.id)], ['i1', '', true, [uuid(1)]]);
  assert.deepEqual(attached(w, 'sdc_1'), []);
  assert.equal([...b.items.keys()].some((k) => k.startsWith(ATTACHMENTS_PREFIX)), false);

  // Attached in another window, and learned after a reload: kept in the main thread too, and nothing is deleted on the server.
  const there = b.open();
  there.attachments.addFiles('sdc_2', [{ name: 'a.md', type: 'text/markdown', size: 3 } as File], home);
  await b.uploads[1]!.done(file(2));
  const here = b.open();
  assert.deepEqual(attached(here, 'sdc_2'), [uuid(2)]);
  load(here, 'p1', ['i1']);
  assert.deepEqual(attached(here, 'sdc_2'), []);
  assert.deepEqual(
    here.outgoing.get().map((e) => [e.threadId, e.gone, e.attachments!.map((a) => a.id)]),
    [['i1', true, [uuid(1)]], ['i1', true, [uuid(2)]]],
  );
  assert.equal(b.items.has(attachmentKey('sdc_2', uuid(2))), false);
  assert.deepEqual(b.open().outgoing.get().map((e) => e.attachments!.map((a) => a.id)), [[uuid(1)], [uuid(2)]], 'also after a reload');
  // A box whose thread is there stays.
  here.attachments.restore('sdc_3', [file(3)], home);
  load(here, 'p1', ['i1'], [['sdc_3', 'i1']]);
  assert.deepEqual(attached(here, 'sdc_3'), [uuid(3)]);
});

// ---------------------------------------------------------------------------
// Moves between records: the source stays until where it went is stored
// ---------------------------------------------------------------------------

const refuse = (prefix: string) => (key: string) => key.startsWith(prefix);
const pastedFile = (n: number) => file(n, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', lineCount: 1 });

test('a send whose message cannot be stored empties the box here only: a reload has the draft, text and attachments', () => {
  const b = browser();
  const w = b.open();
  type(w, 'hello');
  attach(w, 'i1', file(1));
  b.block(refuse(OUTGOING_PREFIX));
  const entry = w.outgoing.send('i1', 't')!;
  assert.deepEqual([entry.text, entry.attachments!.map((a) => a.id)], ['hello', [uuid(1)]]);
  assert.deepEqual([w.drafts.get('i1').text, attached(w), w.outgoing.get().length], ['', [], 1], 'here it is on its way, as always');
  b.block(false);
  const again = b.open();
  assert.deepEqual([again.drafts.get('i1').text, again.drafts.get('i1').clientId, attached(again)], ['hello', entry.clientId, [uuid(1)]]);
  // Once it turns out to be stored, the draft that is it goes.
  again.outgoing.noteStored(human(entry.clientId, 'hello', { attachments: [file(1)] }));
  assert.deepEqual([again.drafts.get('i1').text, attached(again)], ['', []]);
  assert.deepEqual([b.savedDraft('i1')?.text ?? '', b.attachmentRecords()], ['', []]);
});

test('a side chat kept in its main thread where that cannot be stored stays stored where it was', () => {
  const b = browser();
  const w = b.open();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  write(w, 'sdc_1', 'side question');
  w.attachments.restore('sdc_1', [file(2)], home);
  b.block(refuse(OUTGOING_PREFIX));
  load(w, 'p1', ['i1']);
  assert.deepEqual(
    w.outgoing.get().map((e) => [e.threadId, e.text, e.gone]),
    [['i1', 'side question', true]],
  );
  assert.deepEqual([w.drafts.get('sdc_1').text, attached(w, 'sdc_1')], ['', []]);
  b.block(false);
  const again = b.open();
  assert.deepEqual([again.drafts.get('sdc_1').text, attached(again, 'sdc_1')], ['side question', [uuid(2)]]);
  // The next load keeps it, stored this time.
  const { rev } = b.savedDraft('sdc_1')!;
  load(again, 'p1', ['i1']);
  assert.deepEqual(
    b.savedOutgoing().map((e) => [e.threadId, e.text, e.attachments!.map((a) => a.id), e.clientId]),
    [['i1', 'side question', [uuid(2)], orphanId('sdc_1', rev)]],
  );
  assert.deepEqual([b.savedDraft('sdc_1')?.text ?? '', b.attachmentRecords()], ['', []]);
});

test('an Edit whose draft cannot be stored leaves the message stored: a reload has it again', () => {
  const b = browser();
  const w = b.open();
  type(w, 'hello');
  attach(w, 'i1', file(1));
  const entry = w.outgoing.send('i1', 't')!;
  b.block((k) => k.startsWith(DRAFT_PREFIX) || k.startsWith(ATTACHMENTS_PREFIX));
  assert.equal(w.outgoing.edit(entry.clientId), true);
  assert.deepEqual([w.drafts.get('i1').text, attached(w), w.outgoing.get()], ['hello', [uuid(1)], []], 'here it is in the box');
  b.block(false);
  assert.deepEqual(b.savedOutgoing(), [entry]);
  assert.deepEqual(b.open().outgoing.get(), [entry]);
  // Stored, it goes from storage too.
  const x = b.open();
  assert.equal(x.outgoing.edit(entry.clientId), true);
  assert.deepEqual(b.savedOutgoing(), []);
  assert.deepEqual([b.open().drafts.get('i1').text, attached(b.open())], ['hello', [uuid(1)]]);
});

// ---------------------------------------------------------------------------
// A draft is sent only with everything in its box
// ---------------------------------------------------------------------------

test('a draft whose box changed elsewhere is not cleared by sending its text alone', async () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  type(x, 'hello');
  b.settle();
  const { clientId } = y.drafts.get('i1');
  assert.equal(clientId, x.drafts.get('i1').clientId);
  y.attachments.addFiles('i1', [{ name: 'a.md', type: 'text/markdown', size: 3 } as File]);
  assert.notEqual(y.drafts.get('i1').clientId, clientId, 'a change to the attachments makes it another message');
  await b.uploads[0]!.done(file(1));
  const sent = x.outgoing.send('i1', 't')!;
  assert.deepEqual([sent.clientId, sent.attachments], [clientId, undefined]);
  b.settle();
  assert.deepEqual([y.drafts.get('i1').text, attached(y)], ['hello', [uuid(1)]]);
  assert.equal(b.savedDraft('i1')!.text, 'hello');
  const again = b.open();
  assert.deepEqual([again.drafts.get('i1').text, attached(again)], ['hello', [uuid(1)]]);
  // Its message being stored does not clear it either.
  y.outgoing.noteStored(human(clientId!, 'hello'));
  assert.deepEqual([y.drafts.get('i1').text, attached(y)], ['hello', [uuid(1)]]);
});

test('a draft under a stored message’s id, with other attachments, is kept, under an id of its own', () => {
  const b = browser();
  const w = b.open();
  type(w, 'hello');
  const { clientId } = w.drafts.get('i1');
  // Put back by Edit: the same id, with an attachment the message does not have.
  attach(w, 'i1', file(1));
  assert.equal(w.drafts.get('i1').clientId, clientId);
  w.outgoing.noteStored(human(clientId!, 'hello'));
  assert.deepEqual([w.drafts.get('i1').text, attached(w)], ['hello', [uuid(1)]]);
  assert.notEqual(w.drafts.get('i1').clientId, clientId);
  // Or one that is not uploaded.
  type(w, 'with a paste', 'i2');
  const id2 = w.drafts.get('i2').clientId!;
  w.attachments.addPastedText('i2', 'p'.repeat(100));
  w.drafts.restore('i2', { text: 'with a paste', targets: ['pm'], clientId: id2 });
  w.outgoing.noteStored(human(id2, 'with a paste', { initiativeId: 'i2' }));
  assert.equal(w.drafts.get('i2').text, 'with a paste');
  assert.notEqual(w.drafts.get('i2').clientId, id2);
});

// ---------------------------------------------------------------------------
// A side chat deleted elsewhere loses nothing
// ---------------------------------------------------------------------------

test('a paste uploading in a side chat deleted elsewhere goes on in the main thread’s box', async () => {
  const b = browser();
  const w = b.open();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  type(w, 'main text', 'i1');
  w.attachments.restore('i1', [file(9)], home);
  w.attachments.addPastedText('sdc_1', 'q'.repeat(3000), home);
  const [paste] = w.attachments.get('sdc_1');
  load(w, 'p1', ['i1']);
  assert.deepEqual(attached(w, 'sdc_1'), []);
  assert.deepEqual(
    w.attachments.get('i1').map((i) => [i.id, i.status]),
    [
      [uuid(9), 'ready'],
      [paste!.id, 'uploading'],
    ],
    'after what the box held',
  );
  assert.equal(w.drafts.get('i1').text, 'main text', 'its text is untouched');
  assert.equal(b.uploads[0]!.signal.aborted, false);
  assert.equal(w.outgoing.get().length, 0, 'nothing to keep as a message');
  await b.uploads[0]!.done(pastedFile(1));
  assert.deepEqual(attached(w, 'i1'), [uuid(9), uuid(1)]);
  assert.deepEqual(attached(b.open(), 'i1'), [uuid(9), uuid(1)], 'also after a reload');
  assert.equal([...b.items.keys()].some((k) => k.startsWith(`${ATTACHMENTS_PREFIX}sdc_1:`)), false);
});

test('a failed upload in a side chat deleted elsewhere is kept in the main thread’s box, to be retried', async () => {
  const b = browser();
  const w = b.open();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  w.attachments.addPastedText('sdc_1', 'r'.repeat(3000), home);
  await b.uploads[0]!.fail('Upload failed');
  // Another window learns of the deletion.
  const other = b.open();
  assert.deepEqual(other.attachments.get('sdc_1').map((i) => i.status), ['error']);
  load(other, 'p1', ['i1']);
  b.settle();
  for (const win of [w, other, b.open()]) {
    assert.deepEqual(attached(win, 'sdc_1'), []);
    assert.deepEqual(win.attachments.get('i1').map((i) => [i.kind, i.status, i.text?.length]), [['pasted-text', 'error', 3000]]);
  }
  other.attachments.retry('i1', other.attachments.get('i1')[0]!.id);
  assert.equal(b.uploads[1]!.item.text, 'r'.repeat(3000));
  await b.uploads[1]!.done(pastedFile(1));
  b.settle();
  assert.deepEqual([attached(w, 'i1'), attached(other, 'i1')], [[uuid(1)], [uuid(1)]]);
});

test('every window that finds a side chat gone keeps its content once', async () => {
  const b = browser();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  const [x, y] = [b.open(), b.open()];
  write(x, 'sdc_1', 'the same');
  x.attachments.restore('sdc_1', [file(1)], home);
  b.settle();
  const { rev } = b.savedDraft('sdc_1')!;
  load(x, 'p1', ['i1']);
  load(y, 'p1', ['i1']); // before it hears of the other
  b.settle();
  for (const win of [x, y, b.open()]) {
    assert.deepEqual(
      win.outgoing.get().map((e) => [e.clientId, e.text, e.attachments!.map((a) => a.id)]),
      [[orphanId('sdc_1', rev), 'the same', [uuid(1)]]],
    );
  }
  assert.equal(b.savedOutgoing().length, 1);
});

test('more attachments than a message takes, kept from a side chat that is gone, survive a reload', () => {
  const b = browser();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  const [w, other] = [b.open(), b.open()];
  write(w, 'sdc_1', 'many');
  w.attachments.restore('sdc_1', Array.from({ length: 6 }, (_, i) => file(i + 1)), home);
  other.attachments.restore('sdc_1', Array.from({ length: 5 }, (_, i) => file(i + 11)), home);
  b.settle();
  load(w, 'p1', ['i1']);
  const again = b.open();
  const [kept] = again.outgoing.get();
  assert.deepEqual([kept!.text, kept!.gone, kept!.attachments!.length], ['many', true, 11]);
  // It is not sent as it is: Edit puts it into the box, which says how many to remove.
  assert.equal(again.outgoing.edit(kept!.clientId), true);
  assert.equal(again.outgoing.send('i1', 't'), null);
  assert.deepEqual([again.drafts.get('i1').text, attached(again).length], ['many', 11]);
});

// ---------------------------------------------------------------------------
// The browser never deletes an upload on the server
// ---------------------------------------------------------------------------

test('removing an attachment takes it out of the box and out of storage only; what a message holds stays as it is', () => {
  const b = browser();
  const w = b.open();
  type(w, 'one', 'i1');
  attach(w, 'i1', file(1));
  const one = w.outgoing.send('i1', 't')!;
  attach(w, 'i2', file(1), file(2));
  w.attachments.remove('i2', uuid(1));
  assert.deepEqual([attached(w, 'i2'), b.attachmentRecords()], [[uuid(2)], [attachmentKey('i2', uuid(2))]]);
  assert.deepEqual(b.savedOutgoing().map((e) => e.attachments!.map((a) => a.id)), [[uuid(1)]], 'the message still has it');
  w.outgoing.discard(one.clientId);
  w.attachments.remove('i2', uuid(2));
  assert.deepEqual([b.attachmentRecords(), b.savedOutgoing()], [[], []]);
  // Nothing here can ask the server to delete an upload: the store has no such dependency.
  assert.equal(Object.keys(w.attachments).includes('discard'), false);
});

// ---------------------------------------------------------------------------
// One id for one message of attachments only
// ---------------------------------------------------------------------------

test('windows that send the same box of attachments only send one message', () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  attach(x, 'i1', file(1), file(2));
  b.settle();
  assert.deepEqual(attached(y), [uuid(1), uuid(2)]);
  const one = x.outgoing.send('i1', 't1')!;
  const two = y.outgoing.send('i1', 't2')!; // before it hears of the other
  assert.match(one.clientId, /^a-[0-9a-f]{32}$/);
  assert.equal(two.clientId, one.clientId);
  b.settle();
  assert.deepEqual(b.savedOutgoing().map((e) => e.clientId), [one.clientId]);
  // Another box is another message: other attachments, another order, other recipients, another thread.
  const ids = [
    [[file(1)], ['pm'], 'i1'],
    [[file(2), file(1)], ['pm'], 'i1'],
    [[file(1), file(2)], ['architect'], 'i1'],
    [[file(1), file(2)], ['pm'], 'i2'],
  ].map(([list, targets, thread]) => {
    const c = browser().open();
    attach(c, thread as string, ...(list as MessageAttachment[]));
    return c.outgoing.send(thread as string, 't', targets as ['pm'])!.clientId;
  });
  assert.equal(new Set([one.clientId, ...ids]).size, 5);
  // A stored message of them empties a box that is it, in any window.
  const z = b.open();
  attach(z, 'i7', file(4));
  const id = browser().open();
  attach(id, 'i7', file(4));
  const sent = id.outgoing.send('i7', 't')!;
  z.outgoing.noteStored(human(sent.clientId, '', { attachments: [file(4)], meta: { clientId: sent.clientId, targets: sent.targets } }));
  assert.deepEqual(attached(z, 'i7'), []);
});

// ---------------------------------------------------------------------------
// The same message twice: the stored one stays
// ---------------------------------------------------------------------------

test('of the same message sent in two windows, the stored one stays when the other window’s could not be stored', () => {
  const b = browser();
  const [a, other] = [b.open(), b.open()];
  type(a, 'hello');
  attach(a, 'i1', file(1));
  b.settle();
  assert.deepEqual([other.drafts.get('i1').text, attached(other)], ['hello', [uuid(1)]]);
  // A's write is refused; B sends the same draft before it hears of A, and B's is stored.
  b.block(refuse(OUTGOING_PREFIX));
  const one = a.outgoing.send('i1', 't1')!;
  b.block(false);
  const two = other.outgoing.send('i1', 't2')!;
  assert.equal(two.clientId, one.clientId, 'the same message');
  assert.equal(b.savedOutgoing().length, 1);
  b.settle();
  const fresh = b.open();
  assert.deepEqual(
    fresh.outgoing.get().map((e) => [e.clientId, e.text, e.attachments!.map((x) => x.id)]),
    [[one.clientId, 'hello', [uuid(1)]]],
  );
  assert.deepEqual([fresh.drafts.get('i1').text, attached(fresh)], ['', []]);
  for (const w of [a, other]) assert.deepEqual(w.outgoing.get().map((e) => e.clientId), [one.clientId]);
  assert.equal(b.savedOutgoing().length, 1);
});

// ---------------------------------------------------------------------------
// A side chat that is gone: every stored version of its text, and its attachments, are kept
// ---------------------------------------------------------------------------

test('a side chat deleted elsewhere keeps every stored version of its text, one this window has not heard of too', () => {
  const b = browser();
  const [a, other] = [b.open(), b.open()];
  // Both edit it before hearing of each other: two stored versions.
  write(a, 'sdc_1', 'from a');
  write(other, 'sdc_1', 'from b');
  assert.equal(b.savedDrafts().filter((d) => d.threadId === 'sdc_1').length, 2);
  // A learns of the deletion before B's edit reaches it.
  load(a, 'p1', ['i1']);
  b.settle();
  const texts = (w: Win) =>
    w.outgoing
      .get()
      .map((e) => [e.threadId, e.text, e.gone])
      .sort((x, y) => (x[1]! < y[1]! ? -1 : 1));
  assert.deepEqual(texts(b.open()), [
    ['i1', 'from a', true],
    ['i1', 'from b', true],
  ]);
  assert.equal(b.savedDraft('sdc_1'), undefined);
  // B learns of it too: each is there once.
  load(other, 'p1', ['i1']);
  b.settle();
  for (const w of [a, other, b.open()]) assert.deepEqual(texts(w), texts(b.open()));
  assert.equal(b.savedOutgoing().length, 2);
  // A version whose message cannot be stored stays stored where it was.
  const c = browser();
  const [x, y] = [c.open(), c.open()];
  write(x, 'sdc_2', 'one');
  write(y, 'sdc_2', 'two');
  let writes = 0;
  c.block((k) => k.startsWith(OUTGOING_PREFIX) && ++writes === 2);
  load(x, 'p1', ['i1']);
  c.block(false);
  assert.equal(x.outgoing.get().length, 2);
  assert.deepEqual(
    c.savedDrafts().filter((d) => d.threadId === 'sdc_2').map((d) => d.text),
    ['one'],
    'the newest went first; the other one stays',
  );
  const again = c.open();
  load(again, 'p1', ['i1']);
  assert.deepEqual(
    c.savedOutgoing().map((e) => e.text),
    ['two', 'one'],
  );
  assert.deepEqual(c.savedDrafts().filter((d) => d.threadId === 'sdc_2'), []);
});

test('an item moved from a side chat that is gone stays where it was until the main thread has it; removed, it is gone from both', async () => {
  const b = browser();
  const w = b.open();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  w.attachments.addPastedText('sdc_1', 'q'.repeat(3000), home);
  await b.uploads[0]!.fail('Upload failed');
  w.attachments.addPastedText('sdc_1', 'r'.repeat(3000), home);
  await b.uploads[1]!.fail('Upload failed');
  const [one, two] = w.attachments.get('sdc_1').map((i) => i.id);
  b.block(refuse(`${ATTACHMENTS_PREFIX}i1:`));
  load(w, 'p1', ['i1']);
  assert.deepEqual(attached(w, 'i1'), [one, two]);
  assert.deepEqual(b.attachmentRecords().sort(), [attachmentKey('sdc_1', one!), attachmentKey('sdc_1', two!)].sort(), 'their records stay where they were');
  // Removed there: its record where it was goes too, so a reload does not bring it back.
  w.attachments.remove('i1', one!);
  assert.deepEqual(b.attachmentRecords(), [attachmentKey('sdc_1', two!)]);
  assert.deepEqual(attached(b.open(), 'sdc_1'), [two]);
  // Once storage takes the other one's record there, the one where it was goes.
  b.block(false);
  w.attachments.retry('i1', two!);
  assert.deepEqual(b.attachmentRecords(), [attachmentKey('i1', two!)]);
  const again = b.open();
  load(again, 'p1', ['i1']);
  assert.deepEqual([attached(again, 'sdc_1'), attached(again, 'i1')], [[], [two]]);
});

test('where the list cannot take a gone side chat’s attachments they go into the main thread’s box; its text waits for room', () => {
  const b = browser();
  const w = b.open();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  for (let i = 0; i < 50; i++) {
    write(w, `i${i + 10}`, 'x', 'p2', `i${i + 10}`);
    w.outgoing.send(`i${i + 10}`, 't');
  }
  type(w, 'main', 'i1');
  w.attachments.restore('i1', [file(9)], home);
  write(w, 'sdc_1', 'kept');
  w.attachments.restore('sdc_1', [file(1), file(2)], home);
  load(w, 'p1', ['i1']);
  assert.deepEqual([attached(w, 'i1'), attached(w, 'sdc_1'), w.drafts.get('sdc_1').text], [[uuid(9), uuid(1), uuid(2)], [], 'kept']);
  assert.deepEqual(b.attachmentRecords().sort(), [uuid(1), uuid(2), uuid(9)].map((id) => attachmentKey('i1', id)).sort());
  assert.deepEqual(attached(b.open(), 'i1'), [uuid(9), uuid(1), uuid(2)], 'also after a reload');
  // Once there is room, the text follows.
  w.outgoing.discard(w.outgoing.get()[0]!.clientId);
  load(w, 'p1', ['i1']);
  assert.equal(w.drafts.get('sdc_1').text, '');
  assert.deepEqual(
    w.outgoing.get().filter((e) => e.gone).map((e) => [e.text, e.attachments]),
    [['kept', undefined]],
  );

  // More than a kept message takes: they go into the box, which says how many to remove; the text moves now.
  const c = browser();
  const x = c.open();
  write(x, 'sdc_2', 'many');
  x.attachments.restore('sdc_2', Array.from({ length: 101 }, (_, i) => file(i + 1)), home);
  load(x, 'p1', ['i1']);
  assert.equal(attached(x, 'i1').length, 101);
  assert.equal(attachmentSendBlock(x.attachments.get('i1')), 'At most 10 attachments per message. Remove 91.');
  assert.deepEqual(
    x.outgoing.get().map((e) => [e.text, e.attachments]),
    [['many', undefined]],
  );
  assert.equal(attached(c.open(), 'i1').length, 101);
});

// ---------------------------------------------------------------------------
// A paste that cannot be attached goes into the message box
// ---------------------------------------------------------------------------

test('a paste that cannot be attached is put into the message box, after its text, and says so', () => {
  const b = browser();
  const w = b.open();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  w.drafts.set('i1', { text: 'see: ', targets: ['architect'] }, home);
  const large = 'x'.repeat(ATTACHMENT_LIMITS.maxPastedTextBytes + 1);
  w.attachments.addPastedText('i1', large, home, ['architect']);
  assert.deepEqual([w.drafts.get('i1').text, w.drafts.get('i1').targets, attached(w)], [`see: ${large}`, ['architect'], []]);
  assert.match(w.attachments.notice('i1')!, /^The pasted text is too large to attach \(.+; the limit is 512 KB\), so it was put in the message box\.$/);
  assert.equal(b.open().drafts.get('i1').text, `see: ${large}`, 'stored like anything typed');
  // A full box: the same.
  attach(w, 'i2', ...Array.from({ length: 10 }, (_, i) => file(i + 1)));
  w.attachments.addPastedText('i2', 'one more', home, ['pm']);
  assert.deepEqual([w.drafts.get('i2').text, attached(w, 'i2').length], ['one more', 10]);
  assert.equal(w.attachments.notice('i2'), 'At most 10 attachments per message, so the pasted text was put in the message box.');
});

// ---------------------------------------------------------------------------
// What this browser holds is kept on the server
// ---------------------------------------------------------------------------

test('every upload a box or an outgoing message holds, here or in storage, is kept; one the server lost fails in its box, and its message says so', async () => {
  const b = browser();
  const w = b.open();
  attach(w, 'i1', file(1));
  type(w, 'stored', 'i2');
  attach(w, 'i2', file(2));
  w.outgoing.send('i2', 't');
  // An outgoing message in this window only, and another window's box, in storage only here.
  b.block(refuse(OUTGOING_PREFIX));
  type(w, 'here only', 'i3');
  attach(w, 'i3', file(3));
  w.outgoing.send('i3', 't');
  b.block(false);
  const there = b.open();
  attach(there, 'i4', file(4), file(5));
  const asked: string[][] = [];
  const keeper = createAttachmentKeeper({
    keep: async (ids) => {
      asked.push([...ids]);
      return { kept: [uuid(4)], claimed: [uuid(5)] };
    },
    held: () => holdingOf(w),
    every: () => undefined,
    online: () => undefined,
    after: () => () => undefined,
  });
  await keeper.run();
  assert.deepEqual(asked.flat().sort(), [1, 2, 3, 4, 5].map(uuid));
  // In a box: failed, saying why. A claimed one is left alone. An outgoing message says it (and storage, where it is stored).
  assert.deepEqual(w.attachments.get('i1').map((i) => [i.status, i.error]), [['error', ATTACHMENT_GONE]]);
  assert.deepEqual(attached(there, 'i4'), [uuid(4), uuid(5)]);
  assert.ok([4, 5].every((n) => b.items.has(attachmentKey('i4', uuid(n)))));
  assert.deepEqual(
    w.outgoing.get().map((e) => [e.attachments!.map((a) => a.id), e.unavailable]),
    [
      [[uuid(2)], [uuid(2)]],
      [[uuid(3)], [uuid(3)]],
    ],
  );
  assert.deepEqual(b.savedOutgoing().map((e) => e.unavailable), [[uuid(2)]], 'the one in this window only is not written');
  assert.equal(w.outgoing.send('i1', 't'), null, 'nothing is sent with it');
  // A failed call changes nothing.
  const offline = createAttachmentKeeper({
    keep: () => Promise.reject(new Error('offline')),
    held: () => ({ ids: w.outgoing.holding().ids, gone: () => assert.fail('nothing is gone') }),
    every: () => undefined,
    online: () => undefined,
    after: () => () => undefined,
  });
  await offline.run();
});

// ---------------------------------------------------------------------------
// A send clears only the box records it took
// ---------------------------------------------------------------------------

test('a window that hears of a send late clears none of a box put back meanwhile: it survives a reload', () => {
  for (const processes of [false, true]) {
    const b = browser({ processes });
    const [a, w] = [b.open(), b.open()];
    attach(w, 'i1', file(1));
    b.settle();
    assert.deepEqual(attached(a), [uuid(1)]);
    // Attachments only, sent and at once put back by Edit, before the other window hears of anything.
    const entry = w.outgoing.send('i1', 't')!;
    assert.deepEqual([entry.text, entry.took!.map((t) => t.key)], ['', [attachmentKey('i1', uuid(1))]]);
    assert.equal(w.outgoing.edit(entry.clientId), true);
    b.settle();
    for (const win of [a, w, b.open()]) assert.deepEqual([attached(win), win.outgoing.get()], [[uuid(1)], []], `processes: ${processes}`);
    assert.deepEqual(b.attachmentRecords(), [attachmentKey('i1', uuid(1))]);
  }
});

test('a send clears its own box records, in its window, in others, and at a reload after a window closed between the writes', () => {
  const b = browser();
  const [a, w] = [b.open(), b.open()];
  attach(w, 'i1', file(1), file(2));
  b.settle();
  w.outgoing.send('i1', 't');
  b.settle();
  assert.deepEqual([attached(a), attached(w), b.attachmentRecords()], [[], [], []]);
  // The message was stored, and its window closed before the box records went (here: their removal is refused): a
  // reload clears them.
  attach(w, 'i2', file(3));
  b.block(refuse(ATTACHMENTS_PREFIX));
  w.outgoing.send('i2', 't');
  b.block(false);
  b.close(w);
  assert.deepEqual([b.savedOutgoing().length, b.attachmentRecords()], [2, [attachmentKey('i2', uuid(3))]]);
  const again = b.open();
  assert.deepEqual([attached(again, 'i2'), b.attachmentRecords()], [[], []]);
  // A record of another generation under that key (put back since) stays.
  attach(again, 'i2', file(3));
  assert.deepEqual(attached(b.open(), 'i2'), [uuid(3)]);
  assert.deepEqual(b.attachmentRecords(), [attachmentKey('i2', uuid(3))]);
});

// ---------------------------------------------------------------------------
// An attachment the server no longer has, in an outgoing message
// ---------------------------------------------------------------------------

const ticks = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
/** A keeper whose calls answer `answer`. */
const keeperOf = (held: () => ReturnType<typeof holdingOf>, answer: { kept: string[]; claimed: string[] }) =>
  createAttachmentKeeper({ keep: async () => answer, held, every: () => undefined, online: () => undefined, after: () => () => undefined });

test('an outgoing message whose attachments the server lost says so: Retry is refused, Edit puts them back failed, and Retry there uploads them again', async () => {
  const idb = fakeSources();
  const b = browser({ sources: idb.sources });
  const w = b.open();
  type(w, 'see the plan');
  w.attachments.addFiles('i1', [new File(['# plan'], 'plan.md', { type: 'text/markdown' })]);
  const added = w.attachments.get('i1')[0]!.id;
  await ticks();
  await b.uploads[0]!.done(file(1, { name: 'plan.md', sizeBytes: 6 }));
  const text = 'p'.repeat(2000);
  w.attachments.addPastedText('i1', text);
  const pasted = w.attachments.get('i1')[1]!.id;
  await b.uploads[1]!.done(file(2, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text, lineCount: 1 }));
  const entry = w.outgoing.send('i1', 't')!;
  assert.equal(idb.kept.has(added), true, 'sent: its bytes stay until the message is stored');

  // A claimed one changes nothing; gone ones are said on the message, in storage too.
  await keeperOf(() => holdingOf(w), { kept: [], claimed: [uuid(1), uuid(2)] }).run();
  assert.equal(w.outgoing.get()[0]!.unavailable, undefined);
  await keeperOf(() => holdingOf(w), { kept: [], claimed: [] }).run();
  assert.deepEqual(b.savedOutgoing().map((e) => [e.clientId, e.unavailable]), [[entry.clientId, [uuid(1), uuid(2)]]]);
  assert.equal(UNAVAILABLE_NOTICE, 'An attachment is no longer on the server. Edit the message and remove it.');

  // After a reload, Edit puts them back as failed ones that say so, under the ids they were added under.
  const r = b.open();
  assert.deepEqual(r.outgoing.get()[0]!.unavailable, [uuid(1), uuid(2)]);
  assert.equal(r.outgoing.edit(entry.clientId), true);
  const chips = (win: Win) => win.attachments.get('i1').map((i) => [i.id, i.name, i.status, i.error]);
  const failed = [
    [added, 'plan.md', 'error', ATTACHMENT_GONE],
    [pasted, 'Pasted text', 'error', ATTACHMENT_GONE],
  ];
  assert.deepEqual(chips(r), failed);
  assert.deepEqual([r.drafts.get('i1').text, b.savedOutgoing()], ['see the plan', []]);
  assert.deepEqual(chips(b.open()), failed, 'also after a reload');
  assert.equal(r.outgoing.send('i1', 't'), null);
  // Retry uploads the file from IndexedDB, the paste from its text.
  const again = b.open();
  again.attachments.retry('i1', added);
  again.attachments.retry('i1', pasted);
  await ticks();
  // The paste starts first: the file's bytes are read from IndexedDB before it starts.
  const [paste, plan] = [b.uploads[2]!, b.uploads[3]!];
  assert.deepEqual([paste.item.text, await plan.item.file!.text()], [text, '# plan']);
  await plan.done(file(3, { name: 'plan.md', sizeBytes: 6 }));
  await paste.done(file(4, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text, lineCount: 1 }));
  const resent = again.outgoing.send('i1', 't')!;
  assert.deepEqual([resent.text, resent.attachments!.map((a) => a.id), resent.unavailable], ['see the plan', [uuid(3), uuid(4)], undefined]);
});

test('a keep answer never brings back an outgoing message another window dealt with meanwhile', async () => {
  const b = browser();
  const [w, other] = [b.open(), b.open()];
  attach(w, 'i1', file(1));
  const entry = w.outgoing.send('i1', 't')!;
  b.settle();
  const holding = holdingOf(w);
  other.outgoing.discard(entry.clientId);
  holding.gone(new Set([uuid(1)]));
  assert.deepEqual(b.savedOutgoing(), []);
  b.settle();
  assert.deepEqual([w.outgoing.get(), b.open().outgoing.get()], [[], []]);
});

// ---------------------------------------------------------------------------
// A file's bytes stay until it is sent or removed
// ---------------------------------------------------------------------------

test('a file’s bytes stay through send and Edit, are released when its message is stored or discarded, and go when their lease is over', async () => {
  const idb = fakeSources();
  const b = browser({ sources: idb.sources });
  const w = b.open();
  const upload = async (threadId: string, name: string, n: number) => {
    w.attachments.addFiles(threadId, [new File([name], name, { type: 'text/markdown' })]);
    const id = w.attachments.get(threadId).at(-1)!.id;
    await ticks();
    await b.uploads.at(-1)!.done(file(n, { name }));
    await ticks();
    return id;
  };
  type(w, 'stored');
  const one = await upload('i1', 'one.md', 1);
  const stored = w.outgoing.send('i1', 't')!;
  assert.equal(idb.kept.has(one), true);
  // Edit and send again: still there.
  w.outgoing.edit(stored.clientId);
  const resent = w.outgoing.send('i1', 't')!;
  assert.deepEqual([resent.clientId, idb.kept.has(one)], [stored.clientId, true]);
  b.open().outgoing.noteStored(human(stored.clientId, 'stored', { attachments: [file(1, { name: 'one.md' })] }));
  await ticks();
  assert.equal(idb.kept.get(one)?.releasedAt !== undefined, true, 'stored: released');

  type(w, 'discarded', 'i2');
  const two = await upload('i2', 'two.md', 2);
  const dropped = w.outgoing.send('i2', 't')!;
  w.outgoing.discard(dropped.clientId);
  await ticks();
  assert.equal(idb.kept.get(two)?.releasedAt !== undefined, true, 'discarded: released');

  // Moved with a side chat that is gone, they stay.
  write(w, 'sdc_1', 'side');
  const three = await upload('sdc_1', 'three.md', 3);
  load(w, 'p1', ['i1', 'i2']);
  await ticks();
  assert.deepEqual([w.outgoing.get().find((e) => e.gone)!.took!.map((t) => t.from), idb.kept.get(three)?.releasedAt], [[three], undefined]);

  // Their lease over, the released ones go (once this window heard of the stored message); what a message still holds stays.
  b.settle();
  b.later(SOURCE_LEASE_MS + 1);
  await w.attachments.collect();
  assert.deepEqual([idb.kept.has(one), idb.kept.has(two), idb.kept.has(three)], [false, false, true]);
});

test('Remove in a window that cannot see another window’s message in memory only releases the bytes; after a reload, Retry still finds them', async () => {
  const idb = fakeSources();
  const b = browser({ sources: idb.sources });
  const [a, w] = [b.open(), b.open()];
  a.attachments.addFiles('i1', [new File(['# plan'], 'plan.md', { type: 'text/markdown' })]);
  const added = a.attachments.get('i1')[0]!.id;
  await ticks();
  await b.uploads[0]!.done(file(1, { name: 'plan.md', sizeBytes: 6 }));
  await ticks();
  b.settle();
  assert.deepEqual(attached(w), [uuid(1)]);
  // Its bytes were stored long ago.
  b.later(SOURCE_LEASE_MS + 1);
  // A sends; storage refuses the message: it is in A's memory only, and the box record stays.
  b.block(refuse(OUTGOING_PREFIX));
  const entry = a.outgoing.send('i1', 't')!;
  b.block(false);
  assert.deepEqual([b.savedOutgoing(), attached(a), b.attachmentRecords()], [[], [], [attachmentKey('i1', uuid(1))]]);
  // B still shows it, and removes it: its bytes are released, not deleted, and no collection deletes them now.
  w.attachments.remove('i1', uuid(1));
  await ticks();
  assert.equal(idb.kept.get(added)?.releasedAt !== undefined, true);
  await w.attachments.collect();
  await a.attachments.collect();
  assert.equal(idb.kept.has(added), true);
  // The server let the upload expire. A puts the message back with Edit: failed, and its bytes are held again.
  await keeperOf(() => holdingOf(a), { kept: [], claimed: [] }).run();
  assert.equal(a.outgoing.edit(entry.clientId), true);
  await ticks();
  assert.equal(idb.kept.get(added)?.releasedAt, undefined);
  // After a reload, Retry uploads it from its bytes.
  const r = b.open();
  assert.deepEqual(r.attachments.get('i1').map((i) => [i.id, i.status, i.error]), [[added, 'error', ATTACHMENT_GONE]]);
  r.attachments.retry('i1', added);
  await ticks();
  assert.equal(await b.uploads.at(-1)!.item.file!.text(), '# plan');
});

// ---------------------------------------------------------------------------
// A removal is of the generation it expects
// ---------------------------------------------------------------------------

test('a removal storage refused, tried again later, never removes a record another window put back meanwhile', () => {
  const b = browser();
  const [a, w] = [b.open(), b.open()];
  attach(a, 'i1', file(1));
  b.settle();
  // A sends; storage refuses to remove the box record.
  b.block(refuse(ATTACHMENTS_PREFIX));
  const entry = a.outgoing.send('i1', 't')!;
  b.block(false);
  assert.deepEqual(b.attachmentRecords(), [attachmentKey('i1', uuid(1))]);
  b.settle();
  // B, whose box the send emptied, puts it back with Edit: the same key, another generation.
  assert.deepEqual(attached(w), []);
  assert.equal(w.outgoing.edit(entry.clientId), true);
  b.settle();
  const restored = b.items.get(attachmentKey('i1', uuid(1)));
  // A attaches elsewhere: its refused removal is tried again, and finds another generation there.
  attach(a, 'i2', file(2));
  assert.equal(b.items.get(attachmentKey('i1', uuid(1))), restored);
  b.settle();
  const r = b.open();
  assert.deepEqual([attached(r), attached(r, 'i2'), attached(a)], [[uuid(1)], [uuid(2)], [uuid(1)]]);
});

test('a Remove in a window that has not heard of a put back yet leaves the record that is there now', () => {
  const b = browser();
  const [a, w] = [b.open(), b.open()];
  attach(w, 'i1', file(1));
  b.settle();
  // B sends and puts it back with Edit (another generation); A has heard of none of it.
  const entry = w.outgoing.send('i1', 't')!;
  assert.equal(w.outgoing.edit(entry.clientId), true);
  assert.deepEqual(attached(a), [uuid(1)]);
  a.attachments.remove('i1', uuid(1));
  assert.deepEqual(b.attachmentRecords(), [attachmentKey('i1', uuid(1))]);
  b.settle();
  for (const win of [a, w, b.open()]) assert.deepEqual(attached(win), [uuid(1)]);
});

test('a send whose box removals storage refused in part: a reload removes each record it took on its own, whatever else the box holds', () => {
  const b = browser();
  const w = b.open();
  type(w, 'two files');
  attach(w, 'i1', file(1), file(2));
  // Only the first box record's removal goes through.
  b.block((key) => key === attachmentKey('i1', uuid(2)));
  const entry = w.outgoing.send('i1', 't')!;
  assert.deepEqual(b.attachmentRecords(), [attachmentKey('i1', uuid(2))]);
  // Something else is attached meanwhile; then the window closes.
  attach(w, 'i1', file(3));
  b.block(false);
  b.close(w);
  assert.deepEqual(b.attachmentRecords(), [attachmentKey('i1', uuid(2)), attachmentKey('i1', uuid(3))]);
  const r = b.open();
  assert.deepEqual([attached(r), b.attachmentRecords()], [[uuid(3)], [attachmentKey('i1', uuid(3))]]);
  assert.deepEqual(
    r.outgoing.get().map((e) => [e.clientId, e.text, e.attachments!.map((a) => a.id)]),
    [[entry.clientId, 'two files', [uuid(1), uuid(2)]]],
  );
  assert.equal(r.drafts.get('i1').text, '');
});
