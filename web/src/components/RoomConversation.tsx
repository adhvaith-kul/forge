// RoomConversation: a room's conversation as a building block (docs/DESIGN.md → How to build a stage body): earlier
// chapters (folded), the current chapter's messages, the activity line, the composer and the chapter confirm bar. It
// renders full width or as ChatLayout's conversation pane; the room's header controls live outside it,
// in the page header: ChapterCrumb (the breadcrumb's `Chapter n ▾`, the chapter switcher), ChapterActions (Wrap up and
// Close chapter as icon buttons), RoomParticipants (the agents' avatar stack), roomMenuItems (⋯) and useRoomShortcuts.
// It shows the store's open room and chapter (selectGroup / openStage); nothing here picks a room by itself.
import { ModelName } from './ModelName.tsx';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  attempt, closeChapter, closeWrapUp, confirmChapterWithUndo, dismissOptimistic, newTopic, openChapter, openRoomView, openWrapUp, prefillComposer, sendStarter, refreshGroup, refreshProviders,
  openSettings, rememberModel, retryOptimistic, roomPeople, setDiscussionRepo, toast, toggleChapter, useStore,
} from '../store.ts';
import type { ChapterView, Discussion, DiscussionView, Effort, Message, Participant, ProviderStatus, RoomView, Run } from '../types.ts';
import { CTO_PERSON, EFFORT_LABEL, REASON_LABEL, participantInk, providerLabel, relativeDay, replyBehaviour } from '../lib.ts';
import {
  RoleMark, Banner, Button, ClaudeStar, EmptyState, Icon, IconButton, Menu, MenuGroup, MenuItem, MenuItemRadio, MenuSeparator, Popover,
  RadioGroup, Submenu, Chip, Card, Prose, LinkButton, RowButton, Twisty, Status, Dialog, Field, CrumbButton, Tag, cx,
} from '../ui/index.ts';
import { AttachmentChips, LiveRun, MessageItem } from './MessageItem.tsx';
import { Composer } from './Composer.tsx';
import { chapterActionReason, chapterDate, chapterTitle, dividerParts, pastChapters, pendingChapter, switcherRows } from '../chapters.ts';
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
      {/* In an empty chapter the welcome card says which account isn't ready (AccountsLine); the banner then only carries errors. */}
      <ProviderBanner view={view} people={activePeople} onProviders={onProviders} accountsInCard={empty} />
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
          {empty && (welcome ?? <Welcome people={activePeople} room={room} d={d} />)}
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
          {active && empty && room && <StarterChips stage={room.stage} onSend={sendStarter} onFill={prefillComposer} />}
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

/** A chapter action in the page header: its name, a short description, its shortcut, and why it is unavailable (or null). */
export interface ChapterAction { label: string; desc: string; keys?: string; reason: string | null; run: () => void }

/**
 * The open chapter's actions — Wrap up (summarise; the chapter stays open) and Close chapter (file it and start the
 * next; ⌥N), each with why it is unavailable (chapters.ts chapterActionReason). Null when no chapter is shown.
 */
export function useChapterActions(): { wrap: ChapterAction; close: ChapterAction } | null {
  const room = useStore(s => openRoomView(s));
  const view = useStore(s => s.discussionView);
  const d = view?.discussion;
  const chapter = room?.chapters.find(c => c.id === d?.id);
  if (!d || !chapter) return null;
  const reason = chapterActionReason({ ended: d.status === 'ended', state: chapter.state, messages: view?.messages ?? [] });
  return {
    wrap: { label: 'Wrap up', desc: 'Summarise the chapter and review its proposals', reason, run: openWrapUp },
    close: { label: 'Close chapter', desc: 'File this chapter and start the next', keys: keysOf('room.newTopic'), reason, run: () => void closeChapter() },
  };
}

/** The tooltip of a chapter action: "Name · shortcut", then the description, or why it is unavailable. */
const actionTip = (a: ChapterAction) => `${a.label}${a.keys ? ` · ${a.keys}` : ''}\n${a.reason ?? a.desc}`;

