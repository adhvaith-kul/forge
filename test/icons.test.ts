// Icons and themes (docs/DESIGN.md → Icons, Themes): the product icon tables (Lucide, Codicons with an explicit fallback),
// the generated Codicon paths, the file icon table (every kind has a glyph and a hue; every explicit field maps through a
// fixed rule) and the file icon hues generated in palettes.css; the theme lists agree between the server and the web.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODICON, CODICON_FALLBACK, ICON_ROLES, LUCIDE } from '../web/src/ui/icons.ts';
import { CODICON_PATHS } from '../web/src/ui/codiconPaths.ts';
import {
  DOC_KIND, FILE_HUES, FILE_ICONS, KB_KIND, SOURCE_MIME, TICKET_KIND, docKind, roadmapKind, sourceKind, stepKind, ticketKind,
} from '../web/src/fileIcons.ts';
import { KB_KINDS } from '../web/src/types.ts';
import { KIND_MIME } from '../server/sources/extract.ts';
import { DEFAULT_APPEARANCE as SERVER_DEFAULTS, FILE_ICON_THEMES, PRODUCT_ICON_THEMES } from '../server/core/appSettings.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('product icons: every role has a Lucide icon, and under Codicons either a Codicon or an explicit Lucide fallback', () => {
  assert.ok(ICON_ROLES.length > 50);
  for (const role of ICON_ROLES) {
    assert.ok(LUCIDE[role], `${role} has a Lucide icon`);
    const mapped = CODICON[role] !== undefined, fallback = CODICON_FALLBACK.includes(role);
    assert.ok(mapped !== fallback, `${role} is in exactly one of CODICON and CODICON_FALLBACK`);
  }
  for (const role of [...Object.keys(CODICON), ...CODICON_FALLBACK]) assert.ok((ICON_ROLES as string[]).includes(role), `${role} is a role`);
});

test('every Codicon the theme names exists in @vscode/codicons and its paths are generated', () => {
  for (const id of new Set(Object.values(CODICON))) {
    assert.ok(fs.existsSync(path.join(root, 'node_modules', '@vscode', 'codicons', 'src', 'icons', `${id}.svg`)), `${id}.svg exists`);
    assert.ok(CODICON_PATHS[id]?.paths.length, `${id} has paths`);
    assert.ok([16, 24].includes(CODICON_PATHS[id].box), `${id} has a 16 or 24 box`);
  }
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'al-codicons-')), 'codiconPaths.ts');
  execFileSync(process.execPath, [path.join(root, 'web', 'tools', 'codicons.mjs'), out], { stdio: 'ignore' });
  assert.equal(fs.readFileSync(out, 'utf8'), read('web/src/ui/codiconPaths.ts'), 'codiconPaths.ts is exactly what codicons.mjs generates');
});

