import { useEffect, useState } from 'react';
import { ApiError, api, type NewParticipant } from '../api.ts';
import { attempt, loadUsage, createProject, createDesignDiscussion, getState, groupsOf, lastModelFor, loadGroups, newDiscussion, refreshGroup, refreshProviders, rememberModel, selectGroup, setState, toast, useStore } from '../store.ts';
import type { DefaultsProvider, Effort, Mode, ModelCatalog, OpenRouterAccountView, Participant } from '../types.ts';
import { EFFORT_LABEL, LIMIT_RESET_LABEL, MODE_DESC, MODE_LABEL, PALETTE, ROLE_PRESETS, defaultDiscussionName, participantFill, planLabel, providerLabel, usd } from '../lib.ts';
import { Avatar, Button, Checkbox, Dialog, Field, Select, Status, Stepper, Tabs, confirmAction, type ListOption, SectionHeader, OptionCard } from '../ui/index.ts';

// ------------------------------------------------------------------ catalogs

const catalogCache = new Map<string, Promise<ModelCatalog>>();
function useCatalog(provider: string | undefined, refreshKey = 0) {
  const [cat, setCat] = useState<ModelCatalog | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!provider) return;
    let live = true;
    setErr(null);
    const key = provider;
    if (refreshKey || !catalogCache.has(key)) catalogCache.set(key, api.models(provider, refreshKey > 0));
    catalogCache.get(key)!.then(c => { if (live) setCat(c); }).catch(e => { catalogCache.delete(key); if (live) { setCat(null); setErr((e as Error).message); } });
    return () => { live = false; };
  }, [provider, refreshKey]);
  return { cat, err };
}

const ALL_EFFORTS: Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const DEFAULT_EFFORT = '__default';
const FIRST = '__first';
const MODE_OPTIONS: ListOption<Mode>[] = (['manual', 'auto', 'settle'] as Mode[]).map(m => ({ value: m, label: MODE_LABEL[m], description: MODE_DESC[m] }));

/**
 * Model + effort selects. No automatic choice: the caller supplies the value (e.g. the owner's last-used model), and an
 * empty model shows "Choose a model". Effort defaults to what the provider reports as the model's default, else none.
 * layout: 'full' (dialogs; with the catalog source and refresh), 'compact' (side by side), 'stack' (popovers).
 */
/** Shown wherever the tool-round limit is set. */
export const TOOL_ROUNDS_HINT = 'How many rounds of tool calls (reading, editing the document, updating the roadmap) one GPT or OpenRouter reply may make before it stops. Claude runs its own tool loop.';

export function ModelPicker({ provider, model, effort, onChange, compact, layout }: {
  provider: string; model: string; effort: Effort | null; onChange: (model: string, effort: Effort | null) => void;
  compact?: boolean; layout?: 'full' | 'compact' | 'stack';
}) {
  const mode = layout ?? (compact ? 'compact' : 'full');
  const [refresh, setRefresh] = useState(0);
  const { cat, err } = useCatalog(provider, refresh);
  const info = cat?.models.find(m => m.id === model);
  const effortsKnown = !!info?.efforts;
  const effortValues = info?.efforts ?? (model ? ALL_EFFORTS : []);
  const modelOptions: ListOption[] = [
    ...(model && !cat?.models.some(m => m.id === model) ? [{ value: model, label: model, secondary: cat ? 'not in the current list' : undefined }] : []),
    ...(cat?.models ?? []).map(m => ({
      value: m.id, label: m.displayName, text: m.displayName,
      secondary: m.displayName !== m.id ? m.id : undefined,
      description: m.notes?.length ? m.notes.join(' ') : undefined,
    })),
  ];
  const effortOptions: ListOption[] = [
    { value: DEFAULT_EFFORT, label: 'Provider default' },
    ...effortValues.map(x => ({ value: x, label: EFFORT_LABEL[x] ?? x, secondary: effortsKnown ? undefined : 'untested' })),
  ];
  const modelHint = err ? <span className="error-text">Couldn't load models: {err}</span>
    : mode !== 'full' ? undefined
      : cat ? <>{cat.source === 'static-fallback' ? 'From a built-in list (the provider did not report its models). ' : `Fetched from the provider ${new Date(cat.fetchedAt).toLocaleString()}. `}
        <Button size="sm" onClick={() => setRefresh(r => r + 1)}>Refresh</Button></> : 'Loading models…';
  return (
    <div className={`model-picker is-${mode}`}>
      <Field label="Model" hint={modelHint}>
        <Select label="Model" value={model || null} options={modelOptions} placeholder={cat ? 'Choose a model…' : 'Loading models…'}
          showSecondary={mode !== 'compact'} mono
          onChange={id => {
            const m = cat?.models.find(x => x.id === id);
            onChange(id, m?.efforts ? (m.efforts.includes(effort as Effort) ? effort : m.defaultEffort ?? null) : null);
          }} />
      </Field>
      <Field label="Reasoning effort" hint={model && !effortsKnown && info && mode !== 'compact'
        ? 'Not yet tested with this provider. It is sent as chosen; if unsupported, the turn fails with a clear message.' : undefined}>
        <Select label="Reasoning effort" value={effort ?? DEFAULT_EFFORT} options={effortOptions} disabled={!model}
          onChange={v => onChange(model, v === DEFAULT_EFFORT ? null : v as Effort)} />
      </Field>
    </div>
  );
}

