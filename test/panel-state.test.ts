import assert from 'node:assert/strict';
import test from 'node:test';
import { clampPanelWidth, maxPanelWidth, panelWidthForKey, parsePanelWidth } from '../apps/web/src/panel/panelWidth.ts';
import {
  EMPTY_PANEL,
  activate,
  blueprintSurface,
  closeOthers,
  closeSurface,
  docSurface,
  ensureSubject,
  logSurface,
  mockupSurface,
  openProactive,
  openSurface,
  parsePanelStore,
  planSurface,
  prSurface,
  previewSurface,
  pruneMissing,
  replaceSurface,
  scopeSurface,
  serializePanelStore,
  sessionSurface,
  setOpen,
  sideChatSurface,
  specSurface,
  surfaceExists,
  type PanelState,
  type Surface,
} from '../apps/web/src/panel/panelState.ts';

const K = 'initiative:i1';
const ids = (state: PanelState, key = K) => state[key]!.surfaces.map((s) => s.id);

function withTabs(surfaces: Surface[], activeId: string | null, seq = 0): PanelState {
  return { [K]: { open: true, activeId, surfaces, userActionSeq: seq } };
}

const a = docSurface('a');
const b = docSurface('b');
const c = docSurface('c');

test('openSurface adds a tab to an empty subject, activates it, opens the panel and counts a user action', () => {
  const s = openSurface({}, K, a);
  assert.deepEqual(s[K], { open: true, activeId: 'doc:a', surfaces: [a], userActionSeq: 1 });
});

test('openSurface dedupes by id: the existing tab is activated, not added twice', () => {
  const s = openSurface(withTabs([a, b], 'doc:b'), K, docSurface('a'));
  assert.deepEqual(ids(s), ['doc:a', 'doc:b']);
  assert.equal(s[K]!.activeId, 'doc:a');
  assert.equal(s[K]!.userActionSeq, 1);
});

test('openSurface appends a new tab right after the active tab', () => {
  assert.deepEqual(ids(openSurface(withTabs([a, b], 'doc:a'), K, c)), ['doc:a', 'doc:c', 'doc:b']);
  // No active tab: the new one goes last.
  assert.deepEqual(ids(openSurface(withTabs([a, b], null), K, c)), ['doc:a', 'doc:b', 'doc:c']);
});

test('openSurface opens a closed panel', () => {
  const closed: PanelState = { [K]: { ...EMPTY_PANEL, surfaces: [a], activeId: 'doc:a' } };
  assert.equal(openSurface(closed, K, a)[K]!.open, true);
});

test('openProactive opens like openSurface while the user action seq matches, without counting', () => {
  const s = openProactive(withTabs([a], 'doc:a', 4), K, c, 4);
  assert.deepEqual(ids(s), ['doc:a', 'doc:c']);
  assert.equal(s[K]!.activeId, 'doc:c');
  assert.equal(s[K]!.userActionSeq, 4);
});

test('openProactive is refused once the user acted since the expected seq', () => {
  const before = withTabs([a], 'doc:a', 5);
  assert.equal(openProactive(before, K, c, 4), before);
});

test('closeSurface activates the right neighbour, else the left one, else nothing', () => {
  assert.equal(closeSurface(withTabs([a, b, c], 'doc:b'), K, 'doc:b')[K]!.activeId, 'doc:c');
  assert.equal(closeSurface(withTabs([a, b, c], 'doc:c'), K, 'doc:c')[K]!.activeId, 'doc:b');
  const last = closeSurface(withTabs([a], 'doc:a'), K, 'doc:a');
  assert.deepEqual(last[K], { open: true, activeId: null, surfaces: [], userActionSeq: 1 });
});

test('closeSurface of an inactive tab keeps the active one', () => {
  const s = closeSurface(withTabs([a, b, c], 'doc:c'), K, 'doc:a');
  assert.deepEqual(ids(s), ['doc:b', 'doc:c']);
  assert.equal(s[K]!.activeId, 'doc:c');
});

test('closeSurface of an unknown id leaves the state alone', () => {
  const s = withTabs([a], 'doc:a');
  assert.equal(closeSurface(s, K, 'doc:zz'), s);
});

