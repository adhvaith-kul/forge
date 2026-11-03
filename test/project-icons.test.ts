// Project icons (docs/DESIGN.md → Project icons): an explicit, fixed list of icons and colours; existing projects become
// a folder in neutral; the API validates both fields; the colours are generated at 3:1 on every row background.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../server/db/migrations.ts';
import { PROJECT_COLORS, PROJECT_ICONS } from '../server/core/project-icons.ts';
import { PROJECT_COLORS as WEB_COLORS, PROJECT_COLOR_LABEL, PROJECT_GLYPHS, PROJECT_ICONS as WEB_ICONS, PICKER_COLUMNS } from '../web/src/projectIcons.ts';
import { setup } from './helpers.ts';
import { buildApi } from '../server/http/api.ts';
import { startServer } from '../server/http/server.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('the server and web lists are the same lists; every icon has a glyph and a name, every colour a name', () => {
  assert.deepEqual([...WEB_ICONS], [...PROJECT_ICONS]);
  assert.deepEqual([...WEB_COLORS], [...PROJECT_COLORS]);
  assert.equal(new Set(PROJECT_ICONS).size, PROJECT_ICONS.length);
  assert.equal(new Set(PROJECT_COLORS).size, PROJECT_COLORS.length);
  assert.equal(PROJECT_ICONS[0], 'folder', 'the default comes first');
  assert.equal(PROJECT_COLORS[0], 'neutral', 'the default comes first');
  for (const i of PROJECT_ICONS) assert.ok(typeof PROJECT_GLYPHS[i]?.glyph === 'object' && PROJECT_GLYPHS[i].label, i);
  assert.deepEqual(Object.keys(PROJECT_GLYPHS), [...PROJECT_ICONS]);
  for (const c of PROJECT_COLORS) assert.ok(PROJECT_COLOR_LABEL[c], c);
  // The grid's columns in CSS are PICKER_COLUMNS, and the colours fill exactly one row of it.
  assert.equal(PROJECT_COLORS.length, PICKER_COLUMNS);
  assert.match(read('web/src/ui/ui.css'), new RegExp(`\\.pip-grid \\{[^}]*grid-template-columns: repeat\\(${PICKER_COLUMNS}, var\\(--row-lg\\)\\)`));
});

test('migration 30: every existing project becomes a folder in neutral', () => {
  const db = new DatabaseSync(':memory:');
  const at = MIGRATIONS.findIndex(m => m.includes('ALTER TABLE projects ADD COLUMN icon'));
  assert.equal(at, 29, 'migration 30 (index 29)');
  for (let v = 0; v < at; v++) db.exec(MIGRATIONS[v]);
  db.exec(`INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Recipe Planner', 'now'), ('p2', 'Music app', 'now')`);
  db.exec(`UPDATE projects SET archived_at = 'now' WHERE id = 'p2'`);
  for (let v = at; v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]);
  const rows = db.prepare('SELECT id, name, icon, color, archived_at FROM projects ORDER BY id').all();
  assert.deepEqual(rows.map(r => ({ ...r })), [
    { id: 'p1', name: 'Recipe Planner', icon: 'folder', color: 'neutral', archived_at: null },
    // Never derived from the name ("Music app" stays a folder).
    { id: 'p2', name: 'Music app', icon: 'folder', color: 'neutral', archived_at: 'now' },
  ]);
});

test('API: projects are created and updated with an icon and colour from the lists; anything else is 400', async () => {
  const t = setup({ mode: 'manual' });
  const router = buildApi({ store: t.store, engine: t.engine, providers: [t.gptP, t.claudeP] });
  const srv = await startServer({ port: 0, bus: t.bus, router, token: 'tok' });
  const api = async (p: string, method: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api${p}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-al-token': 'tok' } });
    return { status: res.status, body: await res.json() as any };
  };
  try {
    // Defaults: a folder in neutral, whatever the name says.
    const plain = await api('/projects', 'POST', { name: 'Coffee roaster' });
    assert.equal(plain.status, 200);
    assert.deepEqual([plain.body.icon, plain.body.color], ['folder', 'neutral']);
    const made = await api('/projects', 'POST', { name: 'Launch', icon: 'rocket', color: 'teal' });
    assert.deepEqual([made.body.icon, made.body.color], ['rocket', 'teal']);
    assert.deepEqual([t.store.project(made.body.id)!.icon, t.store.project(made.body.id)!.color], ['rocket', 'teal']);
    // The list carries them.
    const list = (await api('/projects', 'GET')).body.projects as any[];
    assert.deepEqual(list.filter(p => p.id === made.body.id).map(p => [p.icon, p.color]), [['rocket', 'teal']]);
    // Refused on create: nothing is made.
    const before = t.store.projects().length;
    for (const body of [{ icon: 'Rocket' }, { icon: 'unicorn' }, { icon: '' }, { icon: null }, { icon: 3 }, { color: 'red' }, { color: 'Blue' },
      { color: '#FF0000' }, { color: null }, { color: ['blue'] }]) {
      const r = await api('/projects', 'POST', { name: 'Bad', ...body });
      assert.equal(r.status, 400, `${JSON.stringify(body)} is refused`);
      assert.match(r.body.error ?? r.body.message ?? JSON.stringify(r.body), /must be one of/);
    }
    assert.equal(t.store.projects().length, before);
    // PATCH: set, keep when absent, refuse (and change nothing, the name included).
    const id = plain.body.id;
    const set = await api(`/projects/${id}`, 'PATCH', { icon: 'utensils', color: 'orange' });
    assert.deepEqual([set.body.icon, set.body.color], ['utensils', 'orange']);
    const kept = await api(`/projects/${id}`, 'PATCH', { name: 'Coffee' });
    assert.deepEqual([kept.body.name, kept.body.icon, kept.body.color], ['Coffee', 'utensils', 'orange'], 'absent: unchanged');
    assert.equal((await api(`/projects/${id}`, 'PATCH', { color: 'blue' })).body.icon, 'utensils', 'colour alone keeps the icon');
    assert.equal((await api(`/projects/${id}`, 'PATCH', { name: 'Renamed', icon: 'spoon' })).status, 400);
    assert.equal((await api(`/projects/${id}`, 'PATCH', { color: 'green' })).status, 400);
    assert.equal((await api(`/projects/${id}`, 'PATCH', { icon: null })).status, 400);
    const p = t.store.project(id)!;
    assert.deepEqual([p.name, p.icon, p.color], ['Coffee', 'utensils', 'blue']);
  } finally { await srv.close(); }
});

