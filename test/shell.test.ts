// The shell (docs/DESIGN.md → Shell): the sidebar's width and collapse (pure rules in web/src/layout.ts, remembered by
// the store), the top bar's breadcrumb `▢ Project ▾ / Stage / Chapter n ▾`, toasts and the focus ring. The components
// are .tsx (not loadable by node --test), so their structure is checked in the source, as in ui-consistency.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDEBAR, clampSidebarW, parseSidebar, sidebarCollapsed } from '../web/src/layout.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');

test('sidebar width: Claude Code\'s 288 by default, clamped to 240–400 in whole px; anything not a number is the default', () => {
  assert.deepEqual(SIDEBAR, { min: 240, max: 400, initial: 288 });
  assert.equal(clampSidebarW(300), 300);
  assert.equal(clampSidebarW(300.6), 301);
  assert.equal(clampSidebarW(100), 240);
  assert.equal(clampSidebarW(239.4), 240);
  assert.equal(clampSidebarW(1200), 400);
  for (const bad of [undefined, null, '320', NaN, Infinity, -Infinity, {}]) assert.equal(clampSidebarW(bad), 288, String(bad));
});

test('sidebar preference: stored as JSON and read back defensively (missing or malformed fields take their defaults)', () => {
  // The store writes the preference with writePref (JSON in localStorage `al.sidebar`) and reads it with parseSidebar.
  const storage = new Map<string, string>();
  const save = (v: unknown) => storage.set('al.sidebar', JSON.stringify(v));
  const load = () => parseSidebar(storage.has('al.sidebar') ? JSON.parse(storage.get('al.sidebar')!) : null);
  assert.deepEqual(load(), { w: 288, collapsed: false }, 'nothing stored');
  save(parseSidebar({ w: 344, collapsed: true }));
  assert.deepEqual(load(), { w: 344, collapsed: true }, 'round trip');
  save({ w: 9999 });
  assert.deepEqual(load(), { w: 400, collapsed: false }, 'an out-of-range width is clamped; a missing flag is not collapsed');
  save({ w: 'wide', collapsed: 'yes' });
  assert.deepEqual(load(), { w: 288, collapsed: false }, 'only explicit values count');
  for (const raw of [null, 42, 'x', []]) assert.deepEqual(parseSidebar(raw), { w: 288, collapsed: false });
  // The store uses exactly these rules for its one key.
  const store = read('store.ts');
  assert.match(store, /sidebar: parseSidebar\(readPref<unknown>\('sidebar', null\)\)/);
  assert.match(store, /const next = parseSidebar\(\{ \.\.\.state\.sidebar, \.\.\.p \}\);\s*writePref\('sidebar', next\);/);
});

test('collapse applies in the full and rail modes; the overlay (narrow windows) is closed until opened, never "collapsed"', () => {
  const on = { w: 288, collapsed: true };
  assert.equal(sidebarCollapsed('full', on), true);
  assert.equal(sidebarCollapsed('rail', on), true);
  assert.equal(sidebarCollapsed('overlay', on), false);
  assert.equal(sidebarCollapsed('full', { w: 288, collapsed: false }), false);
  const css = read('styles/app.css');
  assert.match(css, /\.app\.sidebar-collapsed \{ grid-template-columns: minmax\(0, 1fr\); \}/, "no sidebar column (the page takes the grid's only column)");
  assert.match(css, /\.app:not\(\.sidebar-full\) \.sidebar-handle \{ display: none; \}/, 'the resize handle only in the full mode');
});

test('the sidebar\'s top is a quiet app row (◆ Assembly Line, ⌘K search, collapse); the project switcher left it (G12)', () => {
  const sidebar = read('components/Sidebar.tsx');
  assert.doesNotMatch(sidebar, /ProjectSwitcher/);
  assert.match(sidebar, /<div className="sidebar-head">\s*<span className="app-name">.*Assembly Line.*\n\s*<IconButton icon="search"[^\n]*app\.palette[^\n]*\n\s*<IconButton icon="sidebar"[^\n]*app\.sidebar[^\n]*onClick=\{toggleSidebar\}/);
  assert.match(sidebar, /<WidthHandle className="sidebar-handle" label="Resize the sidebar" value=\{w\} min=\{SIDEBAR\.min\} max=\{SIDEBAR\.max\} initial=\{SIDEBAR\.initial\}/);
  assert.match(read('ui/WidthHandle.tsx'), /role="separator" aria-orientation="vertical" aria-label=\{label\}/);
  // Its hairline is the top bar's: both 45px (--bar-h) with a --line-strong rule.
  const app = read('styles/app.css');
  assert.match(app, /\.sidebar-head \{[^}]*height: var\(--bar-h\);[^}]*border-bottom: 1px solid var\(--line-strong\);/);
  assert.match(read('styles/shell.css'), /\.page-head \{[^}]*height: var\(--bar-h\);[^}]*border-bottom: 1px solid var\(--line-strong\);/);
});

