import assert from 'node:assert/strict';
import test from 'node:test';
import type { ComposerAttachment } from '@namay-foundry/chat/attachments';
import { ATTACHMENT_LIMITS, type MessageAttachment } from '#shared';
import { ApiError, UPLOAD_STALL_MS, uploadAttachment, uploadBody, type UploadClock, type UploadRequest } from '../apps/web/src/api.ts';
import { KEEP_DEADLINE_MS, KEEP_EVERY_MS, createAttachmentKeeper, parseKeepAnswer } from '../apps/web/src/shell/attachmentKeeper.ts';
import { SOURCE_LEASE_MS, type AttachmentSources } from '../apps/web/src/shell/attachmentSources.ts';
import {
  ATTACHMENT_GONE,
  ATTACHMENTS_PREFIX,
  OLD_ATTACHMENTS_PREFIX,
  attachmentKey,
  attachmentKeyParts,
  attachmentSendBlock,
  createComposerAttachments,
  parseStoredAttachment,
  parseStoredAttachments,
  parseWaitingAttachment,
  UPLOAD_STOPPED,
} from '../apps/web/src/shell/composerAttachments.ts';
import { parseAttachment, parseUploaded } from '../apps/web/src/shell/messageAttachments.ts';

// ---------------------------------------------------------------------------
// A browser: one storage for its windows, uploads the test answers, object URLs it counts
// ---------------------------------------------------------------------------

interface Upload {
  readonly item: ComposerAttachment;
  readonly signal: AbortSignal;
  readonly progress: (p: number) => void;
  readonly done: (a: MessageAttachment) => Promise<void>;
  readonly fail: (message: string) => Promise<void>;
}

const tick = () => new Promise<void>((r) => setImmediate(r));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const served = (n: number, over: Partial<MessageAttachment> = {}): MessageAttachment => ({
  id: uuid(n),
  kind: 'file',
  name: `f${n}.md`,
  mimeType: 'text/markdown',
  sizeBytes: n,
  url: `/api/attachments/${uuid(n)}`,
  ...over,
});
/** A file as the composer hands it over (only its name, type and size are read before it is uploaded). */
const fileLike = (name: string, type: string, size = 10) => ({ name, type, size }) as File;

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

/** `sources`: where files that are not uploaded keep their bytes (none: in their window only). */
function browser({ sources }: { sources?: AttachmentSources } = {}) {
  const items = new Map<string, string>();
  const uploads: Upload[] = [];
  const revoked: string[] = [];
  const edited: string[] = [];
  /** Pastes that went into a message box: thread, text, recipients. */
  const pasted: Array<[string, string, readonly string[]]> = [];
  const windows: Array<ReturnType<typeof createComposerAttachments>> = [];
  let events: Array<() => void> = [];
  /** Which writes storage refuses (a quota). */
  let blocked: (key: string) => boolean = () => false;
  let urls = 0;
  /** One clock for every window; it does not move by itself. */
  let clock = 1_000;
  /** Every storage call, in order. */
  const calls: string[] = [];

  function open() {
    const self = createComposerAttachments({
      upload: (item, signal, progress) =>
        new Promise((resolve, reject) => {
          // Stopping it is seen in `signal`; the test answers it (an answer may already be on its way).
          uploads.push({ item, signal, progress, done: (a) => (resolve(a), tick()), fail: (m) => (reject(new Error(m)), tick()) });
        }),
      urls: { create: () => `blob:preview-${++urls}`, revoke: (url) => void revoked.push(url) },
      edited: (threadId) => void edited.push(threadId),
      keepPaste: (threadId, text, targets) => void pasted.push([threadId, text, targets]),
      now: () => clock,
    });
    const write = (k: string, v: string | null) => {
      calls.push(`${v === null ? 'remove' : 'set'} ${k}`);
      if (blocked(k)) throw new Error('QuotaExceededError');
      if (v === null) items.delete(k);
      else items.set(k, v);
      for (const w of windows) if (w !== self) events.push(() => w.follow(k, v));
    };
    self.persist(
      {
        get length() {
          return items.size;
        },
        key: (i: number) => [...items.keys()][i] ?? null,
        getItem: (k: string) => items.get(k) ?? null,
        setItem: (k: string, v: string) => write(k, v),
        removeItem: (k: string) => write(k, null),
      },
      sources,
    );
    windows.push(self);
    return self;
  }
  return {
    items,
    uploads,
    revoked,
    edited,
    pasted,
    calls,
    open,
    /** Moves the clock on. */
    later: (ms = 1) => void (clock += ms),
    settle: () => {
      const now = events;
      events = [];
      for (const deliver of now) deliver();
    },
    /** `true`: every write is refused; a function: the writes of the keys it names. */
    block: (on: boolean | ((key: string) => boolean)) => {
      blocked = typeof on === 'function' ? on : () => on;
    },
    /** The thread's stored uploaded attachments, in their order; null when there are none. */
    stored: (threadId: string): MessageAttachment[] | null => {
      const records = [...items]
        .map(([k, v]) => [attachmentKeyParts(k), v] as const)
        .filter(([parts]) => parts?.threadId === threadId)
        .map(([parts, v]) => parseStoredAttachment(v, parts!.id))
        .filter((r) => r !== null)
        .sort((x, y) => x.at - y.at || ((x.from ?? x.attachment.id) < (y.from ?? y.attachment.id) ? -1 : 1));
      return records.length === 0 ? null : records.map((r) => r.attachment);
    },
  };
}

const states = (list: readonly ComposerAttachment[]) => list.map((i) => [i.name, i.status]);

// ---------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------

test('files are checked as they come: type, size, how many; the notice names two and counts the rest', () => {
  const b = browser();
  const w = b.open();
  w.addFiles('t1', [fileLike('a.md', 'text/markdown'), fileLike('virus.exe', 'application/x-msdownload'), fileLike('b.PNG', 'image/png')]);
  assert.deepEqual(states(w.get('t1')), [
    ['a.md', 'uploading'],
    ['b.PNG', 'uploading'],
  ]);
  assert.equal(w.notice('t1'), 'virus.exe is not a supported file type.');
  assert.deepEqual(b.edited, ['t1'], 'the draft is another message now');

  w.addFiles('t1', [
    fileLike('huge.pdf', 'application/pdf', ATTACHMENT_LIMITS.maxFileBytes + 1),
    ...Array.from({ length: 10 }, (_, i) => fileLike(`n${i}.txt`, 'text/plain')),
  ]);
  assert.equal(w.get('t1').length, ATTACHMENT_LIMITS.maxPerMessage);
  assert.equal(
    w.notice('t1'),
    'huge.pdf is too large (25 MB; the limit is 25 MB). n8.txt was not attached: at most 10 files per message. (+1 more not attached.)',
  );
  w.dismissNotice('t1');
  assert.equal(w.notice('t1'), null);
  assert.equal(w.notice('t2'), null, 'each thread has its own');

  // A pasted text: over its limit it is not attached, as an eleventh it is not either; it goes into the message box.
  const large = 'é'.repeat(ATTACHMENT_LIMITS.maxPastedTextBytes / 2 + 1);
  w.addPastedText('t2', large);
  assert.equal(w.notice('t2'), 'The pasted text is too large to attach (512 KB; the limit is 512 KB), so it was put in the message box.');
  assert.deepEqual(w.get('t2'), []);
  assert.deepEqual(b.pasted, [['t2', large, ['pm', 'architect']]]);
  w.addPastedText('t2', 'line\n'.repeat(20));
  assert.deepEqual(
    w.get('t2').map((i) => [i.kind, i.name, i.lineCount, i.status]),
    [['pasted-text', 'Pasted text', 20, 'uploading']],
  );
  assert.equal(w.notice('t2'), null);
  w.addPastedText('t1', 'more', undefined, ['designer']);
  assert.equal(w.notice('t1'), 'At most 10 attachments per message, so the pasted text was put in the message box.');
  assert.deepEqual(b.pasted.at(-1), ['t1', 'more', ['designer']]);
  assert.equal(w.get('t1').length, ATTACHMENT_LIMITS.maxPerMessage);
});