// ------------------------------------------------------------------ project

export function CreateProjectDialog({ onClose, onCreated }: { onClose: () => void; onCreated?: (projectId: string) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim()) return;
    setBusy(true);
    // The new project becomes the active one at once.
    const p = await attempt(() => createProject({ name: name.trim(), description }));
    setBusy(false);
    if (!p) return;
    if (onCreated) onCreated(p.id); else onClose();
  };
  return (
    <Dialog title="New project" onClose={onClose} footer={<>
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!name.trim() || busy} onClick={() => void submit()}>Create project</Button>
    </>}>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} placeholder="Learning Platform" maxLength={200} /></Field>
        <Field label="Description" hint="Shared with every participant as part of the project briefing.">
          <textarea rows={4} value={description} onChange={e => setDescription(e.target.value)} placeholder="What is this product or initiative?" />
        </Field>
      </form>
    </Dialog>
  );
}

// ------------------------------------------------------------------ group

interface Draft extends NewParticipant { key: string; preset: string; customize: boolean }

function draftFor(provider: string, i: number, preset: string, name?: string): Draft {
  const pr = ROLE_PRESETS[preset];
  // Settings → Defaults first (an explicit choice); otherwise the model the owner last chose for this provider.
  const preset_ = getState().settings?.defaults.discussions.models[provider as DefaultsProvider];
  const last = preset_ ?? (provider ? lastModelFor(provider) : null);
  return {
    key: crypto.randomUUID(), name: name ?? (provider === 'chatgpt' ? 'GPT' : provider === 'claude-cli' ? 'Claude' : `Agent${i + 1}`), provider,
    // E1: preselect only the default model or the one the owner last chose for this provider; otherwise "Choose a model".
    model: last?.model ?? '', effort: last?.effort ?? null,
    roleTitle: pr?.title ?? '', rolePrompt: pr?.prompt ?? '', color: PALETTE[i % PALETTE.length], preset: pr ? preset : 'custom', customize: false,
  };
}

type TemplateId = 'product' | 'critical' | 'blank';
const TEMPLATES: { id: TemplateId; title: string; desc: string; participants: { provider: string; preset: string; name: string }[] }[] = [
  { id: 'product', title: 'Product team', desc: 'GPT as Product Manager + Claude as Technical Lead',
    participants: [{ provider: 'chatgpt', preset: 'pm', name: 'GPT' }, { provider: 'claude-cli', preset: 'tl', name: 'Claude' }] },
  { id: 'critical', title: 'Critical review', desc: 'GPT as Product Manager + Claude as Critical Reviewer',
    participants: [{ provider: 'chatgpt', preset: 'pm', name: 'GPT' }, { provider: 'claude-cli', preset: 'critic', name: 'Claude' }] },
  { id: 'blank', title: 'Blank', desc: 'Choose participants and roles yourself', participants: [] },
];

