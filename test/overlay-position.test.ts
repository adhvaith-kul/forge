// Placement maths for every anchored overlay (menus, popovers, selects, tooltips).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computePosition, type Rect } from '../web/src/ui/overlay/position.ts';

const VP = { width: 1000, height: 800 };
const rect = (left: number, top: number, width = 100, height = 30): Rect =>
  ({ left, top, width, height, right: left + width, bottom: top + height });
const PANEL = { width: 200, height: 150 };

test('bottom-start / bottom-end / bottom-center align to the trigger edge, 6px below', () => {
  const t = rect(300, 100);
  assert.deepEqual(computePosition(t, PANEL, VP, 'bottom-start'), { top: 136, left: 300, placement: 'bottom-start', maxHeight: 800 - 130 - 6 - 8 });
  assert.equal(computePosition(t, PANEL, VP, 'bottom-end').left, 200);          // right edges line up
  assert.equal(computePosition(t, PANEL, VP, 'bottom-center').left, 250);       // centred under the trigger
});

test('top-start / top-end sit 6px above the trigger', () => {
  const t = rect(300, 400);
  const p = computePosition(t, PANEL, VP, 'top-start');
  assert.equal(p.top, 400 - 6 - 150);
  assert.equal(p.left, 300);
  assert.equal(p.placement, 'top-start');
  assert.equal(p.maxHeight, 400 - 6 - 8);
  assert.equal(computePosition(t, PANEL, VP, 'top-end').left, 200);
});

test('flips to the top when there is no room below and more room above', () => {
  const p = computePosition(rect(300, 700), PANEL, VP, 'bottom-start');
  assert.equal(p.placement, 'top-start');
  assert.equal(p.top, 700 - 6 - 150);
});

test('flips to the bottom when there is no room above and more room below', () => {
  const p = computePosition(rect(300, 40), PANEL, VP, 'top-end');
  assert.equal(p.placement, 'bottom-end');
  assert.equal(p.top, 76);
});

test('does not flip when the preferred side fits', () => {
  assert.equal(computePosition(rect(300, 500), PANEL, VP, 'bottom-start').placement, 'bottom-start');
});

test('shifts inside the viewport at the left and right edges (8px margin)', () => {
  assert.equal(computePosition(rect(2, 100, 30), PANEL, VP, 'bottom-end').left, 8);
  assert.equal(computePosition(rect(950, 100, 40), PANEL, VP, 'bottom-start').left, 1000 - 8 - 200);
});

test('maxHeight is the space on the chosen side, so tall panels scroll inside it', () => {
  const tall = { width: 200, height: 2000 };
  const p = computePosition(rect(300, 300), tall, VP, 'bottom-start');
  assert.equal(p.placement, 'bottom-start', 'more room below than above: stays below');
  assert.equal(p.maxHeight, 800 - 330 - 6 - 8);
  const q = computePosition(rect(300, 600), tall, VP, 'bottom-start');
  assert.equal(q.placement, 'top-start');
  assert.equal(q.maxHeight, 600 - 6 - 8);
  assert.equal(q.top, 8, 'clamped panel starts at the top margin');
});

test('right-start (submenus) flips to the left at the right edge and stays inside vertically', () => {
  const p = computePosition(rect(100, 100, 200, 32), PANEL, VP, 'right-start');
  assert.deepEqual([p.left, p.top, p.placement], [306, 100, 'right-start']);
  const q = computePosition(rect(850, 100, 140, 32), PANEL, VP, 'right-start');
  assert.equal(q.placement, 'left-start');
  assert.equal(q.left, 850 - 6 - 200);
  const r = computePosition(rect(100, 760, 200, 32), PANEL, VP, 'right-start');
  assert.equal(r.top, 800 - 8 - 150, 'shifted up to stay inside');
});

test('tiny viewport: never negative, panel pinned to the margin', () => {
  const p = computePosition(rect(10, 10, 20, 20), { width: 400, height: 300 }, { width: 120, height: 60 }, 'bottom-start');
  assert.ok(p.maxHeight >= 0);
  assert.equal(p.left, 8);
  assert.ok(p.top >= 0);
});

test('tooltips align to the start edge in the left half of the viewport and to the end edge in the right half', async () => {
  const { tipPlacement } = await import('../web/src/ui/overlay/position.ts');
  assert.equal(tipPlacement(rect(10, 10, 40), 1000), 'bottom-start');
  assert.equal(tipPlacement(rect(460, 10, 60), 1000), 'bottom-start', 'centre at 490: left half');
  assert.equal(tipPlacement(rect(480, 10, 60), 1000), 'bottom-end', 'centre at 510: right half');
  assert.equal(tipPlacement(rect(950, 10, 40), 1000), 'bottom-end');
  // The aligned edge lines up with the control's edge (6px below), and stays inside the viewport.
  const t = rect(950, 10, 40);
  const p = computePosition(t, PANEL, VP, tipPlacement(t, VP.width));
  assert.equal(p.left + PANEL.width, t.right);
});