test('an image shows a local preview until the server’s url replaces it; the preview is released then', async () => {
  const b = browser();
  const w = b.open();
  w.addFiles('t1', [fileLike('shot.png', 'image/png')]);
  const [item] = w.get('t1');
  assert.deepEqual([item!.kind, item!.url, item!.revokeOnCleanup], ['image', 'blob:preview-1', true]);
  await b.uploads[0]!.done(served(1, { kind: 'image', name: 'shot.png', mimeType: 'image/png' }));
  const [ready] = w.get('t1');
  assert.deepEqual([ready!.id, ready!.url, ready!.status], [uuid(1), `/api/attachments/${uuid(1)}`, 'ready']);
  assert.deepEqual(b.revoked, ['blob:preview-1']);
  // Removing one before it is uploaded releases its preview too.
  w.addFiles('t1', [fileLike('two.png', 'image/png')]);
  w.remove('t1', w.get('t1')[1]!.id);
  assert.deepEqual(b.revoked, ['blob:preview-1', 'blob:preview-2']);
});

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

test('an upload reports its progress, and becomes the attachment the server keeps', async () => {
  const b = browser();
  const w = b.open();
  w.addFiles('t1', [fileLike('a.md', 'text/markdown', 100)]);
  const up = b.uploads[0]!;
  assert.equal(up.item.status, 'uploading');
  up.progress(0.25);
  assert.equal(w.get('t1')[0]!.progress, 0.25);
  up.progress(7);
  assert.equal(w.get('t1')[0]!.progress, 1, 'never past done');
  assert.equal(b.stored('t1'), null, 'only what is uploaded is stored');
  await up.done(served(1, { name: 'a.md', sizeBytes: 100 }));
  assert.deepEqual(
    w.get('t1').map((i) => [i.id, i.status, i.file]),
    [[uuid(1), 'ready', undefined]],
  );
  assert.deepEqual(b.stored('t1'), [served(1, { name: 'a.md', sizeBytes: 100 })], 'exactly its fields');
});

test('attachments keep the order they were added in, whichever upload finishes first; so does a reload', async () => {
  const b = browser();
  const w = b.open();
  w.addFiles('t1', [fileLike('first.md', 'text/markdown', 10)]);
  b.later();
  w.addFiles('t1', [fileLike('second.md', 'text/markdown', 10)]);
  b.later();
  w.addFiles('t1', [fileLike('third.md', 'text/markdown', 10)]);
  const [one, two, three] = b.uploads;
  await three!.done(served(3, { name: 'third.md', sizeBytes: 10 }));
  b.later();
  await one!.done(served(1, { name: 'first.md', sizeBytes: 10 }));
  assert.deepEqual(w.get('t1').map((i) => i.name), ['first.md', 'second.md', 'third.md'], 'one still uploading keeps its place');
  b.later();
  await two!.done(served(2, { name: 'second.md', sizeBytes: 10 }));
  assert.deepEqual(w.get('t1').map((i) => i.name), ['first.md', 'second.md', 'third.md']);
  assert.deepEqual(b.stored('t1')!.map((a) => a.name), ['first.md', 'second.md', 'third.md']);
  assert.deepEqual(b.open().get('t1').map((i) => i.name), ['first.md', 'second.md', 'third.md'], 'and after a reload');
});

test('removing stops an upload, and deletes nothing on the server (the browser never does)', async () => {
  const b = browser();
  const w = b.open();
  w.addFiles('t1', [fileLike('a.md', 'text/markdown'), fileLike('b.md', 'text/markdown'), fileLike('c.md', 'text/markdown')]);
  const [a, , c] = w.get('t1');
  w.remove('t1', a!.id);
  assert.equal(b.uploads[0]!.signal.aborted, true);
  await b.uploads[0]!.fail('Upload stopped');
  assert.deepEqual(w.get('t1').length, 2);
  await b.uploads[1]!.done(served(2));
  w.remove('t1', uuid(2));
  assert.equal(b.stored('t1'), null);
  // Its answer was on the way when it was removed: nothing holds what the server kept, so it expires there.
  w.remove('t1', c!.id);
  await b.uploads[2]!.done(served(3));
  assert.deepEqual([w.get('t1'), b.items.size], [[], 0]);
  assert.deepEqual(b.edited, ['t1', 't1', 't1', 't1']);
});

test('a failed upload says why, and is uploaded again on Retry', async () => {
  const b = browser();
  const w = b.open();
  w.addPastedText('t1', 'some text');
  await b.uploads[0]!.fail('The pasted text is not valid UTF-8');
  assert.deepEqual(
    w.get('t1').map((i) => [i.status, i.error]),
    [['error', 'The pasted text is not valid UTF-8']],
  );
  w.retry('t1', w.get('t1')[0]!.id);
  assert.equal(b.uploads.length, 2);
  assert.equal(b.uploads[1]!.item.text, 'some text', 'the same text again');
  assert.equal(w.get('t1')[0]!.status, 'uploading');
  w.retry('t1', w.get('t1')[0]!.id);
  assert.equal(b.uploads.length, 2, 'only a failed one is retried');
  await b.uploads[1]!.done(served(1, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text: 'some text', lineCount: 1 }));
  assert.equal(w.get('t1')[0]!.status, 'ready');
});

test('uploads go on while the user is in another thread', async () => {
  const b = browser();
  const w = b.open();
  w.addFiles('initiative', [fileLike('a.md', 'text/markdown')]);
  // The user goes to a side chat (the main thread's box is gone from the screen) and attaches there.
  w.addFiles('side', [fileLike('b.md', 'text/markdown')]);
  b.uploads[0]!.progress(0.5);
  await b.uploads[0]!.done(served(1));
  await b.uploads[1]!.done(served(2));
  assert.equal(b.uploads[0]!.signal.aborted, false);
  assert.deepEqual(
    ['initiative', 'side'].map((t) => w.get(t).map((i) => [i.id, i.status])),
    [[[uuid(1), 'ready']], [[uuid(2), 'ready']]],
  );
  assert.deepEqual(w.threads().sort(), ['initiative', 'side']);
});

// ---------------------------------------------------------------------------
// Storage, reloads and other windows
// ---------------------------------------------------------------------------

test('what is uploaded survives a reload; what is not is in its window only', async () => {
  const b = browser();
  const w = b.open();
  w.addFiles('t1', [fileLike('a.md', 'text/markdown'), fileLike('b.md', 'text/markdown'), fileLike('c.md', 'text/markdown')]);
  await b.uploads[0]!.done(served(1));
  await b.uploads[2]!.fail('Upload failed');
  const reloaded = b.open();
  assert.deepEqual(
    reloaded.get('t1').map((i) => [i.id, i.status]),
    [[uuid(1), 'ready']],
  );
  assert.deepEqual(reloaded.get('t1')[0], { ...served(1), status: 'ready', progress: 1 });
});

test('attachments as an earlier build stored them are read only when they are exactly that', () => {
  const good = served(1);
  const pasted = served(2, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text: 'a', lineCount: 1 });
  assert.deepEqual(parseAttachment(good), good);
  assert.deepEqual(parseAttachment(pasted), pasted);
  for (const bad of [
    null,
    [],
    'x',
    { ...good, status: 'ready' },
    { ...good, id: 'abc' },
    { ...good, kind: 'audio' },
    { ...good, name: 3 },
    { ...good, mimeType: '' },
    { ...good, sizeBytes: 1.5 },
    { ...good, url: 'javascript:alert(1)' },
    { ...good, lineCount: 2 },
    { ...pasted, text: 7 },
    (({ url: _u, ...rest }) => rest)(good),
  ]) {
    assert.equal(parseAttachment(bad), null, JSON.stringify(bad));
  }
  // One that is not exactly an attachment does not hide the others; the same one twice is there once.
  const raw = JSON.stringify([good, { ...good, extra: 1 }, pasted, good]);
  assert.deepEqual(parseStoredAttachments(raw), [good, pasted]);
  for (const junk of ['{', 'null', '{"a":1}', '"x"']) assert.deepEqual(parseStoredAttachments(junk), []);
  const b = browser();
  b.items.set(`${OLD_ATTACHMENTS_PREFIX}t1`, raw);
  b.items.set(`${OLD_ATTACHMENTS_PREFIX}t2`, '{');
  b.items.set('al.draft.v2:t1:x', 'not ours');
  const w = b.open();
  assert.deepEqual(
    w.get('t1').map((i) => i.id),
    [uuid(1), uuid(2)],
  );
  assert.deepEqual(w.threads(), ['t1']);
  // Stored in this build's way, in their order; the lists are gone.
  assert.deepEqual(b.stored('t1'), [good, pasted]);
  assert.deepEqual([b.items.has(`${OLD_ATTACHMENTS_PREFIX}t1`), b.items.has(`${OLD_ATTACHMENTS_PREFIX}t2`), b.items.has('al.draft.v2:t1:x')], [false, false, true]);
  assert.deepEqual(
    b.open().get('t1').map((i) => i.id),
    [uuid(1), uuid(2)],
    'also after a reload',
  );
});

