import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  activeProject, attempt, openUsage, dismissOptimistic, refreshGroup, refreshProviders, rememberModel, retryOptimistic, reviewCount, setDiscussionRepo, setRightTab, setState,
  toast, toggleDocs, useStore,
} from '../store.ts';
import type { Discussion, DiscussionView, Effort, Message, Mode, Participant, Run } from '../types.ts';
import { CTO_PERSON, EFFORT_LABEL, MODE_DESC, MODE_LABEL, REASON_LABEL, participantInk, providerLabel, relativeDay } from '../lib.ts';
import {
  Avatar, Banner, Button, ClaudeStar, EmptyState, Icon, IconButton, Listbox, Menu, MenuGroup, MenuItem, MenuItemRadio, MenuSeparator, Popover, PopoverSection,
  RadioGroup, Stepper, Submenu, Switch, confirmAction, type ListOption,
  SectionHeader,
  Chip,
  Card,
} from '../ui/index.ts';
import { LiveRun, MessageItem } from './MessageItem.tsx';
import { groupsInStage } from '../routes.ts';
import { Composer } from './Composer.tsx';
import { ModelPicker } from './Dialogs.tsx';
import { FinishSheet } from './Finish.tsx';
import { UsageMeter } from './Usage.tsx';
import { AppearanceSubmenu } from './Appearance.tsx';

export interface ChatActions {
  /** Open group settings; with a participant id, focused on that participant. */
  onSettings: (participantId?: string) => void;
  onBriefing: () => void;
  onProviders: () => void;
  onNewProject?: () => void;
  onNewGroup?: () => void;
  onNewDiscussion: () => void;
}

export function Chat(actions: ChatActions) {
  const groupView = useStore(s => s.groupView);
  const view = useStore(s => s.discussionView);
  const live = useStore(s => s.live);
  const activity = useStore(s => s.activity);
  const optimisticAll = useStore(s => s.optimistic);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [finishing, setFinishing] = useState(false);

  // The project's CTO answers @CTO in discussions under its own id; it renders like a participant.
  const people = useMemo(() => new Map([[CTO_PERSON.id, CTO_PERSON], ...(groupView?.participants ?? []).map(p => [p.id, p] as const)]), [groupView]);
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

  if (!groupView) return <EmptyMain onNewProject={actions.onNewProject} onNewGroup={actions.onNewGroup} />;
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
                      <Button size="sm" onClick={() => void retryOptimistic(o.clientId)}>Retry</Button>
                      <Button size="sm" onClick={() => dismissOptimistic(o.clientId)}>Discard</Button>
                    </div>
                  )}
                </div>
              </div>
            </article>
          ))}
          {/* B4: only replies that are streaming text appear in the transcript; who is running or next shows in the activity line. */}
          {/* A running reply also appears once it shows activity (reasoning or tool calls) before any text. */}
          {runs.filter(r => r.status === 'running' && (live[r.id] || activity[r.id]?.length)).map(r => <LiveRun key={r.id} run={r} text={live[r.id]} p={people.get(r.participantId)} />)}
        </div>
      </div>
      {unseen && (
        <Chip tone="inverse" className="new-pill" onClick={() => { toBottom(true); setUnseen(false); }}>New messages</Chip>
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
        <UsageMeter />
        <div className="avatar-stack" aria-label="Participants">
          {people.map(p => <ParticipantBadge key={p.id} p={p} d={d} override={d?.overrides[p.id]} onEditRole={() => onSettings(p.id)} />)}
        </div>
        {d && <ModeMenu d={d} />}
        {view?.repo && (
          <span className="repo-chip-head" data-tip="Read-only. Change it under Repository in the ⋯ menu.">
            <Icon name="branch" size={14} />{view.repo.name}{view.repo.shortSha && <code>{view.repo.shortSha}</code>}
            <span className="sr-only">: participants can read this repository (read-only)</span>
          </span>
        )}
        {d && d.status !== 'ended' && (
          <Button size="sm" onClick={onFinish} data-tip="Write the wrap-up, review what came out of it, and end the discussion">
            <Icon name="wrap" size={14} /> Finish
          </Button>
        )}
        <PaneToggle />
        <MoreMenu d={d} onSettings={() => onSettings()} onBriefing={onBriefing} onProviders={onProviders} />
      </div>
    </header>
  );
}

function PaneToggle() {
  const open = useStore(s => s.docsOpen);
  const count = useStore(reviewCount);
  return (
    <IconButton icon="pane" className="pane-toggle" onClick={toggleDocs} pressed={open} count={count}
      tip={`${open ? 'Hide' : 'Show'} the side pane${count ? ` (${count} to review)` : ''}`}
      label={`${open ? 'Hide' : 'Show'} the side pane${count ? `, ${count} to review` : ''}`} />
  );
}

