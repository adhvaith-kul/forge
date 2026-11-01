// Settings (/settings/<tab>): Appearance, Themes (colour, file icon and product icon themes, like VS Code's), Accounts, Defaults (for new groups and projects), Budgets (Work limits for all
// projects, the plan stop-at percentages), Shortcuts & data.
// Every value is an explicit choice validated by the server; nothing here is inferred.
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import { attempt, closeSettings, loadSettings, selectSettingsTab, toast, useStore, type SettingsTab } from '../store.ts';
import type { BackupInfo, DefaultsProvider, DiscussionDefaults, Effort, Mode, SystemInfo, WorkDefaults } from '../types.ts';
import {
  DEFAULT_APPEARANCE, DENSITIES, FILE_ICON_THEMES, LINE_SPACINGS, MODES, MOTIONS, PRODUCT_ICON_THEMES, TEXT_SIZES, installedFontOk, recheckInstalledFont, setAppearance,
  useAppearance, type Appearance,
} from '../theme.ts';
import { INSTALLED_FONT_NAME, UI_FONTS, type UiFontId } from '../fonts.ts';
import { IS_MAC, SHORTCUTS, is, keysOf, type Shortcut, type ShortcutGroup } from '../shortcuts.ts';
import { MODE_DESC, MODE_LABEL, providerLabel } from '../lib.ts';
import { AccountsPanel, ModelPicker, TOOL_ROUNDS_HINT } from './Dialogs.tsx';
import { OrchSettingsFields, fromOrchForm, toOrchForm, type OrchForm } from './Merge.tsx';
import { Banner, Button, Checkbox, ClaudeStar, RadioGroup, Segmented, SettingRow, StateGlyph, Stepper, confirmAction, OptionCard, Card, PageHeader, FileIcon, Icon } from '../ui/index.ts';
import type { FileIconKind } from '../fileIcons.ts';
import type { IconRole } from '../ui/icons.ts';
import { GlobalBudgets } from './Budgets.tsx';
import { hasOpenLayer } from '../ui/overlay/layers.ts';

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'appearance', label: 'Appearance' }, { id: 'themes', label: 'Themes' }, { id: 'accounts', label: 'Accounts' },
  { id: 'defaults', label: 'Defaults' }, { id: 'budgets', label: 'Budgets' }, { id: 'shortcuts', label: 'Shortcuts and data' },
];