test('an earlier build’s list stays until each of its attachments is stored, and keeps only what is not', () => {
  const b = browser();
  const old = `${OLD_ATTACHMENTS_PREFIX}t1`;
  b.items.set(old, JSON.stringify([served(1), served(2), served(3)]));
  // No room for the second one.
  b.block((key) => key === attachmentKey('t1', uuid(2)));
  const w = b.open();
  assert.deepEqual(
    w.get('t1').map((i) => i.id),
    [uuid(1), uuid(2), uuid(3)],
    'all of them are in the box',
  );
  assert.deepEqual(b.stored('t1'), [served(1), served(3)]);
  assert.equal(JSON.parse(b.items.get(old)!).length, 3, 'the list is kept');
  assert.equal(w.keptHere('t1'), null, 'a reload still has them');
  const reloaded = b.open();
  assert.deepEqual(
    reloaded.get('t1').map((i) => i.id),
    [uuid(1), uuid(2), uuid(3)],
  );
  // Removed meanwhile: the list no longer has it either, so a reload does not bring it back.
  w.remove('t1', uuid(1));
  assert.deepEqual(JSON.parse(b.items.get(old)!), [served(2)]);
  assert.deepEqual(
    b.open().get('t1').map((i) => i.id),
    [uuid(2), uuid(3)],
  );
  // Room again: it is stored, and the list goes.
  b.block(false);
  w.restore('t2', [served(4)]);
  assert.deepEqual(b.stored('t1'), [served(2), served(3)]);
  assert.equal(b.items.has(old), false);
});

test('a stored attachment is read only when it is exactly that, under its own key', () => {
  const home = { projectId: 'p1', initiativeId: 'i1' };
  const good = { attachment: served(1), at: 5, home };
  const raw = (v: unknown) => JSON.stringify(v);
  assert.deepEqual(parseStoredAttachment(raw(good), uuid(1)), good);
  assert.deepEqual(parseStoredAttachment(raw({ attachment: served(1), at: 5 }), uuid(1)), { attachment: served(1), at: 5 });
  assert.equal(parseStoredAttachment(raw(good), uuid(2)), null, 'another attachment than its key names');
  const { at: _at, ...noTime } = good;
  const { attachment: _a, ...noAttachment } = good;
  for (const bad of [
    null,
    '{',
    'null',
    '"x"',
    raw([good]),
    raw(noTime),
    raw(noAttachment),
    raw({ ...good, extra: 1 }),
    raw({ ...good, at: '5' }),
    raw({ ...good, at: null }),
    raw({ ...good, home: 'p1' }),
    raw({ ...good, home: { projectId: 'p1' } }),
    raw({ ...good, home: null }),
    raw({ ...good, attachment: { ...served(1), status: 'ready' } }),
    raw({ ...good, attachment: [served(1)] }),
  ]) {
    assert.equal(parseStoredAttachment(bad, uuid(1)), null, String(bad));
  }
  assert.deepEqual(attachmentKeyParts(attachmentKey('sdc:1', uuid(1))), { threadId: 'sdc:1', id: uuid(1) });
  for (const key of [ATTACHMENTS_PREFIX, `${ATTACHMENTS_PREFIX}t1`, `${ATTACHMENTS_PREFIX}:x`, `${ATTACHMENTS_PREFIX}t1:`, `${OLD_ATTACHMENTS_PREFIX}t1`, 'al.draft.v2:t1:x']) {
    assert.equal(attachmentKeyParts(key), null, key);
  }
  // What is not exactly one is not in the box, and does not hide the others.
  const b = browser();
  b.items.set(attachmentKey('t1', uuid(2)), raw({ attachment: served(2), at: 1 }));
  b.items.set(attachmentKey('t1', uuid(1)), raw(good));
  b.items.set(attachmentKey('t1', uuid(3)), raw({ attachment: served(4), at: 2 }));
  b.items.set(attachmentKey('t1', uuid(5)), '{');
  const w = b.open();
  assert.deepEqual(
    w.get('t1').map((i) => i.id),
    [uuid(2), uuid(1)],
    'in the order they became ready',
  );
  assert.deepEqual(w.home('t1'), home, 'where the thread belongs, from the one that says');
  w.follow(attachmentKey('t1', uuid(6)), raw({ attachment: served(7), at: 9 }));
  w.follow(attachmentKey('t1', uuid(6)), 'junk');
  assert.equal(w.get('t1').length, 2);
});

test('windows follow each other’s attachments; what a window is uploading stays there', async () => {
  const b = browser();
  const a = b.open();
  const other = b.open();
  a.addFiles('t1', [fileLike('a.md', 'text/markdown')]);
  await b.uploads[0]!.done(served(1));
  b.later();
  other.addFiles('t1', [fileLike('b.md', 'text/markdown')]);
  b.settle();
  assert.deepEqual(states(other.get('t1')), [
    ['f1.md', 'ready'],
    ['b.md', 'uploading'],
  ]);
  await b.uploads[1]!.done(served(2));
  b.settle();
  assert.deepEqual(
    a.get('t1').map((i) => i.id),
    [uuid(1), uuid(2)],
  );
  // Removed there: gone here.
  other.remove('t1', uuid(1));
  b.settle();
  assert.deepEqual(
    a.get('t1').map((i) => i.id),
    [uuid(2)],
  );
  // Sent there: gone here.
  assert.deepEqual(other.take('t1'), [served(2)]);
  b.settle();
  assert.deepEqual(a.get('t1'), []);
  // Its own write coming back changes nothing.
  a.follow(attachmentKey('t1', uuid(2)), null);
  a.follow(`${ATTACHMENTS_PREFIX}t1`, null);
  a.follow('al.draft.v2:t1:x', '[]');
  assert.deepEqual(a.get('t1'), []);
});

test('windows that attach at once keep each other’s attachments, in one order', async () => {
  const b = browser();
  const a = b.open();
  const other = b.open();
  a.addFiles('t1', [fileLike('a.md', 'text/markdown')]);
  other.addFiles('t1', [fileLike('b.md', 'text/markdown')]);
  // Added at the same moment: by the ids they were added under.
  const first = a.get('t1')[0]!.id < other.get('t1')[0]!.id ? [uuid(1), uuid(2)] : [uuid(2), uuid(1)];
  await b.uploads[0]!.done(served(1));
  b.later();
  await b.uploads[1]!.done(served(2));
  // Neither has heard of the other yet.
  assert.deepEqual([a.get('t1').map((i) => i.id), other.get('t1').map((i) => i.id)], [[uuid(1)], [uuid(2)]]);
  b.settle();
  for (const w of [a, other, b.open()]) assert.deepEqual(w.get('t1').map((i) => i.id), first);
  assert.deepEqual(b.stored('t1')!.map((x) => x.id), first);
  // Ready at the same moment: by id.
  const c = b.open();
  const d = b.open();
  c.restore('t2', [served(4)]);
  d.restore('t2', [served(3)]);
  b.settle();
  for (const w of [c, d]) assert.deepEqual(w.get('t2').map((i) => i.id), [uuid(3), uuid(4)]);
  assert.deepEqual(b.stored('t2'), [served(3), served(4)]);
  assert.deepEqual(b.revoked, [], 'nothing of the other one is released');
});