const MODE_OPTIONS: ListOption<Mode>[] = (['manual', 'auto', 'settle'] as Mode[]).map(m => ({ value: m, label: MODE_LABEL[m], description: MODE_DESC[m] }));

/** C1 + C3: the discussion mode (a list with check marks) plus the chosen mode's turn limit and per-turn approval. */
function ModeMenu({ d }: { d: Discussion }) {
  const ended = d.status === 'ended';
  const setMode = (mode: Mode) => void attempt(() => api.updateDiscussion(d.id, { mode }));
  const limit = d.mode === 'settle' ? d.settleCeiling : d.autoLimit;
  const setLimit = (n: number) => void attempt(() => api.updateDiscussion(d.id, d.mode === 'settle' ? { settleCeiling: n } : { autoLimit: n }));
  return (
    <Popover kind="dialog" label="Discussion mode" placement="bottom-start" width={320} panelClassName="mode-panel" trigger={({ triggerProps }) => (
      <Button size="sm" className="mode-btn" {...triggerProps} disabled={ended}>
        {MODE_LABEL[d.mode]}
        {d.mode !== 'manual' && <span className="mode-limit" aria-label={`, up to ${limit} automatic turns`}>{limit}</span>}
        <Icon name="chevronDown" size={14} />
      </Button>
    )}>
      {close => (<>
        <Listbox label="Discussion mode" options={MODE_OPTIONS} value={d.mode} activeSelected
          onChange={m => { if (m !== d.mode) setMode(m); if (m === 'manual') close(); }} />
        {d.mode !== 'manual' && (
          <PopoverSection label="Automatic turn settings">
            <div className="pop-field-row">
              <span>{d.mode === 'settle' ? 'Maximum automatic turns' : 'Automatic turns per message'}</span>
              <Stepper size="sm" label={d.mode === 'settle' ? 'Maximum automatic turns' : 'Automatic turns per message'} value={limit}
                min={d.mode === 'settle' ? 1 : 0} max={d.mode === 'settle' ? 100 : 50} onChange={setLimit} />
            </div>
            <Switch label="Ask before each automatic turn" checked={d.approveEach}
              onChange={e => void attempt(() => api.updateDiscussion(d.id, { approveEach: e.target.checked }))} />
          </PopoverSection>
        )}
      </>)}
    </Popover>
  );
}

/** ⋯: Briefing · Repository ▸ | Group settings · Providers · Usage · Hide side pane · Appearance ▸ | End without review. */
function MoreMenu({ d, onSettings, onBriefing, onProviders }: { d?: Discussion; onSettings: () => void; onBriefing: () => void; onProviders: () => void }) {
  const open = useStore(s => s.docsOpen);
  const endWithoutReview = async (disc: Discussion) => {
    const ok = await confirmAction({
      title: 'End without review?', confirmLabel: 'End discussion', danger: true,
      body: 'The transcript stays and nothing is approved. Proposed items stay in the Review tab. New messages will need a new discussion.',
    });
    if (!ok) return;
    void attempt(async () => {
      const res = await api.end(disc.id);
      if (res.knowledgeProposals > 0) {
        setRightTab('review');
        toast(`${res.knowledgeProposals} knowledge item${res.knowledgeProposals === 1 ? '' : 's'} from this discussion await your review.`, 'info');
      }
    });
  };
  return (
    <Menu label="More" placement="bottom-end" trigger={({ triggerProps }) => (
      <IconButton label="More" icon="more" {...triggerProps} />
    )}>
      {() => <>
        {d && <MenuItem onSelect={onBriefing}>Briefing</MenuItem>}
        {d && <RepoSubmenu d={d} />}
        {d && <MenuSeparator />}
        <MenuItem onSelect={onSettings}>Group settings</MenuItem>
        <MenuItem onSelect={onProviders}>Accounts…</MenuItem>
        <MenuItem onSelect={openUsage}>Usage</MenuItem>
        <MenuItem onSelect={toggleDocs}>{open ? 'Hide side pane' : 'Show side pane'}</MenuItem>
        <AppearanceSubmenu />
        {d && d.status !== 'ended' && <>
          <MenuSeparator />
          <MenuItem danger onSelect={() => void endWithoutReview(d)}>End without review</MenuItem>
        </>}
      </>}
    </Menu>
  );
}

