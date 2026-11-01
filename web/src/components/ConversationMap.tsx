// The conversation map (docs/DESIGN.md → Shell → RoomConversation → Conversation map): a narrow rail along the right
// edge of a conversation's scroll with one tick per message the owner sent (Conductor's 20×2 lines every 8px), across
// every chapter of a room. Each chapter is led by its chapter mark, a dot (not a line, so a short chapter never reads as
// a ☰ menu icon), after a larger gap. Ticks of your messages on screen are ink. Hover or focus shows the chapter, time and
// first line; a click (or Enter) goes there, unfolding a past chapter first (toggleChapter, as its divider does).
// ⌥↑ / ⌥↓ step between your messages (shortcuts.ts conv.prevTurn / conv.nextTurn).
// MapRail draws any conversation's map from explicit groups; ConversationMap feeds it a room's chapters, and the CTO's
// conversation (build/Cto.tsx) its one thread.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { api } from '../api.ts';
import { jumpToChapter, toggleChapter } from '../store.ts';
import type { ChapterView, Message } from '../types.ts';
import { RowButton, cx } from '../ui/index.ts';
import { chapterDate, chapterTitle, dividerParts } from '../chapters.ts';
import { buildMap, stepTurn, turnCount, type ChapterTurns, type MapTurn, type TurnPosition } from '../conversationMap.ts';
import { is } from '../shortcuts.ts';
import { scrollMotion } from '../theme.ts';
import { timeLabel } from '../lib.ts';
import { scrollToMessage } from './MessageItem.tsx';

interface Props {
  /** The conversation's scroll area (RoomConversation's .chat-scroll). */
  scroller: RefObject<HTMLDivElement | null>;
  groupId: string;
  chapters: readonly ChapterView[];
  currentId: string;
  /** The current chapter's messages (live). */
  messages: readonly Message[];
  /** Called before the map scrolls the conversation (RoomConversation stops following the bottom). */
  onJump: () => void;
}

/** One group of ticks on the rail: a room's chapter, or a conversation's single thread. */
export interface RailGroup {
  id: string;
  /** The group mark's spoken name ("Chapter 4: Scoring · …") and its tip. */
  name: string; tip: string;
  /** Before each tick's time in its tip: "<title> · <date>". */
  context: string;
  /** The day the group is about (a tick's own day shows when it differs). */
  day: string;
  turns: MapTurn[];
  /** The element standing in for this group's ticks while they are not rendered (a folded chapter's divider). */
  anchorId?: string;
  /** Goes to the group's start (its mark). */
  open: () => void;
  /** Makes the group's messages render before a tick scrolls to one (unfolds a past chapter). */
  reveal?: () => void;
}

interface Flat { t: MapTurn; g: RailGroup }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * ⌥↑ / ⌥↓ belong to the map only when focus is not somewhere that uses them itself: a text field (paragraph moves), a
 * tree, grid or listbox (the roadmap's move, the org chart's sections), a menu or a dialog.
 */
export function mapKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  return !target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="tree"], [role="treegrid"], [role="grid"], [role="listbox"], [role="menu"], [role="dialog"]');
}

