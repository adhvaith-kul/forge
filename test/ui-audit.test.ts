// The UI/UX audit of Nov 2026 (layout, CSS, the ticket view, the palette, tooltips, copy), pinned in the source. The
// rendered geometry (E1's 480px text, A1's one-line controls row, A2's 20ch document name) is measured by
// `npm run check:layout`; these tests keep the rules from drifting. Contrast is computed from the generated palette.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');
/** The declarations of the first rule with exactly this selector. */
const rule = (css: string, sel: string) => {
  const i = css.indexOf(`${sel} {`);
  assert.ok(i >= 0, `rule ${sel}`);
  return css.slice(i, css.indexOf('}', i));
};
/** The body of the first `@media` / `@container` block with this prelude. */
const block = (css: string, prelude: string) => {
  const i = css.indexOf(`${prelude} {`);
  assert.ok(i >= 0, `block ${prelude}`);
  let depth = 0;
  for (let j = css.indexOf('{', i); j < css.length; j++) {
    if (css[j] === '{') depth++;
    else if (css[j] === '}' && --depth === 0) return css.slice(i, j + 1);
  }
  throw new Error(`unclosed ${prelude}`);
};

test('E1 and its follow-up: the spec\'s outline shows only where the text keeps 480px (a 1000px spec area, notes or not); the Notes panel goes under the document below 848px', () => {
  const css = read('styles/define.css');
  // 1000 = 480 (text) + 2 × 16 (gutters) + 2 × (220 + 24) (--outline-w + --outline-gap: the outline's track and its mirror).
  const tokens = read('styles/tokens.css');
  assert.match(tokens, /--outline-w: 220px; --outline-gap: var\(--s-6\);/);
  assert.match(tokens, /--s-6: calc\(24px \* var\(--dn\)\)/);
  assert.match(tokens, /body \{ --gutter: 16px;/);
  assert.equal(480 + 2 * 16 + 2 * (220 + 24), 1000);
  assert.match(block(css, '@container spec (min-width: 1000px)'), /\.spec-body \{ grid-template-columns: var\(--outline-w\) minmax\(0, 1fr\) var\(--outline-w\); \}/);
  assert.doesNotMatch(css, /@container spec \(min-width: 720px\)|@container output \(max-width: 1335px\)/, 'one outline rule, for every case');
  const stacked = block(css, '@container output (max-width: 847px)');
  assert.match(stacked, /\.doc-notes-layout\.has-notes \{ grid-template-columns: minmax\(0, 1fr\); grid-template-rows: minmax\(0, 1fr\) minmax\(0, 1fr\); \}/);
  assert.doesNotMatch(css, /@container output \(max-width: 719px\)/, 'the old 720px stacking point (text under 480 beside the panel) is gone');
  // The floating box follows the same rule on the chat's scroll area (the same content box as the spec's).
  const shell = read('styles/shell.css');
  assert.match(shell, /\.cl\.is-output \.cl-chat \.chat-scroll \{ container: doc-col \/ inline-size; \}/);
  assert.match(block(shell, '@container doc-col (min-width: 1000px)'), /:has\(\.spec-outline:not\(\.is-empty\)\):not\(:has\(\.doc-notes-layout\.has-notes\)\)/);
  const beside = block(shell, '@container cl-root (min-width: 848px)');
  assert.match(beside, /\.cl\.is-output:has\(\.doc-notes-layout\.has-notes\) \.cl-chat \.conv-col \{[^}]*width: var\(--doc-col\); margin-left: calc\(\(100% - var\(--panel-w\) - var\(--doc-col\)\) \/ 2\);/);
  assert.match(block(shell, '@container doc-col (min-width: 1320px)'), /--doc-col: min\(var\(--doc-w\), calc\(100% - var\(--panel-w\) - 2 \* var\(--gutter\) - 2 \* \(var\(--outline-w\) \+ var\(--outline-gap\)\)\)\);/);
});

test('A2 follow-up: under a 680px output "Approve design…" reads "Approve…", its full label in the tooltip and accessible name', () => {
  const src = read('components/design/DesignRoom.tsx');
  assert.match(src, /aria-label="Approve design…"\n\s*data-tip=\{`Approve design… · \$\{pending/);
  assert.match(src, /<span className="design-approve-full">Approve design…<\/span><span className="design-approve-short" aria-hidden="true">Approve…<\/span>/);
  const css = read('styles/design.css');
  assert.match(css, /\.design-approve-short \{ display: none; \}/);
  assert.match(css, /@container cl-out \(max-width: 679px\) \{ \.design-approve-full \{ display: none; \} \.design-approve-short \{ display: inline; \} \}/);
});

test('A1: the message box\'s controls row stays one line — names at most 12ch with …, the mode folds to its icon under 460px, help under 420px', () => {
  const css = read('styles/app.css');
  assert.match(rule(css, '.to-names'), /max-width: 12ch;[^}]*overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/);
  assert.match(css, /@container composer \(max-width: 459px\) \{ \.mode-label \{ display: none; \} \.mode-icon \{ display: inline-grid; \} \}/);
  assert.match(css, /@container composer \(max-width: 419px\) \{ \.composer-help \{ display: none; \} \}/);
  assert.doesNotMatch(css, /@container composer \(max-width: 359px\)/);
});

test('A2: a document\'s bar folds under 760px — Edit moves into ⋯ (first), "n changed" becomes Review\'s count; tabbed documents drop their state chip', () => {
  for (const f of ['components/Spec.tsx', 'components/Documents.tsx']) {
    const src = read(f);
    assert.match(src, /const folded = docBarFolded\(useOutputBarWidth\(\)\);/, f);
    assert.match(src, /\{folded \? reviewLabel\(changes\?\.sections\.length \?\? 0\) : 'Review changes'\}/, f);
    assert.match(src, /\{\(\) => <>\n\s*\{folded && mode !== 'history' && <><MenuItem onSelect=\{toggleEdit\}>\{mode === 'edit' \? 'Done editing' : 'Edit'\}<\/MenuItem><MenuSeparator \/><\/>\}/, `${f}: Edit is ⋯'s first item when folded`);
  }
  assert.match(read('components/Spec.tsx'), /\{deciding && approved && !\(folded && canReview\) && <ChangedSections/);
  assert.match(read('components/Documents.tsx'), /approved && !headApproved && !\(folded && reviewShown\) && <ChangedSections/);
  assert.match(read('ui/ChatLayout.tsx'), /export function useOutputBarWidth\(\): number \{\n\s*const bar = useContext\(BarSlot\)\?\.slot\?\.closest<HTMLElement>\('\.cl-bar'\)/);
  assert.match(read('styles/shell.css'), /@container cl-out \(max-width: 759px\) \{ \.cl-bar \.doc-line-sep ~ \.status \{ display: none; \} \}/);
  assert.match(read('styles/shell.css'), /@container cl-out \(max-width: 679px\) \{ \.cl-tabs \.segmented \{ gap: var\(--s-2\); \} \.cl-tabs \.segmented button \{ padding: 0; \} \.cl-bar \.doc-line-sep \{ display: none; \} \}/);
});

test('A3: checkboxes are squares with 4px corners (square in Compact), never round like a radio', () => {
  const tokens = read('styles/tokens.css');
  assert.match(tokens, /--r-check: 4px;/);
  assert.match(tokens, /:root\[data-density="compact"\] \{[^}]*--r-check: 0px;/);
  assert.match(rule(read('ui/ui.css'), '.checkbox input'), /border-radius: var\(--r-check\);/);
});

test('A4: a ticket row shows one time (the last event, amber when stale) with the running time in its tooltip; the time never shrinks', () => {
  const src = read('components/build/Tickets.tsx');
  assert.doesNotMatch(src, /age !== null \? span\(age\) : null\]/, 'no second time on the row');
  assert.match(src, /\+ \(r\.agent && age !== null \? ` · \$\{agentName\(r\.agent\)\} has run for \$\{span\(age\)\}` : ''\);/);
  assert.match(src, /<span className=\{cx\(stale && 'is-stale'\)\} data-tip=\{eventTip\}>/);
  const css = read('styles/build.css');
  assert.match(rule(css, '.bt-row-meta'), /display: flex; overflow: hidden; white-space: nowrap;/);
  assert.match(rule(css, '.bt-row-meta > span'), /flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis;/);
  assert.match(rule(css, '.bt-row-meta > span:is(:first-child, :last-child)'), /flex: none;/);
});

test('E2: the Log tab heads an attempt "Attempt 1 · 12:13 AM"; the branch is only in Summary › Details', () => {
  const src = read('components/build/TicketView.tsx');
  assert.match(src, /\/> Attempt \{n\}\{a\?\.createdAt \? ` · \$\{timeLabel\(a\.createdAt\)\}` : ''\}<\/p>/);
  assert.doesNotMatch(src, /<code className="hint">\{a\.branch\}<\/code>/);
  assert.match(src, /<dt>Branch<\/dt><dd><CopyText value=\{branch\} what="Branch name" \/><\/dd>/);
});

test('B4: the overlay sidebar takes focus, keeps Tab inside, and Esc closes it back to the Show sidebar button', () => {
  const src = read('components/Sidebar.tsx');
  assert.match(src, /useOverlayFocus\(open, nav\);/);
  const hook = src.slice(src.indexOf('function useOverlayFocus'), src.indexOf('\n}\n', src.indexOf('function useOverlayFocus')));
  assert.match(hook, /const leave = pushLayer\(layer\);/);
  assert.match(hook, /box\.querySelector<HTMLElement>\('\.nav-row'\)\?\.focus\(\{ preventScroll: true \}\);/);
  assert.match(hook, /if \(!isTopLayer\(layer\)\) return;/, 'a menu inside the sidebar takes Escape first');
  assert.match(hook, /setState\(\{ sidebarOpen: false \}\);\n\s*document\.querySelector<HTMLElement>\('\.page-head-sidebar'\)\?\.focus/);
  assert.match(hook, /if \(e\.key !== 'Tab'\) return;/);
  assert.match(read('ui/PageHeader.tsx'), /className="page-head-sidebar"/);
});

// WCAG relative luminance and contrast, as palettes.mjs computes them.
const lum = (h: string) => {
  const [r, g, b] = h.replace('#', '').match(/../g)!.map(x => parseInt(x, 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('C1: secondary text on the selected stage row is ink-2, AA (≥ 4.5:1) on the selection in every palette; ink-3 there is not', () => {
  const blocks = read('styles/palettes.css').match(/\{[^{}]*--canvas[^{}]*\}/g) ?? [];
  assert.equal(blocks.length, 4);
  const token = (b: string, name: string) => b.match(new RegExp(`${name}: (#[0-9A-F]{6});`))?.[1];
  for (const b of blocks) {
    const sel = token(b, '--sel-bg')!;
    assert.ok(contrast(token(b, '--ink-2')!, sel) >= 4.5, `ink-2 on ${sel}`);
    assert.ok(contrast(token(b, '--ink-3')!, sel) < 4.5, 'ink-3 on the selection is under AA (why the rule exists)');
    assert.ok(contrast(token(b, '--ink')!, sel) >= 4.5);
  }
  const css = read('styles/app.css');
  assert.match(css, /\.stage-row\.is-selected \.stage-status \{ color: var\(--ink-2\); \}/);
  assert.match(css, /\.stage-row\.is-selected \.stage-num \{ color: var\(--ink\);/, 'the number is ink on the selection');
});

test('C2: in a short window (≤ 520px tall) the idle floating box folds to one line until focused', () => {
  assert.match(read('components/Composer.tsx'), /cx\('composer-box', dragging && 'is-dragging', !text && !files\.length && !editing && 'is-idle'\)/);
  const short = block(read('styles/shell.css'), '@media (max-height: 520px)');
  assert.match(short, /\.cl\.is-output \.cl-chat \.composer-box\.is-idle:not\(:focus-within\) \.composer-tools \{ display: none; \}/);
  assert.match(short, /\.cl\.is-output \.cl-chat \.composer-box\.is-idle:not\(:focus-within\) \.input-wrap textarea \{\s*min-height: calc\(var\(--lh-chat\) \+ 2 \* var\(--box-text-y\)\); max-height: calc\(var\(--lh-chat\) \+ 2 \* var\(--box-text-y\)\); \}/);
});

test('D2: the wrap-up names where unticked knowledge goes (the Inbox), not a tab that does not exist', () => {
  const src = read('components/Finish.tsx');
  assert.match(src, /Unticked items stay proposed in your Inbox\./);
  assert.doesNotMatch(src, /Review tab/);
});

test('D4: tooltips wrap up to three lines within 320px instead of cutting with …', () => {
  const tip = rule(read('ui/ui.css'), '.tooltip');
  assert.match(tip, /max-width: 320px;/);
  assert.match(tip, /white-space: normal;/);
  assert.match(tip, /-webkit-line-clamp: 3; line-clamp: 3;/);
  assert.doesNotMatch(tip, /white-space: nowrap|text-overflow: ellipsis/);
  assert.doesNotMatch(rule(read('ui/ui.css'), '.tooltip-line'), /text-overflow/);
});
