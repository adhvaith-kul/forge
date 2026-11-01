// Responsive layout (docs/DESIGN.md → Responsive layout): explicit window-width breakpoints for the sidebar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BREAK, sidebarMode } from '../web/src/layout.ts';

test('sidebar: full from the full breakpoint, a rail below it, an overlay below the rail breakpoint', () => {
  assert.equal(sidebarMode(1600), 'full');
  assert.equal(sidebarMode(BREAK.full), 'full');
  assert.equal(sidebarMode(BREAK.full - 1), 'rail');
  assert.equal(sidebarMode(BREAK.rail), 'rail');
  assert.equal(sidebarMode(BREAK.rail - 1), 'overlay');
});

test('reply mode labels: fixed names, the automatic mode names its reply limit', async () => {
  const { MODE_LABEL, modeLabel } = await import('../web/src/lib.ts');
  assert.deepEqual(MODE_LABEL, { manual: 'Only when addressed', auto: 'Automatic', settle: 'Until agreement' });
  assert.equal(modeLabel('auto', 3), 'Automatic, up to 3 replies');
  assert.equal(modeLabel('auto', 1), 'Automatic, up to 1 reply');
  assert.equal(modeLabel('manual', 3), 'Only when addressed');
  assert.equal(modeLabel('settle', 12), 'Until agreement');
});