test('breadcrumb: `▢ Project ▾ / Page / Object` in one ordered list; the project segment is the switcher, absent outside a project', () => {
  const header = read('ui/PageHeader.tsx');
  const crumbs = /<nav className="crumbs" aria-label="Breadcrumb">\s*<ol>([\s\S]*?)<\/ol>/.exec(header)?.[1] ?? '';
  const order = [...crumbs.matchAll(/\{(project|title|object) && <li/g)].map(m => m[1]);
  assert.deepEqual(order, ['project', 'title', 'object']);
  assert.match(crumbs, /<h1 className="crumb-title"/, 'the page segment is the page\'s heading, plain');
  assert.match(header, /const project = useContext\(ProjectCrumbSlot\)/);
  // The app gives every page inside a project the switcher, and Settings and Usage none.
  const app = read('App.tsx');
  assert.match(app, /const projectCrumb = appView === 'settings' \|\| appView === 'usage' \|\| appView === 'notfound' \? null\s*: <ProjectSwitcher /);
  assert.match(app, /<ProjectCrumbSlot\.Provider value=\{projectCrumb\}>/);
  // The switcher's menu: projects, Find, New project, Project settings, Archived projects.
  const projects = read('components/Projects.tsx');
  const menu = projects.slice(projects.indexOf('export function ProjectSwitcher'), projects.indexOf('export function useProjectShortcuts'));
  assert.match(menu, /<CrumbButton className="proj-switch"/);
  assert.ok(!menu.includes('Find a project…'), 'finding a project is Search, not a switcher item');
  for (const item of ['MenuGroup label="Projects"', 'New project…', 'Project settings…', 'Archived projects']) assert.ok(menu.includes(item), item);
  // Below a 900px page width the object hides and the project shows its icon only (a container query, no measuring).
  // The project's icon (.pm) stays; the name and the chevron hide.
  assert.match(read('styles/shell.css'), /@container page \(max-width: 899px\) \{ \.crumb-object \{ display: none; \} \.proj-switch :is\(\.proj-switch-name, svg:not\(\.pm\)\) \{ display: none; \} \}/);
});

test('the breadcrumb\'s `Chapter n ▾` switches chapters (its rows from chapters.ts); the chapter actions are header icon buttons, not in it', () => {
  const room = read('components/RoomConversation.tsx');
  const crumb = room.slice(room.indexOf('export function ChapterCrumb'), room.indexOf('/** The room\'s agents in the page header'));
  assert.match(crumb, /<CrumbButton \{\.\.\.triggerProps\}[^>]*>\{label\}<\/CrumbButton>/);
  assert.match(crumb, /const label = `Chapter \$\{chapter\.n\}`/);
  assert.match(crumb, /<Menu label="Chapters"/);
  assert.match(crumb, /const rows = switcherRows\(room\.chapters, chapter\.id\)/);
  assert.match(crumb, /<MenuItemRadio key=\{r\.id\} checked=\{r\.checked\} secondary=\{r\.detail\}/);
  // Choosing a chapter opens it the way the sidebar's past-chapter list does.
  assert.match(crumb, /openChapter\(room\.group\.id, r\.id\)/);
  assert.doesNotMatch(crumb, /Wrap up|Close chapter|openWrapUp|closeChapter/, 'the switcher holds no chapter actions');
  assert.doesNotMatch(room, /chapter-menu-btn|export function ChapterMenu/);
  for (const f of ['components/Chat.tsx', 'components/design/DesignRoom.tsx']) {
    const src = read(f);
    assert.match(src, /object=\{<ChapterCrumb \/>\}/, f);
    assert.doesNotMatch(src, /ChapterMenu/, f);
  }
});

test('Settings: its sections are the bar\'s view tabs, like the Library and Build (no second row of small tabs)', () => {
  const settings = read('components/Settings.tsx');
  assert.match(settings, /<PageHeader title="Settings"[^]*?views=\{\{\s*label: 'Settings section', value: tab, onChange: selectSettingsTab/);
  assert.doesNotMatch(settings, /settings-tabs|<Tabs /);
});

test('toasts stack bottom-right, 16px from the edges, at most 360px wide; dialogs have radius 12; focus is a 2px sand ring 1px off', () => {
  const ui = read('ui/ui.css');
  assert.match(ui, /\.toasts \{ position: fixed; right: var\(--s-4\); bottom: var\(--toast-bottom, var\(--s-4\)\);[^}]*flex-direction: column;[^}]*width: min\(360px,/);
  assert.doesNotMatch(ui, /\.toast \{[^}]*left: 50%/);
  assert.match(ui, /\.dialog \{[^}]*border-radius: var\(--r-card\);/);
  const tokens = read('styles/tokens.css');
  assert.match(tokens, /--r-card: 12px;/);
  assert.match(tokens, /--r-control: 8px;/);
  assert.match(tokens, /--focus-ring: 2px solid var\(--accent\);/);
  assert.match(read('styles/base.css'), /:focus-visible \{ outline: var\(--focus-ring\); outline-offset: 1px; \}/);
  const store = read('store.ts');
  assert.match(store, /const TOASTS_MAX = 3;/);
});

test("rail (900–1179px): a waiting count is an amber dot on the icon's top-right, never a clipped number; the number is in the tooltip", () => {
  const shell = read('styles/shell.css');
  const rule = /\.app\.sidebar-rail \.sidebar:not\(:hover\):not\(:focus-within\) :is\(\.nav-row > \.nav-count, \.stage-toyou\) \{([^}]*)\}/.exec(shell)?.[1] ?? '';
  for (const decl of ['position: absolute', 'left: var(--rail-dot-x)', 'top: var(--rail-dot-y)', 'width: var(--rail-dot)', 'height: var(--rail-dot)', 'border-radius: 50%', 'background: var(--draft)', 'font-size: 0']) assert.ok(rule.includes(decl), decl);
  assert.match(shell, /sidebar-rail \.sidebar:not\(:hover\):not\(:focus-within\) \.stage-toyou-n \{ display: none; \}/);
  assert.match(read('styles/tokens.css'), /--rail-dot: 8px; --rail-dot-x: 24px; --rail-dot-y: 4px;/);
  assert.match(read('components/Sidebar.tsx'), /Everything that waits for you\$\{waiting \? ` · \$\{waiting\} to you` : ''\}/);
});
