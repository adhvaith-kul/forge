import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  attempt, dismissOptimistic, retryOptimistic, reviewCount, setDiscussionRepo, setRightTab, setState, toast, toggleDocs, useStore,
} from '../store.ts';
import type { Discussion, Message, Mode, Participant } from '../types.ts';
import { MODE_DESC, MODE_LABEL, REASON_LABEL, relativeDay } from '../lib.ts';
import { Avatar, Icon, Popover } from './ui.tsx';
import { LiveRun, MessageItem } from './MessageItem.tsx';
import { Composer } from './Composer.tsx';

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
  useEffect(() => { atBottom.current = true; setUnseen(false); setReplyTo(null); setEditing(null); requestAnimationFrame(() => toBottom()); },
    [view?.discussion.id, toBottom]);

  if (!groupView) return <EmptyMain />;
  if (!view) {
    return (
      <main className="chat">
        <ChatHeader {...actions} />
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
      <ChatHeader {...actions} />
      {d.status === 'wrapping' && <div className="banner">Wrapping up — no further debate. Waiting for the synthesis…</div>}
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
          {runs.map(r => <LiveRun key={r.id} run={r} text={live[r.id]} p={people.get(r.participantId)} />)}
        </div>
      </div>
      {unseen && (
        <button type="button" className="new-pill" onClick={() => { toBottom(true); setUnseen(false); }}>
          <Icon name="arrowDown" size={14} /> New messages
        </button>
      )}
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
    </main>
  );
}

/** One row: "# Group · Topic" on the left; participants, mode, run controls, pane toggle and ⋯ on the right. */
function ChatHeader({ onSettings, onBriefing, onProviders }: ChatActions) {
  const groupView = useStore(s => s.groupView)!;
  const view = useStore(s => s.discussionView);
  const d = view?.discussion;
  const [topic, setTopic] = useState(d?.topic ?? '');
  useEffect(() => setTopic(d?.topic ?? ''), [d?.id, d?.topic]);
  const busy = (view?.runs ?? []).length > 0;
  const people = groupView.participants.filter(p => p.active);

  // Turn counter for the latest owner-started chain.
  const lastRoot = [...(view?.messages ?? [])].reverse().find(m => m.authorKind === 'owner' && !m.meta.command);
  const budget = lastRoot ? view?.budgets.find(b => b.rootId === lastRoot.id) : undefined;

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
          {people.map(p => <ParticipantBadge key={p.id} p={p} override={d?.overrides[p.id]} />)}
        </div>
        {d && <ModeMenu d={d} />}
        {d && budget && budget.maxAuto > 0 && d.status !== 'ended' && (
          <span className={`turns${budget.closed ? ' closed' : ''}`}
            title={budget.closeReason ? `Automatic turns stopped: ${REASON_LABEL[budget.closeReason] ?? budget.closeReason}` : 'Automatic turns used for your last message'}>
            {budget.launches}/{budget.maxAuto}
          </span>
        )}
        {view?.repo && (
          <span className="repo-chip-head" title={`Participants can read ${view.repo.name}@${view.repo.shortSha ?? ''} (read-only). Change it in the ⋯ menu.`}>
            <Icon name="branch" size={12} />{view.repo.name}{view.repo.shortSha ? `@${view.repo.shortSha}` : ''}
          </span>
        )}
        {d && busy && (
          <button type="button" className="btn danger small" onClick={() => void attempt(() => api.stop(d.id))} title="Stop all running and queued turns">
            <Icon name="stop" size={12} /> Stop
          </button>
        )}
        {d && d.status === 'active' && (
          <button type="button" className="btn small" onClick={() => void attempt(() => api.wrap(d.id))}
            title="Finish current replies, stop debate and write a synthesis">
            <Icon name="wrap" size={14} /> Wrap up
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
            if (!confirm('End this discussion? The transcript stays; new messages will need a new discussion.')) return;
            void attempt(async () => {
              const res = await api.end(d.id);
              if (res.knowledgeProposals > 0) {
                setRightTab('knowledge');
                toast(`${res.knowledgeProposals} knowledge item${res.knowledgeProposals === 1 ? '' : 's'} from this discussion await your review.`, 'info');
              }
            });
          }}>End discussion</button>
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

function ParticipantBadge({ p, override }: { p: Participant; override?: { model?: string; effort?: string | null } }) {
  const model = override?.model ?? p.model;
  const effort = override && 'effort' in override ? override.effort : p.effort;
  return (
    <span className="pbadge" title={`${p.name}${p.roleTitle ? ` — ${p.roleTitle}` : ''}\n@${p.handle} · ${model}${effort ? ` · ${effort}` : ''}${override ? ' (override for this discussion)' : ''}`}>
      <Avatar name={p.name} color={p.color} size={26} />
      {override && <span className="pbadge-dot" aria-hidden="true" />}
    </span>
  );
}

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
