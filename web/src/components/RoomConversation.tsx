// RoomConversation: a room's conversation as a building block (docs/DESIGN.md → How to build a stage body): earlier
// chapters (folded), the current chapter's messages, the activity line, the composer and the chapter confirm bar. It
// renders full width or as ChatLayout's conversation pane; the room's header controls live outside it,
// in the page header: RoomParticipants, ChapterCrumb (the breadcrumb's `Chapter n ▾`: Wrap up / Close chapter), roomMenuItems (⋯)
// and useRoomShortcuts.
// It shows the store's open room and chapter (selectGroup / openStage); nothing here picks a room by itself.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  attempt, closeChapter, closeWrapUp, confirmChapter, dismissOptimistic, newTopic, openRoomView, openWrapUp, prefillComposer, refreshGroup, refreshProviders,
  rememberModel, retryOptimistic, roomPeople, setDiscussionRepo, toast, toggleChapter, useStore,
} from '../store.ts';
import type { ChapterView, Discussion, DiscussionView, Effort, Message, Mode, Participant, RoomView, Run } from '../types.ts';
import { CTO_PERSON, EFFORT_LABEL, modeLabel, REASON_LABEL, participantInk, providerLabel, relativeDay } from '../lib.ts';
import {
  RoleMark, Banner, Button, ClaudeStar, EmptyState, Icon, IconButton, Menu, MenuGroup, MenuItem, MenuItemRadio, Popover,
  RadioGroup, Submenu, Chip, Card, Prose, LinkButton, RowButton, Twisty, Status, Dialog, Field, CrumbButton, cx,
} from '../ui/index.ts';
import { AttachmentChips, LiveRun, MessageItem } from './MessageItem.tsx';
import { Composer } from './Composer.tsx';
import { chapterDate, chapterTitle, dividerParts, pastChapters, pendingChapter } from '../chapters.ts';
import { is, keysOf } from '../shortcuts.ts';
import { ModelPicker } from './Dialogs.tsx';
import { FinishSheet } from './Finish.tsx';
import { StarterChips } from './Starters.tsx';
import { ConversationMap } from './ConversationMap.tsx';

export interface RoomConversationProps {
  /** Open Settings › Accounts (from a provider banner). */
  onProviders: () => void;
  /** A stage's own card for an empty chapter (e.g. Define states the spec's state); default: the generic welcome. */
  welcome?: ReactNode;
}