// WCAG relative luminance and contrast, as palettes.mjs computes them.
const lum = (h: string) => {
  const [r, g, b] = h.replace('#', '').match(/../g)!.map(x => parseInt(x, 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('palette: every project colour is generated in every block and is ≥ 3:1 on the canvas, sidebar, surface, hover and selection', () => {
  const css = read('web/src/styles/palettes.css');
  const blocks = css.match(/\{[^{}]*--canvas[^{}]*\}/g) ?? [];
  assert.equal(blocks.length, 4);
  const token = (b: string, name: string) => b.match(new RegExp(`${name}: (#[0-9A-F]{6});`))?.[1];
  for (const b of blocks) {
    const bgs = ['--canvas', '--sidebar', '--surface', '--surface-hover', '--sel-bg'].map(n => token(b, n)!);
    assert.ok(bgs.every(Boolean));
    for (const c of PROJECT_COLORS.filter(c => c !== 'neutral')) {
      const hex = token(b, `--proj-${c}`);
      assert.ok(hex, `--proj-${c} in every block`);
      for (const bg of bgs) assert.ok(contrast(hex!, bg) >= 3, `--proj-${c} ${hex} on ${bg}: ${contrast(hex!, bg).toFixed(2)}`);
    }
    // Neutral is ink-2, a text colour (≥ 4.5:1).
    for (const bg of bgs) assert.ok(contrast(token(b, '--ink-2')!, bg) >= 4.5);
  }
  // Each colour is styled on the icon (.pm-<colour>), neutral as ink-2.
  const ui = read('web/src/ui/ui.css');
  assert.match(ui, /\.pm-neutral \{ color: var\(--ink-2\); \}/);
  for (const c of PROJECT_COLORS.filter(c => c !== 'neutral')) assert.match(ui, new RegExp(`\\.pm-${c} \\{ color: var\\(--proj-${c}\\); \\}`));
  assert.match(read('web/tools/palettes.mjs'), /project icon \$\{k\}`, c, \[\.\.\.bgs, v\.sel\], toward, 3\)/);
});

test('the project icon replaces the ◆ mark wherever a project is listed', () => {
  const projects = read('web/src/components/Projects.tsx');
  const switcher = projects.slice(projects.indexOf('export function ProjectSwitcher'), projects.indexOf('export function useProjectShortcuts'));
  assert.ok(!switcher.includes('brand-mark'), 'the breadcrumb no longer draws ◆');
  assert.equal((switcher.match(/<ProjectMark /g) ?? []).length, 3, 'breadcrumb, project rows, archived rows');
  assert.match(read('web/src/components/Palette.tsx'), /leading: project \? <ProjectMark p=\{project\} \/>/);
  assert.equal((read('web/src/components/Budgets.tsx').match(/<ProjectMark /g) ?? []).length, 2);
  assert.match(read('web/src/components/Usage.tsx'), /<ProjectMark p=\{p\} \/><strong>\{p\.project\}<\/strong>/);
  // The picker is in the New project dialog and in Project settings, at the Name field's left edge.
  assert.match(read('web/src/components/Dialogs.tsx'), /<Field label="Name"[^>]*leading=\{<ProjectIconPicker /);
  assert.match(projects, /<Field label="Name" leading=\{<ProjectIconPicker /);
  // It stays Lucide under the Codicons product icon theme: ProjectMark draws its glyph directly, never through Icon.
  const mark = read('web/src/ui/ProjectMark.tsx');
  assert.ok(!/useAppearance|<Icon /.test(mark));
});