/**
 * The chapter actions as the header's quiet 28px icon buttons (in its right group). An unavailable one stays focusable
 * with its reason in the tooltip. Below the header's fold width (layout.ts HEADER_FOLD) they move into ⋯
 * (roomMenuItems with chapterActions).
 */
export function ChapterActions() {
  const actions = useChapterActions();
  if (!actions) return null;
  return (
    <span className="chapter-actions">
      <IconButton icon="wrapUp" label={actions.wrap.label} tip={actionTip(actions.wrap)} unavailable={!!actions.wrap.reason} onClick={actions.wrap.run} />
      <IconButton icon="closeChapter" label={actions.close.label} tip={actionTip(actions.close)} unavailable={!!actions.close.reason}
        aria-keyshortcuts="Alt+N" onClick={actions.close.run} />
    </span>
  );
}

/** The chapter actions as ⋯ items, when the header is too narrow for their buttons. */
function ChapterActionItems() {
  const actions = useChapterActions();
  if (!actions) return null;
  return <>
    {[actions.wrap, actions.close].map(a => (
      <MenuItem key={a.label} onSelect={a.run} disabled={!!a.reason} secondary={a.keys} description={a.reason ?? a.desc}>{a.label}</MenuItem>
    ))}
    <MenuSeparator />
  </>;
}

/**
 * The breadcrumb's chapter segment: `Chapter n ▾` switches chapters (Slack's and Linear's switchers). The open chapter is
 * checked; the filed ones follow newest first with their titles and closed date, or "to confirm" while one waits for the
 * owner (the sidebar's list, chapters.ts). Choosing a past chapter opens it as the sidebar does (unfolded in the room's
 * scroll). There is no rename: a chapter's title is proposed and confirmed when it closes.
 */
export function ChapterCrumb() {
  const room = useStore(s => openRoomView(s));
  const d = useStore(s => s.discussionView?.discussion);
  const chapter = room?.chapters.find(c => c.id === d?.id);
  if (!room || !d || !chapter) return null;
  const label = `Chapter ${chapter.n}`;
  const rows = switcherRows(room.chapters, chapter.id);
  const groups = (['Current', 'Past chapters'] as const).map(g => ({ g, rows: rows.filter(r => r.group === g) })).filter(x => x.rows.length);
  return (
    <Menu label="Chapters" placement="bottom-start" width={320} trigger={({ triggerProps }) => (
      <CrumbButton {...triggerProps} data-tip={`${chapterTitle(chapter)} · switch chapter`}>{label}</CrumbButton>
    )}>
      {() => groups.map(({ g, rows }) => (
        <MenuGroup key={g} label={g}>
          {rows.map(r => (
            <MenuItemRadio key={r.id} checked={r.checked} secondary={r.detail}
              onSelect={() => { if (!r.checked) void openChapter(room.group.id, r.id); }}>{r.title}</MenuItemRadio>
          ))}
        </MenuGroup>
      ))}
    </Menu>
  );
}

/** The room's agents in the page header: an overlapping avatar stack and their count (Slack's channel members button). */
export function RoomParticipants({ onSettings }: { onSettings: (participantId?: string) => void }) {
  const groupView = useStore(s => s.groupView);
  const d = useStore(s => s.discussionView?.discussion);
  const people = useMemo(() => (groupView?.participants ?? []).filter(p => p.active), [groupView]);
  if (!people.length) return null;
  return <ParticipantsMenu people={people} d={d} onSettings={onSettings} />;
}