/** Read-only repository the participants may inspect in this discussion (a submenu of ⋯). */
function RepoSubmenu({ d }: { d: Discussion }) {
  const view = useStore(s => s.discussionView);
  const repos = useStore(s => s.repos);
  if (!view) return null;
  const ready = repos.filter(r => r.status === 'ready' || r.id === view.repoId);
  const current = ready.find(r => r.id === view.repoId);
  return (
    <Submenu label="Repository" value={current ? current.name : 'None'} disabled={d.status === 'ended'}>
      <MenuGroup label="Participants can read it; answers cite the commit">
        <MenuItemRadio checked={!view.repoId} onSelect={() => void setDiscussionRepo(null)}>None</MenuItemRadio>
        {ready.map(r => (
          <MenuItemRadio key={r.id} checked={r.id === view.repoId} secondary={r.shortSha ?? undefined}
            onSelect={() => void setDiscussionRepo(r.id)}>{r.name}</MenuItemRadio>
        ))}
      </MenuGroup>
      {!ready.length && <p className="lb-empty">Connect a repository in the Sources tab.</p>}
    </Submenu>
  );
}

/** E2: click an avatar to change that participant's model and effort — for this discussion, or for the whole group. */
function ParticipantBadge({ p, d, override, onEditRole }: {
  p: Participant; d?: Discussion; override?: { model?: string; effort?: Effort | null }; onEditRole: () => void;
}) {
  const model = override?.model ?? p.model;
  const effort = override && 'effort' in override ? override.effort : p.effort;
  return (
    <Popover kind="dialog" label={`${p.name} settings`} placement="bottom-end" width={320} panelClassName="pp-panel"
      trigger={({ triggerProps }) => (
        <Chip className="pbadge" {...triggerProps} aria-label={`${p.name} settings`}
          data-tip={`${p.name}: ${model}${effort ? `, ${EFFORT_LABEL[effort] ?? effort} effort` : ''}${override ? ' (this discussion)' : ''}`}>
          <Avatar name={p.name} color={p.color} size={26} />
          {override && <span className="pbadge-dot" aria-hidden="true" />}
        </Chip>
      )}>
      {close => <ParticipantPopover p={p} d={d} override={override} close={close} onEditRole={() => { close(); onEditRole(); }} />}
    </Popover>
  );
}

