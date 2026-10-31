// A reply's footer row (docs/DESIGN.md → Message anatomy): consecutive versions of one document merge into a range, by
// artifactId (never by title); mockup screens merge by document + screen; the expanded-replies memory is capped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeDocEdits, mergeMockupEdits, setExpandedIn, versionRange } from '../web/src/messageFooter.ts';

test('document edits merge per artifact into a from → to range, in first-touched order', () => {
  const r = mergeDocEdits([
    { artifactId: 'a', versionId: 'va10', number: 10, title: 'Spec' },
    { artifactId: 'b', versionId: 'vb1', number: 1, title: 'Notes', created: true },
    { artifactId: 'a', versionId: 'va11', number: 11, title: 'Spec (renamed)' },
  ]);
  assert.deepEqual(r.map(x => [x.artifactId, x.from, x.to, x.fromVersionId, x.toVersionId, x.title, x.created]), [
    ['a', 10, 11, 'va10', 'va11', 'Spec (renamed)', false],
    ['b', 1, 1, 'vb1', 'vb1', 'Notes', true],
  ]);
  assert.equal(versionRange(10, 11), 'v10 → v11');
  assert.equal(versionRange(3, 3), 'v3');
});

test('two documents with the same title stay separate (merged by id, not title)', () => {
  const r = mergeDocEdits([
    { artifactId: 'a', versionId: 'v1', number: 1, title: 'Spec' },
    { artifactId: 'b', versionId: 'v2', number: 4, title: 'Spec' },
  ]);
  assert.equal(r.length, 2);
});

test('out-of-order versions still give the lowest → highest range', () => {
  const [r] = mergeDocEdits([
    { artifactId: 'a', versionId: 'v5', number: 5, title: 'Spec' },
    { artifactId: 'a', versionId: 'v3', number: 3, title: 'Spec' },
  ]);
  assert.deepEqual([r.from, r.to, r.fromVersionId, r.toVersionId], [3, 5, 'v3', 'v5']);
});

test('mockup edits merge per document + screen', () => {
  const r = mergeMockupEdits([
    { documentId: 'd', screen: 'list', title: 'List', version: 1, created: true },
    { documentId: 'd', screen: 'list', title: 'List', version: 2 },
    { documentId: 'd', screen: 'item', title: 'Item', version: 1 },
    { documentId: 'e', screen: 'list', title: 'List', version: 7 },
  ]);
  assert.deepEqual(r.map(x => [x.documentId, x.screen, x.from, x.to, x.created]), [
    ['d', 'list', 1, 2, true], ['d', 'item', 1, 1, false], ['e', 'list', 7, 7, false],
  ]);
});

test('expanded replies: no duplicates, collapse removes, most recent kept when capped', () => {
  assert.deepEqual(setExpandedIn(['a', 'b'], 'a', true), ['b', 'a']);
  assert.deepEqual(setExpandedIn(['a', 'b'], 'a', false), ['b']);
  assert.deepEqual(setExpandedIn(['a', 'b', 'c'], 'd', true, 3), ['b', 'c', 'd']);
});
