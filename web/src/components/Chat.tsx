import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  attempt, dismissOptimistic, refreshGroup, refreshProviders, rememberModel, retryOptimistic, reviewCount, setDiscussionRepo, setRightTab, setState,
  toast, toggleDocs, useStore,
} from '../store.ts';
import type { Discussion, DiscussionView, Effort, Message, Mode, Participant, Run } from '../types.ts';
import { MODE_DESC, MODE_LABEL, REASON_LABEL, providerLabel, relativeDay } from '../lib.ts';
import { Avatar, Field, Icon, Popover } from './ui.tsx';
import { LiveRun, MessageItem } from './MessageItem.tsx';
import { Composer } from './Composer.tsx';
import { ModelPicker } from './Dialogs.tsx';
import { FinishSheet } from './Finish.tsx';

export interface ChatActions {
  onSettings: () => void;
  onBriefing: () => void;
  onProviders: () => void;
  onNewDiscussion: () => void;
}

export function Chat(actions: ChatActions) {
  const groupView = useStore(s => s.groupView);
  const view = useStore(s => s.discussionView);
  const live = useStore(s => s.live);
  const optimisticAll = useStore(s => s.optimistic);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [finishing, setFinishing] = useState(false);

  const people = useMemo(() => new Map((groupView?.participants ?? []).map(p => [p.id, p])), [groupView]);
  const activePeople = useMemo(() => (groupView?.participants ?? []).filter(p => p.active), [groupView]);
  const messages = view?.messages ?? [];
  const byId = useMemo(() => new Map(messages.map(m => [m.id, m])), [messages]);
  const optimistic = optimisticAll.filter(o => o.discussionId === view?.discussion.id);
  const runs = view?.runs ?? [];

  // ----- autoscroll that respects the user's position
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [unseen, setUnseen] = useState(false);
  const liveLen = Object.values(live).reduce((n, t) => n + t.length, 0);
  const onScroll = () => {
    const el = scroller.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (atBottom.current) setUnseen(false);
  };
  const toBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);
  useLayoutEffect(() => {
    if (atBottom.current) toBottom(); else setUnseen(true);
  }, [messages.length, liveLen, runs.length, optimistic.length, toBottom]);
  useEffect(() => { atBottom.current = true; setUnseen(false); setReplyTo(null); setEditing(null); setFinishing(false); requestAnimationFrame(() => toBottom()); },
    [view?.discussion.id, toBottom]);

  if (!groupView) return <EmptyMain />;
  if (!view) {
    return (
      <main className="chat">
        <ChatHeader {...actions} onFinish={() => {}} />
        <div className="empty-state">
          <p>No discussion selected.</p>
          <button type="button" className="btn primary" onClick={actions.onNewDiscussion}>Start a discussion</button>
        </div>
      </main>
    );
  }
  const d = view.discussion;
  const active = d.status !== 'ended';

  // Day dividers
  const items: ReactNode[] = [];
  let lastDay = '';
  let lastOwnerSeq = 0;
  for (const m of messages) {
    // A reply quote is only useful when the quoted message is no longer the latest thing the owner said.
    const quoted = m.replyToId ? byId.get(m.replyToId) : undefined;
    const hideQuote = !!quoted && m.authorKind === 'agent' && quoted.seq >= lastOwnerSeq;
    if (m.authorKind === 'owner') lastOwnerSeq = m.seq;
    const day = relativeDay(m.createdAt);
    if (day !== lastDay) { items.push(<div className="day-divider" key={`day-${m.id}`}><span>{day}</span></div>); lastDay = day; }
    items.push(<MessageItem key={m.id} m={m} people={people} byId={byId} onReply={setReplyTo} hideQuote={hideQuote}
      onEdit={x => { setEditing(x); setReplyTo(null); }} discussionActive={active} />);
  }

  return (
    <main className="chat" aria-label="Conversation">
      <ChatHeader {...actions} onFinish={() => setFinishing(true)} />
      <ProviderBanner view={view} people={activePeople} onProviders={actions.onProviders} />
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat-inner">
          {messages.length === 0 && optimistic.length === 0 && <Welcome people={activePeople} mode={d.mode} />}
          {items}
          {optimistic.map(o => (
            <article key={o.clientId} className={`msg msg-owner optimistic${o.error ? ' failed' : ''}`}>
              <div className="msg-main">
                <header className="msg-head"><span className="msg-time">{o.error ? 'not sent' : 'sending…'}</span></header>
                <div className="bubble"><span className="pre-wrap">{o.text}</span>
                  {o.error && (
                    <div className="status-line failed">{o.error}
                      <button type="button" className="link-btn" onClick={() => void retryOptimistic(o.clientId)}>Retry</button>
                      <button type="button" className="link-btn" onClick={() => dismissOptimistic(o.clientId)}>Discard</button>
                    </div>
                  )}
                </div>
              </div>
            </article>
          ))}
          {/* B4: only replies that are streaming text appear in the transcript; who is running or next shows in the activity line. */}
          {runs.filter(r => r.status === 'running' && live[r.id]).map(r => <LiveRun key={r.id} run={r} text={live[r.id]} p={people.get(r.participantId)} />)}
        </div>
      </div>
      {unseen && (
        <button type="button" className="new-pill" onClick={() => { toBottom(true); setUnseen(false); }}>
          <Icon name="arrowDown" size={14} /> New messages
        </button>
      )}
      {active && <ActivityLine view={view} people={people} />}
      {active ? (
        <Composer people={activePeople} discussion={d} defaultRoute={groupView.group.defaultRoute}
          replyTo={replyTo} onClearReply={() => setReplyTo(null)} editing={editing} onClearEdit={() => setEditing(null)}
          onSent={() => { atBottom.current = true; toBottom(true); }} />
      ) : (
        <div className="composer-ended">
          This discussion has ended. Its transcript is kept.
          <button type="button" className="btn primary small" onClick={actions.onNewDiscussion}>Start a new discussion</button>
        </div>
      )}
      {finishing && <FinishSheet onClose={() => setFinishing(false)} />}
    </main>
  );
}

