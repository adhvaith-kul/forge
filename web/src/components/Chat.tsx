import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  attempt, dismissOptimistic, refreshGroup, refreshProviders, rememberModel, retryOptimistic, reviewCount, setDiscussionRepo, setRightTab, setState,
  toast, toggleDocs, useStore,
} from '../store.ts';
import type { Discussion, DiscussionView, Effort, Message, Mode, Participant, Run } from '../types.ts';
import { MODE_DESC, MODE_LABEL, REASON_LABEL, providerLabel, relativeDay } from '../lib.ts';
import { Avatar, Banner, Button, Checkbox, EmptyState, Field, Icon, IconButton, MenuItem, MenuSection, MenuSeparator, Popover } from '../ui/index.ts';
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
        <EmptyState icon="brief" title="No discussion selected"
          action={<Button variant="primary" onClick={actions.onNewDiscussion}>Start a discussion</Button>}>
          Pick one in the sidebar, or start a new one.
        </EmptyState>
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
                      <Button variant="link" onClick={() => void retryOptimistic(o.clientId)}>Retry</Button>
                      <Button variant="link" onClick={() => dismissOptimistic(o.clientId)}>Discard</Button>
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
          <Button variant="primary" size="sm" onClick={actions.onNewDiscussion}>Start a new discussion</Button>
        </div>
      )}
      {finishing && <FinishSheet onClose={() => setFinishing(false)} />}
    </main>
  );
}

