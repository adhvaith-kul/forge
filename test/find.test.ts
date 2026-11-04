// Find in the pane (⌘F, web/src/find.ts and components/FindBar.tsx): a plain, case-insensitive substring; matches never
// overlap and never cross a block, but do cross inline marks; the pane is chosen by a fixed rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIND_PANES, countLabel, findOffsets, joinRuns, locate, stepMatch } from '../web/src/find.ts';
import { is } from '../web/src/shortcuts.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');

test('matching: case-insensitive substring, left to right, never overlapping; the empty query matches nothing', () => {
  assert.deepEqual(findOffsets('Attempt log: attempts are append-only', 'ATTEMPT'), [0, 13]);
  assert.deepEqual(findOffsets('aaaa', 'aa'), [0, 2]);
  assert.deepEqual(findOffsets('anything', ''), []);
  assert.deepEqual(findOffsets('naïve', 'NAÏVE'), [0]);
});

test('runs: inline marks join (append-**only** matches "append-only"); blocks never do', () => {
  const p1 = {}, p2 = {};
  const runs = [{ node: 'a', text: 'append-', block: p1 }, { node: 'b', text: 'only', block: p1 }, { node: 'c', text: 'next', block: p2 }];
  const { text, starts } = joinRuns(runs);
  assert.equal(text, 'append-only\u0000next');
  assert.deepEqual(starts, [0, 7, 12]);
  const [at] = findOffsets(text, 'append-only');
  assert.deepEqual(locate(starts, at, at + 'append-only'.length), { from: { run: 0, offset: 0 }, to: { run: 1, offset: 4 } });
  assert.deepEqual(findOffsets(text, 'onlynext'), [], 'no match across two blocks');
  assert.deepEqual(locate(starts, 12, 16), { from: { run: 2, offset: 0 }, to: { run: 2, offset: 4 } });
});

test('stepping wraps; the count reads "n of m" or "No results"', () => {
  assert.equal(stepMatch(2, 3, 1), 0);
  assert.equal(stepMatch(0, 3, -1), 2);
  assert.equal(stepMatch(-1, 3, -1), 2);
  assert.equal(stepMatch(0, 0, 1), -1);
  assert.equal(countLabel(2, 12), '3 of 12');
  assert.equal(countLabel(-1, 0), 'No results');
});

test('the pane: the focused one, else an open document, then the transcript, then the page; keys ⌘F, ⌘G, ⇧⌘G, Esc', () => {
  assert.deepEqual([...FIND_PANES], ['.cl-output:not([hidden]) .cl-output-body', '.chat-scroll', '.page-scroll']);
  const k = (o: Record<string, unknown>) => ({ key: 'f', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  assert.ok(is('app.find', k({ metaKey: true }), true));
  assert.ok(is('app.find', k({ ctrlKey: true }), false));
  assert.ok(is('find.next', k({ key: 'g', metaKey: true }), true));
  assert.ok(is('find.prev', k({ key: 'G', metaKey: true, shiftKey: true }), true));
  assert.ok(!is('find.next', k({ key: 'g', metaKey: true, shiftKey: true }), true));
  const bar = fs.readFileSync(path.join(web, 'components', 'FindBar.tsx'), 'utf8');
  assert.match(bar, /return panes\.find\(p => focus && p\.contains\(focus\)\) \?\? panes\[0\] \?\? null;/);
  assert.match(bar, /new Highlight\(/, 'matches are painted, the pane\'s DOM is not changed');
  assert.match(fs.readFileSync(path.join(web, 'App.tsx'), 'utf8'), /<FindBar \/>/);
});