/** One row: "# Group · Topic" on the left; participants, mode, run controls, pane toggle and ⋯ on the right. */
function ChatHeader({ onSettings, onBriefing, onProviders, onFinish }: ChatActions & { onFinish: () => void }) {
  const groupView = useStore(s => s.groupView)!;
  const view = useStore(s => s.discussionView);
  const d = view?.discussion;
  const [topic, setTopic] = useState(d?.topic ?? '');
  useEffect(() => setTopic(d?.topic ?? ''), [d?.id, d?.topic]);
  const people = groupView.participants.filter(p => p.active);

  return (
    <header className="chat-head">
      <button type="button" className="icon-btn mobile-only" onClick={() => setState({ sidebarOpen: true })} aria-label="Open sidebar">
        <Icon name="menu" />
      </button>
      <div className="chat-title">
        <span className="group-title"># {groupView.group.name}</span>
        {d && <>
          <span className="title-sep" aria-hidden="true">·</span>
          <input className="topic-input" value={topic} placeholder="Add a topic…" aria-label="Discussion topic"
            onChange={e => setTopic(e.target.value)}
            onBlur={() => { if (topic !== d.topic) void attempt(() => api.updateDiscussion(d.id, { topic })); }}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} disabled={d.status === 'ended'} />
        </>}
      </div>
      <div className="head-right">
        <div className="avatar-stack" aria-label="Participants">
          {people.map(p => <ParticipantBadge key={p.id} p={p} d={d} override={d?.overrides[p.id]} />)}
        </div>
        {d && <ModeMenu d={d} />}
        {view?.repo && (
          <span className="repo-chip-head" title={`Participants can read ${view.repo.name}@${view.repo.shortSha ?? ''} (read-only). Change it in the ⋯ menu.`}>
            <Icon name="branch" size={12} />{view.repo.name}{view.repo.shortSha ? `@${view.repo.shortSha}` : ''}
          </span>
        )}
        {d && d.status !== 'ended' && (
          <button type="button" className="btn small" onClick={onFinish}
            title="Wrap up the discussion, review what came out of it, and end it">
            <Icon name="wrap" size={14} /> Finish
          </button>
        )}
        <PaneToggle />
        <MoreMenu d={d} onSettings={onSettings} onBriefing={onBriefing} onProviders={onProviders} />
      </div>
    </header>
  );
}