test('closeOthers keeps only that tab and activates it', () => {
  const s = closeOthers(withTabs([a, b, c], 'doc:a'), K, 'doc:b');
  assert.deepEqual(s[K], { open: true, activeId: 'doc:b', surfaces: [b], userActionSeq: 1 });
});

test('activate switches tabs, null shows the launcher, an unknown id is ignored', () => {
  const s = withTabs([a, b], 'doc:a');
  assert.equal(activate(s, K, 'doc:b')[K]!.activeId, 'doc:b');
  assert.equal(activate(s, K, null)[K]!.activeId, null);
  assert.deepEqual(ids(activate(s, K, null)), ['doc:a', 'doc:b']);
  assert.equal(activate(s, K, 'doc:zz'), s);
});

test('setOpen toggles the panel and counts a user action', () => {
  const s = setOpen(withTabs([a], 'doc:a', 2), K, false);
  assert.equal(s[K]!.open, false);
  assert.equal(s[K]!.userActionSeq, 3);
  assert.deepEqual(setOpen({}, 'task:t1', true)['task:t1'], { ...EMPTY_PANEL, open: true, userActionSeq: 1 });
});

test('subjects are independent', () => {
  const s = openSurface(withTabs([a], 'doc:a'), 'task:t1', b);
  assert.deepEqual(ids(s), ['doc:a']);
  assert.deepEqual(ids(s, 'task:t1'), ['doc:b']);
});

test('ensureSubject stores the fallback only when the subject has no state', () => {
  const fallback = { open: true, activeId: 'scope:i1', surfaces: [scopeSurface('i1')], userActionSeq: 0 };
  assert.deepEqual(ensureSubject({}, K, fallback)[K], fallback);
  const saved = withTabs([a], 'doc:a');
  assert.equal(ensureSubject(saved, K, fallback), saved);
});

test('planSurface: scope while scoping, spec otherwise', () => {
  assert.equal(planSurface('i1', 'scope').id, 'scope:i1');
  assert.equal(planSurface('i1', 'architecture').id, 'spec:i1');
  assert.equal(planSurface('i1', 'build').id, 'spec:i1');
});

test('pruneMissing drops missing surfaces and hands the active tab to a surviving neighbour', () => {
  const gone = new Set(['doc:b']);
  const s = pruneMissing(withTabs([a, b, c], 'doc:b'), (x) => !gone.has(x.id));
  assert.deepEqual(ids(s), ['doc:a', 'doc:c']);
  assert.equal(s[K]!.activeId, 'doc:c');
  // Right neighbour also gone: the nearest surviving one on the left.
  const s2 = pruneMissing(withTabs([a, b, c], 'doc:b'), (x) => x.id === 'doc:a');
  assert.equal(s2[K]!.activeId, 'doc:a');
  const s3 = pruneMissing(withTabs([a, b], 'doc:a'), () => false);
  assert.deepEqual(s3[K], { open: true, activeId: null, surfaces: [], userActionSeq: 0 });
});

test('pruneMissing returns the same state when every record exists', () => {
  const s = withTabs([a, b], 'doc:a');
  assert.equal(pruneMissing(s, () => true), s);
});

test('surfaceExists checks the record behind each kind', () => {
  const records = {
    initiativeIds: new Set(['i1']),
    docIds: new Set(['d1']),
    mockupIds: new Set(['m1']),
    sessionIds: new Set(['s1']),
    taskIds: new Set(['t1']),
    sideChatIds: new Set(['c1']),
  };
  assert.equal(surfaceExists(scopeSurface('i1'), records), true);
  assert.equal(surfaceExists(specSurface('i2'), records), false);
  assert.equal(surfaceExists(docSurface('d1'), records), true);
  assert.equal(surfaceExists(mockupSurface('m2'), records), false);
  assert.equal(surfaceExists(sessionSurface('s1'), records), true);
  assert.equal(surfaceExists(sideChatSurface('c1'), records), true);
  assert.equal(surfaceExists(sideChatSurface('s1'), records), false);
  assert.equal(surfaceExists(docSurface('i1'), records), false);
  for (const surface of [logSurface, previewSurface, prSurface]) {
    assert.equal(surfaceExists(surface('t1'), records), true);
    assert.equal(surfaceExists(surface('s1'), records), false);
  }
});

