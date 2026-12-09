// Settings (/settings/<tab>): Appearance, Accounts, Defaults (for new groups and projects), Shortcuts & data.
// Every value is an explicit choice validated by the server; nothing here is inferred.
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { attempt, closeSettings, loadSettings, selectSettingsTab, toast, useStore, type SettingsTab } from '../store.ts';
import type { BackupInfo, DefaultsProvider, DiscussionDefaults, Effort, Mode, ResponseStyle, SystemInfo, WorkDefaults } from '../types.ts';
import {
  DEFAULT_APPEARANCE, DENSITIES, LINE_SPACINGS, MODES, MOTIONS, PALETTES, TEXT_SIZES, installedFontOk, recheckInstalledFont, setAppearance,
  useAppearance, type Appearance,
} from '../theme.ts';
import { DOC_FONTS, INSTALLED_FONT_NAME, UI_FONTS, type DocFontId, type UiFontId } from '../fonts.ts';
import { IS_MAC, SHORTCUTS, is, keysOf, type Shortcut, type ShortcutGroup } from '../shortcuts.ts';
import { MODE_DESC, MODE_LABEL, providerLabel } from '../lib.ts';
import { AccountsPanel, ModelPicker, TOOL_ROUNDS_HINT } from './Dialogs.tsx';
import { OrchSettingsFields, fromOrchForm, toOrchForm, type OrchForm } from './Merge.tsx';
import { Banner, Button, Checkbox, ClaudeStar, IconButton, RadioGroup, Segmented, Select, StateGlyph, Stepper, Tabs, confirmAction, SectionHeader, OptionCard, Card } from '../ui/index.ts';
import { hasOpenLayer } from '../ui/overlay/layers.ts';

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'appearance', label: 'Appearance' }, { id: 'accounts', label: 'Accounts' },
  { id: 'defaults', label: 'Defaults' }, { id: 'shortcuts', label: 'Shortcuts & data' },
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
    <main className="chat settings-main" aria-label="Settings">
      <header className="chat-head">
        <IconButton label="Back" icon="arrowLeft" onClick={closeSettings} />
        <div className="chat-title">
          <span className="group-title">Settings</span>
          <span className="usage-sub">{keysOf('app.settings')}</span>
        </div>
      </header>
      <div className="settings-tabs">
        <Tabs label="Settings" items={TABS} value={tab} onChange={selectSettingsTab} />
      </div>
      <div className="page-scroll">
        <div className="page settings-inner">
          {tab === 'appearance' && <AppearanceTab />}
          {tab === 'accounts' && <Card title="Accounts"><AccountsPanel /></Card>}
          {tab === 'defaults' && <DefaultsTab />}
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
    if (!await confirmAction({ title: 'Reset appearance?', body: 'Colour scheme, fonts, text size, spacing, density and motion go back to the defaults.', confirmLabel: 'Reset appearance' })) return;
    setAppearance(DEFAULT_APPEARANCE);
  };
  return (
    <div className="appearance">
      <div className="appearance-controls">
        <Card title="Colours">
          <div className="palette-cards" role="radiogroup" aria-label="Colour scheme">
            {PALETTES.map(p => (
              <OptionCard key={p.id} checked={a.palette === p.id} className="palette-card"
                data-palette-preview={p.id} onClick={() => setAppearance({ palette: p.id })}>
                <span className="palette-swatches" aria-hidden="true"><i /><i /><i /><i /><i /></span>
                <strong>{p.label}</strong><span className="hint">{p.dark} · {p.light}</span>
              </OptionCard>
            ))}
          </div>
          <div className="settings-row">
            <span className="field-label">Light or dark</span>
            <Segmented label="Light or dark" value={a.mode} onChange={mode => setAppearance({ mode })} options={MODES.map(m => ({ value: m.id, label: m.label }))} />
          </div>
        </Card>

        <Card title="Fonts">
          <FontPicker kind="ui" title="Interface, chat and code" hint="Monospace fonts keep the terminal grid." />
          <FontPicker kind="doc" title="Documents" hint="Serif fonts for the living documents." />
        </Card>

        <Card title="Text and spacing">
          <div className="settings-row">
            <span className="field-label">Text size</span>
            <Segmented label="Text size" value={String(a.textSize)} onChange={v => setAppearance({ textSize: Number(v) as Appearance['textSize'] })}
              options={TEXT_SIZES.map(t => ({ value: String(t.id), label: `${t.label} ${t.id}%` }))} />
          </div>
          <div className="settings-row">
            <span className="field-label">Line spacing</span>
            <Segmented label="Line spacing" value={a.lineSpacing} onChange={lineSpacing => setAppearance({ lineSpacing })}
              options={LINE_SPACINGS.map(l => ({ value: l.id, label: l.label }))} />
          </div>
          <div className="settings-row">
            <span className="field-label">Density</span>
            <Segmented label="Density" value={a.density} onChange={density => setAppearance({ density })}
              options={DENSITIES.map(d => ({ value: d.id, label: d.label }))} />
          </div>
          <p className="field-hint">Grid snaps everything to the character grid, like a terminal: one-line rows, whole-character spacing, square corners.</p>
          <div className="settings-row">
            <span className="field-label">Motion</span>
            <Segmented label="Motion" value={a.motion} onChange={motion => setAppearance({ motion })}
              options={MOTIONS.map(m => ({ value: m.id, label: m.label }))} />
          </div>
          <p className="field-hint">“Follow the system” uses macOS → Accessibility → Display → Reduce motion. Reduced motion stills the spinners and Claude's star and stops smooth scrolling.</p>
        </Card>
        <div className="settings-actions"><Button size="sm" onClick={() => void reset()}>Reset appearance to defaults</Button></div>
      </div>
      <Preview />
    </div>
  );
}

