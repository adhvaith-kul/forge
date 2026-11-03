import { useEffect, useState } from 'react';
import { ApiError, api, type NewParticipant } from '../api.ts';
import { attempt, loadUsage, createProject, getState, lastModelFor, loadGroups, refreshGroup, refreshProviders, rememberModel, setState, toast, useStore } from '../store.ts';
import type { CodexAgentsView, DefaultsProvider, Effort, Mode, ModelCatalog, OpenRouterAccountView, Participant } from '../types.ts';
import { EFFORT_LABEL, LIMIT_RESET_LABEL, MODE_DESC, MODE_LABEL, PALETTE, ROLE_PRESETS, planLabel, providerLabel, usd } from '../lib.ts';
import { RoleMark, RoleIconPicker, ProjectIconPicker, Button, Checkbox, Dialog, Field, Select, Status, Stepper, Tabs, confirmAction, type ListOption, type ProjectLook } from '../ui/index.ts';
import { DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON } from '../projectIcons.ts';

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
export const TOOL_ROUNDS_HINT = 'How many rounds of tool calls (reading, editing the document, updating the roadmap) one ChatGPT or OpenRouter reply can make before it stops. Claude manages its own tool calls.';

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
        ? 'Not yet tested with this provider. If the provider does not support it, the reply fails and says why.' : undefined}>
        <Select label="Reasoning effort" value={effort ?? DEFAULT_EFFORT} options={effortOptions} disabled={!model}
          onChange={v => onChange(model, v === DEFAULT_EFFORT ? null : v as Effort)} />
      </Field>
    </div>
  );
}

// ------------------------------------------------------------------ project

export function CreateProjectDialog({ onClose, onCreated }: { onClose: () => void; onCreated?: (projectId: string) => void }) {
  const [name, setName] = useState('');
  // A folder in neutral until the owner picks another icon (never chosen from the name).
  const [look, setLook] = useState<ProjectLook>({ icon: DEFAULT_PROJECT_ICON, color: DEFAULT_PROJECT_COLOR });
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim()) return;
    setBusy(true);
    // The new project becomes the active one at once.
    const p = await attempt(() => createProject({ name: name.trim(), ...look }));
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
        {/* Only the name: the idea itself is discussed and written up in Define. */}
        <Field label="Name" hint="You'll describe and shape the idea in Define." leading={<ProjectIconPicker value={look} onChange={setLook} />}><input data-autofocus value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Recipe Planner" maxLength={200} /></Field>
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
    key: crypto.randomUUID(), name: name ?? pr?.name ?? `Agent${i + 1}`, provider,
    // E1: preselect only the default model or the one the owner last chose for this provider; otherwise "Choose a model".
    model: last?.model ?? '', effort: last?.effort ?? null,
    roleTitle: pr?.title ?? '', rolePrompt: pr?.prompt ?? '', icon: pr?.icon ?? null, color: PALETTE[i % PALETTE.length], preset: pr ? preset : 'custom', customize: false,
  };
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
    <Dialog size="lg" label="Chat settings" title={<>Chat settings<span className="dialog-sub">{g.name}</span></>} onClose={onClose}>
      <Tabs label="Settings sections" value={tab} onChange={setTab} items={[
        { id: 'participants', label: 'Agents' }, { id: 'discussion', label: 'This chapter' }, { id: 'group', label: 'Chat defaults' },
      ]} />
      {tab === 'participants' && groupView.participants.map(p => <ParticipantEditor key={p.id} p={p} />)}
      {tab === 'participants' && <AddParticipant groupId={g.id} />}
      {tab === 'discussion' && view && (
        <div className="form-stack">
          <p className="hint">Use a different model or effort in this chapter only. When you change a Claude agent's settings, it starts afresh with a summary of the chapter so far.</p>
          {groupView.participants.filter(p => p.active).map(p => <OverrideEditor key={p.id} p={p} discussionId={view.discussion.id} override={view.discussion.overrides[p.id]} />)}
        </div>
      )}
      {tab === 'group' && <GroupDefaults />}
    </Dialog>
  );
}