test('a remove in one window while another adds: the add stays, the removed one is gone in both', async () => {
  const b = browser();
  const a = b.open();
  a.restore('t1', [served(1), served(2)]);
  const other = b.open();
  a.remove('t1', uuid(1));
  b.later();
  other.addFiles('t1', [fileLike('c.md', 'text/markdown')]);
  await b.uploads[0]!.done(served(3));
  b.settle();
  for (const w of [a, other]) assert.deepEqual(w.get('t1').map((i) => i.id), [uuid(2), uuid(3)]);
  assert.deepEqual(b.stored('t1'), [served(2), served(3)]);
});

test('more than a message takes, after windows attached at once: all are shown, and sending says how many to remove', async () => {
  const b = browser();
  const a = b.open();
  const other = b.open();
  a.restore('t1', Array.from({ length: 6 }, (_, i) => served(i + 1)));
  other.restore('t1', Array.from({ length: 6 }, (_, i) => served(i + 11)));
  b.settle();
  for (const w of [a, other]) {
    assert.equal(w.get('t1').length, 12);
    assert.equal(attachmentSendBlock(w.get('t1')), 'At most 10 attachments per message. Remove 2.');
  }
  a.addFiles('t1', [fileLike('more.md', 'text/markdown')]);
  assert.match(a.notice('t1')!, /at most 10 files per message/);
  a.addPastedText('t1', 'more');
  assert.equal(a.get('t1').length, 12, 'nothing more is attached');
  assert.equal(a.notice('t1'), 'At most 10 attachments per message, so the pasted text was put in the message box.');
  a.remove('t1', uuid(1));
  assert.equal(attachmentSendBlock(a.get('t1')), 'At most 10 attachments per message. Remove 1.');
  a.remove('t1', uuid(2));
  assert.equal(attachmentSendBlock(a.get('t1')), null);
  // Uploading or failed: as before.
  a.remove('t1', uuid(3));
  a.addFiles('t1', [fileLike('x.md', 'text/markdown')]);
  assert.equal(attachmentSendBlock(a.get('t1')), 'Uploading attachments…');
});

test('a thread’s attachments say where it belongs, to every window', async () => {
  const b = browser();
  const a = b.open();
  const other = b.open();
  const home = { projectId: 'p1', initiativeId: 'i1' };
  a.addFiles('sdc_1', [fileLike('a.md', 'text/markdown')], home);
  assert.deepEqual(a.home('sdc_1'), home);
  await b.uploads[0]!.done(served(1));
  assert.deepEqual(JSON.parse(b.items.get(attachmentKey('sdc_1', uuid(1)))!).home, home);
  b.settle();
  assert.deepEqual(other.home('sdc_1'), home);
  assert.deepEqual(b.open().home('sdc_1'), home, 'also after a reload');
  a.addPastedText('sdc_2', 'text', { projectId: 'p1', initiativeId: 'i2' });
  a.restore('sdc_3', [served(3)], { projectId: 'p2', initiativeId: 'j1' });
  assert.deepEqual([a.home('sdc_2'), a.home('sdc_3'), a.home('none')], [{ projectId: 'p1', initiativeId: 'i2' }, { projectId: 'p2', initiativeId: 'j1' }, undefined]);
  assert.deepEqual(JSON.parse(b.items.get(attachmentKey('sdc_3', uuid(3)))!).home, { projectId: 'p2', initiativeId: 'j1' });
});

test('take empties the box without deleting anything; restore puts the attachments back', async () => {
  const b = browser();
  const w = b.open();
  w.addFiles('t1', [fileLike('a.md', 'text/markdown')]);
  await b.uploads[0]!.done(served(1));
  w.restore('t1', [served(2)]);
  const taken = w.take('t1');
  assert.deepEqual(taken, [served(1), served(2)]);
  assert.deepEqual([w.get('t1'), b.stored('t1')], [[], null]);
  assert.deepEqual(w.take('t1'), []);
  w.restore('t1', taken);
  assert.deepEqual(
    w.get('t1').map((i) => [i.id, i.status]),
    [
      [uuid(1), 'ready'],
      [uuid(2), 'ready'],
    ],
  );
  assert.deepEqual(b.stored('t1'), taken);
  assert.deepEqual(b.edited, ['t1'], 'putting a message back is not an edit');
  // Put back in their order, whatever their ids; take removes their records only.
  const before = b.calls.length;
  w.take('t1');
  assert.deepEqual(b.calls.slice(before), [`remove ${attachmentKey('t1', uuid(1))}`, `remove ${attachmentKey('t1', uuid(2))}`]);
  w.restore('t1', [served(9), served(8), served(7)]);
  assert.deepEqual(w.get('t1').map((i) => i.id), [uuid(9), uuid(8), uuid(7)]);
  assert.deepEqual(b.open().get('t1').map((i) => i.id), [uuid(9), uuid(8), uuid(7)]);
});

test('where storage cannot take them they stay in the window, and say so until it can', async () => {
  const b = browser();
  const w = b.open();
  b.block(true);
  w.restore('t1', [served(1)]);
  assert.equal(w.keptHere('t1'), 'unavailable');
  assert.deepEqual(
    w.get('t1').map((i) => i.id),
    [uuid(1)],
  );
  assert.equal(w.keptHere('t2'), null);
  b.block(false);
  w.restore('t2', [served(2)]);
  assert.deepEqual([w.keptHere('t1'), b.stored('t1')], [null, [served(1)]], 'stored as soon as there is room');
  // Never stored at all (storage blocked when the window opened).
  const memory = createComposerAttachments({ upload: () => Promise.reject(new Error('x')), keepPaste: () => undefined });
  memory.restore('t1', [served(1)]);
  assert.equal(memory.keptHere('t1'), 'unavailable');
});

test('a thread that is gone takes its attachments along, and nothing is deleted on the server (they expire there)', async () => {
  const b = browser();
  const w = b.open();
  w.restore('gone', [served(1)]);
  w.addFiles('gone', [fileLike('b.md', 'text/markdown')]);
  w.drop('gone');
  assert.equal(b.uploads[0]!.signal.aborted, true);
  await b.uploads[0]!.done(served(2));
  assert.deepEqual([w.get('gone'), b.stored('gone'), b.items.size], [[], null, 0]);
});

// ---------------------------------------------------------------------------
// The upload request
// ---------------------------------------------------------------------------

class FakeRequest implements UploadRequest {
  static last: FakeRequest;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown = null;
  aborted = false;
  status = 0;
  responseText = '';
  onload: UploadRequest['onload'] = null;
  onerror: UploadRequest['onerror'] = null;
  onabort: UploadRequest['onabort'] = null;
  upload: { onprogress: UploadRequest['upload']['onprogress'] } = { onprogress: null };
  constructor() {
    FakeRequest.last = this;
  }
  open(method: string, url: string | URL) {
    this.method = method;
    this.url = String(url);
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body?: Document | XMLHttpRequestBodyInit | null) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.call(this as unknown as XMLHttpRequest, {} as ProgressEvent);
  }
  answer(status: number, body: unknown) {
    this.status = status;
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    this.onload?.call(this as unknown as XMLHttpRequest, {} as ProgressEvent);
  }
  progress(loaded: number, total: number, lengthComputable = true) {
    this.upload.onprogress?.call(this as unknown as XMLHttpRequest, { loaded, total, lengthComputable } as ProgressEvent);
  }
}

const upload = (item: Parameters<typeof uploadAttachment>[0], signal = new AbortController().signal, progress: number[] = []) =>
  uploadAttachment(
    item,
    signal,
    (p) => progress.push(p),
    () => new FakeRequest(),
  );

