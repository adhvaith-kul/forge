// Settings page: validated, audited app settings; defaults copied into new groups and projects (never retroactively);
// backups; the data folder; the installed-font check; the shortcut registry the Shortcuts list is generated from.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { AppSettings, UI_FONTS as SERVER_UI_FONTS, INSTALLED_FONT_NAME as SERVER_FONT_NAME } from '../server/core/appSettings.ts';
import { UI_FONTS, INSTALLED_FONT_NAME, fontStack, isFontInstalled, type Measure } from '../web/src/fonts.ts';
import { SHORTCUTS, digitOf, is, type Keys } from '../web/src/shortcuts.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-settings-'));
const revealed: string[] = [];
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'ok' }), 'chatgpt'), new FakeProvider(() => ({ text: 'ok' }), 'claude-cli')],
  revealPath: async dir => { revealed.push(dir); },
});
after(() => app.close());
const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: await res.json() as any };
};

test('appearance: defaults, validation of every field, and an audit entry per change', async () => {
  const s = (await api('/settings')).body;
  assert.deepEqual(s.appearance, {
    mode: 'system', fileIcons: 'assembly-line', productIcons: 'lucide', uiFont: { kind: 'bundled', id: 'geist' },
    textSize: 100, lineSpacing: 'normal', density: 'comfortable', motion: 'system',
  });
  const ok = await api('/settings/appearance', { method: 'PATCH', body: { mode: 'light', fileIcons: 'minimal', productIcons: 'codicons', uiFont: { kind: 'installed', name: 'Berkeley Mono' }, textSize: 110 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.mode, 'light');
  assert.equal(ok.body.fileIcons, 'minimal');
  assert.equal(ok.body.productIcons, 'codicons');
  assert.deepEqual(ok.body.uiFont, { kind: 'installed', name: 'Berkeley Mono' });
  for (const bad of [
    { mode: 'dim' }, { fileIcons: 'seti' }, { fileIcons: null }, { productIcons: 'fluent' }, { productIcons: 'Codicons' }, { textSize: 105 }, { density: 'cosy' }, { motion: 'off' }, { surprise: 1 },
    { uiFont: { kind: 'bundled', id: 'comic-mono' } }, { uiFont: { kind: 'bundled', id: 'literata' } }, // a serif is not an interface font
    { uiFont: { kind: 'installed', name: 'Evil"; } body { x' } }, { uiFont: { kind: 'installed', name: '' } }, { uiFont: 'JetBrains Mono' },
    // retired settings: the colour scheme and the document font are no longer choices
    { palette: 'kanagawa' }, { docFont: { kind: 'bundled', id: 'ibm-plex-serif' } },
  ]) {
    const r = await api('/settings/appearance', { method: 'PATCH', body: bad });
    assert.equal(r.status, 400, `${JSON.stringify(bad)} → ${JSON.stringify(r.body)}`);
  }
  assert.equal((await api('/settings')).body.appearance.mode, 'light', 'a refused change leaves the settings as they were');
  const log = (await api('/settings/log')).body.log;
  assert.equal(log.length, 1, 'only the accepted change is logged');
  assert.equal(log[0].key, 'appearance');
  assert.equal(log[0].before.mode, 'system');
  assert.equal(log[0].after.mode, 'light');
  assert.equal(log[0].before.productIcons, 'lucide');
  assert.equal(log[0].after.productIcons, 'codicons');
});

test('appearance saved by an earlier version still loads: the retired palette and docFont are dropped; the themes take their defaults', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE app_settings_log (seq INTEGER PRIMARY KEY, key TEXT, before TEXT, after TEXT, at TEXT)');
  db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?)').run('appearance', JSON.stringify({
    palette: 'kanagawa', mode: 'dark', uiFont: { kind: 'bundled', id: 'inter' }, docFont: { kind: 'bundled', id: 'literata' },
    textSize: 110, lineSpacing: 'relaxed', density: 'grid', motion: 'reduce',
  }), 'x');
  const settings = new AppSettings(db as never);
  assert.deepEqual(settings.appearance(), {
    mode: 'dark', fileIcons: 'assembly-line', productIcons: 'lucide', uiFont: { kind: 'bundled', id: 'inter' }, textSize: 110, lineSpacing: 'relaxed', density: 'compact', motion: 'reduce',
  });
  // A change rewrites the stored value without the retired keys.
  settings.updateAppearance({ textSize: 100 });
  assert.deepEqual(Object.keys(JSON.parse((db.prepare('SELECT value FROM app_settings WHERE key=?').get('appearance') as { value: string }).value)).sort(),
    ['density', 'fileIcons', 'lineSpacing', 'mode', 'motion', 'productIcons', 'textSize', 'uiFont']);
});