function ParticipantPopover({ p, d, override, close, onEditRole }: {
  p: Participant; d?: Discussion; override?: { model?: string; effort?: Effort | null }; close: () => void; onEditRole: () => void;
}) {
  const ended = !d || d.status === 'ended';
  const [scope, setScope] = useState<'discussion' | 'group'>(ended ? 'group' : 'discussion');
  const [model, setModel] = useState(override?.model ?? p.model);
  const [effort, setEffort] = useState<Effort | null>(override && 'effort' in override ? override.effort ?? null : p.effort);
  const [busy, setBusy] = useState(false);
  const discussionScope = scope === 'discussion' && !ended;
  const save = async () => {
    setBusy(true);
    const ok = await attempt(async () => {
      if (discussionScope) await api.setOverride(d!.id, p.id, { model, effort });
      else { await api.updateParticipant(p.id, { model, effort }); await refreshGroup(); }
      rememberModel(p.provider, model, effort);
      return true;
    });
    setBusy(false);
    if (ok) { toast(discussionScope ? `Saved for this discussion. ${p.name} uses it from the next turn.` : `Saved for all discussions in this group.`, 'info'); close(); }
  };
  const reset = async () => {
    if (!d) return;
    const ok = await attempt(() => api.clearOverride(d.id, p.id));
    if (ok) { toast(`${p.name} uses the group settings again`, 'info'); close(); }
  };
  return (
    <div className="pp">
      <header className="pp-head">
        <Avatar name={p.name} color={p.color} size={32} />
        <div className="pp-id">
          <strong>{p.name}</strong>
          <span className="pp-sub">{p.roleTitle && <span>{p.roleTitle}</span>}<span>{providerLabel(p.provider)}</span></span>
        </div>
      </header>
      <ModelPicker layout="stack" provider={p.provider} model={model} effort={effort} onChange={(m, e) => { setModel(m); setEffort(e); }} />
      {override && !ended && (
        <p className="pp-note">
          <span>This discussion uses its own settings.</span>
          <Button size="sm" onClick={() => void reset()}>Reset</Button>
        </p>
      )}
      <RadioGroup label="Applies to" value={discussionScope ? 'discussion' : 'group'} onChange={v => setScope(v)} options={[
        { value: 'discussion', label: 'This discussion', disabled: ended,
          description: p.provider === 'claude-cli' ? 'Starts a new Claude session with a catch-up' : undefined },
        { value: 'group', label: 'All discussions in this group' },
      ]} />
      <footer className="pp-actions">
        <Button size="sm" onClick={onEditRole}>Edit role…</Button>
        <span className="spacer" />
        <Button size="sm" onClick={close}>Cancel</Button>
        <Button variant="primary" size="sm" loading={busy} disabled={!model} onClick={() => void save()}>Save</Button>
      </footer>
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
  // Claude gets its own working star next to its name; the line's leading spinner stays for everyone else.
  const isClaude = (r: Run) => people.get(r.participantId)?.provider === 'claude-cli';
  for (const r of running) {
    parts.push(<span key={r.id}>{isClaude(r) && <><ClaudeStar color={participantInk(people.get(r.participantId)?.color)} /> </>}
      <strong>{name(r)}</strong> {r.kind === 'synthesis' ? 'is writing the wrap-up' : 'is replying'}</span>);
  }
  const othersActive = running.some(r => !isClaude(r)) || waiting.length > 0 || queued.length > 0;
  for (const r of waiting) {
    parts.push(
      <span key={r.id} className="approval">
        <strong>{name(r)}</strong> wants an automatic turn
        <Button variant="primary" size="sm" onClick={() => void attempt(() => api.approveRun(r.id))}>Allow</Button>
        <Button size="sm" onClick={() => void attempt(() => api.rejectRun(r.id))}>Skip</Button>
      </span>,
    );
  }
  if (queued.length) parts.push(<span key="q">{queued.map(name).join(', ')} next</span>);
  if (d.mode !== 'manual' && budget && budget.maxAuto > 0) {
    parts.push(<span key="b" className={`counter${budget.closed ? ' muted' : ''}`}
      data-tip={budget.closeReason ? `Automatic turns stopped: ${REASON_LABEL[budget.closeReason] ?? budget.closeReason}` : 'Automatic turns used in this exchange'}>
      Automatic turns {budget.launches} of {budget.maxAuto}</span>);
  }
  return (
    <div className="activity" role="status" aria-live="polite">
      {othersActive && <span className="typing" aria-hidden="true"><i /><i /><i /></span>}
      <div className="activity-parts">
        {parts.map((p, i) => <span key={i} className="activity-part">{p}</span>)}
      </div>
      <Button size="sm" onClick={() => void attempt(() => api.stop(d.id))} data-tip="Stop all running and queued turns">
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
            : <Button size="sm" onClick={onProviders}>Open accounts</Button>}>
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
    <Card as="div" className="welcome" title="New discussion" headingAs="h3">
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
    </Card>
  );
}

/**
 * A discussion stage (Define or Design) with no discussion open: the same empty state for both, worded for the stage.
 * Define: "no group chats yet" → New group chat. Design: "no design discussions yet" → New design discussion.
 */
export function EmptyMain({ stage = 'define', onNewProject, onNewGroup }: { stage?: 'define' | 'design'; onNewProject?: () => void; onNewGroup?: () => void }) {
  const project = useStore(activeProject);
  const allGroups = useStore(s => (s.activeProjectId ? s.groupsByProject[s.activeProjectId] : undefined));
  const groups = useMemo(() => (allGroups ? groupsInStage(allGroups, stage) : undefined), [allGroups, stage]);
  const loaded = useStore(s => s.loaded);
  return (
    <main className="chat">
      <div className="chat-head minimal">
        <IconButton label="Open sidebar" icon="menu" className="mobile-only" onClick={() => setState({ sidebarOpen: true })} />
        <div className="head-right"><UsageMeter /></div>
      </div>
      {!loaded ? <EmptyState>Loading…</EmptyState>
        : !project
          ? <EmptyState icon="plus" title="Welcome to Assembly Line">
              Each project is a separate workspace with its own discussions, documents and knowledge.
              {onNewProject && <div><Button variant="primary" onClick={onNewProject}>New project</Button></div>}
            </EmptyState>
          : groups && groups.length === 0
            ? stage === 'design'
              ? <EmptyState icon="plus" title={`${project.name} has no design discussions yet`}>
                  The UI/UX designer turns the approved spec into flows, screens and clickable mockups. You can invite the product manager and tech lead.
                  {onNewGroup && <div><Button variant="primary" onClick={onNewGroup}>New design discussion</Button></div>}
                </EmptyState>
              : <EmptyState icon="plus" title={`${project.name} has no group chats yet`}>
                  A group chat holds the participants you discuss this project with.
                  {onNewGroup && <div><Button variant="primary" onClick={onNewGroup}>New group chat</Button></div>}
                </EmptyState>
            : <EmptyState icon="menu" title="No group open">Pick a group chat in the sidebar.</EmptyState>}
    </main>
  );
}