test('a file is uploaded as form data, a pasted text as JSON', async () => {
  const file = new File(['# hi'], 'notes.md', { type: 'text/markdown' });
  const form = uploadBody({ kind: 'file', file });
  assert.equal(form.contentType, null);
  assert.ok(form.body instanceof FormData);
  assert.equal((form.body.get('file') as File).name, 'notes.md');
  assert.deepEqual([...form.body.keys()], ['file']);
  assert.deepEqual(uploadBody({ kind: 'pasted-text', text: 'a\nb' }), { body: '{"kind":"pasted-text","text":"a\\nb"}', contentType: 'application/json' });
  assert.throws(() => uploadBody({ kind: 'file' }), /Upload failed/);

  const progress: number[] = [];
  const sent = upload({ kind: 'pasted-text', text: 'hello' }, undefined, progress);
  const xhr = FakeRequest.last;
  assert.deepEqual(
    [xhr.method, xhr.url, xhr.headers, xhr.body],
    ['POST', '/api/attachments', { 'Content-Type': 'application/json' }, '{"kind":"pasted-text","text":"hello"}'],
  );
  xhr.progress(5, 10);
  xhr.progress(5, 0, false);
  xhr.answer(201, { ...served(1, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text: 'hello', lineCount: 1 }), createdAt: 'ignored' });
  assert.deepEqual(await sent, served(1, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text: 'hello', lineCount: 1 }));
  assert.deepEqual(progress, [0.5]);
});

test('an upload the server refuses fails with its reason; one that fails or is stopped says so', async () => {
  const refused = upload({ kind: 'file', file: new File(['x'], 'a.md') });
  FakeRequest.last.answer(413, { error: 'a.md is too large', code: 'ATTACHMENT_TOO_LARGE' });
  await assert.rejects(
    refused,
    (e: unknown) => e instanceof ApiError && e.message === 'a.md is too large' && e.code === 'ATTACHMENT_TOO_LARGE' && e.status === 413,
  );

  const silent = upload({ kind: 'file', file: new File(['x'], 'a.md') });
  FakeRequest.last.answer(500, '<html>');
  await assert.rejects(silent, { message: 'Upload failed' });

  const lost = upload({ kind: 'file', file: new File(['x'], 'a.md') });
  FakeRequest.last.onerror?.call(FakeRequest.last as unknown as XMLHttpRequest, {} as ProgressEvent);
  await assert.rejects(lost, { message: 'Upload failed' });

  const strange = upload({ kind: 'file', file: new File(['x'], 'a.md') });
  FakeRequest.last.answer(201, { id: 'not-an-attachment' });
  await assert.rejects(strange, { message: 'Upload failed' });

  const controller = new AbortController();
  const stopped = upload({ kind: 'file', file: new File(['x'], 'a.md') }, controller.signal);
  controller.abort();
  assert.equal(FakeRequest.last.aborted, true);
  await assert.rejects(stopped, { message: 'Upload stopped' });
  await assert.rejects(upload({ kind: 'file', file: new File(['x'], 'a.md') }, controller.signal), { message: 'Upload stopped' });
});

// ---------------------------------------------------------------------------
// What is not uploaded survives a reload, and the first finished upload wins
// ---------------------------------------------------------------------------

