// The Design stage's pure rules (web/src/designStage.ts): fixed formats and explicit fields only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_DEFAULT_SCALE, BOARD_SCALES, approvalMeta, approveLabel, frameLinkFresh, frameScale, seenBaseline, stepScreen, stepVersion, unseen,
} from '../web/src/designStage.ts';

test('the focused view: Fit scales to the width and never above 100%; 100% is the real size', () => {
  assert.equal(frameScale('fit', 640, 'desktop'), 0.5);
  assert.equal(frameScale('fit', 2000, 'mobile'), 1);
  assert.equal(frameScale('actual', 300, 'desktop'), 1);
  assert.equal(frameScale('fit', 0, 'mobile'), 1, 'not measured yet');
  for (const d of ['mobile', 'tablet', 'desktop'] as const) assert.ok((BOARD_SCALES as readonly number[]).includes(BOARD_DEFAULT_SCALE[d]));
});

test('versions and screens step in order; the ends stop (versions) or wrap (screens)', () => {
  assert.equal(stepVersion([3, 1, 2], 2, 1), 3);
  assert.equal(stepVersion([3, 1, 2], 2, -1), 1);
  assert.equal(stepVersion([3, 1, 2], 3, 1), null);
  assert.equal(stepVersion([1], 5, 1), null);
  const screens = [{ screen: 'a' }, { screen: 'b' }, { screen: 'c' }];
  assert.equal(stepScreen(screens, null, 1), 'a');
  assert.equal(stepScreen(screens, null, -1), 'c');
  assert.equal(stepScreen(screens, 'c', 1), 'a');
  assert.equal(stepScreen(screens, 'a', -1), 'c');
  assert.equal(stepScreen([], 'a', 1), null);
});

test('unseen: a newer version than the one last opened; the first visit sets the baseline and marks nothing', () => {
  const screens = [{ screen: 'a', version: 2 }, { screen: 'b', version: 1 }];
  const base = seenBaseline(screens);
  assert.ok(screens.every(s => !unseen(base, s)));
  assert.equal(unseen(base, { screen: 'a', version: 3 }), true);
  assert.equal(unseen(base, { screen: 'new', version: 1 }), true, 'a screen added after the baseline');
  assert.equal(unseen(null, { screen: 'a', version: 9 }), false, 'no record yet');
});

test('a frame link is re-requested before the server\'s ten minutes run out', () => {
  assert.equal(frameLinkFresh(0, 7 * 60_000), true);
  assert.equal(frameLinkFresh(0, 8 * 60_000), false);
  assert.equal(frameLinkFresh(0, 4 * 60_000 - 1, 5 * 60_000), true);
  assert.equal(frameLinkFresh(0, 4 * 60_000, 5 * 60_000), false, "a minute before a shorter expiry");
});

test('the approve button names exactly what it approves; the header names the approval state', () => {
  const s = (state: 'approved' | 'changed' | 'new') => ({ screen: state, title: state, version: 2, approvedVersion: state === 'new' ? null : 1, state, summary: '' });
  const head = { id: 'v', number: 3, createdAt: '' };
  assert.equal(approveLabel({ documentChanged: true, head, screens: [s('approved'), s('changed'), s('new')] }), 'Approve v3 and 2 screens');
  assert.equal(approveLabel({ documentChanged: true, head, screens: [s('approved')] }), 'Approve v3');
  assert.equal(approveLabel({ documentChanged: false, head, screens: [s('changed')] }), 'Approve 1 screen');
  assert.equal(approvalMeta({ approvedNumber: 2, headNumber: 2, screens: [{ state: 'changed' }, { state: 'new' }, { state: 'approved' }] }), 'v2 approved · 2 screens to approve');
  assert.equal(approvalMeta({ approvedNumber: 2, headNumber: 3, screens: [] }), 'v3 draft · v2 approved');
  assert.equal(approvalMeta({ approvedNumber: null, headNumber: 1, screens: [{ state: 'new' }] }), 'v1 not approved');
  assert.equal(approvalMeta({ approvedNumber: 1, headNumber: 1, screens: [{ state: 'approved' }] }), 'v1 approved');
});
