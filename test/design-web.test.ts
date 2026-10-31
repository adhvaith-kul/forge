// S3 (web, pure): the preview iframe's sandbox, the click-through message check and stage membership of group chats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOCKUP_SANDBOX, NAVIGATE_TYPE, parseNavigateMessage } from '../web/src/mockup.ts';
import { discussionStageTarget, paneTabFor, planFilterFromSearch, roadmapPath } from '../web/src/routes.ts';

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

test('group chats belong to their explicit stage: Define and Design list their own; a design discussion is in Design', async () => {
  const { groupsInStage, stageOfGroup, stageOfDiscussionView } = await import('../web/src/routes.ts');
  const groups = [
    { id: 'a', stage: 'define' as const, lastActivityAt: '2026-10-30T10:00:00Z' },
    { id: 'b', stage: 'design' as const, lastActivityAt: '2026-10-30T11:00:00Z' },
    { id: 'c', lastActivityAt: '2026-10-30T12:00:00Z' },   // a row from before the Design stage
    { id: 'd', stage: 'design' as const, lastActivityAt: '2026-10-30T13:00:00Z' },
  ];
  assert.deepEqual(groupsInStage(groups, 'define').map(g => g.id), ['c', 'a']);
  assert.deepEqual(groupsInStage(groups, 'design').map(g => g.id), ['d', 'b']);
  assert.equal(stageOfGroup({}), 'define');
  assert.equal(stageOfDiscussionView('design'), 'design');
  assert.equal(stageOfDiscussionView(undefined), 'define');
});

test('Define and Design open the same way: the open discussion if it is in that stage, else the stage\'s latest group chat, else its empty state', () => {
  const groups = [
    { id: 'def-old', stage: 'define' as const, lastActivityAt: '2026-10-30T09:00:00Z' },
    { id: 'def-new', stage: undefined, lastActivityAt: '2026-10-30T12:00:00Z' },
    { id: 'des', stage: 'design' as const, lastActivityAt: '2026-10-30T10:00:00Z' },
  ];
  assert.deepEqual(discussionStageTarget('design', groups, { stage: 'design' }), { kind: 'stay' });
  assert.deepEqual(discussionStageTarget('design', groups, { stage: 'define' }), { kind: 'group', groupId: 'des' });
  assert.deepEqual(discussionStageTarget('define', groups, { stage: 'design' }), { kind: 'group', groupId: 'def-new' });
  assert.deepEqual(discussionStageTarget('define', groups, null), { kind: 'group', groupId: 'def-new' });
  assert.deepEqual(discussionStageTarget('design', groups.filter(g => g.stage !== 'design'), null), { kind: 'empty' });
  assert.deepEqual(discussionStageTarget('define', groups.filter(g => g.stage === 'design'), { stage: 'design' }), { kind: 'empty' });
});

test('the Mockups tab exists only in design discussions; elsewhere the pane falls back to Documents', () => {
  assert.equal(paneTabFor('mockups', 'design'), 'mockups');
  assert.equal(paneTabFor('mockups', 'define'), 'docs');
  assert.equal(paneTabFor('mockups', undefined), 'docs');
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