function PaneToggle() {
  const open = useStore(s => s.docsOpen);
  const count = useStore(reviewCount);
  return (
    <button type="button" className={`icon-btn pane-toggle${open ? ' on' : ''}`} onClick={toggleDocs} aria-pressed={open}
      title={`${open ? 'Hide' : 'Show'} documents, knowledge and sources${count ? ` — ${count} waiting for your review` : ''}`}
      aria-label={`${open ? 'Hide' : 'Show'} documents pane${count ? `, ${count} to review` : ''}`}>
      <Icon name="pane" />
      {count > 0 && <span className="pane-badge">{count}</span>}
    </button>
  );
}

/** C1 + C3: one compact menu for the discussion mode, its turn limit and per-turn approval. */
function ModeMenu({ d }: { d: Discussion }) {
  const ended = d.status === 'ended';
  const setMode = (mode: Mode) => void attempt(() => api.updateDiscussion(d.id, { mode }));
  const limit = d.mode === 'settle' ? d.settleCeiling : d.autoLimit;
  const setLimit = (n: number) => {
    if (!Number.isFinite(n)) return;
    void attempt(() => api.updateDiscussion(d.id, d.mode === 'settle' ? { settleCeiling: n } : { autoLimit: n }));
  };
  return (
    <Popover trigger={({ open, toggle }) => (
      <button type="button" className={`mode-btn mode-${d.mode}`} onClick={toggle} disabled={ended} aria-haspopup="menu" aria-expanded={open}
        title={MODE_DESC[d.mode]}>
        {MODE_LABEL[d.mode]}{d.mode !== 'manual' && <span className="mode-limit"> · {limit}</span>}<Icon name="chevron" size={12} />
      </button>
    )}>
      {close => (
        <div className="mode-menu">
          {(['manual', 'auto', 'settle'] as Mode[]).map(m => (
            <button key={m} type="button" role="menuitemradio" aria-checked={d.mode === m} className={`mode-option${d.mode === m ? ' on' : ''}`}
              onClick={() => { setMode(m); if (m === 'manual') close(); }}>
              <span className="mode-radio" aria-hidden="true" />
              <span className="mode-text"><strong>{MODE_LABEL[m]}</strong><span>{MODE_DESC[m]}</span></span>
            </button>
          ))}
          {d.mode !== 'manual' && (
            <div className="mode-settings">
              <label className="mode-field">
                <span>{d.mode === 'settle' ? 'Maximum automatic turns' : 'Automatic turns per message'}</span>
                <input type="number" min={d.mode === 'settle' ? 1 : 0} max={d.mode === 'settle' ? 100 : 50} value={limit}
                  onChange={e => setLimit(parseInt(e.target.value, 10))} aria-label="Automatic turn limit" />
              </label>
              <label className="check">
                <input type="checkbox" checked={d.approveEach} onChange={e => void attempt(() => api.updateDiscussion(d.id, { approveEach: e.target.checked }))} />
                <span>Ask me before each automatic turn</span>
              </label>
            </div>
          )}
        </div>
      )}
    </Popover>
  );
}

function MoreMenu({ d, onSettings, onBriefing, onProviders }: { d?: Discussion } & Omit<ChatActions, 'onNewDiscussion'>) {
  const open = useStore(s => s.docsOpen);
  return (
    <Popover trigger={({ open: o, toggle }) => (
      <button type="button" className="icon-btn" onClick={toggle} aria-haspopup="menu" aria-expanded={o} aria-label="More" title="More">
        <Icon name="more" />
      </button>
    )}>
      {close => <>
        <button type="button" role="menuitem" onClick={() => { close(); onBriefing(); }}>Briefing — what models start with</button>
        <button type="button" role="menuitem" onClick={() => { close(); onSettings(); }}>Group settings</button>
        <button type="button" role="menuitem" onClick={() => { close(); toggleDocs(); }}>{open ? 'Hide' : 'Show'} documents pane</button>
        {d && <RepoSection d={d} />}
        <button type="button" role="menuitem" onClick={() => { close(); onProviders(); }}>Providers</button>
        {d && d.status !== 'ended' && <>
          <div className="menu-sep" role="separator" />
          <button type="button" role="menuitem" className="danger-text" onClick={() => {
            close();
            if (!confirm('End this discussion without the wrap-up review? The transcript stays; nothing is approved; new messages will need a new discussion.')) return;
            void attempt(async () => {
              const res = await api.end(d.id);
              if (res.knowledgeProposals > 0) {
                setRightTab('review');
                toast(`${res.knowledgeProposals} knowledge item${res.knowledgeProposals === 1 ? '' : 's'} from this discussion await your review.`, 'info');
              }
            });
          }}>End without review</button>
        </>}
      </>}
    </Popover>
  );
}