const pastedServed = (n: number, text: string) => served(n, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', sizeBytes: text.length, text, lineCount: 1 });

test('a paste that failed, or was uploading, survives a reload, and Retry uploads it', async () => {
  const b = browser();
  const w = b.open();
  w.addPastedText('t1', 'kept text');
  w.addPastedText('t1', 'on its way');
  await b.uploads[0]!.fail('The server is busy');
  assert.equal(w.keptHere('t1'), null, 'stored, with its text');
  const reloaded = b.open();
  assert.deepEqual(
    reloaded.get('t1').map((i) => [i.text, i.status, i.error]),
    [
      ['kept text', 'error', 'The server is busy'],
      ['on its way', 'error', UPLOAD_STOPPED],
    ],
  );
  assert.equal(b.uploads[1]!.signal.aborted, false, 'the window that uploads it goes on');
  reloaded.retry('t1', reloaded.get('t1')[0]!.id);
  assert.deepEqual([b.uploads[2]!.item.text, reloaded.get('t1')[0]!.status], ['kept text', 'uploading']);
  await b.uploads[2]!.done(pastedServed(1, 'kept text'));
  assert.deepEqual(
    reloaded.get('t1').map((i) => [i.id, i.status]),
    [
      [uuid(1), 'ready'],
      [w.get('t1')[1]!.id, 'error'],
    ],
  );
  assert.deepEqual(b.stored('t1'), [pastedServed(1, 'kept text')]);
  // Its record from before is gone; the other one's is there.
  const waiting = [...b.items].filter(([k, v]) => parseWaitingAttachment(v, attachmentKeyParts(k)!.id) !== null);
  assert.deepEqual(
    waiting.map(([, v]) => JSON.parse(v).text),
    ['on its way'],
  );
});

test('a file keeps its bytes in IndexedDB until it is removed and its lease is over, and is uploaded from there after a reload', async () => {
  const idb = fakeSources();
  const b = browser({ sources: idb.sources });
  const w = b.open();
  const file = new File(['# notes'], 'notes.md', { type: 'text/markdown' });
  w.addFiles('t1', [file]);
  const [item] = w.get('t1');
  await tick();
  assert.deepEqual(idb.kept.get(item!.id), { file, storedAt: 1_000 });
  assert.equal(w.keptHere('t1'), null);
  await b.uploads[0]!.fail('Upload failed');
  const reloaded = b.open();
  assert.deepEqual(
    reloaded.get('t1').map((i) => [i.id, i.name, i.status, i.error]),
    [[item!.id, 'notes.md', 'error', 'Upload failed']],
  );
  reloaded.retry('t1', item!.id);
  await tick();
  await tick();
  const again = b.uploads[1]!;
  assert.ok(again.item.file instanceof File);
  assert.deepEqual([again.item.file!.name, await again.item.file!.text()], ['notes.md', '# notes']);
  await again.done(served(1, { name: 'notes.md', sizeBytes: 7 }));
  await tick();
  assert.equal(idb.kept.has(item!.id), true, 'uploaded: its bytes stay (the server may let the upload expire)');
  assert.deepEqual(b.stored('t1'), [served(1, { name: 'notes.md', sizeBytes: 7 })]);
  // Removed once it is uploaded: they are released, not deleted (another window may hold them in its memory only).
  b.later(5);
  reloaded.remove('t1', uuid(1));
  await tick();
  assert.deepEqual(idb.kept.get(item!.id)?.releasedAt, 1_005);

  // Removed before it is uploaded, its bytes are released too.
  w.addFiles('t2', [new File(['x'], 'x.md', { type: 'text/markdown' })]);
  await tick();
  const [x] = w.get('t2');
  assert.equal(idb.kept.has(x!.id), true);
  w.remove('t2', x!.id);
  await tick();
  assert.deepEqual([idb.kept.get(x!.id)?.releasedAt !== undefined, b.items.has(attachmentKey('t2', x!.id))], [true, false]);

  // A collection deletes them once nothing references them (in storage, or in this window's memory: it has heard of
  // the other window's changes) and their lease is over: not before.
  b.settle();
  b.later(SOURCE_LEASE_MS - 10);
  await w.collect();
  assert.deepEqual([idb.kept.has(item!.id), idb.kept.has(x!.id)], [true, true]);
  b.later(SOURCE_LEASE_MS);
  await w.collect();
  assert.deepEqual([...idb.kept.keys()], []);
});

test('without IndexedDB a file that is not uploaded is in its window only, and says so; uploaded, it says it has no copy', async () => {
  for (const sources of [undefined, fakeSources({ refuse: () => true }).sources]) {
    const b = browser(sources ? { sources } : {});
    const w = b.open();
    w.addFiles('t1', [new File(['x'], 'x.md', { type: 'text/markdown' })]);
    await tick();
    await tick();
    assert.equal(w.keptHere('t1'), 'unavailable');
    assert.deepEqual(b.open().get('t1'), []);
    await b.uploads[0]!.done(served(1));
    // Its record is stored; its bytes are not, so after a reload it could not be uploaded again.
    assert.deepEqual([w.keptHere('t1'), b.stored('t1')], ['copy', [served(1)]]);
    // Only while it is in the box.
    w.remove('t1', uuid(1));
    assert.equal(w.keptHere('t1'), null);
  }
});

test('a file whose bytes IndexedDB refuses after its upload succeeded says it has no copy, while it is in the box, also moved', async () => {
  const idb = fakeSources({ refuse: (call) => call === 'put', wait: (call) => call === 'put' });
  const b = browser({ sources: idb.sources });
  const w = b.open();
  w.addFiles('t1', [new File(['x'], 'x.md', { type: 'text/markdown' }), new File(['y'], 'y.md', { type: 'text/markdown' })]);
  await b.uploads[0]!.done(served(1));
  await b.uploads[1]!.done(served(2));
  // Uploaded and stored, while its bytes are still being kept: nothing to say yet.
  assert.deepEqual([w.keptHere('t1'), b.stored('t1')], [null, [served(1), served(2)]]);
  idb.go();
  await tick();
  await tick();
  assert.equal(w.keptHere('t1'), 'copy');
  // Moved into another box, it still says so there.
  w.move('t1', 't2', { projectId: 'p1', initiativeId: 't2' }, { ready: true });
  assert.deepEqual([w.keptHere('t1'), w.keptHere('t2')], [null, 'copy']);
  w.remove('t2', uuid(1));
  assert.equal(w.keptHere('t2'), 'copy');
  w.take('t2');
  assert.equal(w.keptHere('t2'), null);
});

test('kept bytes nothing references go once their lease is over, released or not; a delete that fails is tried again', async () => {
  let refuseDelete = true;
  const idb = fakeSources({ refuse: (call) => call === 'collect' && refuseDelete });
  const b = browser({ sources: idb.sources });
  const w = b.open();
  // Its bytes are kept, but storage refuses its record: nothing but this window's memory references them.
  b.block(true);
  w.addFiles('t1', [new File(['x'], 'x.md', { type: 'text/markdown' })]);
  const [item] = w.get('t1');
  await tick();
  await tick();
  b.block(false);
  assert.deepEqual([idb.kept.get(item!.id)?.storedAt, idb.kept.get(item!.id)?.releasedAt, b.items.size], [1_000, undefined, 0]);
  const other = b.open();
  assert.deepEqual(other.get('t1'), []);
  // Never released: its lease counts from when it was stored.
  b.later(SOURCE_LEASE_MS - 1);
  await other.collect();
  assert.equal(idb.kept.has(item!.id), true, 'not over yet');
  b.later(2);
  // The window that has it in its memory keeps it.
  await w.collect();
  assert.equal(idb.kept.has(item!.id), true, 'referenced in memory');
  // Every run of the keeper collects; a delete that fails is tried again by the next one.
  const keeper = createAttachmentKeeper({
    keep: async () => ({ kept: [], claimed: [] }),
    held: () => other.holding(),
    every: () => undefined,
    online: () => undefined,
    after: () => () => undefined,
    collect: () => other.collect(),
  });
  await keeper.run();
  assert.equal(idb.kept.has(item!.id), true, 'the delete failed');
  refuseDelete = false;
  await keeper.run();
  assert.equal(idb.kept.has(item!.id), false, 'tried again');
});

test('two windows that retry one item end with one ready item; the later upload is not held', async () => {
  const b = browser();
  const first = b.open();
  first.addPastedText('t1', 'twice');
  await b.uploads[0]!.fail('Upload failed');
  const [x, y] = [b.open(), b.open()];
  const id = x.get('t1')[0]!.id;
  x.retry('t1', id);
  y.retry('t1', id);
  await b.uploads[1]!.done(pastedServed(1, 'twice'));
  // The other one finishes before it hears of the first.
  await b.uploads[2]!.done(pastedServed(2, 'twice'));
  b.settle();
  for (const w of [first, x, y, b.open()]) {
    assert.deepEqual(
      w.get('t1').map((i) => [i.id, i.status]),
      [[uuid(1), 'ready']],
    );
  }
  assert.deepEqual([...b.items.keys()], [attachmentKey('t1', uuid(1))]);
  // Heard of first: the later upload is dropped when it is answered.
  const c = browser();
  const one = c.open();
  one.addPastedText('t1', 'again');
  await c.uploads[0]!.fail('Upload failed');
  const [p, q] = [c.open(), c.open()];
  p.retry('t1', p.get('t1')[0]!.id);
  q.retry('t1', q.get('t1')[0]!.id);
  await c.uploads[1]!.done(pastedServed(3, 'again'));
  c.settle();
  assert.deepEqual(
    q.get('t1').map((i) => [i.id, i.status]),
    [[uuid(3), 'ready']],
  );
  assert.equal(c.uploads[2]!.signal.aborted, false, 'it is not stopped half way');
  await c.uploads[2]!.done(pastedServed(4, 'again'));
  assert.deepEqual(
    q.get('t1').map((i) => i.id),
    [uuid(3)],
  );
});

test('a record of what is not uploaded is read only when it is exactly that', () => {
  const id = 'a1b2c3d4-0000-4000-8000-000000000001';
  const pasted = { status: 'pending', kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', sizeBytes: 3, text: 'abc', lineCount: 1, at: 5 };
  const file = { status: 'error', kind: 'file', name: 'a.md', mimeType: 'text/markdown', sizeBytes: 3, at: 5, error: 'Upload failed', home: { projectId: 'p', initiativeId: 'i' } };
  assert.deepEqual(parseWaitingAttachment(JSON.stringify(pasted), id), pasted);
  assert.deepEqual(parseWaitingAttachment(JSON.stringify(file), id), file);
  for (const bad of [
    { ...pasted, status: 'ready' },
    { ...pasted, text: undefined },
    { ...pasted, text: '' },
    { ...pasted, lineCount: undefined },
    { ...file, text: 'x' },
    { ...file, kind: 'video' },
    { ...file, error: 3 },
    { ...file, home: 'p' },
    { ...file, extra: true },
  ]) {
    assert.equal(parseWaitingAttachment(JSON.stringify(bad), id), null, JSON.stringify(bad));
  }
  assert.equal(parseWaitingAttachment(JSON.stringify(file), 'has:colon'), null);
  assert.equal(parseStoredAttachment(JSON.stringify(file), id), null, 'not an uploaded one');
});

// ---------------------------------------------------------------------------
// The upload request: strict answers, malformed errors, stalls
// ---------------------------------------------------------------------------

test('an upload’s answer is exactly an attachment, or the upload failed', async () => {
  const pasted = served(1, { kind: 'pasted-text', name: 'Pasted text', mimeType: 'text/plain', text: 'hi', lineCount: 1 });
  assert.deepEqual(parseUploaded({ ...served(1), createdAt: 'ignored' }), served(1));
  assert.deepEqual(parseUploaded(pasted), pasted);
  const { url: _url, ...noUrl } = served(1);
  const { text: _text, ...noText } = pasted;
  const { lineCount: _lines, ...noLines } = pasted;
  for (const bad of [
    noUrl,
    { ...served(1), url: '/api/attachments/elsewhere' },
    { ...served(1), url: `/api/attachments/${uuid(2)}` },
    { ...served(1), url: `/api/attachments/${uuid(1)}/x` },
    noText,
    noLines,
    { ...served(1), text: 'a file has no text' },
    { ...served(1), lineCount: 1 },
    { ...served(1), unavailable: true },
    null,
    [served(1)],
  ]) {
    assert.equal(parseUploaded(bad), null, JSON.stringify(bad));
    const sent = upload({ kind: 'file', file: new File(['x'], 'a.md') });
    FakeRequest.last.answer(201, bad);
    await assert.rejects(sent, { message: 'Upload failed' });
  }
});

test('an error answer of any shape fails the upload with what can be read of it', async () => {
  for (const [body, message, code] of [
    [{ error: { nested: true }, code: 'X' }, 'Upload failed', 'X'],
    [{ error: 'Too large', code: 7 }, 'Too large', null],
    [{ error: null }, 'Upload failed', null],
    [null, 'Upload failed', null],
    ['"just a string"', 'Upload failed', null],
  ] as const) {
    const sent = upload({ kind: 'file', file: new File(['x'], 'a.md') });
    FakeRequest.last.answer(400, body);
    await assert.rejects(sent, (e: unknown) => e instanceof ApiError && e.message === message && e.code === code && e.status === 400);
  }
  // What shows the progress never stops it.
  const sent = uploadAttachment(
    { kind: 'pasted-text', text: 'x' },
    new AbortController().signal,
    () => {
      throw new Error('broken view');
    },
    () => new FakeRequest(),
  );
  FakeRequest.last.progress(1, 2);
  FakeRequest.last.answer(201, pastedServed(1, 'x'));
  assert.deepEqual(await sent, pastedServed(1, 'x'));
});

test('an upload that hears nothing for a minute is stopped as stalled, and can be retried', async () => {
  const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
  const clock: UploadClock = {
    setTimeout: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => void ((timer as { cleared: boolean }).cleared = true),
  };
  const live = () => timers.filter((t) => !t.cleared);
  const sent = uploadAttachment({ kind: 'pasted-text', text: 'x' }, new AbortController().signal, () => undefined, () => new FakeRequest(), clock);
  const xhr = FakeRequest.last;
  assert.deepEqual(
    live().map((t) => t.ms),
    [UPLOAD_STALL_MS],
  );
  xhr.progress(1, 2);
  assert.equal(live().length, 1, 'progress starts it again');
  assert.notEqual(live()[0], timers[0]);
  live()[0]!.run();
  assert.equal(xhr.aborted, true);
  await assert.rejects(sent, { message: 'Upload stalled. Retry it.' });
  assert.equal(live().length, 0);
  // An answer clears it.
  const answered = uploadAttachment({ kind: 'pasted-text', text: 'x' }, new AbortController().signal, () => undefined, () => new FakeRequest(), clock);
  FakeRequest.last.answer(201, pastedServed(1, 'x'));
  await answered;
  assert.equal(live().length, 0);

  // In the box: it fails as stalled, and is uploaded again on Retry.
  const b = browser();
  const w = b.open();
  w.addPastedText('t1', 'stalls');
  await b.uploads[0]!.fail('Upload stalled. Retry it.');
  assert.deepEqual(
    w.get('t1').map((i) => [i.status, i.error]),
    [['error', 'Upload stalled. Retry it.']],
  );
  w.retry('t1', w.get('t1')[0]!.id);
  assert.equal(b.uploads[1]!.item.text, 'stalls');
});

// ---------------------------------------------------------------------------
// What this browser holds is kept on the server
// ---------------------------------------------------------------------------

const ticks = async (n = 5) => {
  for (let i = 0; i < n; i++) await tick();
};

/** Timers the test moves on by hand. */
function fakeTimers() {
  let now = 0;
  const pending: Array<{ at: number; run: () => void; on: boolean }> = [];
  return {
    after: (ms: number, run: () => void) => {
      const t = { at: now + ms, run, on: true };
      pending.push(t);
      return () => void (t.on = false);
    },
    /** Moves the clock on, running what is due. */
    pass: (ms: number) => {
      now += ms;
      for (const t of pending.filter((p) => p.on && p.at <= now)) {
        t.on = false;
        t.run();
      }
    },
    /** Timers that are still to run. */
    waiting: () => pending.filter((p) => p.on).length,
  };
}

test('the uploads this browser holds are kept: at load and once a day, at most 1000 ids a call', async () => {
  const calls: string[][] = [];
  let answer: (ids: readonly string[]) => unknown = (ids) => ({ kept: ids, claimed: [] });
  let timer: { run: () => void; ms: number } | null = null;
  const gone: string[][] = [];
  const held = Array.from({ length: 2500 }, (_, i) => uuid(i + 1));
  const timers = fakeTimers();
  const keeper = createAttachmentKeeper({
    keep: async (ids) => (calls.push([...ids]), answer(ids)),
    // Each id once; what is not an upload id is not sent.
    held: () => ({ ids: [...held, uuid(1), 'not-an-upload'], gone: (ids) => void gone.push([...ids]) }),
    every: (run, ms) => void (timer = { run, ms }),
    online: () => undefined,
    after: timers.after,
  });
  keeper.start();
  await ticks();
  assert.deepEqual(
    calls.map((c) => c.length),
    [1000, 1000, 500],
  );
  assert.deepEqual(calls.flat(), held);
  assert.equal(timer!.ms, KEEP_EVERY_MS);
  assert.equal(KEEP_EVERY_MS, 24 * 60 * 60 * 1000);
  assert.deepEqual(gone, []);

  // A failed call (offline, or not 2xx: the server has no such route) changes nothing; the other calls' answers count.
  calls.length = 0;
  answer = (ids) => {
    if (ids.includes(uuid(1))) throw new ApiError('Not found', 404, null);
    if (ids.includes(uuid(1001))) return { kept: ids.filter((id) => id !== uuid(1002)), claimed: [uuid(1002)] };
    return { kept: ids.filter((id) => id !== uuid(2001)), claimed: [] };
  };
  timer!.run();
  await ticks();
  assert.equal(calls.length, 3);
  assert.deepEqual(gone, [[uuid(2001)]], 'a claimed one is there');
  // An answer that is not exactly one says nothing.
  gone.length = 0;
  for (const bad of [null, [], { kept: [] }, { kept: [1], claimed: [] }, { kept: 'x', claimed: [] }]) {
    answer = () => bad;
    await keeper.run();
  }
  assert.deepEqual(gone, []);
  assert.deepEqual(parseKeepAnswer({ kept: [uuid(1)], claimed: [], other: 1 }), { kept: new Set([uuid(1)]), claimed: new Set() });
  assert.equal(timers.waiting(), 0, 'every deadline is cancelled once its call answers');
  // Nothing held: no call.
  calls.length = 0;
  await createAttachmentKeeper({
    keep: async () => calls.push([]),
    held: () => ({ ids: [], gone: () => undefined }),
    every: () => undefined,
    online: () => undefined,
    after: timers.after,
  }).run();
  assert.equal(calls.length, 0);
});

test('a keep call that hangs is stopped after 30 s, the other calls go on, and the run is tried again online', async () => {
  const timers = fakeTimers();
  const held = Array.from({ length: 1500 }, (_, i) => uuid(i + 1));
  const calls: Array<{ ids: readonly string[]; signal: AbortSignal }> = [];
  /** Which calls never answer (they still see their signal). */
  let hangs = (ids: readonly string[]) => ids.includes(uuid(1));
  const gone: string[][] = [];
  let online: (() => void) | null = null;
  let daily: (() => void) | null = null;
  let snapshots = 0;
  const keeper = createAttachmentKeeper({
    keep: (ids, signal) => {
      calls.push({ ids, signal });
      return hangs(ids) ? new Promise(() => undefined) : Promise.resolve({ kept: ids.filter((id) => id !== uuid(1001)), claimed: [] });
    },
    held: () => (snapshots++, { ids: held, gone: (ids) => void gone.push([...ids]) }),
    every: (run) => void (daily = run),
    online: (run) => void (online = run),
    after: timers.after,
  });
  keeper.start();
  await ticks();
  assert.equal(calls.length, 1, 'the first call hangs');
  // Due again while it hangs: not started twice.
  daily!();
  online!();
  await ticks();
  assert.equal(calls.length, 1);
  assert.equal(KEEP_DEADLINE_MS, 30_000);
  timers.pass(KEEP_DEADLINE_MS - 1);
  await ticks();
  assert.equal(calls.length, 1);
  timers.pass(1);
  await ticks();
  assert.equal(calls[0]!.signal.aborted, true, 'stopped at its deadline');
  // The second chunk went on; its answer counts.
  assert.deepEqual(calls[1]!.ids.length, 500);
  assert.deepEqual(gone, [[uuid(1001)]]);
  // What was due meanwhile runs once, after it: a new run, from what is held then.
  assert.equal(snapshots, 2);
  assert.equal(calls.length, 3);
  timers.pass(KEEP_DEADLINE_MS);
  await ticks();
  assert.equal(calls.length, 4);
  assert.equal(snapshots, 2, 'and no more than once');
  // Back online: tried again.
  hangs = () => false;
  online!();
  await ticks();
  assert.deepEqual([snapshots, calls.length], [3, 6]);
  assert.equal(timers.waiting(), 0);
});

test('an upload the server no longer has becomes a failed item that says so, in every window; Retry uploads it again from what is kept', async () => {
  const idb = fakeSources();
  const b = browser({ sources: idb.sources });
  const w = b.open();
  const other = b.open();
  // A paste; a file (its bytes stay in IndexedDB after it is uploaded); a file put back from a message; and one a
  // message holds now.
  w.addPastedText('t1', 'gone text');
  const paste = w.get('t1')[0]!.id;
  await b.uploads[0]!.done(pastedServed(1, 'gone text'));
  const file = new File(['# notes'], 'notes.md', { type: 'text/markdown' });
  b.later();
  w.addFiles('t1', [file]);
  const local = w.get('t1')[1]!.id;
  await b.uploads[1]!.done(served(2, { name: 'notes.md', sizeBytes: 7 }));
  await ticks();
  b.later();
  w.restore('t1', [served(3), served(4)]);
  b.settle();
  const order = ['Pasted text', 'notes.md', 'f3.md', 'f4.md'];
  assert.deepEqual(other.get('t1').map((i) => i.name), order);
  const holding = w.holding();
  assert.deepEqual([...holding.ids].sort(), [uuid(1), uuid(2), uuid(3), uuid(4)]);

  holding.gone(new Set([uuid(1), uuid(2), uuid(3), uuid(9)]));
  b.settle();
  const expected = [
    [paste, 'Pasted text', 'error', ATTACHMENT_GONE],
    [local, 'notes.md', 'error', ATTACHMENT_GONE],
    [uuid(3), 'f3.md', 'error', ATTACHMENT_GONE],
    [uuid(4), 'f4.md', 'ready', undefined],
  ];
  for (const win of [w, other, b.open()]) {
    assert.deepEqual(
      win.get('t1').map((i) => [i.id, i.name, i.status, i.error]),
      expected,
    );
  }
  assert.deepEqual(b.stored('t1'), [served(4)], 'their uploaded records are gone');
  assert.deepEqual(w.holding().ids, [uuid(4)]);
  assert.equal(attachmentSendBlock(w.get('t1')), 'Remove or retry failed attachments');

  // Retry: the paste from its text, the file from its kept bytes; the one with nothing to upload from still says so.
  other.retry('t1', paste);
  assert.equal(b.uploads[2]!.item.text, 'gone text');
  other.retry('t1', local);
  other.retry('t1', uuid(3));
  await ticks();
  assert.equal(b.uploads.length, 4);
  assert.equal(await b.uploads[3]!.item.file!.text(), '# notes');
  await b.uploads[2]!.done(pastedServed(5, 'gone text'));
  await b.uploads[3]!.done(served(6, { name: 'notes.md', sizeBytes: 7 }));
  b.settle();
  for (const win of [w, other, b.open()]) {
    assert.deepEqual(
      win.get('t1').map((i) => [i.id, i.status, i.error]),
      [
        [uuid(5), 'ready', undefined],
        [uuid(6), 'ready', undefined],
        [uuid(3), 'error', ATTACHMENT_GONE],
        [uuid(4), 'ready', undefined],
      ],
    );
  }
  // Removed, it goes for good (nothing to delete on the server).
  w.remove('t1', uuid(3));
  b.settle();
  assert.deepEqual(b.open().get('t1').map((i) => i.id), [uuid(5), uuid(6), uuid(4)]);
});

test('a file uploaded as usual whose upload expires on the server is uploaded again from IndexedDB after a reload', async () => {
  const idb = fakeSources();
  const b = browser({ sources: idb.sources });
  const w = b.open();
  w.addFiles('t1', [new File(['# plan'], 'plan.md', { type: 'text/markdown' })]);
  await ticks();
  await b.uploads[0]!.done(served(1, { name: 'plan.md', sizeBytes: 6 }));
  await ticks();
  // A reload; the keep call answers neither kept nor claimed.
  const reloaded = b.open();
  const keeper = createAttachmentKeeper({
    keep: async () => ({ kept: [], claimed: [] }),
    held: () => reloaded.holding(),
    every: () => undefined,
    online: () => undefined,
    after: fakeTimers().after,
  });
  await keeper.run();
  const [chip] = reloaded.get('t1');
  assert.deepEqual([chip!.status, chip!.error], ['error', ATTACHMENT_GONE]);
  reloaded.retry('t1', chip!.id);
  await ticks();
  assert.equal(await b.uploads[1]!.item.file!.text(), '# plan');
  await b.uploads[1]!.done(served(2, { name: 'plan.md', sizeBytes: 6 }));
  b.settle();
  assert.deepEqual(b.open().get('t1').map((i) => [i.id, i.status]), [[uuid(2), 'ready']]);
});

test('a keep answer changes only an item that is still the record it saw: a removed one stays removed, one put back stays', async () => {
  const b = browser();
  const a = b.open();
  const other = b.open();
  a.restore('t1', [served(1), served(2)]);
  b.settle();
  const holding = a.holding();
  // Before the answer is there, the other window removes one, and puts the other one back (a new record of it).
  other.remove('t1', uuid(1));
  other.take('t1');
  other.restore('t1', [served(2)]);
  holding.gone(new Set([uuid(1), uuid(2)]));
  assert.deepEqual(b.stored('t1'), [served(2)], 'nothing is created or changed');
  assert.equal([...b.items.keys()].length, 1);
  b.settle();
  for (const w of [a, other, b.open()]) assert.deepEqual(w.get('t1').map((i) => [i.id, i.status]), [[uuid(2), 'ready']]);
  // An answer about the record as it is now does change it.
  a.holding().gone(new Set([uuid(2)]));
  b.settle();
  assert.deepEqual(b.open().get('t1').map((i) => [i.id, i.error]), [[uuid(2), ATTACHMENT_GONE]]);
});

// ---------------------------------------------------------------------------
// Races between windows
// ---------------------------------------------------------------------------

test('a late upload of an item another window sent meanwhile does not bring it back', async () => {
  const b = browser();
  const first = b.open();
  first.addPastedText('t1', 'twice');
  await b.uploads[0]!.fail('Upload failed');
  const [x, y] = [b.open(), b.open()];
  const id = x.get('t1')[0]!.id;
  x.retry('t1', id);
  y.retry('t1', id);
  await b.uploads[1]!.done(pastedServed(1, 'twice'));
  // Sent in that window before this one hears of anything; then the second upload finishes.
  assert.deepEqual(
    x.take('t1').map((a) => a.id),
    [uuid(1)],
  );
  await b.uploads[2]!.done(pastedServed(2, 'twice'));
  assert.deepEqual(y.get('t1'), [], 'not added');
  b.settle();
  for (const w of [first, x, y, b.open()]) assert.deepEqual(w.get('t1'), []);
  assert.deepEqual([...b.items.keys()], []);
});

test('items added in two windows at the same moment keep one order, whichever ids the server gives them', async () => {
  const b = browser();
  const [x, y] = [b.open(), b.open()];
  x.addPastedText('t1', 'from x');
  y.addPastedText('t1', 'from y');
  const xFirst = x.get('t1')[0]!.id < y.get('t1')[0]!.id;
  const order = xFirst ? ['from x', 'from y'] : ['from y', 'from x'];
  b.settle();
  for (const w of [x, y]) assert.deepEqual(w.get('t1').map((i) => i.text), order);
  // The server's ids sort the other way round from the ids they were added under.
  await b.uploads[0]!.done(pastedServed(xFirst ? 2 : 1, 'from x'));
  await b.uploads[1]!.done(pastedServed(xFirst ? 1 : 2, 'from y'));
  for (const w of [x, y]) assert.deepEqual(w.get('t1').map((i) => i.text), order);
  b.settle();
  for (const w of [x, y, b.open()]) {
    assert.deepEqual(
      w.get('t1').map((i) => [i.text, i.status]),
      order.map((t) => [t, 'ready']),
    );
  }
});