/** ⋯ items for a room: the chapter actions while folded, then the room's own — Briefing, Repository ▸, Chat settings. */
export function roomMenuItems(o: { onBriefing: () => void; onSettings: () => void; chapterActions?: boolean }) {
  return <RoomMenuItems {...o} />;
}
function RoomMenuItems({ onBriefing, onSettings, chapterActions }: { onBriefing: () => void; onSettings: () => void; chapterActions?: boolean }) {
  const d = useStore(s => s.discussionView?.discussion);
  return <>
    {chapterActions && <ChapterActionItems />}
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

/** How many role marks the header's stack shows (the count beside it says how many there are). */
const PEOPLE_SHOWN = 3;

/**
 * One agent as a row (the intro card and the agents popover): its mark, name, a Lead tag for the stage's lead and its
 * role; then the model it uses in this chapter (with its effort) and how it replies. Explicit fields only.
 */
function AgentRow({ p, lead, d, state }: { p: Participant; lead: boolean; d?: Discussion; state?: AgentState }) {
  const o = d?.overrides[p.id];
  const model = o?.model ?? p.model;
  const effort = o && 'effort' in o ? o.effort : p.effort;
  return (
    <>
      <span className="people-avatar agent-row-mark"><RoleMark p={p} size={24} /><StateDot state={state} /></span>
      <span className="agent-row-line">
        <span className="agent-row-name">{p.name}</span>
        {lead && <Tag tip="The stage's lead agent: it writes the stage's document">Lead</Tag>}
        {p.roleTitle && <span className="agent-row-role">{p.roleTitle}</span>}
        {state && <span className={`agent-state-text is-${state}`}>{STATE_LABEL[state]}</span>}
      </span>
      <span className="agent-row-facts">
        <span>{providerLabel(p.provider)} · <ModelName provider={p.provider} id={model} />{effort ? ` · ${EFFORT_LABEL[effort] ?? effort}` : ''}{o ? ' (this chapter)' : ''}</span>
        {d && <span>{replyBehaviour(d.mode, d.mode === 'settle' ? d.settleCeiling : d.autoLimit)}</span>}
      </span>
    </>
  );
}

const leadFirst = (people: Participant[], leadId: string | null) => [...people].sort((a, b) => Number(b.id === leadId) - Number(a.id === leadId));

/** The chat's agents as rows, the lead first: the intro card's list. */
export function AgentList({ people, leadId, d }: { people: Participant[]; leadId: string | null; d?: Discussion }) {
  return (
    <ul className="agent-list" aria-label="Agents in this chat">
      {leadFirst(people, leadId).map(p => <li key={p.id} className="agent-row"><AgentRow p={p} lead={p.id === leadId} d={d} /></li>)}
    </ul>
  );
}

/**
 * The header's agents button: their role marks overlapping (at most three) and how many there are. It opens a popover
 * listing them as rows (AgentRow); a row opens that agent's model settings, and Manage agents… opens Chat settings ›
 * Agents (add, edit, remove).
 */
function ParticipantsMenu({ people, d, onSettings }: { people: Participant[]; d?: Discussion; onSettings: (participantId?: string) => void }) {
  const states = useAgentStates();
  const leadId = useStore(s => openRoomView(s)?.leadId ?? null);
  const ordered = leadFirst(people, leadId);
  const names = joinList(ordered.map(p => `${p.name}${p.id === leadId ? ' (lead)' : ''}${states[p.id] ? ` (${STATE_LABEL[states[p.id]]})` : ''}`));
  return (
    <Popover kind="dialog" label="Agents in this chat" placement="bottom-end" width={360} panelClassName="pp-panel" trigger={({ triggerProps }) => (
      <Button size="sm" className="people-btn" {...triggerProps} aria-label={`Agents: ${names}`} data-tip={`Agents: ${names}`}>
        <span className="people-stack" aria-hidden="true">
          {ordered.slice(0, PEOPLE_SHOWN).map(p => (
            <span key={p.id} className="people-avatar">
              <RoleMark p={p} size={18} />
              <StateDot state={states[p.id]} />
              {d?.overrides[p.id] && <span className="pbadge-dot" />}
            </span>
          ))}
        </span>
        <span className="people-count" aria-hidden="true">{people.length}</span>
      </Button>
    )}>
      {close => <ParticipantsPanel people={ordered} leadId={leadId} d={d} close={close}
        onEditRole={id => { close(); onSettings(id); }} onManage={() => { close(); onSettings(); }} />}
    </Popover>
  );
}

function ParticipantsPanel({ people, leadId, d, close, onEditRole, onManage }: {
  people: Participant[]; leadId: string | null; d?: Discussion; close: () => void; onEditRole: (participantId: string) => void; onManage: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const states = useAgentStates();
  const p = people.find(x => x.id === selected);
  if (p) {
    return (
      <div className="pp-wrap">
        <LinkButton size="sm" className="pp-back" onClick={() => setSelected(null)}>← All agents</LinkButton>
        <ParticipantPopover p={p} d={d} override={d?.overrides[p.id]} close={close} onEditRole={() => onEditRole(p.id)} />
      </div>
    );
  }
  return (
    <div className="pp-wrap">
      <p className="pp-title">Agents in this chat</p>
      <ul className="pp-list" aria-label="Agents">
        {people.map(x => (
          <li key={x.id}><RowButton className="agent-row pp-row" onClick={() => setSelected(x.id)} aria-label={`${x.name}: model and settings`}>
            <AgentRow p={x} lead={x.id === leadId} d={d} state={states[x.id]} />
          </RowButton></li>
        ))}
      </ul>
      <footer className="pp-foot">
        <Button size="sm" onClick={onManage} data-tip="Add, edit or remove agents in Chat settings">Manage agents…</Button>
      </footer>
    </div>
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
function ProviderBanner({ view, people, onProviders, accountsInCard }: { view: DiscussionView; people: Participant[]; onProviders: () => void; accountsInCard: boolean }) {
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
  const down = accountsInCard ? [] : providers.filter(p => used.includes(p.provider) && !p.ready);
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
 * An empty chapter (Slack's and Teams' channel intro): the stage's purpose and the agents in this chat as rows — mark,
 * name, Lead tag, role, model and how it replies (AgentList). Define has its own card (Spec.tsx DefineWelcome).
 */
function Welcome({ people, room, d }: { people: Participant[]; room?: RoomView; d: Discussion }) {
  return (
    <Card as="div" className="welcome" title={room ? room.name : 'Welcome'} headingAs="h3">
      {room && <p>{room.purpose}</p>}
      <AgentList people={people} leadId={room?.leadId ?? null} d={d} />
      <AccountsLine people={people} />
    </Card>
  );
}

/**
 * The welcome card's accounts line (C3): each account this chat's agents use and its state, from the server's provider
 * status — "Claude · Ready   ChatGPT · Sign in" — rendered only while one of them isn't ready; Sign in opens
 * Settings › Accounts. While it shows, the banner above the chat leaves those accounts out (one place to say it).
 */
export function AccountsLine({ people }: { people: Participant[] }) {
  const providers = useStore(s => s.providers);
  const used = [...new Set(people.map(p => p.provider))];
  const rows = used.map(id => providers.find(p => p.provider === id)).filter((p): p is ProviderStatus => !!p);
  if (!rows.some(p => !p.ready)) return null;
  return (
    <p className="welcome-accounts" aria-label="Accounts this chat's agents use">
      <span className="welcome-accounts-label">Accounts</span>
      {rows.map(p => (
        <span key={p.provider} className="welcome-account">
          <span>{providerLabel(p.provider)}</span><span aria-hidden="true">·</span>
          {p.ready ? <span className="welcome-account-ready">Ready</span>
            : <LinkButton size="sm" onClick={() => openSettings('accounts')} data-tip={p.detail ? `Not ready: ${p.detail}` : 'Not ready · Settings › Accounts'}
                aria-label={`Sign in to ${providerLabel(p.provider)} in Settings › Accounts`}>Sign in</LinkButton>}
        </span>
      ))}
    </p>
  );
}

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
        {c.state === 'proposed' && c.proposedTitle && <Button size="sm" onClick={() => void confirmChapterWithUndo(c.id)}>Confirm</Button>}
        {c.state === 'proposed' && <Button size="sm" onClick={() => setEditing(true)}>{c.proposedTitle ? 'Edit…' : 'Name it…'}</Button>}
        <Button size="sm" onClick={() => void confirmChapterWithUndo(c.id, { skip: true })} data-tip={`Title it “${fallback}”, with no summary`}>Skip</Button>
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
    const ok = await confirmChapterWithUndo(c.id, { title: title.trim(), summary: summary.trim() });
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