test('the store round-trips through storage', () => {
  const store = { p1: { [K]: { open: true, activeId: 'spec:i1', surfaces: [scopeSurface('i1'), specSurface('i1'), sessionSurface('s1'), logSurface('t1'), previewSurface('t1'), prSurface('t1'), sideChatSurface('c1')], userActionSeq: 3 } } };
  assert.deepEqual(parsePanelStore(serializePanelStore(store)), store);
});

test('unknown shapes are discarded', () => {
  assert.deepEqual(parsePanelStore(null), {});
  assert.deepEqual(parsePanelStore('not json'), {});
  assert.deepEqual(parsePanelStore(JSON.stringify({ version: 2, projects: { p1: {} } })), {});
  assert.deepEqual(parsePanelStore(JSON.stringify([1, 2])), {});
  const good = { open: false, activeId: null, surfaces: [], userActionSeq: 0 };
  const raw = JSON.stringify({
    version: 1,
    projects: {
      p1: {
        ok: good,
        badKind: { ...good, surfaces: [{ id: 'x:1', kind: 'x' }] },
        badId: { ...good, surfaces: [{ id: 'doc:other', kind: 'doc', docId: 'd1' }] },
        badActive: { ...good, activeId: 'doc:d1' },
        badSeq: { ...good, userActionSeq: -1 },
        dupes: { ...good, surfaces: [docSurface('d1'), docSurface('d1')] },
      },
      p2: 'nope',
    },
  });
  assert.deepEqual(parsePanelStore(raw), { p1: { ok: good } });
});

test('replaceSurface puts another surface in a tab’s place and activates it, as a user action', () => {
  const s = replaceSurface(withTabs([a, b], 'doc:b', 4), K, 'doc:a', c);
  assert.deepEqual(s[K], { open: true, activeId: 'doc:c', surfaces: [c, b], userActionSeq: 5 });
});

test('replaceSurface with one that has a tab already: that tab is activated and the replaced one closes', () => {
  const s = replaceSurface(withTabs([a, b, c], 'doc:b'), K, 'doc:b', c);
  assert.deepEqual(ids(s), ['doc:a', 'doc:c']);
  assert.equal(s[K]!.activeId, 'doc:c');
});

test('replaceSurface of a tab that is gone, or by itself, adds and drops nothing', () => {
  const s = withTabs([a, b], 'doc:a');
  assert.equal(replaceSurface(s, K, 'doc:x', c), s);
  assert.deepEqual(ids(replaceSurface(s, K, 'doc:b', b)), ['doc:a', 'doc:b']);
});

test('a Blueprint selection is the surface of its record', () => {
  assert.deepEqual(blueprintSurface('doc:d1'), docSurface('d1'));
  assert.deepEqual(blueprintSurface('mockup:m1'), mockupSurface('m1'));
});

test('the panel width is clamped to 320 … what leaves the main column 480', () => {
  const max = maxPanelWidth(1440 - 256);
  assert.equal(max, 704);
  assert.equal(maxPanelWidth(700), 320, 'never less than the minimum');
  assert.equal(clampPanelWidth(100, max), 320);
  assert.equal(clampPanelWidth(2000, max), 704);
  assert.equal(clampPanelWidth(500.4, max), 500);
});

test('resize keys: 16px steps, Left widens (the handle is the left edge), Home and End go to the bounds', () => {
  assert.equal(panelWidthForKey('ArrowLeft', 400, 704), 416);
  assert.equal(panelWidthForKey('ArrowRight', 400, 704), 384);
  assert.equal(panelWidthForKey('ArrowRight', 324, 704), 320);
  assert.equal(panelWidthForKey('ArrowLeft', 700, 704), 704);
  assert.equal(panelWidthForKey('Home', 400, 704), 320);
  assert.equal(panelWidthForKey('End', 400, 704), 704);
  assert.equal(panelWidthForKey('Escape', 400, 704), null);
});

test('a saved width that is not a number is the default', () => {
  assert.equal(parsePanelWidth('512'), 512);
  for (const raw of [null, '', ' ', 'wide', 'NaN', 'Infinity']) assert.equal(parsePanelWidth(raw), 400, String(raw));
});
