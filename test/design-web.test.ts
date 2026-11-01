// S3 (web, pure): the preview iframe's sandbox, the click-through message check and the Design room's Mockups tab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOCKUP_SANDBOX, NAVIGATE_TYPE, parseNavigateMessage } from '../web/src/mockup.ts';
import { paneTabFor, planFilterFromSearch, roadmapPath } from '../web/src/routes.ts';

test('the sandbox allows scripts only (opaque origin: no same-origin, forms, popups or top navigation)', () => {
  assert.equal(MOCKUP_SANDBOX, 'allow-scripts');
  for (const bad of ['allow-same-origin', 'allow-forms', 'allow-popups', 'allow-top-navigation', 'allow-modals']) assert.ok(!MOCKUP_SANDBOX.includes(bad), bad);
});

test('the app and the served page agree on the navigation message type', async () => {
  const { MOCKUP_NAVIGATE_TYPE } = await import('../server/core/mockups.ts');
  assert.equal(NAVIGATE_TYPE, MOCKUP_NAVIGATE_TYPE);
});

test('navigation messages: only from the mockup iframe, only the exact shape, only known screens', () => {
  const frame = { id: 'iframe-window' };
  const screens = ['week-plan', 'shopping-list'];
  assert.equal(parseNavigateMessage({ source: frame, data: { type: NAVIGATE_TYPE, screen: 'shopping-list' } }, frame, screens), 'shopping-list');
  assert.equal(parseNavigateMessage({ source: { other: true }, data: { type: NAVIGATE_TYPE, screen: 'shopping-list' } }, frame, screens), null, 'another window');
  assert.equal(parseNavigateMessage({ source: frame, data: { type: NAVIGATE_TYPE, screen: '../settings' } }, frame, screens), null, 'unknown screen');
  assert.equal(parseNavigateMessage({ source: frame, data: { type: 'other', screen: 'week-plan' } }, frame, screens), null);
  assert.equal(parseNavigateMessage({ source: frame, data: 'week-plan' }, frame, screens), null);
  assert.equal(parseNavigateMessage({ source: null, data: { type: NAVIGATE_TYPE, screen: 'week-plan' } }, null, screens), null, 'no frame yet');
});

test('the Mockups tab exists only in the Design room; elsewhere the pane falls back to Documents', () => {
  assert.equal(paneTabFor('mockups', 'design'), 'mockups');
  assert.equal(paneTabFor('mockups', 'define'), 'docs');
  assert.equal(paneTabFor('mockups', undefined), 'docs');
  assert.equal(paneTabFor('mockups', 'plan'), 'docs');
  assert.equal(paneTabFor('roadmap', 'define'), 'roadmap');
});

test('Plan links can carry an explicit stage filter (the Design status line opens Plan filtered to Design)', () => {
  assert.equal(roadmapPath('p1'), '/p/p1/plan');
  assert.equal(roadmapPath('p1', 'all'), '/p/p1/plan');
  assert.equal(roadmapPath('p1', 'design'), '/p/p1/plan?stage=design');
  assert.equal(planFilterFromSearch('?stage=design'), 'design');
  assert.equal(planFilterFromSearch('?stage=nope'), undefined);
  assert.equal(planFilterFromSearch(''), undefined);
});