export function CreateGroupDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const providers = useStore(s => s.providers);
  // Groups are always created in the active project (the one this dialog was opened from).
  const project = projectId;
  const projectName = useStore(s => s.projects.find(p => p.id === projectId)?.name);
  // Settings → Defaults → New group chats (copied into this form; the server applies the same defaults).
  const defaults = useStore(s => s.settings?.defaults.discussions);
  const [template, setTemplate] = useState<TemplateId>(defaults?.template ?? 'product');
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [mode, setMode] = useState<Mode>(defaults?.mode ?? 'manual');
  const [autoLimit, setAutoLimit] = useState(defaults?.autoLimit ?? 4);
  const [groupCustom, setGroupCustom] = useState(false);
  const [busy, setBusy] = useState(false);
  const fromTemplate = (id: TemplateId) => TEMPLATES.find(t => t.id === id)!.participants.map((p, i) => draftFor(p.provider, i, p.preset, p.name));
  const [drafts, setDrafts] = useState<Draft[]>(() => fromTemplate(defaults?.template ?? 'product'));
  useEffect(() => { if (!providers.length) void refreshProviders(); }, [providers.length]);
  const pick = (id: TemplateId) => { setTemplate(id); setDrafts(fromTemplate(id)); };

  const patch = (key: string, p: Partial<Draft>) => setDrafts(ds => ds.map(d => d.key === key ? { ...d, ...p } : d));
  const handles = drafts.map(d => (d.handle || d.name).replace(/[^A-Za-z0-9_-]/g, '').toLowerCase());
  const dupHandle = handles.some((h, i) => handles.indexOf(h) !== i);
  const configured = new Set(providers.map(p => p.provider));
  const missingProvider = drafts.some(d => !configured.has(d.provider as never));
  const valid = name.trim() && drafts.length > 0 && drafts.every(d => d.name.trim() && d.provider && d.model) && !dupHandle && !missingProvider;
  const needsModel = drafts.some(d => !d.model);

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    const view = await attempt(() => api.createGroup(project, {
      name: name.trim(), defaultMode: mode, autoLimit, settleCeiling: defaults?.settleCeiling, maxToolRounds: defaults?.maxToolRounds, topic,
      participants: drafts.map(({ key: _k, preset: _p, customize: _c, ...d }) => d),
    }));
    setBusy(false);
    if (!view) return;
    for (const d of drafts) rememberModel(d.provider, d.model, d.effort);
    await loadGroups(project);
    await selectGroup(view.group.id);
    onClose();
  };

  return (
    <Dialog size="lg" title="New group chat" onClose={onClose} footer={<>
      {dupHandle ? <span className="error-text">Each participant needs a unique name.</span>
        : missingProvider ? <span className="error-text">A participant uses a provider that isn't available. Change it under Customize.</span>
          : needsModel ? <span className="hint">Choose a model for each participant.</span> : null}
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!valid || busy} onClick={() => void submit()}>Create group</Button>
    </>}>
      <div className="template-cards" role="radiogroup" aria-label="Template">
        {TEMPLATES.map(t => (
          <OptionCard key={t.id} checked={template === t.id} className="template-card" onClick={() => pick(t.id)}>
            <strong>{t.title}</strong><span>{t.desc}</span>
          </OptionCard>
        ))}
      </div>
      <Field label="Group name" hint={projectName ? `In ${projectName}` : undefined}>
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Architecture" maxLength={200} />
      </Field>
      <Field label="First discussion topic (optional)" hint="Left empty, the discussion is named with the date and time.">
        <input value={topic} onChange={e => setTopic(e.target.value)} placeholder={defaultDiscussionName()} />
      </Field>

      <SectionHeader title="Participants" />
      {providers.length === 0 && <p className="hint">No providers available. Check them in Settings → Accounts.</p>}
      {drafts.map(d => (
        <div key={d.key} className="participant-row">
          <div className="participant-row-head">
            <Avatar name={d.name || '?'} color={d.color} size={26} />
            <div className="participant-row-name">
              <strong>{d.name || 'Participant'}</strong>
              <span className="meta-line"><span>{d.roleTitle || 'No role'}</span><span>{providerLabel(d.provider)}{configured.has(d.provider as never) ? '' : ' (not available)'}</span></span>
            </div>
            <Button variant="more" size="sm" aria-expanded={d.customize} onClick={() => patch(d.key, { customize: !d.customize })}>
              {d.customize ? 'Hide details' : 'Customize'}
            </Button>
          </div>
          {d.provider && configured.has(d.provider as never) && (
            <ModelPicker compact provider={d.provider} model={d.model} effort={d.effort} onChange={(model, effort) => patch(d.key, { model, effort })} />
          )}
          {d.customize && (
            <div className="customize">
              <div className="grid-3">
                <Field label="Name" hint={`Addressed as @${(d.handle || d.name).replace(/[^A-Za-z0-9_-]/g, '')}`}>
                  <input value={d.name} onChange={e => patch(d.key, { name: e.target.value })} maxLength={60} />
                </Field>
                <Field label="Provider">
                  <Select label="Provider" value={d.provider} onChange={v => {
                    const last = lastModelFor(v);
                    patch(d.key, { provider: v, model: last?.model ?? '', effort: last?.effort ?? null });
                  }} options={[
                    ...(!configured.has(d.provider as never) ? [{ value: d.provider, label: providerLabel(d.provider), secondary: 'not available' }] : []),
                    ...providers.map(p => ({ value: p.provider, label: providerLabel(p.provider), secondary: p.ready ? undefined : 'not ready' })),
                  ]} />
                </Field>
                <Field label="Color">
                  <div className="swatches">
                    {PALETTE.map(c => (
                      // ui-allow: button, style — a colour swatch is the participant colour itself (dynamic data), not a role the primitives cover.
                      <button key={c} type="button" className={`swatch${c === d.color ? ' on' : ''}`} style={{ background: participantFill(c) }}
                        aria-pressed={c === d.color} onClick={() => patch(d.key, { color: c })} aria-label={`Color ${c}`} />
                    ))}
                  </div>
                </Field>
              </div>
              <div className="grid-2">
                <Field label="Role preset">
                  <Select label="Role preset" value={d.preset} onChange={v => {
                    const pr = ROLE_PRESETS[v];
                    patch(d.key, pr ? { preset: v, roleTitle: pr.title, rolePrompt: pr.prompt } : { preset: 'custom' });
                  }} options={[
                    { value: 'pm', label: 'Product Manager' }, { value: 'tl', label: 'Technical Lead' },
                    { value: 'critic', label: 'Critical Reviewer' }, { value: 'custom', label: 'Custom' },
                  ]} />
                </Field>
                <Field label="Role title"><input value={d.roleTitle} onChange={e => patch(d.key, { roleTitle: e.target.value, preset: 'custom' })} maxLength={100} /></Field>
              </div>
              <Field label="Role instructions"><textarea rows={5} value={d.rolePrompt} onChange={e => patch(d.key, { rolePrompt: e.target.value, preset: 'custom' })} /></Field>
              {drafts.length > 1 && <Button variant="danger" size="sm" onClick={() => setDrafts(ds => ds.filter(x => x.key !== d.key))}>Remove participant</Button>}
            </div>
          )}
        </div>
      ))}
      {providers.length > 0 && (
        <Button size="sm" onClick={() => setDrafts(ds => [...ds, { ...draftFor(providers[0].provider, ds.length, 'custom', ''), customize: true }])}>
          + Add participant
        </Button>
      )}

      <div className="group-custom">
        <Button variant="more" size="sm" aria-expanded={groupCustom} onClick={() => setGroupCustom(v => !v)}>
          {groupCustom ? 'Hide discussion defaults' : `Customize discussion defaults (${MODE_LABEL[mode]}${mode === 'auto' ? `, ${autoLimit} turns` : ''})`}
        </Button>
        {groupCustom && (
          <div className="grid-2">
            <Field label="Default discussion mode" hint={MODE_DESC[mode]}>
              <Select label="Default discussion mode" value={mode} onChange={setMode} options={MODE_OPTIONS} />
            </Field>
            <Field label="Automatic turns per message" hint={`Used by “${MODE_LABEL.auto}”; enforced by the app.`}>
              <Stepper label="Automatic turns per message" value={autoLimit} min={0} max={50} onChange={setAutoLimit} />
            </Field>
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ settings

/** `participantId`: open on that participant's card with its role title focused ("Edit role…" in the participant popover). */
export function GroupSettingsDialog({ onClose, participantId }: { onClose: () => void; participantId?: string }) {
  const groupView = useStore(s => s.groupView);
  const view = useStore(s => s.discussionView);
  const [tab, setTab] = useState<'participants' | 'discussion' | 'group'>('participants');
  useEffect(() => {
    if (!participantId) return;
    const card = document.getElementById(`participant-${participantId}`);
    card?.scrollIntoView({ block: 'start' });
    card?.querySelector<HTMLInputElement>('[data-role-title]')?.focus({ preventScroll: true });
  }, [participantId]);
  if (!groupView) return null;
  const g = groupView.group;
  return (
    <Dialog size="lg" label="Group settings" title={<>Group settings<span className="dialog-sub">{g.name}</span></>} onClose={onClose}>
      <Tabs label="Settings sections" value={tab} onChange={setTab} items={[
        { id: 'participants', label: 'Participants' }, { id: 'discussion', label: 'This discussion' }, { id: 'group', label: 'Group defaults' },
      ]} />
      {tab === 'participants' && groupView.participants.map(p => <ParticipantEditor key={p.id} p={p} />)}
      {tab === 'participants' && <AddParticipant groupId={g.id} />}
      {tab === 'discussion' && view && (
        <div className="form-stack">
          <p className="hint">Temporarily use a different model or effort in this discussion only. Changing a Claude participant's settings starts a new native session with a catch-up of the discussion.</p>
          {groupView.participants.filter(p => p.active).map(p => <OverrideEditor key={p.id} p={p} discussionId={view.discussion.id} override={view.discussion.overrides[p.id]} />)}
        </div>
      )}
      {tab === 'group' && <GroupDefaults />}
    </Dialog>
  );
}

function ParticipantEditor({ p }: { p: Participant }) {
  const [d, setD] = useState({ name: p.name, model: p.model, effort: p.effort, roleTitle: p.roleTitle, rolePrompt: p.rolePrompt, color: p.color, active: p.active });
  const dirty = JSON.stringify(d) !== JSON.stringify({ name: p.name, model: p.model, effort: p.effort, roleTitle: p.roleTitle, rolePrompt: p.rolePrompt, color: p.color, active: p.active });
  const save = async () => {
    const ok = await attempt(() => api.updateParticipant(p.id, d));
    if (ok) { rememberModel(p.provider, d.model, d.effort); await refreshGroup(); toast('Saved', 'info'); }
  };
  return (
    <fieldset className="participant-card" id={`participant-${p.id}`}>
      <legend><Avatar name={d.name} color={d.color} size={22} /><span>{d.name}</span><span className="meta-line"><span>@{p.handle}</span><span>{providerLabel(p.provider)}</span></span></legend>
      <div className="grid-2">
        <Field label="Name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
        <Field label="Role title"><input data-role-title value={d.roleTitle} onChange={e => setD({ ...d, roleTitle: e.target.value })} /></Field>
      </div>
      <ModelPicker provider={p.provider} model={d.model} effort={d.effort} onChange={(model, effort) => setD(x => ({ ...x, model, effort }))} />
      <Field label="Role instructions"><textarea rows={4} value={d.rolePrompt} onChange={e => setD({ ...d, rolePrompt: e.target.value })} /></Field>
      <div className="row">
        <Checkbox label="Active in this group" checked={d.active} onChange={e => setD({ ...d, active: e.target.checked })} />
        <span className="spacer" />
        <Button size="sm" disabled={!dirty} onClick={() => void save()}>Save changes</Button>
      </div>
    </fieldset>
  );
}

function AddParticipant({ groupId }: { groupId: string }) {
  const providers = useStore(s => s.providers);
  const [open, setOpen] = useState(false);
  const [d, setD] = useState<Draft | null>(null);
  if (!open) return <Button size="sm" onClick={() => { setD(draftFor(providers[0]?.provider ?? 'chatgpt', getState().groupView?.participants.length ?? 2, 'pm')); setOpen(true); }}>+ Add participant</Button>;
  if (!d) return null;
  return (
    <fieldset className="participant-card">
      <legend>New participant</legend>
      <div className="grid-2">
        <Field label="Name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
        <Field label="Provider">
          <Select label="Provider" value={d.provider} onChange={v => setD({ ...d, provider: v, model: '', effort: null })}
            options={providers.map(p => ({ value: p.provider, label: providerLabel(p.provider), secondary: p.ready ? undefined : 'not ready' }))} />
        </Field>
      </div>
      <ModelPicker provider={d.provider} model={d.model} effort={d.effort} onChange={(model, effort) => setD(x => x && ({ ...x, model, effort }))} />
      <Field label="Role title"><input value={d.roleTitle} onChange={e => setD({ ...d, roleTitle: e.target.value })} /></Field>
      <Field label="Role instructions"><textarea rows={4} value={d.rolePrompt} onChange={e => setD({ ...d, rolePrompt: e.target.value })} /></Field>
      <div className="row">
        <Button size="sm" onClick={() => setOpen(false)}>Cancel</Button>
        <span className="spacer" />
        <Button variant="primary" size="sm" disabled={!d.name.trim() || !d.model} onClick={async () => {
          const { key: _k, preset: _p, customize: _c, ...body } = d;
          const ok = await attempt(() => api.addParticipant(groupId, body));
          if (ok) { rememberModel(body.provider, body.model, body.effort); await refreshGroup(); setOpen(false); }
        }}>Add</Button>
      </div>
    </fieldset>
  );
}

function OverrideEditor({ p, discussionId, override }: { p: Participant; discussionId: string; override?: { model?: string; effort?: Effort | null } }) {
  const [on, setOn] = useState(!!override);
  const [model, setModel] = useState(override?.model ?? p.model);
  const [effort, setEffort] = useState<Effort | null>(override && 'effort' in override ? override.effort ?? null : p.effort);
  return (
    <fieldset className="participant-card">
      <legend><Avatar name={p.name} color={p.color} size={20} /><span>{p.name}</span><span className="meta-line"><span>Group default: {p.model}{p.effort ? `, ${p.effort} effort` : ''}</span></span></legend>
      <Checkbox label="Use different settings in this discussion" checked={on} onChange={async e => {
        setOn(e.target.checked);
        if (!e.target.checked && override) await attempt(() => api.clearOverride(discussionId, p.id));
      }} />
      {on && <>
        <ModelPicker provider={p.provider} model={model} effort={effort} onChange={(m, ef) => { setModel(m); setEffort(ef); }} />
        <Button variant="primary" size="sm" onClick={() => void attempt(async () => {
          await api.setOverride(discussionId, p.id, { model, effort });
          toast('Saved. It applies from the next turn.', 'info');
        })}>Save for this discussion</Button>
      </>}
    </fieldset>
  );
}

function GroupDefaults() {
  const groupView = useStore(s => s.groupView)!;
  const g = groupView.group;
  const [d, setD] = useState({ name: g.name, instructions: g.instructions, defaultMode: g.defaultMode, autoLimit: g.autoLimit,
    settleCeiling: g.settleCeiling, defaultRoute: g.defaultRoute, synthesizerId: g.synthesizerId ?? '', maxToolRounds: g.maxToolRounds });
  const people = groupView.participants.filter(p => p.active);
  const save = async () => {
    const ok = await attempt(() => api.updateGroup(g.id, { ...d, synthesizerId: d.synthesizerId || null }));
    if (ok) { setState({ groupView: ok }); await loadGroups(g.projectId); toast('Saved', 'info'); }
  };
  return (
    <div className="form-stack">
      <Field label="Group name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
      <Field label="Group instructions" hint="Standing instructions every participant in this group receives.">
        <textarea rows={4} value={d.instructions} onChange={e => setD({ ...d, instructions: e.target.value })} />
      </Field>
      <div className="grid-2">
        <Field label="Messages without an @mention go to">
          <Select label="Messages without an @mention go to" value={d.defaultRoute} onChange={v => setD({ ...d, defaultRoute: v })} options={[
            { value: 'last', label: 'Whoever I addressed last' }, { value: 'all', label: 'Everyone' },
            ...people.map(p => ({ value: `participant:${p.id}`, label: `Always ${p.name}` })),
          ]} />
        </Field>
        <Field label="Wrap-up synthesis written by">
          <Select label="Wrap-up synthesis written by" value={d.synthesizerId || FIRST} onChange={v => setD({ ...d, synthesizerId: v === FIRST ? '' : v })} options={[
            { value: FIRST, label: 'First participant', secondary: people[0]?.name },
            ...people.map(p => ({ value: p.id, label: p.name })),
          ]} />
        </Field>
      </div>
      <div className="grid-3">
        <Field label="Default mode for new discussions">
          <Select label="Default mode for new discussions" value={d.defaultMode} onChange={v => setD({ ...d, defaultMode: v })} options={MODE_OPTIONS} />
        </Field>
        <Field label={`“${MODE_LABEL.auto}” turn limit`}><Stepper label="Automatic turn limit" value={d.autoLimit} min={0} max={50} onChange={n => setD({ ...d, autoLimit: n })} /></Field>
        <Field label={`“${MODE_LABEL.settle}” maximum turns`}><Stepper label="Maximum automatic turns" value={d.settleCeiling} min={1} max={100} onChange={n => setD({ ...d, settleCeiling: n })} /></Field>
      </div>
      <Field label="Tool rounds per reply" hint={TOOL_ROUNDS_HINT}>
        <Stepper label="Tool rounds per reply" value={d.maxToolRounds} min={1} max={500} onChange={n => setD({ ...d, maxToolRounds: n })} />
      </Field>
      <div className="row"><span className="spacer" /><Button variant="primary" onClick={() => void save()}>Save group settings</Button></div>
    </div>
  );
}

// ------------------------------------------------------------------ providers

/**
 * Settings → Accounts: the providers the app runs on, each with its sign-in or key. ChatGPT signs in here; Claude
 * Code is your own CLI login (its version and billing source are checked on every run); OpenRouter keys are optional.
 */
export function AccountsPanel() {
  const providers = useStore(s => s.providers);
  // Plan names come from the usage snapshot (explicit provider fields; never guessed).
  const limits = useStore(s => s.usage?.limits);
  useEffect(() => { if (!getState().usage) void loadUsage(); }, []);
  const planOf = (provider: string) => provider === 'claude-cli' ? planLabel('claude', limits?.claude?.plan)
    : provider === 'chatgpt' ? planLabel('chatgpt', limits?.chatgpt?.plan) : null;
  const [polling, setPolling] = useState(false);
  useEffect(() => { void refreshProviders(); }, []);
  useEffect(() => {
    if (!polling) return;
    const t = setInterval(() => void refreshProviders(), 2000);
    const stop = setTimeout(() => setPolling(false), 5 * 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [polling]);
  useEffect(() => {
    if (polling && providers.find(p => p.provider === 'chatgpt')?.ready) { setPolling(false); toast('Signed in with ChatGPT', 'info'); }
  }, [providers, polling]);

  return (
    <div className="accounts">
      <p className="hint">Models run on your existing subscriptions. The app never falls back to paid API billing or to another model.</p>
      <ul className="provider-list">
        {providers.map(p => (
          <li key={p.provider} className={`provider-row${p.provider === 'openrouter' ? ' has-settings' : ''}`}>
            <div className="provider-info">
              <span className="provider-name"><strong>{providerLabel(p.provider)}</strong>
                {planOf(p.provider) && <span className="provider-plan">{planOf(p.provider)} plan</span>}
                {p.ready ? <Status kind="approved" dot>Ready</Status> : <Status kind="review" dot>Not ready</Status>}</span>
              <span className="meta-line">{p.ready ? <>{p.account && <span>{p.account}</span>}{p.detail && <span>{p.detail}</span>}</> : <span>{p.detail ?? 'Not ready'}</span>}</span>
              {p.provider === 'claude-cli' && <span className="field-hint">Your Claude Code login. Every run checks that it bills your Claude plan, never an API key.</span>}
            </div>
            {p.provider === 'chatgpt' && (p.ready
              ? <Button size="sm" onClick={() => void attempt(async () => { await api.signOut('chatgpt'); await refreshProviders(); })}>Sign out</Button>
              : <Button variant="primary" size="sm" onClick={() => void attempt(async () => {
                const { authorizeUrl } = await api.signIn('chatgpt');
                window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
                setPolling(true);
              })}>{polling ? 'Waiting for sign-in…' : 'Sign in with ChatGPT'}</Button>)}
            {p.provider === 'openrouter' && <OpenRouterSettings />}
          </li>
        ))}
        {providers.length === 0 && <li className="hint">No providers are configured on the server.</li>}
      </ul>
      <Button size="sm" onClick={() => void refreshProviders()}>Check again</Button>
    </div>
  );
}

/** Optional OpenRouter keys. Keys are sent to the server once and never shown back; the server validates them with OpenRouter. */
function OpenRouterSettings() {
  const [account, setAccount] = useState<OpenRouterAccountView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const load = async () => {
    try { setAccount(await api.openrouterAccount()); }
    catch (e) { if (e instanceof ApiError && e.status === 404) setUnavailable(true); else toast((e as Error).message); }
  };
  useEffect(() => { void load(); }, []);
  if (unavailable || !account) return null;
  const changed = async () => { await load(); await refreshProviders(); void loadUsage(); };
  const k = account.keyStatus;
  return (
    <section className="or-settings" aria-label="OpenRouter keys">
      <p className="hint">Optional, pay-as-you-go. Used only by participants you set to OpenRouter. The app never tops up credits, checks your key's limit before every request, and never switches models.</p>
      <KeyForm label="API key" placeholder="sk-or-v1-…" has={account.hasKey} error={account.keyError}
        summary={k ? <>{k.label && <span>{k.label}</span>}<span>{k.limit != null ? `limit ${usd(k.limit)}${k.limitReset ? ` ${LIMIT_RESET_LABEL[k.limitReset] ?? `(${k.limitReset})`}` : ''}, ${usd(k.limitRemaining)} left` : 'no spending limit on this key'}</span></> : null}
        onSave={async v => { await api.setOpenRouterKey(v); await changed(); toast('OpenRouter key saved', 'info'); }}
        onRemove={async () => { await api.removeOpenRouterKey(); await changed(); toast('OpenRouter key removed', 'info'); }}
        hint="Create one at openrouter.ai/keys. Set a spending limit on the key there for a hard cap." />
      <KeyForm label="Management key (optional)" placeholder="sk-or-v1-…" has={account.hasManagementKey} error={account.creditsError}
        summary={account.credits ? <span>account credits: {usd(account.credits.totalCredits)} purchased, {usd(account.credits.totalUsage)} used</span> : null}
        onSave={async v => { await api.setOpenRouterManagementKey(v); await changed(); toast('Management key saved', 'info'); }}
        onRemove={async () => { await api.removeOpenRouterManagementKey(); await changed(); toast('Management key removed', 'info'); }}
        hint="Only needed to show your total credit balance in Usage. It is never used for requests." />
    </section>
  );
}

function KeyForm({ label, placeholder, has, error, summary, onSave, onRemove, hint }: {
  label: string; placeholder: string; has: boolean; error?: string | null; summary: React.ReactNode | null;
  onSave: (v: string) => Promise<void>; onRemove: () => Promise<void>; hint: string;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const save = async () => {
    if (!value.trim()) return;
    setBusy(true); setSaveError(null);
    try { await onSave(value.trim()); setValue(''); setEditing(false); }
    catch (e) { setSaveError((e as Error).message); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!await confirmAction({ title: `Remove the OpenRouter ${label.toLowerCase().replace(' (optional)', '')}?`, confirmLabel: 'Remove', danger: true,
      body: 'It is deleted from this Mac\'s Keychain. Participants set to OpenRouter stop working until you add a key again.' })) return;
    setBusy(true);
    try { await onRemove(); } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="key-form">
      {has && !editing ? (
        <div className="key-row">
          <div className="provider-info">
            <span className="provider-name"><strong>{label}</strong><Status kind={error ? 'error' : 'approved'} dot>{error ? 'Problem' : 'Saved'}</Status></span>
            <span className="meta-line">{error ? <span>{error}</span> : summary}</span>
          </div>
          <span className="key-actions">
            <Button size="sm" onClick={() => setEditing(true)} disabled={busy}>Replace</Button>
            <Button variant="danger" size="sm" onClick={() => void remove()} disabled={busy}>Remove</Button>
          </span>
        </div>
      ) : (
        <form className="key-edit" onSubmit={e => { e.preventDefault(); void save(); }}>
          <Field label={label} hint={hint} error={saveError}>
            <input type="password" value={value} onChange={e => setValue(e.target.value)} placeholder={placeholder} autoComplete="off" spellCheck={false} />
          </Field>
          <span className="key-actions">
            {has && <Button size="sm" onClick={() => { setEditing(false); setValue(''); setSaveError(null); }}>Cancel</Button>}
            <Button size="sm" type="submit" loading={busy} disabled={!value.trim()}>{has ? 'Save new key' : 'Save key'}</Button>
          </span>
        </form>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ discussion

/** A3: starting a discussion asks for a topic; left empty, the server names it with the date and time. */
export function NewDiscussionDialog({ onClose }: { onClose: () => void }) {
  const [topic, setTopic] = useState('');
  const [busy, setBusy] = useState(false);
  const [placeholder] = useState(() => defaultDiscussionName());
  const submit = async () => {
    setBusy(true);
    await newDiscussion(topic.trim());
    setBusy(false);
    onClose();
  };
  return (
    <Dialog title="New discussion" onClose={onClose} footer={<>
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={busy} onClick={() => void submit()}>Start discussion</Button>
    </>}>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <Field label="Topic (optional)" hint="Left empty, the discussion is named with the date and time. Each discussion starts fresh model sessions with the project briefing.">
          <input value={topic} onChange={e => setTopic(e.target.value)} placeholder={placeholder} maxLength={300} />
        </Field>
      </form>
    </Dialog>
  );
}

/**
 * A new design discussion (Design stage): the UI/UX designer (Claude, per the project's designer setting) plus any of the
 * product manager / tech lead etc. from the most recently active Define group chat, copied in.
 */
export function NewDesignDiscussionDialog({ onClose }: { onClose: () => void }) {
  const projectId = useStore(s => s.activeProjectId)!;
  const defineGroup = useStore(s => groupsOf(projectId, 'define', s)[0]);
  const [people, setPeople] = useState<Participant[]>([]);
  const [include, setInclude] = useState<Record<string, boolean>>({});
  const [name, setName] = useState('Design');
  const [topic, setTopic] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!defineGroup) return;
    void attempt(async () => {
      const v = await api.group(defineGroup.id);
      const active = v.participants.filter(p => p.active);
      setPeople(active);
      setInclude(Object.fromEntries(active.map(p => [p.id, true])));
    });
  }, [defineGroup?.id]);
  const submit = async () => {
    setBusy(true);
    const ok = await attempt(async () => { await createDesignDiscussion({ name: name.trim() || 'Design', topic: topic.trim(),
      includeParticipantIds: people.filter(p => include[p.id]).map(p => p.id) }); return true; });
    setBusy(false);
    if (ok !== undefined) onClose();
  };
  return (
    <Dialog title="New design discussion" onClose={onClose} footer={<>
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={busy} onClick={() => void submit()}>Start design discussion</Button>
    </>}>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <p className="field-hint">The UI/UX designer (Claude) works from your approved spec: flows, screens, components, states and accessibility, as a design document with mockups you can click through. You approve the design.</p>
        <Field label="Group chat name">
          <input value={name} onChange={e => setName(e.target.value)} maxLength={200} />
        </Field>
        <Field label="Topic (optional)" hint="Left empty, the discussion is named with the date and time.">
          <input value={topic} onChange={e => setTopic(e.target.value)} placeholder="Week plan screens" maxLength={300} />
        </Field>
        {people.length > 0 && (
          <fieldset className="orch-group">
            <legend className="field-label">Also invite, from “{defineGroup?.name}”</legend>
            {people.map(p => (
              <Checkbox key={p.id} label={p.name} description={[p.roleTitle, p.model].filter(Boolean).join(' · ')} checked={!!include[p.id]}
                onChange={e => setInclude(x => ({ ...x, [p.id]: e.target.checked }))} />
            ))}
          </fieldset>
        )}
      </form>
    </Dialog>
  );
}