/** The open room's conversation (store: groupView, discussionView). */
export function RoomConversation({ onProviders, welcome }: RoomConversationProps) {
  const groupView = useStore(s => s.groupView);
  const view = useStore(s => s.discussionView);
  const live = useStore(s => s.live);
  const activity = useStore(s => s.activity);
  const optimisticAll = useStore(s => s.optimistic);
  const room = useStore(s => openRoomView(s));
  const chaptersOpen = useStore(s => s.chaptersOpen);
  const chapterMessages = useStore(s => s.chapterMessages);
  const jump = useStore(s => s.chapterJump);
  const allPeople = useStore(s => s.rooms);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const finishing = useStore(s => s.wrapUpOpen);

  // The project's CTO answers @CTO in discussions under its own id; it renders like a participant. Guests from the other
  // rooms answer here too, under their own ids.
  const people = useMemo(() => new Map([[CTO_PERSON.id, CTO_PERSON], ...roomPeople({ rooms: allPeople, groupView }).map(p => [p.id, p] as const)]), [groupView, allPeople]);
  const activePeople = useMemo(() => (groupView?.participants ?? []).filter(p => p.active), [groupView]);
  // Guests: the other rooms' active participants whose handle no member has (members win; one per handle, in stage order).
  const guests = useMemo(() => {
    const taken = new Set(activePeople.map(p => p.handle.toLowerCase()));
    const out: Participant[] = [];
    for (const r of allPeople ?? []) {
      if (r.group.id === groupView?.group.id) continue;
      for (const p of r.participants) {
        const h = p.handle.toLowerCase();
        if (p.active && !taken.has(h)) { taken.add(h); out.push(p); }
      }
    }
    return out;
  }, [allPeople, groupView, activePeople]);
  const guestRoom = useMemo(() => new Map((allPeople ?? []).flatMap(r => r.participants.map(p => [p.id, r.name] as const))), [allPeople]);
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
  // The conversation map scrolls elsewhere: stop following the bottom until the owner scrolls back down.
  const stopFollowing = useCallback(() => { atBottom.current = false; }, []);
  const toBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);
  useLayoutEffect(() => {
    if (atBottom.current) toBottom(); else setUnseen(true);
  }, [messages.length, liveLen, runs.length, optimistic.length, toBottom]);
  useEffect(() => { atBottom.current = true; setUnseen(false); setReplyTo(null); setEditing(null); closeWrapUp(); requestAnimationFrame(() => toBottom()); },
    [view?.discussion.id, toBottom]);
  // A jump to a past chapter (sidebar, search): its divider comes into view once it is unfolded.
  useEffect(() => {
    if (!jump) return;
    atBottom.current = false;
    let tries = 0;
    const go = () => {
      const el = document.getElementById(`chapter-${jump.id}`);
      if (el) { el.scrollIntoView({ behavior: 'auto', block: 'start' }); return; }
      if (++tries < 25) setTimeout(go, 80);
    };
    requestAnimationFrame(go);
  }, [jump]);
  if (!groupView || !view) return <div className="room-conv"><EmptyState>Loading…</EmptyState></div>;
  const d = view.discussion;
  const active = d.status !== 'ended';
  const past = room ? pastChapters(room.chapters) : [];
  const currentN = room?.chapters.find(c => c.id === d.id)?.n;
  const pending = room ? pendingChapter(room.chapters) : null;

  // Day dividers. With earlier chapters above, the current chapter's own divider carries the day its first message was
  // written ("Chapter 4 · Today"), so the two never stack; later day changes get their own divider.
  const chapterDivider = past.length > 0 && !!currentN;
  const firstDay = messages[0] ? relativeDay(messages[0].createdAt) : null;
  const items: ReactNode[] = [];
  let lastDay = chapterDivider && firstDay ? firstDay : '';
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
  const lead = room?.participants.find(p => p.id === room.leadId);
  const empty = messages.length === 0 && optimistic.length === 0;

  return (
    <div className="room-conv">
      <ProviderBanner view={view} people={activePeople} onProviders={onProviders} />
      <div className="chat-area">
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        {/* The column (docs/DESIGN.md → Alignment, A1/A2): one box holds the messages and, as a sticky footer, the
            activity line and the message box, so they share the scroll area's content box and its two edges. */}
        <div className="conv-col">
        <div className="chat-inner">
          {/* Earlier chapters: folded dividers in the same scroll (unfold to read one). */}
          {past.map(c => (
            <ChapterDivider key={c.id} c={c} open={chaptersOpen.includes(c.id)} messages={chapterMessages[c.id]} people={people} />
          ))}
          {chapterDivider && <div className="day-divider" id={`chapter-${d.id}`}><span>Chapter {currentN} · {firstDay ?? 'now'}</span></div>}
          {empty && (welcome ?? <Welcome people={activePeople} guests={guests} room={room}
            mode={d.mode} autoLimit={d.mode === 'settle' ? d.settleCeiling : d.autoLimit} active={active} />)}
          {items}
          {optimistic.map(o => (
            <article key={o.clientId} className={`msg msg-owner optimistic${o.error ? ' failed' : ''}`}>
              <header className="msg-head"><span className="msg-name msg-you">You</span><span className="msg-time">{o.error ? 'not sent' : 'sending…'}</span></header>
              {(o.text || o.error) && <Prose className="msg-body is-owner"><span className="pre-wrap">{o.text}</span>
                {o.error && (
                  <div className="status-line failed">{o.error}
                    <Button size="sm" onClick={() => void retryOptimistic(o.clientId)}>Retry</Button>
                    <Button size="sm" onClick={() => dismissOptimistic(o.clientId)}>Discard</Button>
                  </div>
                )}
              </Prose>}
              {o.attachments?.length ? <AttachmentChips list={o.attachments} /> : null}
            </article>
          ))}
          {/* B4: only replies that are streaming text appear in the transcript; who is running or next shows in the activity line. */}
          {/* A running reply also appears once it shows activity (reasoning or tool calls) before any text. */}
          {runs.filter(r => r.status === 'running' && (live[r.id] || activity[r.id]?.length)).map(r => <LiveRun key={r.id} run={r} text={live[r.id]} p={people.get(r.participantId)} />)}
        </div>
        <div className="conv-foot">
          {unseen && (
            <Chip tone="inverse" className="new-pill" onClick={() => { toBottom(true); setUnseen(false); }}>New messages</Chip>
          )}
          {active && <ActivityLine view={view} people={people} />}
          {/* An empty chapter (ChatGPT's new chat): the starters as chips just above the box, inside the column. */}
          {active && empty && room && <StarterChips stage={room.stage} onPick={prefillComposer} />}
          {active && (
            <Composer people={activePeople} guests={guests} guestRoom={guestRoom} discussion={d} defaultRoute={groupView.group.defaultRoute}
              replyTo={replyTo} onClearReply={() => setReplyTo(null)} editing={editing} onClearEdit={() => setEditing(null)}
              top={pending && room ? <ChapterBar c={pending} lead={lead} /> : null}
              onSent={() => { atBottom.current = true; toBottom(true); }} />
          )}
          {!active && <div className="composer-ended">This chapter is closed. Its transcript is kept.</div>}
        </div>
        </div>
      </div>
      {/* One tick per message you sent, across every chapter (ConversationMap.tsx); hidden below two. */}
      {room && <ConversationMap scroller={scroller} groupId={room.group.id} chapters={room.chapters} currentId={d.id} messages={messages} onJump={stopFollowing} />}
      </div>
      {finishing && <FinishSheet onClose={closeWrapUp} />}
    </div>
  );
}