test('discussion defaults fill new groups only; explicit values win; existing groups keep theirs', async () => {
  const p = (await api('/projects', { method: 'POST', body: { name: 'Defaults A' } })).body;
  const participants = [{ name: 'GPT', provider: 'chatgpt', model: 'fake-large' }];
  const before = (await api(`/projects/${p.id}/groups`, { method: 'POST', body: { name: 'Before', participants } })).body.group;
  assert.deepEqual([before.defaultMode, before.autoLimit, before.settleCeiling], ['manual', 4, 12]);

  for (const bad of [{ autoLimit: 51 }, { settleCeiling: 0 }, { mode: 'debate' }, { template: 'team' }, { models: { gemini: { model: 'x' } } },
    { models: { chatgpt: { model: 'gpt x' } } }, { models: { chatgpt: { model: 'gpt-6', effort: 'huge' } } }]) {
    assert.equal((await api('/settings/defaults/discussions', { method: 'PATCH', body: bad })).status, 400, JSON.stringify(bad));
  }
  const d = await api('/settings/defaults/discussions', { method: 'PATCH', body: {
    mode: 'auto', autoLimit: 7, settleCeiling: 20, template: 'critical', models: { 'claude-cli': { model: 'claude-opus-5-5', effort: 'high' } },
  } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.deepEqual(d.body.models, { 'claude-cli': { model: 'claude-opus-5-5', effort: 'high' } });

  const g = (await api(`/projects/${p.id}/groups`, { method: 'POST', body: { name: 'After', participants } })).body.group;
  assert.deepEqual([g.defaultMode, g.autoLimit, g.settleCeiling], ['auto', 7, 20]);
  const explicit = (await api(`/projects/${p.id}/groups`, { method: 'POST', body: { name: 'Explicit', participants, defaultMode: 'manual', autoLimit: 2 } })).body.group;
  assert.deepEqual([explicit.defaultMode, explicit.autoLimit, explicit.settleCeiling], ['manual', 2, 20]);
  const old = (await api(`/groups/${before.id}`)).body.group;
  assert.deepEqual([old.defaultMode, old.autoLimit, old.settleCeiling], ['manual', 4, 12], 'not retroactive');

  // null removes a model default; the rest stays.
  const cleared = await api('/settings/defaults/discussions', { method: 'PATCH', body: { models: { 'claude-cli': null } } });
  assert.deepEqual(cleared.body.models, {});
  assert.equal(cleared.body.mode, 'auto');
});

test('work defaults are validated like project settings and copied into each new project at creation only', async () => {
  const earlier = (await api('/projects', { method: 'POST', body: { name: 'Earlier' } })).body;
  assert.equal(earlier.defaultsNotes, undefined);
  for (const bad of [{ mergePolicy: 'yolo' }, { checkCommands: ['rm (x)'] }, { workerMaxTurns: 0 }, { allowedDomains: ['not a domain'] },
    { ctoEffort: 'minimal' }, { ctoModel: 'bad model' }, { reviewers: [{ kind: 'gpt' }] }, { surprise: true }]) {
    const r = await api('/settings/defaults/work', { method: 'PATCH', body: bad });
    assert.equal(r.status, 400, `${JSON.stringify(bad)} → ${JSON.stringify(r.body)}`);
  }
  // No OpenRouter key in this app: an OpenRouter reviewer cannot be a default either.
  assert.equal((await api('/settings/defaults/work', { method: 'PATCH', body: { reviewers: [{ kind: 'openrouter', model: 'openai/gpt-x' }] } })).status, 409);

  const w = await api('/settings/defaults/work', { method: 'PATCH', body: {
    ctoModel: 'claude-sonnet-5-5', ctoEffort: 'medium', mergePolicy: 'cto_merges_eligible', checkCommands: ['npm test'],
    reviewers: [{ kind: 'gpt', model: 'gpt-6.1', effort: 'high' }], workerMaxTurns: 30, allowedDomains: ['registry.npmjs.org'],
  } });
  assert.equal(w.status, 200, JSON.stringify(w.body));

  const created = (await api('/projects', { method: 'POST', body: { name: 'Later' } })).body;
  const s = (await api(`/projects/${created.id}/orchestrator/settings`)).body;
  assert.equal(s.mergePolicy, 'cto_merges_eligible');
  assert.deepEqual(s.checkCommands, ['npm test']);
  assert.deepEqual(s.reviewers, [{ kind: 'gpt', model: 'gpt-6.1', effort: 'high' }]);
  assert.equal(s.workerMaxTurns, 30);
  const cto = (await api(`/projects/${created.id}/cto`)).body;
  assert.equal(cto.settings.model, 'claude-sonnet-5-5');
  assert.equal(cto.settings.effort, 'medium');

  // The earlier project is untouched, and later changes to the defaults do not reach the new one.
  assert.equal((await api(`/projects/${earlier.id}/orchestrator/settings`)).body.mergePolicy, 'owner_approves_all');
  assert.equal((await api(`/projects/${earlier.id}/cto`)).body.settings.model, 'claude-opus-5-5');
  await api('/settings/defaults/work', { method: 'PATCH', body: { mergePolicy: 'owner_approves_all', checkCommands: [] } });
  assert.equal((await api(`/projects/${created.id}/orchestrator/settings`)).body.mergePolicy, 'cto_merges_eligible');
  const entries = (await api('/settings/log')).body.log.filter((e: any) => e.key === 'defaults.work');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].after.mergePolicy, 'owner_approves_all');
  assert.equal(entries[0].before.mergePolicy, 'cto_merges_eligible');
});

