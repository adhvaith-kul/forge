// Responsive layout (docs/DESIGN.md → Responsive layout): explicit window-width breakpoints, the pin rule, the pane's
// open state on entering a discussion, and the tab it opens on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BREAK, CHAT_MIN, PANE_DOCKED_W, PANE_DRAWER_W, PANE_PINNED_W, canPin, chatWidth, paneLayout, paneOpenOnEnter, sidebarMode } from '../web/src/layout.ts';
import { defaultPaneTab, paneTopTab } from '../web/src/routes.ts';

test('sidebar: full from the drawer breakpoint, a rail below it, an overlay below the rail breakpoint', () => {
  assert.equal(sidebarMode(1600), 'full');
  assert.equal(sidebarMode(BREAK.drawer), 'full');
  assert.equal(sidebarMode(BREAK.drawer - 1), 'rail');
  assert.equal(sidebarMode(BREAK.rail), 'rail');
  assert.equal(sidebarMode(BREAK.rail - 1), 'overlay');
});

test('pane: docked at 1500 and up, a drawer from 1180, an overlay below', () => {
  assert.deepEqual(paneLayout(1500, false), { mode: 'docked', width: PANE_DOCKED_W, pinRefused: false });
  assert.deepEqual(paneLayout(1499, false), { mode: 'drawer', width: PANE_DRAWER_W, pinRefused: false });
  assert.deepEqual(paneLayout(1340, false), { mode: 'drawer', width: PANE_DRAWER_W, pinRefused: false });
  assert.equal(paneLayout(1179, false).mode, 'overlay');
  assert.ok(paneLayout(400, false).width <= 400 - 16);
});

test('pinning docks the pane at the pinned width only while the chat keeps its minimum', () => {
  assert.deepEqual(paneLayout(1440, true), { mode: 'docked', width: PANE_PINNED_W, pinRefused: false });
  assert.ok(chatWidth(1440, PANE_PINNED_W) >= CHAT_MIN);
  // 1180 - 264 - 360 - 40 = 516 < 560: too narrow, the pin is kept but refused.
  assert.equal(canPin(1180), false);
  assert.deepEqual(paneLayout(1180, true), { mode: 'drawer', width: PANE_DRAWER_W, pinRefused: true });
  assert.equal(canPin(1100), false);
  // The pin has no effect where the pane docks anyway.
  assert.deepEqual(paneLayout(1600, true), paneLayout(1600, false));
});

test('the smallest window that can pin is exactly where the chat reaches its minimum', () => {
  const first = Array.from({ length: 400 }, (_, i) => BREAK.drawer + i).find(canPin)!;
  assert.equal(chatWidth(first, PANE_PINNED_W), CHAT_MIN);
});

test('entering a discussion: docked restores the remembered state, a drawer starts closed', () => {
  assert.equal(paneOpenOnEnter('docked', true), true);
  assert.equal(paneOpenOnEnter('docked', false), false);
  assert.equal(paneOpenOnEnter('drawer', true), false);
  assert.equal(paneOpenOnEnter('overlay', true), false);
});

test('the pane opens on Mockups in Design, on Review when items wait, else Documents', () => {
  assert.equal(defaultPaneTab('design', 0), 'mockups');
  assert.equal(defaultPaneTab('design', 3), 'mockups');
  assert.equal(defaultPaneTab('define', 2), 'review');
  assert.equal(defaultPaneTab('define', 0), 'docs');
});

test('Knowledge and Sources live under the Library tab', () => {
  assert.equal(paneTopTab('knowledge'), 'library');
  assert.equal(paneTopTab('sources'), 'library');
  assert.equal(paneTopTab('docs'), 'docs');
  assert.equal(paneTopTab('roadmap'), 'roadmap');
});

test('discussion mode labels: fixed names, the automatic mode names its turn limit', async () => {
  const { MODE_LABEL, modeLabel } = await import('../web/src/lib.ts');
  assert.deepEqual(MODE_LABEL, { manual: 'Reply only when asked', auto: 'Automatic', settle: 'Until they settle' });
  assert.equal(modeLabel('auto', 3), 'Automatic, up to 3 turns');
  assert.equal(modeLabel('auto', 1), 'Automatic, up to 1 turn');
  assert.equal(modeLabel('manual', 3), 'Reply only when asked');
  assert.equal(modeLabel('settle', 12), 'Until they settle');
});
