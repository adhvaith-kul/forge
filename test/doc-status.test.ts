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