test('backups are complete SQLite copies in <dataDir>/backups; reveal opens only the data or backups folder', async () => {
  const r = await api('/system/backups', { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const file = r.body.backup.path as string;
  assert.equal(path.dirname(file), path.join(dataDir, 'backups'));
  assert.match(r.body.backup.file, /^assembly-line-\d{8}-\d{6}(-\d+)?\.db$/);
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    assert.ok((copy.prepare('SELECT COUNT(*) n FROM projects').get() as { n: number }).n >= 3, 'the copy holds the data');
    assert.equal((copy.prepare('PRAGMA integrity_check').get() as Record<string, string>).integrity_check, 'ok');
  } finally { copy.close(); }
  await api('/system/backups', { method: 'POST', body: {} });
  assert.equal((await api('/system/backups')).body.backups.length, 2, 'a second backup in the same second gets its own file');

  const sys = (await api('/system')).body;
  assert.equal(sys.dataDir, dataDir);
  assert.match(sys.version, /^\d+\.\d+\.\d+/);
  if (process.platform === 'darwin') {
    assert.equal((await api('/system/reveal', { method: 'POST', body: { target: 'data' } })).status, 200);
    assert.equal((await api('/system/reveal', { method: 'POST', body: { target: 'backups' } })).status, 200);
    assert.deepEqual(revealed, [dataDir, path.join(dataDir, 'backups')]);
  }
  assert.equal((await api('/system/reveal', { method: 'POST', body: { target: '/etc' } })).status, 400);
  assert.match((await api('/system/licences')).body.text, /Iosevka[\s\S]*SIL OPEN FONT LICENSE Version 1\.1/);
});

test('installed fonts: used only when measured as present; the stack falls back to exactly the default', () => {
  // Fake measurement: only "Berkeley Mono" changes any width.
  const measure: Measure = css => (css.includes('"Berkeley Mono"') ? 101 : 100);
  assert.equal(isFontInstalled('Berkeley Mono', measure), true);
  assert.equal(isFontInstalled('Not A Font', measure), false);
  assert.equal(isFontInstalled('Bad"Name', () => 1), false, 'invalid names are never measured');
  assert.equal(fontStack({ kind: 'installed', name: 'Berkeley Mono' }), '"Berkeley Mono", "Geist Variable", -apple-system, BlinkMacSystemFont, system-ui, sans-serif');
  assert.equal(fontStack({ kind: 'installed', name: 'Not A Font' }, false), '"Geist Variable", -apple-system, BlinkMacSystemFont, system-ui, sans-serif');
  assert.equal(fontStack({ kind: 'bundled', id: 'inter' }), '"Inter Variable", "Geist Variable", -apple-system, BlinkMacSystemFont, system-ui, sans-serif');
  assert.equal(fontStack({ kind: 'bundled', id: 'geist' }), '"Geist Variable", -apple-system, BlinkMacSystemFont, system-ui, sans-serif');
  // The web list and the server's validation list are the same.
  assert.deepEqual(UI_FONTS.map(f => f.id), [...SERVER_UI_FONTS]);
  assert.equal(INSTALLED_FONT_NAME.source, SERVER_FONT_NAME.source);
});

test('shortcuts: one registry, matched per platform; components read keys only through it', () => {
  const ids = SHORTCUTS.map(s => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const s of SHORTCUTS) { assert.ok(s.label && s.keys(true) && s.keys(false), s.id); }
  const k = (p: Partial<Keys>): Keys => ({ key: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...p });
  assert.equal(is('app.palette', k({ key: 'k', metaKey: true }), true), true);
  assert.equal(is('app.palette', k({ key: 'k', metaKey: true }), false), false);
  assert.equal(is('app.palette', k({ key: 'k', ctrlKey: true }), false), true);
  // The Inbox: ⌥0 by the key's position (it types "º" on macOS); Alt+Shift+0 elsewhere, like the stage shortcut.
  assert.equal(is('app.inbox', k({ key: 'º', code: 'Digit0', altKey: true }), true), true);
  assert.equal(is('app.inbox', k({ key: '0', code: 'Digit0', altKey: true, shiftKey: true }), false), true);
  assert.equal(is('app.inbox', k({ key: '0', code: 'Digit0', altKey: true }), false), false);
  assert.equal(digitOf('app.stage', k({ code: 'Digit0', altKey: true }), true), null, 'stages are 1–4');
  assert.equal(is('app.settings', k({ key: ',', metaKey: true }), true), true);
  assert.equal(digitOf('app.project', k({ key: '3', code: 'Digit3', ctrlKey: true }), true), 3);
  assert.equal(digitOf('app.pane', k({ key: '4', code: 'Digit4', metaKey: true, altKey: true }), true), null);
  assert.equal(is('composer.send', k({ key: 'Enter', isComposing: true })), false);
  assert.equal(is('tree.up', k({ key: 'ArrowUp', altKey: true })), false, '⌥↑ is the roadmap move, not navigation');
  assert.equal(is('roadmap.moveUp', k({ key: 'ArrowUp', altKey: true })), true);

  // Anti-drift: modifier keys and arrow keys are read only by the registry (and the ui/ primitives).
  const dir = path.join(import.meta.dirname, '..', 'web', 'src');
  const files = [...(fs.readdirSync(path.join(dir, 'components'), { recursive: true }) as string[]).filter(f => /\.tsx?$/.test(f)).map(f => path.join(dir, 'components', f)),
    path.join(dir, 'App.tsx'), path.join(dir, 'store.ts'), path.join(dir, 'routes.ts')];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /\.(metaKey|ctrlKey|altKey)\b/, `${path.basename(f)} reads a modifier key directly`);
    assert.doesNotMatch(src, /['"]Arrow(Up|Down|Left|Right)['"]/, `${path.basename(f)} reads an arrow key directly`);
  }
  // Settings → Shortcuts lists every group of the registry.
  const settings = fs.readFileSync(path.join(dir, 'components', 'Settings.tsx'), 'utf8');
  const groups = /const GROUPS: ShortcutGroup\[\] = \[([^\]]*)\]/.exec(settings)![1];
  for (const g of new Set(SHORTCUTS.map(s => s.group))) assert.ok(groups.includes(`'${g}'`), `group ${g} is listed`);
});

test('Accounts: Codex for agents signed in some other way says so beside Sign out (not "Not signed in")', () => {
  const dialogs = fs.readFileSync(path.join(import.meta.dirname, '..', 'web', 'src', 'components', 'Dialogs.tsx'), 'utf8');
  assert.match(dialogs, /other_login: \{ kind: 'review', label: 'Signed in without a ChatGPT plan' \}/);
  assert.doesNotMatch(dialogs, /Not signed in with ChatGPT/);
});
