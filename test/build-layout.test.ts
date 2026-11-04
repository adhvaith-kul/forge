// Build's layout decisions (docs/DESIGN.md → Build), pinned in the source. The rendered geometry is measured by
// `npm run check:layout` (scripts/check-layout.mjs, the Build cases); these tests keep the rules from drifting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');
const rule = (css: string, sel: string) => {
  const i = css.indexOf(`${sel} {`);
  assert.ok(i >= 0, `rule ${sel}`);
  return css.slice(i, css.indexOf('}', i));
};

test('tokens: list panels 320 (Claude), tables capped at 1280 (GitHub), diff rows 24 and file headers 44 (GitHub), object titles 20/28', () => {
  const t = read('styles/tokens.css');
  assert.match(t, /--panel-w: 320px;/);
  assert.match(t, /--page-w: 1280px;/);
  assert.match(t, /--diff-row: 24px; --diff-head: 44px;/);
  assert.match(t, /--text-object: calc\(20px \* var\(--fs\)\); --lh-object: calc\(28px \* var\(--fs\) \* var\(--ls\)\);/);
});

test('Tickets: a 320px list with no "Needs you in Build" row (G15: the list\'s group is the one ticket count); the overview counts Inbox items under its own name; Esc closes the ticket', () => {
  const css = read('styles/build.css');
  assert.match(rule(css, '.bt'), /grid-template-columns: var\(--panel-w\) minmax\(0, 1fr\)/);
  const src = read('components/build/Tickets.tsx');
  assert.doesNotMatch(src, /bt-needs-row/);
  // Two different counts, two different names: the overview's Inbox items vs the list's tickets (they never read as one).
  assert.doesNotMatch(src, /Needs you in Build/);
  assert.match(src, /<SectionHeader as="h2" title="Waiting for you" count=\{buildItems\.length \|\| null\}/);
  assert.match(read('buildModel.ts'), /needs: 'Tickets that need you'/);
  assert.match(src, /is\('view\.close', e\) && open/);
});

test('a ticket: Linear\'s header stepper, GitHub\'s merge box in a one-line bar (each check on its own line, the green button only when ready, the note only after Send back), GitHub\'s 40px tabs with counts', () => {
  const src = read('components/build/TicketView.tsx');
  assert.match(src, /\{nav\.index \+ 1\} \/ \{nav\.total\}/);
  assert.match(src, /<strong className="tv-need-kind">\{mergeBoxTitle\(box\)\}<\/strong>/);
  assert.match(src, /<ul className="tv-checks" aria-label="Checks, reviews and reasons">/);
  assert.match(src, /\{sending && \(\s*<form className="tv-need-more tv-sendback"/);
  assert.match(src, /\{ready\s*\? <Button size="sm" variant="positive" loading=\{busy && !sending\} disabled=\{busy\} onClick=\{\(\) => void approve\(\)\}>Approve and merge<\/Button>/);
  assert.match(src, /'Merge without waiting…' : 'Merge anyway…'/);
  assert.match(src, /label: <>Changes\{count\(files\)\}<\/>/);
  const css = read('styles/build.css');
  assert.match(rule(css, '.tv-need-line'), /min-height: 44px/);
  assert.match(rule(css, '.tv-tabs'), /height: 40px;[^}]*overflow-x: auto/);
  assert.match(rule(css, '.tv-title'), /font-size: var\(--text-object\); line-height: var\(--lh-object\)/);
  assert.doesNotMatch(css, /\.tv-card\b/, 'the tall decision box is gone');
});

test('Changes: 24px rows of 12px mono, a sticky 44px file header (overflow: clip keeps it sticky), a 320px file tree from a 960px ticket', () => {
  const css = read('styles/build.css');
  assert.match(rule(css, '.cd-line > td, .cd-hunk > td'), /height: var\(--diff-row\)/);
  assert.match(rule(css, '.cd-table'), /font-size: var\(--text-code-sm\); line-height: calc\(var\(--diff-row\) - 4px\)/);
  assert.match(rule(css, '.cd-file-head'), /position: sticky; top: 0;[^}]*min-height: var\(--diff-head\)/);
  assert.match(rule(css, '.cd-file'), /overflow: clip/);
  assert.match(css, /@container tv \(min-width: 960px\) \{\s*\.cd-main \{ grid-template-columns: var\(--panel-w\) minmax\(0, 1fr\); \}/);
  assert.match(rule(css, '.cd-tree-file'), /min-height: var\(--row-nav\)/);
});

test('Agents: 32px rows and a sticky header, capped at 1280; row actions are the Inbox\'s buttons and verbs (G17); transcripts in a 50% reading panel', () => {
  const css = read('styles/build.css');
  assert.match(rule(css, '.ba-main .tt-row'), /min-height: var\(--row-nav\)/);
  assert.match(rule(css, '.ba-main .tt-head'), /position: sticky; top: 0;/);
  assert.match(rule(css, '.ba-main > *'), /max-width: var\(--page-w\)/);
  const team = read('components/build/Team.tsx');
  const action = team.slice(team.indexOf('function ticketAction'), team.indexOf('function TeamTable'));
  assert.doesNotMatch(action, /LinkButton/);
  for (const verb of ['Review merge', 'Reply…', 'Show ticket', 'Open']) assert.match(action, new RegExp(`<Button size="sm" onClick=.*>${verb}</Button>`));
  assert.match(team, /<SplitView id=\{AGENTS_WS\} kind="reading" defaultShare=\{0\.5\}/);
});

test('SplitView: a reading panel is a share within 360–760; a list panel is 320 with no handle; the panel bar is 45 with 8px insets; the CTO uses a list panel', () => {
  const sv = read('ui/SplitView.tsx');
  assert.match(sv, /defaultShare: 0\.5/);
  assert.match(sv, /p\.docked && kind === 'reading' && \(\s*<div className="sv-handle"/);
  const shell = read('styles/shell.css');
  assert.match(shell, /\.sv-docked\.sv-list\.is-open \{ grid-template-columns: minmax\(0, 1fr\) var\(--panel-w\); \}/);
  assert.match(rule(shell, '.sv-panel-head'), /height: var\(--bar-h\);[^}]*padding: 0 8px;/);
  assert.match(read('components/build/Cto.tsx'), /<SplitView id=\{CTO_WS\} kind="list"/);
  assert.match(rule(read('styles/build.css'), '.bc-row'), /min-height: var\(--row-nav\)/);
});