function ParticipantEditor({ p }: { p: Participant }) {
  const saved = { name: p.name, model: p.model, effort: p.effort, roleTitle: p.roleTitle, rolePrompt: p.rolePrompt, color: p.color, icon: p.icon, active: p.active };
  const [d, setD] = useState(saved);
  const dirty = JSON.stringify(d) !== JSON.stringify(saved);
  const save = async () => {
    const ok = await attempt(() => api.updateParticipant(p.id, d));
    if (ok) { rememberModel(p.provider, d.model, d.effort); await refreshGroup(); toast('Agent saved', 'info'); }
  };
  return (
    <fieldset className="participant-card" id={`participant-${p.id}`}>
      <legend><RoleMark p={d} /><span>{d.name}</span><span className="meta-line"><span>@{p.handle}</span><span>{providerLabel(p.provider)}</span></span></legend>
      <div className="grid-2">
        <Field label="Name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
        <Field label="Role title"><input data-role-title value={d.roleTitle} onChange={e => setD({ ...d, roleTitle: e.target.value })} /></Field>
      </div>
      <RoleIconPicker value={d.icon} onChange={icon => setD(x => ({ ...x, icon }))} name={d.name} color={d.color} />
      <ModelPicker provider={p.provider} model={d.model} effort={d.effort} onChange={(model, effort) => setD(x => ({ ...x, model, effort }))} />
      <Field label="Role instructions"><textarea rows={4} value={d.rolePrompt} onChange={e => setD({ ...d, rolePrompt: e.target.value })} /></Field>
      <div className="row">
        <Checkbox label="Active in this chat" checked={d.active} onChange={e => setD({ ...d, active: e.target.checked })} />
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
  if (!open) return <Button size="sm" onClick={() => { setD(draftFor(providers[0]?.provider ?? 'chatgpt', getState().groupView?.participants.length ?? 2, 'pm')); setOpen(true); }}>+ Add agent</Button>;
  if (!d) return null;
  return (
    <fieldset className="participant-card">
      <legend>New agent</legend>
      <div className="grid-2">
        <Field label="Name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
        <Field label="Provider">
          <Select label="Provider" value={d.provider} onChange={v => setD({ ...d, provider: v, model: '', effort: null })}
            options={providers.map(p => ({ value: p.provider, label: providerLabel(p.provider), secondary: p.ready ? undefined : 'not ready' }))} />
        </Field>
      </div>
      <ModelPicker provider={d.provider} model={d.model} effort={d.effort} onChange={(model, effort) => setD(x => x && ({ ...x, model, effort }))} />
      <Field label="Role title"><input value={d.roleTitle} onChange={e => setD({ ...d, roleTitle: e.target.value })} /></Field>
      <RoleIconPicker value={d.icon} onChange={icon => setD(x => x && ({ ...x, icon }))} name={d.name} color={d.color} />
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
      <legend><RoleMark p={p} /><span>{p.name}</span><span className="meta-line"><span>Chat default: {p.model}{p.effort ? ` · ${EFFORT_LABEL[p.effort] ?? p.effort}` : ''}</span></span></legend>
      <Checkbox label="Use different settings in this chapter" checked={on} onChange={async e => {
        setOn(e.target.checked);
        if (!e.target.checked && override) await attempt(() => api.clearOverride(discussionId, p.id));
      }} />
      {on && <>
        <ModelPicker provider={p.provider} model={model} effort={effort} onChange={(m, ef) => { setModel(m); setEffort(ef); }} />
        <Button variant="primary" size="sm" onClick={() => void attempt(async () => {
          await api.setOverride(discussionId, p.id, { model, effort });
          toast('Saved. It applies from the next reply.', 'info');
        })}>Save for this chapter</Button>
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
    if (ok) { setState({ groupView: ok }); await loadGroups(g.projectId); toast('Chat settings saved', 'info'); }
  };
  return (
    <div className="form-stack">
      <Field label="Name"><input value={d.name} onChange={e => setD({ ...d, name: e.target.value })} /></Field>
      <Field label="Chat instructions" hint="Every agent in this chat receives these instructions with each message.">
        <textarea rows={4} value={d.instructions} onChange={e => setD({ ...d, instructions: e.target.value })} />
      </Field>
      <div className="grid-2">
        <Field label="Messages without an @mention go to">
          <Select label="Messages without an @mention go to" value={d.defaultRoute} onChange={v => setD({ ...d, defaultRoute: v })} options={[
            { value: 'last', label: 'The agents I addressed last' }, { value: 'all', label: 'All agents' },
            ...people.map(p => ({ value: `participant:${p.id}`, label: `Always ${p.name}` })),
          ]} />
        </Field>
        <Field label="Lead agent (writes wrap-ups and chapter summaries)">
          <Select label="Lead agent" value={d.synthesizerId || FIRST} onChange={v => setD({ ...d, synthesizerId: v === FIRST ? '' : v })} options={[
            { value: FIRST, label: 'First agent', secondary: people[0]?.name },
            ...people.map(p => ({ value: p.id, label: p.name })),
          ]} />
        </Field>
      </div>
      <div className="grid-3">
        <Field label="Replies in new chapters">
          <Select label="Replies in new chapters" value={d.defaultMode} onChange={v => setD({ ...d, defaultMode: v })} options={MODE_OPTIONS} />
        </Field>
        <Field label={`“${MODE_LABEL.auto}” reply limit`}><Stepper label="Automatic reply limit" value={d.autoLimit} min={0} max={50} onChange={n => setD({ ...d, autoLimit: n })} /></Field>
        <Field label={`“${MODE_LABEL.settle}” maximum replies`}><Stepper label="Maximum automatic replies" value={d.settleCeiling} min={1} max={100} onChange={n => setD({ ...d, settleCeiling: n })} /></Field>
      </div>
      <Field label="Tool rounds per reply" hint={TOOL_ROUNDS_HINT}>
        <Stepper label="Tool rounds per reply" value={d.maxToolRounds} min={1} max={500} onChange={n => setD({ ...d, maxToolRounds: n })} />
      </Field>
      <div className="row"><span className="spacer" /><Button variant="primary" onClick={() => void save()}>Save chat settings</Button></div>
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
      <p className="hint">Agents run on your existing subscriptions. Assembly Line never switches to paid API billing or to another model.</p>
      <ul className="provider-list">
        {providers.map(p => (
          <li key={p.provider} className={`provider-row${p.provider === 'openrouter' ? ' has-settings' : ''}`}>
            <div className="provider-info">
              <span className="provider-name"><strong>{providerLabel(p.provider)}</strong>
                {planOf(p.provider) && <span className="provider-plan">{planOf(p.provider)} plan</span>}
                {p.ready ? <Status kind="approved" dot>Ready</Status> : <Status kind="review" dot>Not ready</Status>}</span>
              <span className="meta-line">{p.ready ? <>{p.account && <span>{p.account}</span>}{p.detail && <span>{p.detail}</span>}</> : <span>{p.detail ?? 'Not ready'}</span>}</span>
              {p.provider === 'claude-cli' && <span className="field-hint">Uses your Claude Code sign-in. Every request is checked to bill your Claude plan, never an API key.</span>}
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
        {providers.length === 0 && <li className="hint">No providers are set up.</li>}
        <CodexAgentsRow />
      </ul>
      <Button size="sm" onClick={() => void refreshProviders()}>Check again</Button>
    </div>
  );
}

const CODEX_AGENTS_STATUS: Record<CodexAgentsView['state'], { kind: 'approved' | 'review'; label: string }> = {
  signed_in: { kind: 'approved', label: 'Signed in' }, not_signed_in: { kind: 'review', label: 'Not signed in' },
  other_login: { kind: 'review', label: 'Not signed in with ChatGPT' }, cli_missing: { kind: 'review', label: 'Codex not installed' },
  error: { kind: 'review', label: 'Could not check' },
};

/**
 * Codex for agents: the app's own Codex profile (server/orchestrator/codexProfile.ts). Its sign-in is separate from the
 * owner's personal Codex; "Sign in with ChatGPT" runs `codex login` for that profile, which opens the browser.
 */
function CodexAgentsRow() {
  const [view, setView] = useState<CodexAgentsView | null>(null);
  const providers = useStore(s => s.providers); // provider.status events refresh this list; follow them
  const load = async () => { try { setView(await api.codexAgents()); } catch (e) { if (!(e instanceof ApiError && e.status === 404)) toast((e as Error).message); } };
  useEffect(() => { void load(); }, [providers]);
  const running = !!view?.login.running;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [running]);
  if (!view) return null;
  const st = CODEX_AGENTS_STATUS[view.state];
  const signedIn = view.state === 'signed_in';
  const failed = !running && view.login.exitCode !== null && view.login.exitCode !== 0 && !signedIn;
  return (
    <li className="provider-row has-settings">
      <div className="provider-info">
        <span className="provider-name"><strong>Codex for agents</strong><span className="provider-plan">app profile</span>
          <Status kind={st.kind} dot>{st.label}</Status></span>
        {view.detail && view.state !== 'signed_in' && view.state !== 'not_signed_in' && <span className="meta-line"><span>{view.detail}</span></span>}
        <span className="field-hint">Codex workers and reviewers run on Assembly Line's own Codex profile, never your personal Codex setup, so they get none of your MCP servers, plugins or apps. It needs its own sign-in with your ChatGPT plan.</span>
      </div>
      {running
        ? <span className="codex-actions"><Button size="sm" disabled>Waiting for sign-in…</Button>
          <Button size="sm" onClick={() => void attempt(async () => { setView(await api.codexAgentsCancelSignIn()); })}>Cancel</Button></span>
        : signedIn || view.state === 'other_login'
          ? <Button size="sm" onClick={() => void attempt(async () => { setView(await api.codexAgentsSignOut()); })}>Sign out</Button>
          : view.state !== 'cli_missing' && <Button variant="primary" size="sm" onClick={() => void attempt(async () => { setView(await api.codexAgentsSignIn()); })}>Sign in with ChatGPT</Button>}
      {(running || failed) && (
        <section className="codex-login" aria-label="Codex sign-in">
          <p className="hint">{running ? 'Finish signing in in the browser window Codex opened. If no window opened, open the link below.' : 'The sign-in did not finish. Codex said:'}</p>
          <pre className="codex-login-output">{view.login.output.trim() || 'Starting Codex…'}</pre>
        </section>
      )}
    </li>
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
      <p className="hint">Optional and pay-as-you-go. Used only by agents you set to OpenRouter. Assembly Line checks your key's limit before every request, never buys credits and never switches models.</p>
      <KeyForm label="API key" placeholder="sk-or-v1-…" has={account.hasKey} error={account.keyError}
        summary={k ? <>{k.label && <span>{k.label}</span>}<span>{k.limit != null ? `Limit ${usd(k.limit)}${k.limitReset ? ` ${LIMIT_RESET_LABEL[k.limitReset] ?? `(${k.limitReset})`}` : ''}, ${usd(k.limitRemaining)} left` : 'No spending limit on this key'}</span></> : null}
        onSave={async v => { await api.setOpenRouterKey(v); await changed(); toast('OpenRouter key saved', 'info'); }}
        onRemove={async () => { await api.removeOpenRouterKey(); await changed(); toast('OpenRouter key removed', 'info'); }}
        hint="Create a key at openrouter.ai/keys. To cap spending, set a limit on the key there." />
      <KeyForm label="Management key (optional)" placeholder="sk-or-v1-…" has={account.hasManagementKey} error={account.creditsError}
        summary={account.credits ? <span>Account credits: {usd(account.credits.totalCredits)} purchased, {usd(account.credits.totalUsage)} used</span> : null}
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
      body: 'The key is deleted from this Mac\'s Keychain. Agents set to OpenRouter stop working until you add a key again.' })) return;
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