function FontPicker({ kind, title, hint }: { kind: 'ui' | 'doc'; title: string; hint: string }) {
  const a = useAppearance();
  const choice = kind === 'ui' ? a.uiFont : a.docFont;
  const defs = kind === 'ui' ? UI_FONTS : DOC_FONTS;
  const [name, setName] = useState(choice.kind === 'installed' ? choice.name : '');
  const [result, setResult] = useState<{ name: string; ok: boolean } | null>(null);
  const installedOn = choice.kind === 'installed';
  const set = (c: Appearance['uiFont'] | Appearance['docFont']) => setAppearance(kind === 'ui' ? { uiFont: c as Appearance['uiFont'] } : { docFont: c as Appearance['docFont'] });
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
              onClick={() => set({ kind: 'bundled', id: f.id as UiFontId & DocFontId })}>
              <span className="font-option-mark" aria-hidden="true">{on ? '●' : '○'}</span>
              <span>{f.label}</span>{f.note && <span className="hint">{f.note}</span>}
            </OptionCard>
          );
        })}
        <div className={`font-installed${installedOn ? ' is-on' : ''}`}>
          <span className="font-option-mark" aria-hidden="true">{installedOn ? '●' : '○'}</span>
          <label className="font-installed-field">
            <span>Installed on this Mac</span>
            <input className="control" value={name} placeholder={kind === 'ui' ? 'e.g. Berkeley Mono' : 'e.g. Charter'} maxLength={64}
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
        <span className="field-label">Interface and chat · interface font</span>
        <p className="preview-line"><span className="preview-prompt">❯</span> @Claude can the scoring job re-run safely?</p>
        <div className="preview-msg">
          <span className="preview-head"><span className="preview-name">Claude</span><span className="hint">Technical Lead</span></span>
          <div className="md">
            <p>Yes — attempts are <strong>append-only</strong>, so a re-run writes a new score row. See <code>scoreAttempt()</code>.</p>
            <pre><code>{'const score = rubric.apply(attempt); // 0–100'}</code></pre>
          </div>
        </div>
        <p className="preview-line hint"><ClaudeStar /> Claude is replying · <span className="spinner" aria-hidden="true" /> GPT is up next</p>
      </div>
      <div className="preview-doc">
        <span className="field-label">Documents · document font</span>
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