/**
 * ⌥N anywhere in a room (outside dialogs): close this chapter and start the next (the lead proposes a title).
 * Call once per room page.
 */
export function useRoomShortcuts() {
  const room = useStore(s => openRoomView(s));
  useEffect(() => {
    if (!room) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !is('room.newTopic', e) || (e.target as Element | null)?.closest?.('[role="dialog"]')) return;
      e.preventDefault();
      void newTopic();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [room]);
}

/** Replies queued, waiting for approval or running in the open chapter (the page header's "● n working"). */
export function useRoomActivity(): { count: number; stop: () => void } {
  const view = useStore(s => s.discussionView);
  const count = view && view.discussion.status !== 'ended' ? view.runs.length : 0;
  const id = view?.discussion.id;
  const stop = useCallback(() => { if (id) void attempt(() => api.stop(id)); }, [id]);
  return { count, stop };
}

const WRAP_DESC = 'Summarise the chapter so far and review the knowledge it proposes; the chapter stays open';
const CLOSE_DESC = 'File this chapter and start the next; the lead agent proposes a title and summary';

/**
 * The breadcrumb's chapter segment (decision 3, rooms.md P4): `Chapter n ▾` opens this chapter's actions — Wrap up (the
 * chapter stays open) and Close chapter (⌥N). There is no rename for chapters (their title is proposed and confirmed when
 * they close). A chapter that can no longer be closed shows as plain text; no open chapter, nothing.
 */
export function ChapterCrumb() {
  const room = useStore(s => openRoomView(s));
  const view = useStore(s => s.discussionView);
  const d = view?.discussion;
  const chapter = room?.chapters.find(c => c.id === d?.id);
  if (!d || !chapter) return null;
  const label = `Chapter ${chapter.n}`;
  const open = d.status !== 'ended' && chapter.state === 'open';
  if (!open) return <span className="crumb-text">{label}</span>;
  // Close chapter needs something to file: a message from the owner or a participant (the server checks the same).
  const hasMessages = !!view?.messages.some(m => m.authorKind !== 'system');
  return (
    <Menu label={`${label} actions`} placement="bottom-start" width={320} trigger={({ triggerProps }) => (
      <CrumbButton {...triggerProps} data-tip={`The current chapter of the ${room?.name ?? ''} chat · its actions`}>{label}</CrumbButton>
    )}>
      {() => <>
        <MenuItem onSelect={openWrapUp} description={WRAP_DESC}>Wrap up</MenuItem>
        <MenuItem onSelect={() => void closeChapter()} disabled={!hasMessages} secondary={keysOf('room.newTopic')}
          description={hasMessages ? CLOSE_DESC : 'This chapter has no messages yet'}>Close chapter…</MenuItem>
      </>}
    </Menu>
  );
}

