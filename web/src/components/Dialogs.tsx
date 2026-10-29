import { useEffect, useState } from 'react';
import { api, type NewParticipant } from '../api.ts';
import { attempt, getState, loadGroups, newDiscussion, refreshGroup, refreshProviders, selectGroup, setState, toast, useStore } from '../store.ts';
import type { Effort, Mode, ModelCatalog, Participant } from '../types.ts';
import { MODE_DESC, MODE_LABEL, PALETTE, ROLE_PRESETS, defaultDiscussionName, providerLabel } from '../lib.ts';
import { Avatar, Field, Modal } from './ui.tsx';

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

function ModelPicker({ provider, model, effort, onChange }: {
  provider: string; model: string; effort: Effort | null; onChange: (model: string, effort: Effort | null) => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const { cat, err } = useCatalog(provider, refresh);
  const info = cat?.models.find(m => m.id === model);
  useEffect(() => {
    // Pick a sensible default once the catalog arrives.
    if (cat && cat.models.length && !cat.models.some(m => m.id === model)) {
      const first = cat.models.find(m => !(m.notes ?? []).some(n => /credit/i.test(n))) ?? cat.models[0];
      onChange(first.id, first.efforts ? (first.defaultEffort ?? (first.efforts.includes('high') ? 'high' : first.efforts[0])) : null);
    }
  }, [cat]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="model-picker">
      <Field label="Model" hint={
        err ? <span className="error-text">Couldn't load models: {err}</span>
          : cat ? <>{cat.source === 'static-fallback' ? 'Source: static fallback list (provider did not report its models). ' : `Fetched from provider ${new Date(cat.fetchedAt).toLocaleString()}. `}
            <button type="button" className="link-btn small" onClick={() => setRefresh(r => r + 1)}>Refresh</button></> : 'Loading models…'}>
        <select value={model} onChange={e => {
          const m = cat?.models.find(x => x.id === e.target.value);
          onChange(e.target.value, m?.efforts ? (m.efforts.includes(effort as Effort) ? effort : m.defaultEffort ?? m.efforts[0]) : null);
        }}>
          {!cat?.models.some(m => m.id === model) && model && <option value={model}>{model} (not in current list)</option>}
          {cat?.models.map(m => <option key={m.id} value={m.id}>{m.displayName}{m.displayName !== m.id ? ` — ${m.id}` : ''}</option>)}
        </select>
      </Field>
      <Field label="Reasoning effort" hint={info && !info.efforts ? 'Effort support unknown for this model — it will be checked on first use.' : undefined}>
        <select value={effort ?? ''} onChange={e => onChange(model, (e.target.value || null) as Effort | null)} disabled={!info?.efforts}>
          <option value="">{info?.efforts ? 'Provider default' : 'Unknown'}</option>
          {(info?.efforts ?? []).map(x => <option key={x} value={x}>{x}</option>)}
        </select>
      </Field>
      {(info?.notes ?? []).length > 0 && <ul className="notes">{info!.notes!.map(n => <li key={n}>{n}</li>)}</ul>}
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
    const p = await attempt(() => api.createProject({ name: name.trim(), description }));
    setBusy(false);
    if (!p) return;
    setState(s => ({ projects: [...s.projects, p], expanded: { ...s.expanded, [p.id]: true }, groupsByProject: { ...s.groupsByProject, [p.id]: [] } }));
    if (onCreated) onCreated(p.id); else onClose();
  };
  return (
    <Modal title="New project" onClose={onClose} footer={<>
      <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
      <button type="button" className="btn primary" disabled={!name.trim() || busy} onClick={() => void submit()}>Create project</button>
    </>}>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} placeholder="Learning Platform" maxLength={200} /></Field>
        <Field label="Description" hint="Shared with every participant as part of the project briefing.">
          <textarea rows={4} value={description} onChange={e => setDescription(e.target.value)} placeholder="What is this product or initiative?" />
        </Field>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ group

interface Draft extends NewParticipant { key: string; preset: string }

function draftFor(provider: string, i: number, preset: 'pm' | 'tl'): Draft {
  const name = provider === 'chatgpt' ? 'GPT' : provider === 'claude-cli' ? 'Claude' : `Agent${i + 1}`;
  return { key: crypto.randomUUID(), name, provider, model: '', effort: null, roleTitle: ROLE_PRESETS[preset].title,
    rolePrompt: ROLE_PRESETS[preset].prompt, color: PALETTE[i % PALETTE.length], preset };
}

export function CreateGroupDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const providers = useStore(s => s.providers);
  const projects = useStore(s => s.projects);
  const [project, setProject] = useState(projectId);
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [mode, setMode] = useState<Mode>('manual');
  const [autoLimit, setAutoLimit] = useState(4);
  const [busy, setBusy] = useState(false);
  const ids = providers.map(p => p.provider);
  const [drafts, setDrafts] = useState<Draft[]>(() => {
    const gpt = ids.includes('chatgpt') ? 'chatgpt' : ids[0];
    const claude = ids.includes('claude-cli') ? 'claude-cli' : ids[1] ?? ids[0];
    return [gpt && draftFor(gpt, 0, 'pm'), claude && draftFor(claude, 1, 'tl')].filter(Boolean) as Draft[];
  });
  useEffect(() => { if (!providers.length) void refreshProviders(); }, [providers.length]);

  const patch = (key: string, p: Partial<Draft>) => setDrafts(ds => ds.map(d => d.key === key ? { ...d, ...p } : d));
  const handles = drafts.map(d => (d.handle || d.name).replace(/[^A-Za-z0-9_-]/g, '').toLowerCase());
  const dupHandle = handles.some((h, i) => handles.indexOf(h) !== i);
  const valid = name.trim() && drafts.length > 0 && drafts.every(d => d.name.trim() && d.provider && d.model) && !dupHandle;

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    const view = await attempt(() => api.createGroup(project, {
      name: name.trim(), defaultMode: mode, autoLimit, topic,
      participants: drafts.map(({ key: _k, preset: _p, ...d }) => d),
    }));
    setBusy(false);
    if (!view) return;
    await loadGroups(project);
    setState(s => ({ expanded: { ...s.expanded, [project]: true } }));
    await selectGroup(view.group.id);
    onClose();
  };

  return (
    <Modal wide title="New group chat" onClose={onClose} footer={<>
      {dupHandle && <span className="error-text">Each participant needs a unique name/handle.</span>}
      <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
      <button type="button" className="btn primary" disabled={!valid || busy} onClick={() => void submit()}>Create group</button>
    </>}>
      <div className="grid-2">
        <Field label="Group name"><input value={name} onChange={e => setName(e.target.value)} placeholder="Architecture" maxLength={200} /></Field>
        <Field label="Project">
          <select value={project} onChange={e => setProject(e.target.value)}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
      </div>
      <Field label="First discussion topic (optional)" hint="Left empty, the discussion is named with the date and time.">
        <input value={topic} onChange={e => setTopic(e.target.value)} placeholder={defaultDiscussionName()} />
      </Field>
      <div className="grid-2">
        <Field label="Default discussion mode" hint={MODE_DESC[mode]}>
          <select value={mode} onChange={e => setMode(e.target.value as Mode)}>
            {(['manual', 'auto', 'settle'] as Mode[]).map(m => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
          </select>
        </Field>
        <Field label="Automatic turns per message" hint={`Used by “${MODE_LABEL.auto}”; enforced by the app.`}>
          <input type="number" min={0} max={50} value={autoLimit} onChange={e => setAutoLimit(parseInt(e.target.value, 10) || 0)} />
        </Field>
      </div>
      <h3 className="section-title">Participants</h3>
      {providers.length === 0 && <p className="muted">No providers available. Check the Providers panel.</p>}
      {drafts.map((d, i) => (
        <fieldset key={d.key} className="participant-card">
          <legend><Avatar name={d.name || '?'} color={d.color} size={22} /> {d.name || 'Participant'}</legend>
          <div className="grid-3">
            <Field label="Name" hint={`Addressed as @${(d.handle || d.name).replace(/[^A-Za-z0-9_-]/g, '')}`}>
              <input value={d.name} onChange={e => patch(d.key, { name: e.target.value })} maxLength={60} />
            </Field>
            <Field label="Provider">
              <select value={d.provider} onChange={e => patch(d.key, { provider: e.target.value, model: '', effort: null })}>
                {providers.map(p => <option key={p.provider} value={p.provider}>{providerLabel(p.provider)}{p.ready ? '' : ' (not ready)'}</option>)}
              </select>
            </Field>
            <Field label="Color">
              <div className="swatches">
                {PALETTE.map(c => <button key={c} type="button" className={`swatch${c === d.color ? ' on' : ''}`} style={{ background: c }}
                  onClick={() => patch(d.key, { color: c })} aria-label={`Color ${c}`} />)}
              </div>
            </Field>
          </div>
          {d.provider && <ModelPicker provider={d.provider} model={d.model} effort={d.effort} onChange={(model, effort) => patch(d.key, { model, effort })} />}
          <div className="grid-2">
            <Field label="Role preset">
              <select value={d.preset} onChange={e => {
                const pr = ROLE_PRESETS[e.target.value];
                patch(d.key, pr ? { preset: e.target.value, roleTitle: pr.title, rolePrompt: pr.prompt } : { preset: 'custom' });
              }}>
                <option value="pm">Product Manager</option>
                <option value="tl">Technical Lead</option>
                <option value="critic">Critical Reviewer</option>
                <option value="custom">Custom</option>
              </select>
            </Field>
            <Field label="Role title"><input value={d.roleTitle} onChange={e => patch(d.key, { roleTitle: e.target.value, preset: 'custom' })} maxLength={100} /></Field>
          </div>
          <Field label="Role instructions"><textarea rows={5} value={d.rolePrompt} onChange={e => patch(d.key, { rolePrompt: e.target.value, preset: 'custom' })} /></Field>
          {drafts.length > 1 && <button type="button" className="link-btn small danger-text" onClick={() => setDrafts(ds => ds.filter(x => x.key !== d.key))}>Remove participant</button>}
          {i === drafts.length - 1 && <span />}
        </fieldset>
      ))}
      {providers.length > 0 && (
        <button type="button" className="btn small" onClick={() => setDrafts(ds => [...ds, draftFor(providers[0].provider, ds.length, 'pm')])}>+ Add participant</button>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------ settings

export function GroupSettingsDialog({ onClose }: { onClose: () => void }) {
  const groupView = useStore(s => s.groupView);
  const view = useStore(s => s.discussionView);
  const [tab, setTab] = useState<'participants' | 'discussion' | 'group'>('participants');
  if (!groupView) return null;
  const g = groupView.group;
  return (
    <Modal wide title={`Settings — ${g.name}`} onClose={onClose}>
      <div className="tabs" role="tablist">
        {(['participants', 'discussion', 'group'] as const).map(t => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {t === 'participants' ? 'Participants' : t === 'discussion' ? 'This discussion' : 'Group defaults'}
          </button>
        ))}
      </div>
      {tab === 'participants' && groupView.participants.map(p => <ParticipantEditor key={p.id} p={p} />)}
      {tab === 'participants' && <AddParticipant groupId={g.id} />}
      {tab === 'discussion' && view && (
        <div>
          <p className="muted small">Temporarily use a different model or effort in this discussion only. Changing a Claude participant's settings starts a new native session with a catch-up of the discussion.</p>
          {groupView.participants.filter(p => p.active).map(p => <OverrideEditor key={p.id} p={p} discussionId={view.discussion.id} override={view.discussion.overrides[p.id]} />)}
        </div>
      )}
      {tab === 'group' && <GroupDefaults />}
    </Modal>
  );
}

function ParticipantEditor({ p }: { p: Participant }) {
  const [d, setD] = useState({ name: p.name, model: p.model, effort: p.effort, roleTitle: p.roleTitle, rolePrompt: p.rolePrompt, color: p.color, active: p.active });
  const dirty = JSON.stringify(d) !== JSON.stringify({ name: p.name, model: p.model, effort: p.effort, roleTitle: p.roleTitle, rolePrompt: p.rolePrompt, color: p.color, active: p.active });
  const save = async () => {
    const ok = await attempt(() => api.updateParticipant(p.id, d));
    if (ok) { await refreshGroup(); toast('Saved', 'info'); }
  };
  return (
    <fieldset className="participant-card">
      <legend><Avatar name={d.name} color={d.color} size={22} /> {d.name} <span className="muted">@{p.handle} · {providerLabel(p.provider)}</span></legend>
      <div className="grid-2">
        <Field label="Name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
        <Field label="Role title"><input value={d.roleTitle} onChange={e => setD({ ...d, roleTitle: e.target.value })} /></Field>
      </div>
      <ModelPicker provider={p.provider} model={d.model} effort={d.effort} onChange={(model, effort) => setD(x => ({ ...x, model, effort }))} />
      <Field label="Role instructions"><textarea rows={4} value={d.rolePrompt} onChange={e => setD({ ...d, rolePrompt: e.target.value })} /></Field>
      <div className="row">
        <label className="check"><input type="checkbox" checked={d.active} onChange={e => setD({ ...d, active: e.target.checked })} /> <span>Active in this group</span></label>
        <span className="spacer" />
        <button type="button" className="btn primary small" disabled={!dirty} onClick={() => void save()}>Save</button>
      </div>
    </fieldset>
  );
}

function AddParticipant({ groupId }: { groupId: string }) {
  const providers = useStore(s => s.providers);
  const [open, setOpen] = useState(false);
  const [d, setD] = useState<Draft | null>(null);
  if (!open) return <button type="button" className="btn small" onClick={() => { setD(draftFor(providers[0]?.provider ?? 'chatgpt', getState().groupView?.participants.length ?? 2, 'pm')); setOpen(true); }}>+ Add participant</button>;
  if (!d) return null;
  return (
    <fieldset className="participant-card">
      <legend>New participant</legend>
      <div className="grid-2">
        <Field label="Name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
        <Field label="Provider">
          <select value={d.provider} onChange={e => setD({ ...d, provider: e.target.value, model: '', effort: null })}>
            {providers.map(p => <option key={p.provider} value={p.provider}>{providerLabel(p.provider)}</option>)}
          </select>
        </Field>
      </div>
      <ModelPicker provider={d.provider} model={d.model} effort={d.effort} onChange={(model, effort) => setD(x => x && ({ ...x, model, effort }))} />
      <Field label="Role title"><input value={d.roleTitle} onChange={e => setD({ ...d, roleTitle: e.target.value })} /></Field>
      <Field label="Role instructions"><textarea rows={4} value={d.rolePrompt} onChange={e => setD({ ...d, rolePrompt: e.target.value })} /></Field>
      <div className="row">
        <button type="button" className="btn ghost small" onClick={() => setOpen(false)}>Cancel</button>
        <span className="spacer" />
        <button type="button" className="btn primary small" disabled={!d.name.trim() || !d.model} onClick={async () => {
          const { key: _k, preset: _p, ...body } = d;
          const ok = await attempt(() => api.addParticipant(groupId, body));
          if (ok) { await refreshGroup(); setOpen(false); }
        }}>Add</button>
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
      <legend><Avatar name={p.name} color={p.color} size={20} /> {p.name} <span className="muted">default: {p.model}{p.effort ? ` · ${p.effort}` : ''}</span></legend>
      <label className="check"><input type="checkbox" checked={on} onChange={async e => {
        setOn(e.target.checked);
        if (!e.target.checked && override) await attempt(() => api.clearOverride(discussionId, p.id));
      }} /> <span>Override for this discussion</span></label>
      {on && <>
        <ModelPicker provider={p.provider} model={model} effort={effort} onChange={(m, ef) => { setModel(m); setEffort(ef); }} />
        <button type="button" className="btn primary small" onClick={() => void attempt(async () => {
          await api.setOverride(discussionId, p.id, { model, effort });
          toast('Override saved — applies from the next turn', 'info');
        })}>Apply override</button>
      </>}
    </fieldset>
  );
}

function GroupDefaults() {
  const groupView = useStore(s => s.groupView)!;
  const g = groupView.group;
  const [d, setD] = useState({ name: g.name, instructions: g.instructions, defaultMode: g.defaultMode, autoLimit: g.autoLimit,
    settleCeiling: g.settleCeiling, defaultRoute: g.defaultRoute, synthesizerId: g.synthesizerId ?? '' });
  const people = groupView.participants.filter(p => p.active);
  const save = async () => {
    const ok = await attempt(() => api.updateGroup(g.id, { ...d, synthesizerId: d.synthesizerId || null }));
    if (ok) { setState({ groupView: ok }); await loadGroups(g.projectId); toast('Saved', 'info'); }
  };
  return (
    <div>
      <Field label="Group name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
      <Field label="Group instructions" hint="Standing instructions every participant in this group receives.">
        <textarea rows={4} value={d.instructions} onChange={e => setD({ ...d, instructions: e.target.value })} />
      </Field>
      <div className="grid-2">
        <Field label="Messages without an @mention go to">
          <select value={d.defaultRoute} onChange={e => setD({ ...d, defaultRoute: e.target.value })}>
            <option value="last">Whoever I addressed last</option>
            <option value="all">Everyone</option>
            {people.map(p => <option key={p.id} value={`participant:${p.id}`}>Always {p.name}</option>)}
          </select>
        </Field>
        <Field label="Wrap-up synthesis written by">
          <select value={d.synthesizerId} onChange={e => setD({ ...d, synthesizerId: e.target.value })}>
            <option value="">First participant ({people[0]?.name})</option>
            {people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
      </div>
      <div className="grid-3">
        <Field label="Default mode for new discussions">
          <select value={d.defaultMode} onChange={e => setD({ ...d, defaultMode: e.target.value as Mode })}>
            {(['manual', 'auto', 'settle'] as Mode[]).map(m => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
          </select>
        </Field>
        <Field label={`“${MODE_LABEL.auto}” turn limit`}><input type="number" min={0} max={50} value={d.autoLimit} onChange={e => setD({ ...d, autoLimit: parseInt(e.target.value, 10) || 0 })} /></Field>
        <Field label={`“${MODE_LABEL.settle}” maximum turns`}><input type="number" min={1} max={100} value={d.settleCeiling} onChange={e => setD({ ...d, settleCeiling: parseInt(e.target.value, 10) || 1 })} /></Field>
      </div>
      <div className="row"><span className="spacer" /><button type="button" className="btn primary" onClick={() => void save()}>Save group settings</button></div>
    </div>
  );
}

// ------------------------------------------------------------------ providers

export function ProvidersDialog({ onClose }: { onClose: () => void }) {
  const providers = useStore(s => s.providers);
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
    <Modal title="Providers" onClose={onClose}>
      <p className="muted small">Models run on your existing subscriptions. The app never falls back to paid API billing or another model.</p>
      <ul className="provider-list">
        {providers.map(p => (
          <li key={p.provider} className="provider-row">
            <span className={`status-dot ${p.ready ? 'ok' : 'warn'}`} aria-hidden="true" />
            <div className="provider-info">
              <strong>{providerLabel(p.provider)}</strong>
              <span className="muted small">{p.ready ? `Ready${p.account ? ` · ${p.account}` : ''}` : p.detail ?? 'Not ready'}</span>
              {p.ready && p.detail && <span className="muted small">{p.detail}</span>}
            </div>
            {p.provider === 'chatgpt' && (p.ready
              ? <button type="button" className="btn small ghost" onClick={() => void attempt(async () => { await api.signOut('chatgpt'); await refreshProviders(); })}>Sign out</button>
              : <button type="button" className="btn small primary" onClick={() => void attempt(async () => {
                const { authorizeUrl } = await api.signIn('chatgpt');
                window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
                setPolling(true);
              })}>{polling ? 'Waiting for sign-in…' : 'Sign in with ChatGPT'}</button>)}
          </li>
        ))}
        {providers.length === 0 && <li className="muted">No providers are configured on the server.</li>}
      </ul>
    </Modal>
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
    <Modal title="New discussion" onClose={onClose} footer={<>
      <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
      <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>Start discussion</button>
    </>}>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <Field label="Topic (optional)" hint="Left empty, the discussion is named with the date and time. Each discussion starts fresh model sessions with the project briefing.">
          <input value={topic} onChange={e => setTopic(e.target.value)} placeholder={placeholder} maxLength={300} />
        </Field>
      </form>
    </Modal>
  );
}