test('file icons: every kind has a glyph and one of the hues; every hue is generated in both modes and styled', () => {
  const palettes = read('web/src/styles/palettes.css');
  const blocks = palettes.match(/\{[^{}]*--canvas[^{}]*\}/g) ?? [];
  assert.equal(blocks.length, 4);
  for (const b of blocks) for (const h of FILE_HUES) assert.match(b, new RegExp(`--fi-${h}: #[0-9A-F]{6};`), `--fi-${h} in every palette block`);
  const css = read('web/src/ui/ui.css');
  for (const h of FILE_HUES) assert.match(css, new RegExp(`\\.fi-${h} \\{ color: var\\(--fi-${h}\\); \\}`));
  assert.match(css, /:root\[data-file-icons="minimal"\] \.fi \{ color: var\(--ink-2\); \}/, 'Minimal draws every file icon in ink-2');
  for (const [kind, d] of Object.entries(FILE_ICONS)) {
    assert.ok(d.glyph, `${kind} has a glyph`);
    assert.ok((FILE_HUES as readonly string[]).includes(d.hue), `${kind} has a known hue`);
    assert.ok(d.label, `${kind} has a label`);
  }
  // The generator checks the hues at 3:1 against every row background; none needed shading in this version.
  assert.match(read('web/tools/palettes.mjs'), /file icon \$\{k\}`, c, \[\.\.\.bgs, v\.sel\], toward, 3\)/);
});

test('file icons: fixed rules from explicit fields, with every value of each field covered', () => {
  // Roadmap: parents are folders (open by the tree's state); steps by hasUi, then needsTechDesign, else a task.
  for (const level of ['phase', 'feature', 'subfeature'] as const) {
    assert.equal(roadmapKind({ level, hasUi: true, needsTechDesign: true }, false), 'folder');
    assert.equal(roadmapKind({ level, hasUi: false, needsTechDesign: false }, true), 'folderOpen');
  }
  assert.equal(stepKind({ hasUi: true, needsTechDesign: true }), 'stepUi', 'a UI wins over a technical design');
  assert.equal(stepKind({ hasUi: false, needsTechDesign: true }), 'stepCode');
  assert.equal(stepKind({ hasUi: false, needsTechDesign: false }), 'stepTask');
  assert.equal(roadmapKind({ level: 'step', hasUi: false, needsTechDesign: true }, true), 'stepCode', 'a step is never a folder');
  // Documents, knowledge, sources, tickets.
  assert.deepEqual(Object.keys(DOC_KIND).sort(), ['design', 'other', 'spec', 'tech']);
  assert.equal(docKind('tech'), 'docTech');
  assert.equal(docKind(undefined), 'docOther');
  assert.equal(docKind('a new kind'), 'docOther', 'an unknown kind is other, never guessed');
  assert.deepEqual(Object.keys(KB_KIND).sort(), [...KB_KINDS].sort());
  assert.deepEqual(Object.keys(SOURCE_MIME).sort(), Object.values(KIND_MIME).sort(), 'one icon per MIME type the server stores');
  assert.equal(sourceKind({ mime: 'application/pdf' }), 'srcPdf');
  assert.equal(sourceKind({ mime: 'image/png' }), 'srcImage', 'images are sources now (owner, Nov 2026)');
  assert.equal(sourceKind({ mime: 'text/csv' }), 'srcFile');
  assert.deepEqual(Object.keys(TICKET_KIND).sort(), ['docs', 'step']);
  assert.equal(ticketKind(undefined), 'ticketStep');
  for (const k of [...Object.values(DOC_KIND), ...Object.values(KB_KIND), ...Object.values(SOURCE_MIME), ...Object.values(TICKET_KIND)]) {
    assert.ok(k in FILE_ICONS, `${k} is a file icon`);
  }
});

test('the theme lists agree between the server and the web; defaults are Assembly Line and Lucide', async () => {
  const web = read('web/src/theme.ts');
  for (const id of FILE_ICON_THEMES) assert.match(web, new RegExp(`id: '${id}'`), `web lists the file icon theme ${id}`);
  for (const id of PRODUCT_ICON_THEMES) assert.match(web, new RegExp(`id: '${id}'`), `web lists the product icon theme ${id}`);
  assert.equal(SERVER_DEFAULTS.fileIcons, 'assembly-line');
  assert.equal(SERVER_DEFAULTS.productIcons, 'lucide');
  assert.match(web, /fileIcons: 'assembly-line', productIcons: 'lucide'/);
  // Switching is instant: the themes are attributes on <html>, and Icon reads the theme from the appearance store.
  assert.match(web, /root\.dataset\.fileIcons = current\.fileIcons;/);
  assert.match(web, /root\.dataset\.productIcons = current\.productIcons;/);
  assert.match(read('web/src/ui/Icon.tsx'), /useAppearance\(\)\.productIcons/);
});

test('Settings has a Themes tab with the colour, file icon and product icon themes; the mode left Appearance', () => {
  const s = read('web/src/components/Settings.tsx');
  assert.match(s, /\{ id: 'themes', label: 'Themes' \}/);
  for (const label of ['Colour theme', 'File icon theme', 'Product icon theme']) assert.match(s, new RegExp(`<SettingRow label="${label}"`));
  const appearance = s.slice(s.indexOf('function AppearanceTab'), s.indexOf('function ThemesTab'));
  assert.doesNotMatch(appearance, /MODES/, 'the colour theme is only in Themes');
});