/** The room's participants in the page header: their avatars ▾, opening a list; a row opens that person's settings. */
export function RoomParticipants({ onSettings }: { onSettings: (participantId?: string) => void }) {
  const groupView = useStore(s => s.groupView);
  const d = useStore(s => s.discussionView?.discussion);
  const people = useMemo(() => (groupView?.participants ?? []).filter(p => p.active), [groupView]);
  if (!people.length) return null;
  return <ParticipantsMenu people={people} d={d} onSettings={onSettings} />;
}

/** ⋯ items for a room: only room actions — Briefing, Repository ▸ (read-only, with its commit), Chat settings. */
export function roomMenuItems(o: { onBriefing: () => void; onSettings: () => void }) {
  return <RoomMenuItems {...o} />;
}
function RoomMenuItems({ onBriefing, onSettings }: { onBriefing: () => void; onSettings: () => void }) {
  const d = useStore(s => s.discussionView?.discussion);
  return <>
    {d && <MenuItem onSelect={onBriefing}>Briefing</MenuItem>}
    {d && <RepoSubmenu d={d} />}
    <MenuItem onSelect={onSettings}>Chat settings</MenuItem>
  </>;
}

/**
 * Each agent's live state in the open chapter, from its runs (explicit statuses, nothing inferred): 'waiting' when a run
 * of that agent waits for the owner's approval (awaiting_approval), else 'working' while one is running. Waiting wins.
 */
export type AgentState = 'working' | 'waiting';
export function useAgentStates(): Record<string, AgentState> {
  const view = useStore(s => s.discussionView);
  return useMemo(() => {
    const out: Record<string, AgentState> = {};
    if (!view || view.discussion.status === 'ended') return out;
    for (const r of view.runs) {
      if (r.status === 'awaiting_approval') out[r.participantId] = 'waiting';
      else if (r.status === 'running' && out[r.participantId] !== 'waiting') out[r.participantId] = 'working';
    }
    return out;
  }, [view]);
}
const STATE_LABEL: Record<AgentState, string> = { working: 'replying', waiting: 'waits for you' };
/** The dot on an agent's mark: pulsing sand while replying, amber when it waits for the owner. */
function StateDot({ state }: { state?: AgentState }) {
  return state ? <span className={`agent-state is-${state}`} aria-hidden="true" /> : null;
}

/** How many role marks the header shows before "+n". */
const PEOPLE_SHOWN = 4;

/** The participants: their role marks ▾ (or "n ▾" in a narrow header), opening a list; a row opens that person's settings. */
function ParticipantsMenu({ people, d, onSettings }: { people: Participant[]; d?: Discussion; onSettings: (participantId?: string) => void }) {
  const states = useAgentStates();
  const names = joinList(people.map(p => (states[p.id] ? `${p.name} (${STATE_LABEL[states[p.id]]})` : p.name)));
  return (
    <Popover kind="dialog" label="Agents" placement="bottom-end" width={340} panelClassName="pp-panel" trigger={({ triggerProps }) => (
      <Button size="sm" {...triggerProps} aria-label={`Agents: ${names}`} data-tip={`Agents: ${names}`}>
        <span className="people-avatars" aria-hidden="true">
          {people.slice(0, PEOPLE_SHOWN).map(p => (
            <span key={p.id} className="people-avatar">
              <RoleMark p={p} />
              <StateDot state={states[p.id]} />
              {d?.overrides[p.id] && <span className="pbadge-dot" />}
            </span>
          ))}
          {people.length > PEOPLE_SHOWN && <span className="people-more">+{people.length - PEOPLE_SHOWN}</span>}
        </span>
        <span className="people-count" aria-hidden="true">{people.length}</span>
        <Twisty open />
      </Button>
    )}>
      {close => <ParticipantsPanel people={people} d={d} close={close} onEditRole={id => { close(); onSettings(id); }} />}
    </Popover>
  );
}