/** A room's map: its chapters in order, the current one from its live messages, past ones from GET /rooms/:id/map. */
export function ConversationMap({ scroller, groupId, chapters, currentId, messages, onJump }: Props) {
  // Past chapters' owner messages from the server (GET /rooms/:id/map), refetched when the room's chapters change.
  const [fetched, setFetched] = useState<{ groupId: string; chapters: ChapterTurns[] } | null>(null);
  const chaptersKey = chapters.map(c => `${c.id}:${c.state}`).join(',');
  useEffect(() => {
    let live = true;
    api.roomMap(groupId).then(r => { if (live) setFetched({ groupId, chapters: r.chapters }); }).catch(() => {});
    return () => { live = false; };
  }, [groupId, chaptersKey]);
  const map = useMemo(() => buildMap(chapters, currentId, messages, fetched?.groupId === groupId ? fetched.chapters : null),
    [chapters, currentId, messages, fetched, groupId]);
  const groups = useMemo<RailGroup[]>(() => map.map(mc => {
    const c = mc.chapter;
    const label = dividerParts(c).join(' · ');
    const day = chapterDate(c.closedAt ?? c.createdAt);
    return {
      id: c.id, turns: mc.turns, day, anchorId: `chapter-${c.id}`, context: `${chapterTitle(c)} · ${day}`, tip: label,
      // "Chapter 4: <title> · …", or just "Chapter 4 · …" while the chapter has no title of its own.
      name: label.startsWith(`Chapter ${c.n} `) ? label : `Chapter ${c.n}: ${label}`,
      open: () => {
        if (!mc.current) { jumpToChapter(c.id); return; }
        const el = document.getElementById(`chapter-${c.id}`);
        if (el) el.scrollIntoView({ behavior: scrollMotion(), block: 'start' });
        else scroller.current?.scrollTo({ top: 0, behavior: scrollMotion() });
      },
      reveal: mc.current ? undefined : () => toggleChapter(c.id, true),
    };
  }), [map, scroller]);
  if (turnCount(map) < 2) return null;
  return <MapRail scroller={scroller} groups={groups} onJump={onJump} />;
}

