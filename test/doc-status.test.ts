// The document header's one status fact (docs/DESIGN.md → Documents).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docStatus } from '../web/src/docStatus.ts';

test('approved head, never approved, and changes since an approval', () => {
  assert.deepEqual(docStatus(11, 11), { kind: 'approved', text: '✓ Approved v11', tip: 'Version 11 is approved' });
  assert.equal(docStatus(2, null).text, 'Draft v2');
  assert.match(docStatus(2, null).tip, /Not approved yet/);
  const changed = docStatus(12, 11);
  assert.equal(changed.text, 'Draft v12');
  assert.match(changed.tip, /Version 11 is approved/);
});

test('Review in a folded bar carries the changed sections\' count', async () => {
  const { reviewLabel } = await import('../web/src/docStatus.ts');
  assert.equal(reviewLabel(3), 'Review 3 changes');
  assert.equal(reviewLabel(1), 'Review 1 change');
  assert.equal(reviewLabel(0), 'Review changes');
});