function ParticipantsPanel({ people, d, close, onEditRole }: {
  people: Participant[]; d?: Discussion; close: () => void; onEditRole: (participantId: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(people.length === 1 ? people[0].id : null);
  const states = useAgentStates();
  const p = people.find(x => x.id === selected);
  if (p) {
    return (
      <div className="pp-wrap">
        {people.length > 1 && <LinkButton size="sm" className="pp-back" onClick={() => setSelected(null)}>← All agents</LinkButton>}
        <ParticipantPopover p={p} d={d} override={d?.overrides[p.id]} close={close} onEditRole={() => onEditRole(p.id)} />
      </div>
    );
  }
  return (
    <ul className="pp-list" aria-label="Agents">
      {people.map(x => {
        const o = d?.overrides[x.id];
        const model = o?.model ?? x.model;
        const effort = o && 'effort' in o ? o.effort : x.effort;
        return (
          <li key={x.id}><RowButton className="pp-row" onClick={() => setSelected(x.id)} aria-label={`${x.name} settings`}>
            <span className="people-avatar"><RoleMark p={x} /><StateDot state={states[x.id]} /></span>
            <span className="pp-row-name">{x.name}</span>
            <span className="pp-row-role">{states[x.id] ? <span className={`agent-state-text is-${states[x.id]}`}>{STATE_LABEL[states[x.id]]}</span> : x.roleTitle}</span>
            <span className="pp-row-model">{model}{effort ? ` · ${EFFORT_LABEL[effort] ?? effort}` : ''}{o ? ' · this chapter' : ''}</span>
          </RowButton></li>
        );
      })}
    </ul>
  );
}

const joinList = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** Read-only repository the participants may inspect in this discussion (a submenu of ⋯). */
function RepoSubmenu({ d }: { d: Discussion }) {
  const view = useStore(s => s.discussionView);
  const repos = useStore(s => s.repos);
  if (!view) return null;
  const ready = repos.filter(r => r.status === 'ready' || r.id === view.repoId);
  const current = ready.find(r => r.id === view.repoId);
  return (
    <Submenu label="Repository" value={current ? `${current.name}${current.shortSha ? ` @ ${current.shortSha}` : ''} · read-only` : 'None'} disabled={d.status === 'ended'}>
      <MenuGroup label="Agents can read it; answers cite the commit">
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
    if (ok) { toast(discussionScope ? `Saved for this chapter. ${p.name} uses it from its next reply.` : 'Saved for every chapter in this chat', 'info'); close(); }
  };
  const reset = async () => {
    if (!d) return;
    const ok = await attempt(() => api.clearOverride(d.id, p.id));
    if (ok) { toast(`${p.name} uses the chat settings again`, 'info'); close(); }
  };
  return (
    <div className="pp">
      <header className="pp-head">
        <RoleMark p={p} size={24} />
        <div className="pp-id">
          <strong>{p.name}</strong>
          <span className="pp-sub">{p.roleTitle && <span>{p.roleTitle}</span>}<span>{providerLabel(p.provider)}</span></span>
        </div>
      </header>
      <ModelPicker layout="stack" provider={p.provider} model={model} effort={effort} onChange={(m, e) => { setModel(m); setEffort(e); }} />
      {override && !ended && (
        <p className="pp-note">
          <span>This chapter uses its own settings.</span>
          <Button size="sm" onClick={() => void reset()}>Reset</Button>
        </p>
      )}
      <RadioGroup label="Applies to" value={discussionScope ? 'discussion' : 'group'} onChange={v => setScope(v)} options={[
        { value: 'discussion', label: 'This chapter', disabled: ended,
          description: p.provider === 'claude-cli' ? 'Claude starts afresh with a summary of the chapter so far' : undefined },
        { value: 'group', label: 'Every chapter in this chat' },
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
  const name = (r: Run) => people.get(r.participantId)?.name ?? 'Agent';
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
        <strong>{name(r)}</strong> asks to reply automatically
        <Button variant="primary" size="sm" onClick={() => void attempt(() => api.approveRun(r.id))}>Allow</Button>
        <Button size="sm" onClick={() => void attempt(() => api.rejectRun(r.id))}>Skip</Button>
      </span>,
    );
  }
  if (queued.length) parts.push(<span key="q">{queued.map(name).join(', ')} next</span>);
  if (d.mode !== 'manual' && budget && budget.maxAuto > 0) {
    parts.push(<span key="b" className={`counter${budget.closed ? ' muted' : ''}`}
      data-tip={budget.closeReason ? `Automatic replies stopped: ${REASON_LABEL[budget.closeReason] ?? budget.closeReason}` : 'Automatic replies used for your last message'}>
      Automatic replies {budget.launches} of {budget.maxAuto}</span>);
  }
  return (
    <div className="activity" role="status" aria-live="polite">
      {othersActive && <span className="typing" aria-hidden="true"><i /><i /><i /></span>}
      <div className="activity-parts">
        {parts.map((p, i) => <span key={i} className="activity-part">{p}</span>)}
      </div>
      <Button size="sm" onClick={() => void attempt(() => api.stop(d.id))} data-tip="Stop all replies, including queued ones">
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

/**
 * An empty chapter: the stage's purpose, the agents in this chat (and the other agents that can be @mentioned), how
 * replies work, starter prompts and how chapters work.
 */
function Welcome({ people, guests, room, mode, autoLimit, active }: {
  people: Participant[]; guests: Participant[]; room?: RoomView; mode: Mode; autoLimit: number; active: boolean;
}) {
  const handles = guests.map(g => `@${g.handle}`);
  return (
    <Card as="div" className="welcome" title={room ? room.name : 'Welcome'} headingAs="h3">
      {room && <p>{room.purpose}</p>}
      {/* One line per agent (G22): mark, name, role; the model is in its tip (the role cuts with … rather than wrap). */}
      <ul>
        {people.map(p => (
          <li key={p.id} data-tip={`${p.model}${p.effort ? ` · ${EFFORT_LABEL[p.effort] ?? p.effort}` : ''}`}>
            <RoleMark p={p} />
            <span className="welcome-name">{p.name}{room?.leadId === p.id ? ' · lead' : ''}</span>
            <span className="welcome-role">{p.roleTitle}</span>
          </li>
        ))}
      </ul>
      <p className="hint">Replies: {modeLabel(mode, autoLimit).toLowerCase()} (change it under the box).
        {handles.length > 0 && <> Mention {joinOr(handles)} to bring in another agent.</>}
        {room && <> {keysOf('room.newTopic')} starts a new chapter.</>}</p>
    </Card>
  );
}

const joinOr = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`);

/**
 * A past chapter in the room's scroll: a folded divider "── title · date · n decisions · Spec v11 ──" (explicit records
 * only, chapters.ts dividerParts). Unfolded, it shows the confirmed summary and the chapter's messages, read-only.
 */
function ChapterDivider({ c, open, messages, people }: { c: ChapterView; open: boolean; messages?: Message[]; people: Map<string, Participant> }) {
  const pending = c.state === 'closing' || c.state === 'proposed';
  const byId = useMemo(() => new Map((messages ?? []).map(m => [m.id, m])), [messages]);
  return (
    <section className={cx('chapter', open && 'is-open')} id={`chapter-${c.id}`} aria-label={`Chapter ${c.n}: ${chapterTitle(c)}`}>
      <RowButton className="chapter-divider" aria-expanded={open} onClick={() => toggleChapter(c.id)}
        data-tip={c.summary || (pending ? 'Waiting for you to confirm its title' : `${c.messageCount} messages`)}>
        <Twisty open={open} />
        <span className="chapter-label">{dividerParts(c).join(' · ')}</span>
        {pending && <Status kind="review" dot>to confirm</Status>}
      </RowButton>
      {open && (
        // Read-only: the chapter is filed; its messages keep Copy but have no Reply or Edit.
        <div className="chapter-body" aria-label={`Chapter ${c.n}, read-only`}>
          <p className="chapter-readonly">Chapter {c.n} · read-only
            <LinkButton size="sm" onClick={() => toggleChapter(c.id)}>Fold</LinkButton></p>
          {c.summary && <p className="chapter-summary"><span className="chapter-summary-label">Summary</span>{c.summary}</p>}
          {!messages ? <p className="hint">Loading…</p>
            : messages.filter(m => m.kind !== 'notice').map(m => (
              <MessageItem key={m.id} m={m} people={people} byId={byId} onReply={() => {}} onEdit={() => {}} discussionActive={false} readOnly />
            ))}
        </div>
      )}
    </section>
  );
}

/**
 * The closed chapter waiting for the owner (amber: it needs you): while the lead writes, a line saying so; then its
 * proposal with Confirm (one click), Edit… (a sheet with the title and summary) and Skip (title "Chapter n · date").
 * Confirm is a secondary button: the page's one strong button is the stage's own action (G8). The bar wraps rather than
 * cut its text (G19).
 */
function ChapterBar({ c, lead }: { c: ChapterView; lead?: Participant }) {
  const [editing, setEditing] = useState(false);
  const fallback = `Chapter ${c.n} · ${chapterDate(c.closedAt ?? c.createdAt)}`;
  const who = lead?.name ?? 'The lead agent';
  return (
    <div className="composer-bar is-attention" role="status">
      {c.state === 'closing' ? (
        <span><strong>Chapter {c.n} closed.</strong> {who} is proposing a title and summary…</span>
      ) : c.proposedTitle ? (
        <span data-tip={c.proposedSummary ?? undefined}><strong>Chapter {c.n} closed.</strong> {who} proposes “{c.proposedTitle}”.</span>
      ) : (
        <span><strong>Chapter {c.n} closed.</strong> {c.proposalError ?? 'No title was proposed.'}</span>
      )}
      {/* The buttons wrap as one group, under the text when the column is narrow. Secondary: the page's one strong action is the stage's approval in the output's bar (docs/DESIGN.md → Outputs). */}
      <div className="composer-bar-actions">
        {c.state === 'proposed' && c.proposedTitle && <Button size="sm" onClick={() => void confirmChapter(c.id, {})}>Confirm</Button>}
        {c.state === 'proposed' && <Button size="sm" onClick={() => setEditing(true)}>{c.proposedTitle ? 'Edit…' : 'Name it…'}</Button>}
        <Button size="sm" onClick={() => void confirmChapter(c.id, { skip: true })} data-tip={`Title it “${fallback}”, with no summary`}>Skip</Button>
      </div>
      {editing && <ChapterSheet c={c} fallback={fallback} onClose={() => setEditing(false)} />}
    </div>
  );
}

function ChapterSheet({ c, fallback, onClose }: { c: ChapterView; fallback: string; onClose: () => void }) {
  const [title, setTitle] = useState(c.proposedTitle ?? '');
  const [summary, setSummary] = useState(c.proposedSummary ?? '');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const ok = await confirmChapter(c.id, { title: title.trim(), summary: summary.trim() });
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Dialog variant="sheet" title={`Chapter ${c.n}`} onClose={onClose} footer={<>
      <span className="spacer" />
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} onClick={() => void save()}>Save</Button>
    </>}>
      <form className="form-stack" onSubmit={e => { e.preventDefault(); void save(); }}>
        <Field label="Title" hint={`Left empty: “${fallback}”.`}>
          <input autoFocus value={title} onChange={e => setTitle(e.target.value)} maxLength={80} placeholder={fallback} />
        </Field>
        <Field label="Summary" hint="2–4 sentences. New chapters start from these summaries, not the transcript.">
          <textarea rows={5} value={summary} onChange={e => setSummary(e.target.value)} maxLength={1200} />
        </Field>
      </form>
    </Dialog>
  );
}