/** The rail (see the top of this file): ticks from `groups`, lit by what is on screen, ⌥↑ / ⌥↓ between them. */
export function MapRail({ scroller, groups, onJump }: { scroller: RefObject<HTMLDivElement | null>; groups: readonly RailGroup[]; onJump: () => void }) {
  const flat = useMemo<Flat[]>(() => groups.flatMap(g => g.turns.map(t => ({ t, g }))), [groups]);

  // Which of your messages are on screen: measured on the message elements (#m-<id>) against the scroll area.
  const positions = useRef<TurnPosition[]>([]);
  const nav = useRef<HTMLElement>(null);
  const [lit, setLit] = useState('');
  const measure = useCallback(() => {
    const sc = scroller.current;
    if (!sc) return;
    const box = sc.getBoundingClientRect();
    // The rail sits just inside the scroll area's scrollbar (its width: offsetWidth − clientWidth − borders, here none).
    nav.current?.style.setProperty('--cm-scrollbar', `${sc.offsetWidth - sc.clientWidth}px`);
    const inside = (id: string) => { const el = document.getElementById(id); return el && sc.contains(el) ? el : null; };
    const pos = flat.map(({ t, g }): TurnPosition => {
      const el = inside(`m-${t.id}`);
      if (el) { const r = el.getBoundingClientRect(); return r.bottom <= box.top ? 'above' : r.top >= box.bottom ? 'below' : 'in'; }
      // Not rendered (a folded past chapter): where its group's anchor is.
      const sec = g.anchorId ? inside(g.anchorId) : null;
      return sec && sec.getBoundingClientRect().top < box.top ? 'above' : 'below';
    });
    positions.current = pos;
    const next = flat.filter((_, i) => pos[i] === 'in').map(x => x.t.id).join(' ');
    setLit(prev => (prev === next ? prev : next));
  }, [flat, scroller]);
  useEffect(() => {
    const sc = scroller.current;
    if (!sc) return;
    let frame = 0;
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); };
    schedule();
    sc.addEventListener('scroll', schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(sc);
    if (sc.firstElementChild) ro.observe(sc.firstElementChild);
    return () => { cancelAnimationFrame(frame); sc.removeEventListener('scroll', schedule); ro.disconnect(); };
  }, [measure, scroller]);
  const litSet = useMemo(() => new Set(lit.split(' ').filter(Boolean)), [lit]);

  // Going there: a tick whose message is not rendered (a folded past chapter) is revealed first, then scrolled into view.
  const lastJump = useRef<string | null>(null);
  const goTurn = useCallback(async (x: Flat) => {
    onJump();
    lastJump.current = x.t.id;
    const sc = scroller.current;
    const found = () => { const el = document.getElementById(`m-${x.t.id}`); return !!el && !!sc?.contains(el); };
    if (!found() && x.g.reveal) {
      x.g.reveal();
      for (let i = 0; i < 50 && !found(); i++) await sleep(80);
    }
    if (found()) scrollToMessage(x.t.id);
  }, [onJump, scroller]);
  const goGroup = useCallback((g: RailGroup) => { onJump(); lastJump.current = null; g.open(); }, [onJump]);

  // ⌥↑ / ⌥↓ anywhere in the conversation (outside fields, trees, lists and dialogs; mapKeyTarget).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const dir = is('conv.prevTurn', e) ? -1 : is('conv.nextTurn', e) ? 1 : 0;
      if (!dir || !mapKeyTarget(e.target)) return;
      measure();
      const i = stepTurn(positions.current, dir, flat.findIndex(x => x.t.id === lastJump.current));
      if (i === null) return;
      e.preventDefault();
      void goTurn(flat[i]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flat, goTurn, measure]);

  // The rail scrolls itself when it is taller than the pane: it keeps the first lit tick in view.
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const l = list.current;
    const b = l?.querySelector<HTMLElement>('.cm-tick.is-lit');
    if (!l || !b || l.scrollHeight <= l.clientHeight) return;
    const pad = b.offsetHeight * 3;
    if (b.offsetTop < l.scrollTop + pad) l.scrollTop = b.offsetTop - pad;
    else if (b.offsetTop + b.offsetHeight > l.scrollTop + l.clientHeight - pad) l.scrollTop = b.offsetTop + b.offsetHeight - l.clientHeight + pad;
  }, [lit]);

  // One tab stop (roving): the first lit tick, else the last; ↑ ↓ Home End move between ticks (shortcuts.ts tree.*).
  const tabStop = flat.find(x => litSet.has(x.t.id))?.t.id ?? flat.at(-1)?.t.id;
  const onNavKey = (e: ReactKeyboardEvent) => {
    const ticks = [...(list.current?.querySelectorAll<HTMLElement>('.cm-tick') ?? [])];
    const at = ticks.indexOf(document.activeElement as HTMLElement);
    const to = is('tree.down', e) ? at + 1 : is('tree.up', e) ? at - 1 : is('tree.first', e) ? 0 : is('tree.last', e) ? ticks.length - 1 : null;
    if (to === null || at < 0) return;
    e.preventDefault();
    ticks[Math.max(0, Math.min(ticks.length - 1, to))]?.focus();
  };

  return (
    <nav ref={nav} className="conv-map" aria-label="Conversation map" onKeyDown={onNavKey}>
      <div className="cm-list" ref={list}>
        {groups.map(g => (
          <div className="cm-chapter" key={g.id}>
            <RowButton className="cm-tick" tabIndex={-1} aria-label={g.name}
              data-tip={g.tip} data-tip-placement="left-center" data-tip-delay="120" onClick={() => goGroup(g)}>
              <span className="cm-dot" aria-hidden="true" />
            </RowButton>
            {g.turns.map(t => {
              // The time as the message header says it (with the day when it is not today).
              const time = timeLabel(t.createdAt);
              // The tip: "<group title> · <group date> · <time>" (the message's own day too when it differs), then its first line.
              const clock = new Date(t.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
              const at = chapterDate(t.createdAt) === g.day ? clock : `${chapterDate(t.createdAt)}, ${clock}`;
              return (
                <RowButton key={t.id} className={cx('cm-tick', litSet.has(t.id) && 'is-lit')} tabIndex={t.id === tabStop ? 0 : -1}
                  aria-label={`Your message at ${time}: ${t.firstLine}`} aria-current={litSet.has(t.id) ? 'location' : undefined}
                  data-tip={`${g.context} · ${at}\n${t.firstLine}`} data-tip-placement="left-center" data-tip-delay="120"
                  onClick={() => void goTurn({ t, g })}>
                  <span className="cm-line" aria-hidden="true" />
                </RowButton>
              );
            })}
          </div>
        ))}
      </div>
    </nav>
  );
}