export function SettingsView() {
  const tab = useStore(s => s.settingsTab);
  useEffect(() => {
    // Escape leaves Settings, unless an overlay is open (it closes first) or the key is typing in a field.
    const onKey = (e: KeyboardEvent) => {
      if (!is('view.close', e) || e.defaultPrevented || hasOpenLayer()) return;
      if ((e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
      closeSettings();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <main className="chat page-main" aria-label="Settings">
      {/* App-wide: no project segment. The sections are the bar's view tabs, as in the Library and Build (G9). */}
      <PageHeader title="Settings" titleTip={`Settings · ${keysOf('app.settings')}`} views={{
        label: 'Settings section', value: tab, onChange: selectSettingsTab, options: TABS.map(t => ({ value: t.id, label: t.label })),
      }} />
      <div className="page-scroll">
        <div className="page settings-inner">
          {tab === 'appearance' && <AppearanceTab />}
          {tab === 'themes' && <ThemesTab />}
          {tab === 'accounts' && <Card title="Accounts"><AccountsPanel /></Card>}
          {tab === 'defaults' && <DefaultsTab />}
          {tab === 'budgets' && <GlobalBudgets />}
          {tab === 'shortcuts' && <><ShortcutsSection /><DataSection /></>}
        </div>
      </div>
    </main>
  );
}

// ------------------------------------------------------------------------------------------------ appearance

function AppearanceTab() {
  const a = useAppearance();
  const reset = async () => {
    if (!await confirmAction({ title: 'Reset appearance?', body: 'Font, text size, spacing, density and motion go back to the defaults. Themes stay as they are.', confirmLabel: 'Reset appearance' })) return;
    const { uiFont, textSize, lineSpacing, density, motion } = DEFAULT_APPEARANCE;
    setAppearance({ uiFont, textSize, lineSpacing, density, motion });
  };
  return (
    <div className="appearance">
      <Card title="Fonts">
        <FontPicker title="Interface, chat and documents" hint="Code always uses Geist Mono." />
      </Card>

      <Card title="Text and spacing">
        <SettingRow label="Text size">
          <Segmented label="Text size" value={String(a.textSize)} onChange={v => setAppearance({ textSize: Number(v) as Appearance['textSize'] })}
            options={TEXT_SIZES.map(t => ({ value: String(t.id), label: `${t.label} ${t.id}%` }))} />
        </SettingRow>
        <SettingRow label="Line spacing">
          <Segmented label="Line spacing" value={a.lineSpacing} onChange={lineSpacing => setAppearance({ lineSpacing })}
            options={LINE_SPACINGS.map(l => ({ value: l.id, label: l.label }))} />
        </SettingRow>
        <SettingRow label="Density" hint="Compact: tighter rows and spacing, square corners.">
          <Segmented label="Density" value={a.density} onChange={density => setAppearance({ density })}
            options={DENSITIES.map(d => ({ value: d.id, label: d.label }))} />
        </SettingRow>
        <SettingRow label="Motion" hint="Reduce motion stops spinners, Claude's star and smooth scrolling. “Follow the system” uses macOS → Accessibility → Reduce motion.">
          <Segmented label="Motion" value={a.motion} onChange={motion => setAppearance({ motion })}
            options={MOTIONS.map(m => ({ value: m.id, label: m.label }))} />
        </SettingRow>
      </Card>
      <Preview />
      <div className="settings-actions"><Button size="sm" onClick={() => void reset()}>Reset appearance to defaults</Button></div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ themes

/** The file icons the preview shows, as a small Explorer tree (depth, kind, name). */
const PREVIEW_FILES: [number, FileIconKind, string][] = [
  [0, 'folderOpen', 'Phase 1 · Assessments'],
  [1, 'folder', 'Question bank'],
  [1, 'folderOpen', 'Scoring'],
  [2, 'stepUi', 'Score summary screen'],
  [2, 'stepCode', 'Append-only attempt log'],
  [2, 'stepTask', 'Re-score on rubric change'],
  [0, 'docSpec', 'Assessment engine spec'],
  [0, 'docDesign', 'Design document'],
  [0, 'docTech', 'Technical design'],
  [0, 'screen', 'Question list'],
  [0, 'chapter', 'Chapter 3 · Scoring rules'],
  [0, 'kbDecision', 'Attempts are append-only'],
  [0, 'srcPdf', 'Rubric guidelines.pdf'],
  [0, 'ticketStep', 'Score at submission'],
];
const PREVIEW_PRODUCT: [IconRole, string][] = [
  ['inbox', 'Inbox'], ['search', 'Search'], ['library', 'Library'], ['settings', 'Settings'], ['plus', 'Add'], ['edit', 'Edit'],
  ['copy', 'Copy'], ['branch', 'Branch'], ['merge', 'Merge'], ['play', 'Run'], ['terminal', 'Terminal'], ['more', 'More'],
  ['expand', 'Full view'], ['close', 'Close'],
];

/** Settings › Themes (VS Code's Themes): the colour theme, the file icon theme and the product icon theme. */
function ThemesTab() {
  const a = useAppearance();
  return (
    <div className="appearance">
      <Card title="Themes">
        <SettingRow label="Colour theme" hint="The palette in light or dark, or following macOS.">
          <Segmented label="Colour theme" value={a.mode} onChange={mode => setAppearance({ mode })} options={MODES.map(m => ({ value: m.id, label: m.label }))} />
        </SettingRow>
        <SettingRow label="File icon theme" hint={FILE_ICON_THEMES.find(t => t.id === a.fileIcons)!.hint}>
          <Segmented label="File icon theme" value={a.fileIcons} onChange={fileIcons => setAppearance({ fileIcons })}
            options={FILE_ICON_THEMES.map(t => ({ value: t.id, label: t.label }))} />
        </SettingRow>
        <SettingRow label="Product icon theme" hint={PRODUCT_ICON_THEMES.find(t => t.id === a.productIcons)!.hint}>
          <Segmented label="Product icon theme" value={a.productIcons} onChange={productIcons => setAppearance({ productIcons })}
            options={PRODUCT_ICON_THEMES.map(t => ({ value: t.id, label: t.label }))} />
        </SettingRow>
      </Card>
      <Card as="aside" className="preview" label="Theme preview" title="Preview">
        <span className="field-label">File icons: the roadmap, documents, knowledge, sources and tickets</span>
        <ul className="theme-files" aria-label="File icons">
          {PREVIEW_FILES.map(([depth, kind, name], i) => (
            <li key={i} className={`theme-file depth-${depth}`}><FileIcon kind={kind} /><span>{name}</span></li>
          ))}
        </ul>
        <span className="field-label">Product icons: the interface</span>
        <ul className="theme-product" aria-label="Product icons">
          {PREVIEW_PRODUCT.map(([role, name]) => <li key={role} data-tip={name}><Icon name={role} label={name} /></li>)}
        </ul>
      </Card>
    </div>
  );
}

function FontPicker({ title, hint }: { title: string; hint: string }) {
  const a = useAppearance();
  const choice = a.uiFont;
  const defs = UI_FONTS;
  const [name, setName] = useState(choice.kind === 'installed' ? choice.name : '');
  const [result, setResult] = useState<{ name: string; ok: boolean } | null>(null);
  const installedOn = choice.kind === 'installed';
  const set = (c: Appearance['uiFont']) => setAppearance({ uiFont: c });
  const useInstalled = () => {
    const n = name.trim();
    if (!INSTALLED_FONT_NAME.test(n)) { setResult({ name: n, ok: false }); return; }
    const ok = recheckInstalledFont(n);
    setResult({ name: n, ok });
    // Only a font that passed the check is used; otherwise the current font stays.
    if (ok) set({ kind: 'installed', name: n });
  };
  const current = choice.kind === 'installed' ? choice : null;
  return (
    <fieldset className="font-picker">
      <legend className="field-label">{title}</legend>
      <div className="font-options" role="radiogroup" aria-label={title}>
        {defs.map(f => {
          const on = choice.kind === 'bundled' && choice.id === f.id;
          return (
            <OptionCard key={f.id} compact checked={on}
              onClick={() => set({ kind: 'bundled', id: f.id as UiFontId })}>
              <span className="font-option-mark" aria-hidden="true" />
              <span>{f.label}</span>{f.note && <span className="hint">{f.note}</span>}
            </OptionCard>
          );
        })}
        <div className={`font-installed${installedOn ? ' is-on' : ''}`}>
          <span className="font-option-mark" aria-hidden="true" />
          <label className="font-installed-field">
            <span>Installed on this Mac</span>
            <input className="control" value={name} placeholder="e.g. SF Pro Text" maxLength={64}
              aria-label={`${title}: installed font name`} onChange={e => { setName(e.target.value); setResult(null); }}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); useInstalled(); } }} />
          </label>
          <Button size="sm" onClick={useInstalled} disabled={!name.trim()}>Check and use</Button>
        </div>
      </div>
      {result && (result.ok
        ? <p className="field-hint ok-text">“{result.name}” is installed and now in use.</p>
        : <p className="field-hint error-text">“{result.name || ' '}” {INSTALLED_FONT_NAME.test(result.name) ? 'was not found on this Mac' : 'is not a valid font name'}. The current font stays in use.</p>)}
      {!result && current && !installedFontOk(current.name) && (
        <p className="field-hint error-text">“{current.name}” is not installed on this Mac; the default font is shown instead.</p>
      )}
      <p className="field-hint">{hint} Installed fonts are checked by measuring them, never matched to a similar font.</p>
    </fieldset>
  );
}

/** What the current appearance looks like, in the app's own components and tokens. */
function Preview() {
  return (
    <Card as="aside" className="preview" label="Preview" title="Preview">
      <div className="preview-chat">
        <span className="field-label">Interface and chat</span>
        <div className="preview-msg is-owner">
          <span className="preview-head"><span className="preview-name">You</span><span className="hint">to Tech Lead</span></span>
          <p className="preview-line">Can the scoring job re-run safely?</p>
        </div>
        <div className="preview-msg">
          <span className="preview-head"><span className="preview-name">Tech Lead</span><span className="hint">Technical Lead</span></span>
          <div className="md">
            <p>Yes — attempts are <strong>append-only</strong>, so a re-run writes a new score row. See <code>scoreAttempt()</code>.</p>
            <pre><code>{'const score = rubric.apply(attempt); // 0–100'}</code></pre>
          </div>
        </div>
        <p className="preview-line hint"><ClaudeStar /> Tech Lead is replying · <span className="spinner" aria-hidden="true" /> PM is up next</p>
      </div>
      <div className="preview-doc">
        <span className="field-label">Documents</span>
        <div className="doc-prose">
          <div className="md">
            <h2>Scoring</h2>
            <p>Every attempt keeps the rubric version it was scored with, so <em>re-scoring</em> never rewrites history.</p>
          </div>
        </div>
      </div>
      <p className="preview-line">
        <StateGlyph state="done" /> done ·{' '}
        <StateGlyph state="waiting_input" /> waiting ·{' '}
        <StateGlyph state="failed" /> failed
      </p>
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ defaults

const PROVIDERS: DefaultsProvider[] = ['chatgpt', 'claude-cli', 'openrouter'];

function DefaultsTab() {
  const settings = useStore(s => s.settings);
  if (!settings) return <p className="hint">Loading…</p>;
  return (
    <>
      <p className="hint settings-lead">Defaults are copied when a project and its chats are created. Existing projects and chats keep their own settings,
        and you can change each one separately (a chat's agents in its Chat settings).</p>
      <DiscussionDefaultsCard value={settings.defaults.discussions} />
      <WorkDefaultsCard value={settings.defaults.work} />
    </>
  );
}

function DiscussionDefaultsCard({ value }: { value: DiscussionDefaults }) {
  const providers = useStore(s => s.providers);
  const [d, setD] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setD(value), [value]);
  const dirty = JSON.stringify(d) !== JSON.stringify(value);
  const save = async () => {
    setBusy(true); setError(null);
    try {
      // Providers whose default was removed are sent as null (the owner then chooses each time).
      const models: Record<string, { model: string; effort: Effort | null } | null> = {};
      for (const p of PROVIDERS) models[p] = d.models[p] ?? null;
      await api.updateDiscussionDefaults({ template: d.template, mode: d.mode, autoLimit: d.autoLimit, settleCeiling: d.settleCeiling, maxToolRounds: d.maxToolRounds, models });
      await loadSettings();
      toast('Chat defaults saved', 'info');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const available = PROVIDERS.filter(p => providers.some(x => x.provider === p));
  return (
    <Card title="New chats">
      {error && <Banner tone="danger">{error}</Banner>}
      <p className="hint">Every project has three chats with fixed agents: <strong>Product</strong> (led by the PM, with the Tech Lead),
        {' '}<strong>Design</strong> (led by the Designer, with the PM) and <strong>Engineering</strong> (led by the Tech Lead, with the PM).
        The PM uses the ChatGPT model below, the Tech Lead the Claude model, and the Designer the designer model set under Build.</p>
      <RadioGroup label="Replies" value={d.mode} onChange={mode => setD({ ...d, mode: mode as Mode })}
        options={(['manual', 'auto', 'settle'] as Mode[]).map(m => ({ value: m, label: MODE_LABEL[m], description: MODE_DESC[m] }))} />
      <div className="settings-rows">
        <SettingRow label={<>“{MODE_LABEL.auto}” reply limit</>}>
          <Stepper label="Automatic replies per message" value={d.autoLimit} min={0} max={50} onChange={autoLimit => setD({ ...d, autoLimit })} />
        </SettingRow>
        <SettingRow label={<>“{MODE_LABEL.settle}” maximum replies</>}>
          <Stepper label="Maximum automatic replies" value={d.settleCeiling} min={1} max={100} onChange={settleCeiling => setD({ ...d, settleCeiling })} />
        </SettingRow>
        <SettingRow label="Tool rounds per reply" tip={TOOL_ROUNDS_HINT}>
          <Stepper label="Tool rounds per reply" value={d.maxToolRounds} min={1} max={500} onChange={maxToolRounds => setD({ ...d, maxToolRounds })} />
        </SettingRow>
      </div>
      <fieldset className="orch-group">
        <legend className="field-label">Models · preselected for a new agent on each provider</legend>
        {available.map(p => {
          const m = d.models[p];
          return (
            <div key={p} className="orch-reviewer">
              <Checkbox label={providerLabel(p)} description={m ? undefined : 'Not set: you choose a model each time, starting from the one you used last.'}
                checked={!!m} onChange={e => setD({ ...d, models: { ...d.models, [p]: e.target.checked ? { model: '', effort: null } : undefined } })} />
              {m && <ModelPicker provider={p} model={m.model} effort={m.effort} layout="compact"
                onChange={(model, effort) => setD({ ...d, models: { ...d.models, [p]: { model, effort } } })} />}
            </div>
          );
        })}
      </fieldset>
      <div className="settings-actions">
        <Button size="sm" disabled={!dirty || busy} onClick={() => setD(value)}>Discard changes</Button>
        <Button variant="primary" size="sm" loading={busy} disabled={!dirty || Object.values(d.models).some(m => m && !m.model)} onClick={() => void save()}>
          Save chat defaults</Button>
      </div>
    </Card>
  );
}

function WorkDefaultsCard({ value }: { value: WorkDefaults }) {
  const [form, setForm] = useState<OrchForm>(() => toOrchForm(value));
  const [cto, setCto] = useState({ model: value.ctoModel, effort: value.ctoEffort });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setForm(toOrchForm(value)); setCto({ model: value.ctoModel, effort: value.ctoEffort }); }, [value]);
  const next = { ...fromOrchForm(form), ctoModel: cto.model, ctoEffort: cto.effort };
  const dirty = JSON.stringify(next) !== JSON.stringify({ ...fromOrchForm(toOrchForm(value)), ctoModel: value.ctoModel, ctoEffort: value.ctoEffort });
  const save = async () => {
    setBusy(true); setError(null);
    try { await api.updateWorkDefaults(next); await loadSettings(); toast('Work defaults saved', 'info'); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Card title="New projects · Build">
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="field">
        <span className="field-label">CTO model and effort</span>
        <ModelPicker provider="claude-cli" model={cto.model} effort={cto.effort as Effort} layout="compact"
          onChange={(model, effort) => setCto({ model, effort: effort ?? 'high' })} />
        <span className="field-hint">The CTO runs on Claude Code. Effort ranges from Low to Max.</span>
      </div>
      <OrchSettingsFields form={form} onChange={setForm} />
      <div className="settings-actions">
        <Button size="sm" disabled={!dirty || busy} onClick={() => { setForm(toOrchForm(value)); setCto({ model: value.ctoModel, effort: value.ctoEffort }); }}>Discard changes</Button>
        <Button variant="primary" size="sm" loading={busy} disabled={!dirty} onClick={() => void save()}>Save project defaults</Button>
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ shortcuts & data

const GROUPS: ShortcutGroup[] = ['Anywhere', 'Message box', 'Documents', 'Lists and trees', 'Roadmap', 'Views'];

/** One shortcut as a definition-list row (also used by the message box's help popover). */
export function ShortcutRow({ k }: { k: Shortcut }) {
  return <><dt><kbd>{k.keys(IS_MAC)}</kbd></dt><dd>{k.label}</dd></>;
}

function ShortcutsSection() {
  return (
    <Card title="Keyboard shortcuts">
      <p className="hint">Every keyboard shortcut in Assembly Line.</p>
      {GROUPS.map(g => (
        <div key={g} className="shortcut-group">
          <h3 className="subhead">{g}</h3>
          <table className="table shortcut-table">
            <thead className="sr-only"><tr><th scope="col">Keys</th><th scope="col">Action</th></tr></thead>
            <tbody>{SHORTCUTS.filter(k => k.group === g).map(k => (
              <tr key={k.id}><td><kbd>{k.keys(IS_MAC)}</kbd></td><td>{k.label}</td></tr>
            ))}</tbody>
          </table>
        </div>
      ))}
    </Card>
  );
}

function DataSection() {
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [backups, setBackups] = useState<BackupInfo[] | null>(null);
  const [licences, setLicences] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void attempt(async () => setSys(await api.system()));
    void attempt(async () => setBackups((await api.backups()).backups));
  }, []);
  const backup = async () => {
    setBusy(true);
    const r = await attempt(() => api.backupNow());
    setBusy(false);
    if (r) { setBackups(r.backups); toast(`Backed up to ${r.backup.file}`, 'info'); }
  };
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return (
    <>
      <Card title="Data">
        <dl className="kv">
          <dt>Data folder</dt><dd><code className="selectable">{sys?.dataDir ?? '…'}</code></dd>
          <dt>Database</dt><dd><code className="selectable">{sys?.dbFile ?? '…'}</code></dd>
        </dl>
        <div className="settings-actions start">
          <Button size="sm" disabled={!sys || sys.platform !== 'darwin'} onClick={() => void attempt(() => api.reveal('data'))}>Show in Finder</Button>
        </div>
        <p className="field-hint">Everything stays on this Mac: chats, documents, knowledge, settings and agent transcripts. Sign-ins and keys are stored in the macOS Keychain, not in this folder.</p>
      </Card>
      <Card title="Backups">
        <p className="hint">A backup is a complete copy of the database. You can keep working while it is made.</p>
        <div className="settings-actions start">
          <Button variant="primary" size="sm" loading={busy} onClick={() => void backup()}>Back up now</Button>
          <Button size="sm" disabled={!sys || sys.platform !== 'darwin'} onClick={() => void attempt(() => api.reveal('backups'))}>Show backups in Finder</Button>
        </div>
        {backups && (backups.length
          ? <table className="table">
            <thead><tr><th scope="col">File</th><th scope="col" className="num">Size</th><th scope="col">Created</th></tr></thead>
            <tbody>{backups.map(b => (
              <tr key={b.file}><td><code className="selectable">{b.file}</code></td><td className="num">{mb(b.bytes)}</td><td>{new Date(b.createdAt).toLocaleString()}</td></tr>
            ))}</tbody>
          </table>
          : <p className="hint">No backups yet.</p>)}
      </Card>
      <Card title="About">
        <dl className="kv">
          <dt>Assembly Line</dt><dd className="num">{sys?.version ?? '…'}</dd>
          <dt>Node.js</dt><dd className="num">{sys?.node ?? '…'}</dd>
        </dl>
        <details className="licences" onToggle={e => { if ((e.target as HTMLDetailsElement).open && licences === null) void api.licences().then(r => setLicences(r.text)).catch(err => toast((err as Error).message)); }}>
          <summary>Licences and notices</summary>
          <pre className="licence-text">{licences ?? 'Loading…'}</pre>
        </details>
      </Card>
    </>
  );
}