/** Read-only repository the participants may inspect in this discussion (inside the ⋯ menu). */
function RepoSection({ d }: { d: Discussion }) {
  const view = useStore(s => s.discussionView);
  const repos = useStore(s => s.repos);
  if (!view) return null;
  const ready = repos.filter(r => r.status === 'ready' || r.id === view.repoId);
  if (!ready.length && !view.repo) return null;
  const label = (r: { name: string; shortSha: string | null }) => `${r.name}${r.shortSha ? `@${r.shortSha}` : ''}`;
  return (
    <label className="menu-field" title="Participants may read this repository (read-only); answers cite the commit">
      <span>Repository (read-only)</span>
      <select value={view.repoId ?? ''} onChange={e => void setDiscussionRepo(e.target.value || null)} disabled={d.status === 'ended'}
        aria-label="Repository for this discussion">
        <option value="">None</option>
        {ready.map(r => <option key={r.id} value={r.id}>{label(r)}</option>)}
      </select>
    </label>
  );
}

/** E2: click an avatar to change that participant's model, effort or role — for this discussion only, or always. */
function ParticipantBadge({ p, d, override }: { p: Participant; d?: Discussion; override?: { model?: string; effort?: Effort | null } }) {
  const model = override?.model ?? p.model;
  const effort = override && 'effort' in override ? override.effort : p.effort;
  return (
    <Popover className="pbadge-wrap" trigger={({ open, toggle }) => (
      <button type="button" className="pbadge" onClick={toggle} aria-haspopup="dialog" aria-expanded={open}
        title={`${p.name}${p.roleTitle ? ` — ${p.roleTitle}` : ''}\n@${p.handle} · ${model}${effort ? ` · ${effort}` : ''}${override ? ' (override for this discussion)' : ''}`}
        aria-label={`${p.name} settings`}>
        <Avatar name={p.name} color={p.color} size={26} />
        {override && <span className="pbadge-dot" aria-hidden="true" />}
      </button>
    )}>
      {close => <ParticipantPopover p={p} d={d} override={override} close={close} />}
    </Popover>
  );
}

function ParticipantPopover({ p, d, override, close }: { p: Participant; d?: Discussion; override?: { model?: string; effort?: Effort | null }; close: () => void }) {
  const ended = !d || d.status === 'ended';
  const [scope, setScope] = useState<'discussion' | 'always'>(override || !ended ? 'discussion' : 'always');
  const [model, setModel] = useState(override?.model ?? p.model);
  const [effort, setEffort] = useState<Effort | null>(override && 'effort' in override ? override.effort ?? null : p.effort);
  const [roleOpen, setRoleOpen] = useState(false);
  const [roleTitle, setRoleTitle] = useState(p.roleTitle);
  const [rolePrompt, setRolePrompt] = useState(p.rolePrompt);
  const [busy, setBusy] = useState(false);
  const discussionScope = scope === 'discussion' && !ended;
  const save = async () => {
    setBusy(true);
    const ok = await attempt(async () => {
      if (discussionScope) {
        await api.setOverride(d!.id, p.id, { model, effort });
      } else {
        await api.updateParticipant(p.id, { model, effort, roleTitle, rolePrompt });
        await refreshGroup();
      }
      rememberModel(p.provider, model, effort);
      return true;
    });
    setBusy(false);
    if (ok) { toast(discussionScope ? `${p.name}: applies to this discussion from the next turn` : `${p.name} updated for the whole group`, 'info'); close(); }
  };
  const reset = async () => {
    if (!d) return;
    const ok = await attempt(() => api.clearOverride(d.id, p.id));
    if (ok) { toast(`${p.name} is back to the group default`, 'info'); close(); }
  };
  return (
    <div className="participant-pop" role="dialog" aria-label={`${p.name} settings`} onMouseDown={e => e.stopPropagation()}>
      <header className="pp-head">
        <Avatar name={p.name} color={p.color} size={28} />
        <div><strong>{p.name}</strong><span className="muted small">@{p.handle} · {providerLabel(p.provider)}</span></div>
      </header>
      <div className="seg" role="radiogroup" aria-label="Apply to">
        <button type="button" role="radio" aria-checked={discussionScope} className={discussionScope ? 'on' : ''} disabled={ended}
          onClick={() => setScope('discussion')}>This discussion only</button>
        <button type="button" role="radio" aria-checked={!discussionScope} className={!discussionScope ? 'on' : ''} onClick={() => setScope('always')}>Always</button>
      </div>
      <ModelPicker compact provider={p.provider} model={model} effort={effort} onChange={(m, e) => { setModel(m); setEffort(e); }} />
      {!discussionScope && (
        <div className="pp-role">
          <button type="button" className="link-btn small" aria-expanded={roleOpen} onClick={() => setRoleOpen(v => !v)}>
            {roleOpen ? 'Hide role' : `Role: ${roleTitle || 'none'}`}
          </button>
          {roleOpen && <>
            <Field label="Role title"><input value={roleTitle} onChange={e => setRoleTitle(e.target.value)} maxLength={100} /></Field>
            <Field label="Role instructions"><textarea rows={5} value={rolePrompt} onChange={e => setRolePrompt(e.target.value)} /></Field>
          </>}
        </div>
      )}
      {discussionScope && <p className="muted small">Group default: {p.model}{p.effort ? ` · ${p.effort}` : ''}. {p.provider === 'claude-cli' ? 'Changing it starts a new Claude session with a catch-up of this discussion.' : ''}</p>}
      <div className="row">
        {discussionScope && override && <button type="button" className="link-btn small" onClick={() => void reset()}>Reset to group default</button>}
        <span className="spacer" />
        <button type="button" className="btn small ghost" onClick={close}>Cancel</button>
        <button type="button" className="btn small primary" disabled={busy || !model} onClick={() => void save()}>Save</button>
      </div>
    </div>
  );
}