const PROVIDERS: DefaultsProvider[] = ['chatgpt', 'claude-cli', 'openrouter', 'gemini'];

function DefaultsTab() {
  const settings = useStore(s => s.settings);
  if (!settings) return <p className="hint">Loading…</p>;
  return (
    <>
      <p className="hint settings-lead">Defaults are copied when a project and its rooms are created. Existing rooms and projects keep their own settings,
        and each can still be changed on its own (a room's members in its Room settings).</p>
      <DiscussionDefaultsCard value={settings.defaults.discussions} />
      <WorkDefaultsCard value={settings.defaults.work} />
    </>
  );
}

const RESPONSE_STYLE_OPTIONS: { value: ResponseStyle; label: string; description: string }[] = [
  { value: 'concise', label: 'Concise', description: 'Short bullet-only chat replies (5–8 lines), TL;DR at top of docs, compact tables/bullets.' },
  { value: 'balanced', label: 'Balanced', description: 'Crisp chat summaries with a TL;DR and structured sections in living documents.' },
  { value: 'detailed', label: 'Detailed', description: 'Full rationale, trade-offs, and edge-case walkthroughs with a TL;DR at the top.' },
];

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
      await api.updateDiscussionDefaults({ template: d.template, mode: d.mode, autoLimit: d.autoLimit, settleCeiling: d.settleCeiling, maxToolRounds: d.maxToolRounds, models,
        responseStyle: d.responseStyle ?? 'balanced',
        fallbackPriority: d.fallbackPriority ?? [],
        ...(d.roleProviders ? { roleProviders: d.roleProviders } : {}) });
      await loadSettings();
      toast('Discussion defaults saved', 'info');
    } catch (e) { const msg = (e as Error).message; setError(msg); toast(msg); }
    finally { setBusy(false); }
  };
  const available = PROVIDERS.filter(p => providers.some(x => x.provider === p));
  const rp = d.roleProviders ?? { pm: 'chatgpt' as DefaultsProvider, techLead: 'claude-cli' as DefaultsProvider };
  const roleOptions = available.map(p => ({ value: p, label: providerLabel(p) }));
  const discussionActions = (
    <>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="settings-actions">
        <Button size="sm" disabled={!dirty || busy} onClick={() => setD(value)}>Discard changes</Button>
        <Button variant="primary" size="sm" loading={busy} disabled={!dirty || Object.values(d.models).some(m => m && !m.model)} onClick={() => void save()}>
          Save group defaults</Button>
      </div>
    </>
  );
  return (
    <Card title="New rooms" footer={discussionActions}>
      <fieldset className="settings-section">
        <legend className="subhead">Default providers for room roles</legend>
        <p className="hint">Every project has three rooms with fixed roles: <strong>Product</strong> (the product manager leads, with the tech lead),
          {' '}<strong>Design</strong> (the designer leads, with the product manager) and <strong>Engineering</strong> (the tech lead leads, with the
          product manager). The product manager and tech lead use the providers and preselected models below, and the designer uses the designer setting
          under Work.</p>
        <div className="settings-rows">
          <div className="settings-row">
            <span className="field-label">Product Manager (PM)</span>
            <Select label="Product Manager provider" value={rp.pm}
              onChange={v => setD({ ...d, roleProviders: { ...rp, pm: v as DefaultsProvider } })}
              options={roleOptions} />
          </div>
          <div className="settings-row">
            <span className="field-label">Tech Lead</span>
            <Select label="Tech Lead provider" value={rp.techLead}
              onChange={v => setD({ ...d, roleProviders: { ...rp, techLead: v as DefaultsProvider } })}
              options={roleOptions} />
          </div>
        </div>
      </fieldset>
      <div className="settings-section">
        <h3 className="subhead">Discussion pace</h3>
        <RadioGroup label="Discussion mode" value={d.mode} onChange={mode => setD({ ...d, mode: mode as Mode })}
          options={(['manual', 'auto', 'settle'] as Mode[]).map(m => ({ value: m, label: MODE_LABEL[m], description: MODE_DESC[m] }))} />
        <div className="settings-rows">
          <div className="settings-row">
            <span className="field-label">“{MODE_LABEL.auto}” turn limit</span>
            <Stepper label="Automatic turns per message" value={d.autoLimit} min={0} max={50} onChange={autoLimit => setD({ ...d, autoLimit })} />
          </div>
          <div className="settings-row">
            <span className="field-label">“{MODE_LABEL.settle}” maximum turns</span>
            <Stepper label="Maximum automatic turns" value={d.settleCeiling} min={1} max={100} onChange={settleCeiling => setD({ ...d, settleCeiling })} />
          </div>
          <div className="settings-row">
            <span className="field-label" data-tip={TOOL_ROUNDS_HINT}>Tool rounds per reply</span>
            <Stepper label="Tool rounds per reply" value={d.maxToolRounds} min={1} max={500} onChange={maxToolRounds => setD({ ...d, maxToolRounds })} />
          </div>
        </div>
        <RadioGroup label="Response style" value={d.responseStyle ?? 'balanced'}
          onChange={responseStyle => setD({ ...d, responseStyle: responseStyle as ResponseStyle })}
          options={RESPONSE_STYLE_OPTIONS} />
      </div>
      <fieldset className="orch-group">
        <legend className="subhead">Preselected models</legend>
        <p className="field-hint">Preselected for a new participant on each provider.</p>
        {available.map(p => {
          const m = d.models[p];
          return (
            <div key={p} className="orch-reviewer">
              <Checkbox label={providerLabel(p)} description={m ? undefined : 'Not set: you choose a model each time (or the one you last used is offered).'}
                checked={!!m} onChange={e => setD({ ...d, models: { ...d.models, [p]: e.target.checked ? { model: '', effort: null } : undefined } })} />
              {m && <ModelPicker provider={p} model={m.model} effort={m.effort} layout="compact"
                onChange={(model, effort) => setD({ ...d, models: { ...d.models, [p]: { model, effort } } })} />}
            </div>
          );
        })}
      </fieldset>
      <fieldset className="settings-section">
        <legend className="subhead">Automatic provider fallback priority</legend>
        <p className="hint">When a chosen provider runs out of usage or hits a rate limit (in rooms, CTO, workers, QA, or reviewers),
          automatically switch to the first ready, non-limited provider in this order. Leave empty to pause on limits instead.</p>
        {(() => {
          const priority = d.fallbackPriority ?? [];
          const move = (idx: number, delta: -1 | 1) => {
            const next = [...priority];
            const [item] = next.splice(idx, 1);
            next.splice(idx + delta, 0, item);
            setD({ ...d, fallbackPriority: next });
          };
          const remove = (idx: number) => setD({ ...d, fallbackPriority: priority.filter((_, i) => i !== idx) });
          const add = (p: DefaultsProvider) => setD({ ...d, fallbackPriority: [...priority, p] });
          const unused = available.filter(p => !priority.includes(p));
          return (
            <>
              {priority.length === 0 ? (
                <p className="field-hint">No fallback configured (agents stop or pause when limits are hit).</p>
              ) : (
                <div className="settings-rows">
                  {priority.map((p, idx) => (
                    <div key={p} className="settings-row">
                      <span className="field-label">{idx + 1}. {providerLabel(p)}</span>
                      <div className="settings-actions">
                        <Button size="sm" aria-label={`Move ${providerLabel(p)} up`} disabled={idx === 0} onClick={() => move(idx, -1)}>↑</Button>
                        <Button size="sm" aria-label={`Move ${providerLabel(p)} down`} disabled={idx === priority.length - 1} onClick={() => move(idx, 1)}>↓</Button>
                        <Button size="sm" aria-label={`Remove ${providerLabel(p)} from fallback`} onClick={() => remove(idx)}>Remove</Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {unused.length > 0 && (
                <div className="settings-actions start">
                  {unused.map(p => (
                    <Button key={p} size="sm" onClick={() => add(p)}>+ Add {providerLabel(p)}</Button>
                  ))}
                </div>
              )}
            </>
          );
        })()}
      </fieldset>
    </Card>
  );
}

function WorkDefaultsCard({ value }: { value: WorkDefaults }) {
  const [form, setForm] = useState<OrchForm>(() => toOrchForm(value));
  const [cto, setCto] = useState({ harness: value.ctoHarness ?? 'claude_code', model: value.ctoModel, effort: value.ctoEffort });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setForm(toOrchForm(value)); setCto({ harness: value.ctoHarness ?? 'claude_code', model: value.ctoModel, effort: value.ctoEffort }); }, [value]);
  const next = { ...fromOrchForm(form), ctoHarness: cto.harness, ctoModel: cto.model, ctoEffort: cto.effort };
  const dirty = JSON.stringify(next) !== JSON.stringify({ ...fromOrchForm(toOrchForm(value)), ctoHarness: value.ctoHarness ?? 'claude_code', ctoModel: value.ctoModel, ctoEffort: value.ctoEffort });
  const save = async () => {
    setBusy(true); setError(null);
    try { await api.updateWorkDefaults(next); await loadSettings(); toast('Work defaults saved', 'info'); }
    catch (e) { const msg = (e as Error).message; setError(msg); toast(msg); }
    finally { setBusy(false); }
  };
  const workActions = (
    <>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="settings-actions">
        <Button size="sm" disabled={!dirty || busy} onClick={() => { setForm(toOrchForm(value)); setCto({ harness: value.ctoHarness ?? 'claude_code', model: value.ctoModel, effort: value.ctoEffort }); }}>Discard changes</Button>
        <Button variant="primary" size="sm" loading={busy} disabled={!dirty || !cto.model.trim()} onClick={() => void save()}>Save project defaults</Button>
      </div>
    </>
  );
  return (
    <Card title="New projects · Work" footer={workActions}>
      <div className="settings-section">
        <h3 className="subhead">CTO</h3>
        <div className="field">
          <span className="field-label">Provider, model and effort</span>
          <div className="row orch-reviewer-model">
            <Select label="CTO provider" value={cto.harness}
              onChange={v => setCto({ ...cto, harness: v as 'claude_code' | 'codex', model: '', effort: 'high' })}
              options={[{ value: 'claude_code', label: 'Claude' }, { value: 'codex', label: 'GPT (Codex)' }]} />
            <ModelPicker provider={cto.harness === 'codex' ? 'chatgpt' : 'claude-cli'} model={cto.model} effort={cto.effort as Effort} layout="compact"
              onChange={(model, effort) => setCto({ ...cto, model, effort: effort ?? 'high' })} />
          </div>
          <span className="field-hint">{cto.harness === 'codex' ? 'Runs on your ChatGPT plan through Codex app-server.' : 'Runs on Claude Code with efforts low to max.'}</span>
        </div>
      </div>
      <OrchSettingsFields form={form} onChange={setForm} />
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
      <p className="hint">Every shortcut the app handles. This list is generated from the same registry the key handlers use.</p>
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
        <p className="field-hint">Everything stays on this Mac: discussions, documents, knowledge, settings and agent transcripts. Sign-in tokens and keys are in the macOS Keychain, not in this folder.</p>
      </Card>
      <Card title="Backups">
        <p className="hint">A backup is a complete copy of the database, written by SQLite while the app keeps running.</p>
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