/** One row: "# Group  Topic" on the left; participants, mode, run controls, pane toggle and ⋯ on the right. */
function ChatHeader({ onSettings, onBriefing, onProviders, onFinish }: ChatActions & { onFinish: () => void }) {
  const groupView = useStore(s => s.groupView)!;
  const view = useStore(s => s.discussionView);
  const d = view?.discussion;
  const [topic, setTopic] = useState(d?.topic ?? '');
  useEffect(() => setTopic(d?.topic ?? ''), [d?.id, d?.topic]);
  const people = groupView.participants.filter(p => p.active);

  return (
    <header className="chat-head">
      <IconButton label="Open sidebar" icon="menu" className="mobile-only" onClick={() => setState({ sidebarOpen: true })} />
      <div className="chat-title">
        <span className="group-title"># {groupView.group.name}</span>
        {d && <>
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
            <Icon name="branch" size={14} />{view.repo.name}{view.repo.shortSha && <code>{view.repo.shortSha}</code>}
          </span>
        )}
        {d && d.status !== 'ended' && (
          <Button size="sm" onClick={onFinish}
            title="Wrap up the discussion, review what came out of it, and end it">
            <Icon name="wrap" size={14} /> Finish
          </Button>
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
    <IconButton icon="pane" className="pane-toggle" onClick={toggleDocs} pressed={open} count={count}
      title={`${open ? 'Hide' : 'Show'} the side pane${count ? `: ${count} waiting for your review` : ''}`}
      label={`${open ? 'Hide' : 'Show'} the side pane${count ? `, ${count} to review` : ''}`} />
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
    <Popover label="Discussion mode" trigger={({ open, toggle }) => (
      <Button size="sm" className="mode-btn" onClick={toggle} disabled={ended} aria-haspopup="menu" aria-expanded={open} title={MODE_DESC[d.mode]}>
        {MODE_LABEL[d.mode]}
        {d.mode !== 'manual' && <span className="mode-limit" title="Automatic turn limit">{limit}</span>}
        <Icon name="chevron" size={12} />
      </Button>
    )} panelClassName="mode-menu">
      {close => (<>
        {(['manual', 'auto', 'settle'] as Mode[]).map(m => (
          <MenuItem key={m} radio checked={d.mode === m} description={MODE_DESC[m]}
            onClick={() => { setMode(m); if (m === 'manual') close(); }}>{MODE_LABEL[m]}</MenuItem>
        ))}
        {d.mode !== 'manual' && (
          <div className="menu-settings">
            <label className="inline-field">
              <span>{d.mode === 'settle' ? 'Maximum automatic turns' : 'Automatic turns per message'}</span>
              <input className="control control-sm num" type="number" min={d.mode === 'settle' ? 1 : 0} max={d.mode === 'settle' ? 100 : 50} value={limit}
                onChange={e => setLimit(parseInt(e.target.value, 10))} aria-label="Automatic turn limit" />
            </label>
            <Checkbox label="Ask me before each automatic turn" checked={d.approveEach}
              onChange={e => void attempt(() => api.updateDiscussion(d.id, { approveEach: e.target.checked }))} />
          </div>
        )}
      </>)}
    </Popover>
  );
}

function MoreMenu({ d, onSettings, onBriefing, onProviders }: { d?: Discussion } & Omit<ChatActions, 'onNewDiscussion'>) {
  const open = useStore(s => s.docsOpen);
  return (
    <Popover trigger={({ open: o, toggle }) => (
      <IconButton label="More" icon="more" onClick={toggle} aria-haspopup="menu" aria-expanded={o} />
    )}>
      {close => <>
        <MenuItem onClick={() => { close(); onBriefing(); }} description="What the models know when a discussion starts">Briefing</MenuItem>
        <MenuItem onClick={() => { close(); onSettings(); }}>Group settings</MenuItem>
        <MenuItem onClick={() => { close(); toggleDocs(); }}>{open ? 'Hide' : 'Show'} the side pane</MenuItem>
        <MenuItem onClick={() => { close(); onProviders(); }}>Providers</MenuItem>
        {d && <RepoSection d={d} />}
        {d && d.status !== 'ended' && <>
          <MenuSeparator />
          <MenuItem danger onClick={() => {
            close();
            if (!confirm('End this discussion without the wrap-up review? The transcript stays; nothing is approved; new messages will need a new discussion.')) return;
            void attempt(async () => {
              const res = await api.end(d.id);
              if (res.knowledgeProposals > 0) {
                setRightTab('review');
                toast(`${res.knowledgeProposals} knowledge item${res.knowledgeProposals === 1 ? '' : 's'} from this discussion await your review.`, 'info');
              }
            });
          }}>End without review</MenuItem>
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
    <MenuSection title="Repository">
    <label className="menu-field" title="Participants may read this repository (read-only); answers cite the commit">
      <span className="sr-only">Repository for this discussion</span>
      <select className="control control-sm" value={view.repoId ?? ''} onChange={e => void setDiscussionRepo(e.target.value || null)} disabled={d.status === 'ended'}
        aria-label="Repository for this discussion">
        <option value="">None</option>
        {ready.map(r => <option key={r.id} value={r.id}>{label(r)}</option>)}
      </select>
      <span className="menu-field-hint">Read-only. Answers cite the commit.</span>
    </label>
    </MenuSection>
  );
}

/** E2: click an avatar to change that participant's model, effort or role — for this discussion only, or always. */
function ParticipantBadge({ p, d, override }: { p: Participant; d?: Discussion; override?: { model?: string; effort?: Effort | null } }) {
  const model = override?.model ?? p.model;
  const effort = override && 'effort' in override ? override.effort : p.effort;
  return (
    <Popover kind="dialog" label={`${p.name} settings`} className="pbadge-wrap" panelClassName="participant-panel" trigger={({ open, toggle }) => (
      <button type="button" className="pbadge" onClick={toggle} aria-haspopup="dialog" aria-expanded={open}
        title={`${p.name}${p.roleTitle ? `, ${p.roleTitle}` : ''}\n@${p.handle}\n${model}${effort ? `, ${effort} effort` : ''}${override ? '\nDifferent settings in this discussion' : ''}`}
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
    <div className="participant-pop" onMouseDown={e => e.stopPropagation()}>
      <header className="pp-head">
        <Avatar name={p.name} color={p.color} size={28} />
        <div><strong>{p.name}</strong><span className="pp-sub"><span>@{p.handle}</span><span>{providerLabel(p.provider)}</span></span></div>
      </header>
      <div className="segmented" role="radiogroup" aria-label="Apply to">
        <button type="button" role="radio" aria-checked={discussionScope} className={discussionScope ? 'on' : ''} disabled={ended}
          onClick={() => setScope('discussion')}>This discussion</button>
        <button type="button" role="radio" aria-checked={!discussionScope} className={!discussionScope ? 'on' : ''} onClick={() => setScope('always')}>Always</button>
      </div>
      <ModelPicker compact provider={p.provider} model={model} effort={effort} onChange={(m, e) => { setModel(m); setEffort(e); }} />
      {!discussionScope && (
        <div className="pp-role">
          <Button variant="link" size="sm" aria-expanded={roleOpen} onClick={() => setRoleOpen(v => !v)}>
            {roleOpen ? 'Hide role' : `Role: ${roleTitle || 'none'}`}
          </Button>
          {roleOpen && <>
            <Field label="Role title"><input value={roleTitle} onChange={e => setRoleTitle(e.target.value)} maxLength={100} /></Field>
            <Field label="Role instructions"><textarea rows={5} value={rolePrompt} onChange={e => setRolePrompt(e.target.value)} /></Field>
          </>}
        </div>
      )}
      {discussionScope && <p className="hint">Group default: {p.model}{p.effort ? `, ${p.effort} effort` : ''}. {p.provider === 'claude-cli' ? 'Changing it starts a new Claude session with a catch-up of this discussion.' : ''}</p>}
      <div className="actions">
        {discussionScope && override && <Button variant="link" size="sm" onClick={() => void reset()}>Reset to group default</Button>}
        <span className="spacer" />
        <Button variant="ghost" size="sm" onClick={close}>Cancel</Button>
        <Button variant="primary" size="sm" disabled={busy || !model} onClick={() => void save()}>Save</Button>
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
        <Button variant="primary" size="sm" onClick={() => void attempt(() => api.approveRun(r.id))}>Allow</Button>
        <Button variant="ghost" size="sm" onClick={() => void attempt(() => api.rejectRun(r.id))}>Skip</Button>
      </span>,
    );
  }
  if (queued.length) parts.push(<span key="q">{queued.map(name).join(', ')} next</span>);
  if (d.mode !== 'manual' && budget && budget.maxAuto > 0) {
    parts.push(<span key="b" className={`counter${budget.closed ? ' muted' : ''}`}
      title={budget.closeReason ? `Automatic turns stopped: ${REASON_LABEL[budget.closeReason] ?? budget.closeReason}` : 'Automatic turns used in this exchange'}>
      Automatic turns {budget.launches} of {budget.maxAuto}</span>);
  }
  return (
    <div className="activity" role="status" aria-live="polite">
      <span className="typing" aria-hidden="true"><i /><i /><i /></span>
      <div className="activity-parts">
        {parts.map((p, i) => <span key={i} className="activity-part">{p}</span>)}
      </div>
      <Button size="sm" onClick={() => void attempt(() => api.stop(d.id))} title="Stop all running and queued turns">
        <Icon name="stop" size={12} /> Stop
      </Button>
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
        <Banner key={p.provider} tone="warn" actions={p.provider === 'chatgpt'
            ? <Button variant="primary" size="sm" onClick={() => void attempt(async () => {
              const { authorizeUrl } = await api.signIn('chatgpt');
              window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
              setSigningIn(true);
            })}>{signingIn ? 'Waiting for sign-in…' : 'Sign in with ChatGPT'}</Button>
            : <Button size="sm" onClick={onProviders}>Open providers</Button>}>
          <strong>{providerLabel(p.provider)}</strong> isn't ready{p.detail ? `: ${p.detail}` : '.'}
        </Banner>
      ))}
      {errors.map(m => (
        <Banner key={m.id} tone="warn" actions={<IconButton label="Dismiss" icon="close" size="sm" onClick={() => dismiss(m.id)} />}>
          <strong>{people.find(p => p.id === m.participantId)?.name}</strong>: {m.meta.error!.message}
        </Banner>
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
      <p>Address someone with an @mention. The mode is <strong>{MODE_LABEL[mode]}</strong>: {MODE_DESC[mode].charAt(0).toLowerCase() + MODE_DESC[mode].slice(1)}</p>
      <ul>
        {people.map(p => (
          <li key={p.id}>
            <Avatar name={p.name} color={p.color} size={24} />
            <span className="welcome-name">@{p.handle}</span>
            <span className="welcome-role">{p.roleTitle}</span>
            <span className="welcome-model">{p.model}{p.effort ? `, ${p.effort} effort` : ''}</span>
          </li>
        ))}
      </ul>
      <p className="hint">Enter sends and Shift+Enter adds a line. Type <code>/wrap</code> to wrap up or <code>/stop</code> to stop everything.</p>
    </div>
  );
}

function EmptyMain() {
  const projects = useStore(s => s.projects);
  const loaded = useStore(s => s.loaded);
  return (
    <main className="chat">
      <div className="chat-head minimal">
        <IconButton label="Open sidebar" icon="menu" className="mobile-only" onClick={() => setState({ sidebarOpen: true })} />
      </div>
      {!loaded ? <EmptyState>Loading…</EmptyState> : projects.length === 0
        ? <EmptyState icon="plus" title="Welcome to Founders Office">Create a project with the + in the sidebar, then a group chat with your AI colleagues.</EmptyState>
        : <EmptyState icon="menu" title="No group open">Pick a group chat in the sidebar, or create one with the + next to a project.</EmptyState>}
    </main>
  );
}