/**
 * B4: one line above the composer while anything is queued, waiting for approval or running (from the server's runs).
 * The automatic-turn counter comes from the active chain's budget.
 */
function ActivityLine({ view, people }: { view: DiscussionView; people: Map<string, Participant> }) {
  const runs = view.runs;
  if (!runs.length) return null;
  const d = view.discussion;
  const name = (r: Run) => people.get(r.participantId)?.name ?? 'Participant';
  const ordered = [...runs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const running = ordered.filter(r => r.status === 'running');
  const waiting = ordered.filter(r => r.status === 'awaiting_approval');
  const queued = ordered.filter(r => r.status === 'queued');
  const chainRoot = ordered[0]?.rootId;
  const budget = chainRoot ? view.budgets.find(b => b.rootId === chainRoot) : undefined;
  // Order: who is replying, who waits for approval, who is next, then the automatic-turn counter.
  const parts: ReactNode[] = [];
  for (const r of running) parts.push(<span key={r.id}><strong>{name(r)}</strong> {r.kind === 'synthesis' ? 'is writing the wrap-up' : 'is replying'}</span>);
  for (const r of waiting) {
    parts.push(
      <span key={r.id} className="approval">
        <strong>{name(r)}</strong> wants an automatic turn
        <button type="button" className="btn small primary" onClick={() => void attempt(() => api.approveRun(r.id))}>Approve</button>
        <button type="button" className="btn small ghost" onClick={() => void attempt(() => api.rejectRun(r.id))}>Skip</button>
      </span>,
    );
  }
  if (queued.length) parts.push(<span key="q">{queued.map(name).join(', ')} next</span>);
  if (d.mode !== 'manual' && budget && budget.maxAuto > 0) {
    parts.push(<span key="b" className={`counter${budget.closed ? ' muted' : ''}`}
      title={budget.closeReason ? `Automatic turns stopped: ${REASON_LABEL[budget.closeReason] ?? budget.closeReason}` : 'Automatic turns used in this exchange'}>
      auto turns {budget.launches} of {budget.maxAuto}</span>);
  }
  return (
    <div className="activity" role="status" aria-live="polite">
      <span className="typing" aria-hidden="true"><i /><i /><i /></span>
      <div className="activity-parts">
        {parts.map((p, i) => <span key={i} className="activity-part">{i > 0 && <span className="sep" aria-hidden="true">·</span>}{p}</span>)}
      </div>
      <button type="button" className="btn danger small" onClick={() => void attempt(() => api.stop(d.id))} title="Stop all running and queued turns">
        <Icon name="stop" size={12} /> Stop
      </button>
    </div>
  );
}

/**
 * A4: a banner only on explicit conditions — a provider used by this group reports not ready, or a participant's latest
 * message failed with a usage-limit or authentication error.
 */
function ProviderBanner({ view, people, onProviders }: { view: DiscussionView; people: Participant[]; onProviders: () => void }) {
  const providers = useStore(s => s.providers);
  const [dismissed, setDismissed] = useState<string[]>(() => readDismissed());
  const [signingIn, setSigningIn] = useState(false);
  useEffect(() => {
    if (!signingIn) return;
    const t = setInterval(() => void refreshProviders(), 2000);
    const stop = setTimeout(() => setSigningIn(false), 5 * 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [signingIn]);
  const used = [...new Set(people.map(p => p.provider))];
  const down = providers.filter(p => used.includes(p.provider) && !p.ready);
  useEffect(() => { if (signingIn && !down.some(p => p.provider === 'chatgpt')) setSigningIn(false); }, [signingIn, down]);
  const errors: Message[] = [];
  for (const p of people) {
    const last = [...view.messages].reverse().find(m => m.authorKind === 'agent' && m.participantId === p.id);
    const code = last?.meta.error?.code;
    if (last && (code === 'usage_limit' || code === 'auth') && !dismissed.includes(last.id)) errors.push(last);
  }
  if (!down.length && !errors.length) return null;
  const dismiss = (id: string) => { const next = [...dismissed, id].slice(-200); setDismissed(next); writeDismissed(next); };
  return (
    <div className="provider-banners">
      {down.map(p => (
        <div key={p.provider} className="banner warn" role="alert">
          <span><strong>{providerLabel(p.provider)}</strong> isn't ready{p.detail ? `: ${p.detail}` : '.'}</span>
          <span className="spacer" />
          {p.provider === 'chatgpt'
            ? <button type="button" className="btn small primary" onClick={() => void attempt(async () => {
              const { authorizeUrl } = await api.signIn('chatgpt');
              window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
              setSigningIn(true);
            })}>{signingIn ? 'Waiting for sign-in…' : 'Sign in with ChatGPT'}</button>
            : <button type="button" className="btn small" onClick={onProviders}>Providers</button>}
        </div>
      ))}
      {errors.map(m => (
        <div key={m.id} className="banner warn" role="alert">
          <span><strong>{people.find(p => p.id === m.participantId)?.name}</strong>: {m.meta.error!.message}</span>
          <span className="spacer" />
          <button type="button" className="icon-btn subtle" onClick={() => dismiss(m.id)} aria-label="Dismiss" title="Dismiss"><Icon name="close" size={14} /></button>
        </div>
      ))}
    </div>
  );
}

function readDismissed(): string[] {
  try { return JSON.parse(localStorage.getItem('fo.dismissedBanners') ?? '[]') as string[]; } catch { return []; }
}
function writeDismissed(ids: string[]) { try { localStorage.setItem('fo.dismissedBanners', JSON.stringify(ids)); } catch { /* ignore */ } }

function Welcome({ people, mode }: { people: Participant[]; mode: Mode }) {
  return (
    <div className="welcome">
      <h3>New discussion</h3>
      <p>Address someone with an @mention. Mode: <strong>{MODE_LABEL[mode]}</strong> — {MODE_DESC[mode].toLowerCase()}</p>
      <ul>
        {people.map(p => (
          <li key={p.id}><Avatar name={p.name} color={p.color} size={22} /> <strong>@{p.handle}</strong> <span className="muted">{p.roleTitle} · {p.model}{p.effort ? ` · ${p.effort}` : ''}</span></li>
        ))}
      </ul>
      <p className="muted small">Enter sends, Shift+Enter adds a line. Type <code>/wrap</code> to wrap up, <code>/stop</code> to stop everything.</p>
    </div>
  );
}

function EmptyMain() {
  const projects = useStore(s => s.projects);
  const loaded = useStore(s => s.loaded);
  return (
    <main className="chat">
      <div className="chat-head minimal">
        <button type="button" className="icon-btn mobile-only" onClick={() => setState({ sidebarOpen: true })} aria-label="Open sidebar"><Icon name="menu" /></button>
      </div>
      <div className="empty-state">
        {!loaded ? <p className="muted">Loading…</p> : projects.length === 0
          ? <><h2>Welcome to Founders Office</h2><p>Create a project, then a group chat with your AI colleagues.</p></>
          : <p className="muted">Select a group chat, or create one with the + next to a project.</p>}
      </div>
    </main>
  );
}
