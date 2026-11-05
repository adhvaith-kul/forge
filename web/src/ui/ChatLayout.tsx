// ChatLayout: a stage's conversation with its output attached (Define, Design, Plan; docs/DESIGN.md → Rooms), modelled
// on ChatGPT's documents. The conversation is on the left and the output (the spec, the screens, the roadmap) on the
// right, in one of three views:
//
//   chat    [ conversation, full width (centred reading column)            ]   the output is closed
//   split   [ conversation ┃ output (≈ 62%, resizable)                      ]   reading the output beside the chat
//   output  [ output, full width                                            ]   full view; the message box floats
//           [                 floating message box                          ]   at the bottom
//
// The output's bar is one row (ChatGPT's document toolbar; docs/DESIGN.md → Outputs): the output's views or name, its
// state, the stage's one strong action, then Full view and Close. The output fills the bar's middle itself through
// <OutputBar> (a portal into the bar), so each control stays beside the state it acts on, and nothing stacks a second
// row of chrome over the content (content starts ≤ 90px from the top: the page bar plus this bar).
// Explicit only: the output's bar has Full view / Exit full view and Close; in chat view the page header has the
// output's status chip (<OutputChip>, e.g. "Spec v4 · Draft ●"), which opens split;
// ⌘\ toggles chat ↔ split and ⌘⇧\ full view (app.output, app.fullView). Opening something in the output from the
// chat (a document chip, the Inbox, a link) goes to split; a deliberate review (Review changes) goes to full view.
// Nothing changes the view because an agent replied.
// Both panes keep their place in the React tree in every view (CSS places them), so changing the view never
// remounts them: scroll positions and a half-written message survive.
// Each id (a project's stage: chatLayouts.ts) remembers its view and the output's share of the width (this browser), so
// one project's view never carries into another. Every stage starts in chat view (the owner's choice), and a stage with
// no output yet (`hasOutput` false: e.g. no spec written) always shows chat view. Windows under 1180px have no room for
// split: split shows as full view.
import {
  createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton, cx } from './Button.tsx';
import { is, keysOf } from '../shortcuts.ts';
import type { ChipTone } from '../outputChips.ts';
import { CHAT_SPLIT, DEFAULT_CHAT_PREF, chatPrefKey, clampShare, parseChatPref, shownView, type ChatPref, type ChatView } from '../chatView.ts';
export type { ChipTone };

export { CHAT_SPLIT, type ChatView };
type Pref = ChatPref;
const clamp = clampShare;

const prefs = new Map<string, Pref>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
function readPref(id: string): Pref {
  const have = prefs.get(id);
  if (have) return have;
  let p = DEFAULT_CHAT_PREF;
  try { p = parseChatPref(id, k => localStorage.getItem(k)); } catch { /* storage unavailable: defaults */ }
  prefs.set(id, p);
  return p;
}
function writePref(id: string, p: Pref) {
  prefs.set(id, p);
  try { localStorage.setItem(chatPrefKey(id), JSON.stringify(p)); } catch { /* ignore */ }
  emit();
}

/** Set a layout's view (store helpers and buttons call this). */
export function setChatView(id: string, view: ChatView) { writePref(id, { ...readPref(id), view }); }
/** Make sure the output is on screen: chat view becomes split; split and full view stay. */
export function openOutput(id: string) { if (readPref(id).view === 'chat') setChatView(id, 'split'); }
/** Make sure the conversation is on screen: full view becomes split; chat and split stay. */
export function openConversation(id: string) { if (readPref(id).view === 'output') setChatView(id, 'split'); }

const windowWidth = () => (typeof window === 'undefined' ? 1440 : window.innerWidth);
function useWide() {
  return useSyncExternalStore(cb => { window.addEventListener('resize', cb); return () => window.removeEventListener('resize', cb); },
    () => windowWidth() >= CHAT_SPLIT.splitAt);
}

/**
 * A layout's view (as shown: split on a narrow window shows as full view; a stage with no output yet shows chat view)
 * and its actions.
 */
export function useChatView(id: string, hasOutput = true) {
  const pref = useSyncExternalStore(subscribe, () => readPref(id));
  const wide = useWide();
  const shown = shownView(pref.view, wide, hasOutput);
  return {
    view: pref.view, shown, share: pref.share,
    set: (v: ChatView) => setChatView(id, v),
    setShare: (f: number) => writePref(id, { ...readPref(id), share: clamp(f) }),
  };
}


/**
 * The page header's status chip in chat view (decision 2): the output's name and state from explicit fields, e.g.
 * "Spec v4 · Draft ●"; it opens the output beside the chat (⌘\). Renders nothing in split and full view, where the
 * output's own bar shows the state and the stage's action.
 */
export function OutputChip({ id, text, tone = null, tip, hasOutput = true }: { id: string; text: string; tone?: ChipTone; tip?: string; hasOutput?: boolean }) {
  const v = useChatView(id, hasOutput);
  if (v.shown !== 'chat') return null;
  // Nothing to open yet: the chip is the output's state only.
  if (!hasOutput) return <span className="cl-chip is-static" data-tip={tip}><span className="cl-chip-text">{text}</span></span>;
  return (
    <Button size="sm" className="cl-chip" onClick={() => v.set('split')} aria-label={`${text}. Open beside the chat (${keysOf('app.output')})`}
      data-tip={tip ? `${tip} · open beside the chat (${keysOf('app.output')})` : `Open beside the chat · ${keysOf('app.output')}`}>
      <span className="cl-chip-text">{text}</span>
      {tone && <span className={cx('cl-chip-dot', `is-${tone}`)} aria-hidden="true" />}
    </Button>
  );
}

/** Where <OutputBar> renders: the bar's slot of the ChatLayout around it (undefined outside a ChatLayout's output). */
const BarSlot = createContext<{ slot: HTMLElement | null } | undefined>(undefined);

/**
 * Controls for the output's bar, rendered from inside the output (a portal into the bar's slot, after the bar's views):
 * the output keeps its own state (the spec's mode, the roadmap's filters) and the bar shows it in one row. A
 * `<span className="spacer" />` among them pushes what follows to the bar's right end.
 */
export function OutputBar({ children }: { children: ReactNode }) {
  const slot = useContext(BarSlot)?.slot;
  return slot ? createPortal(children, slot) : null;
}
/** Inside a ChatLayout's output (its bar takes <OutputBar>); a component used elsewhere too keeps its own row there. */
export function useInOutput() { return useContext(BarSlot) !== undefined; }
/**
 * The output bar's width in px (0 outside an output, or until measured), kept current by a ResizeObserver: an output
 * compares it with a fixed breakpoint where a container query cannot reach (a menu's items: layout.ts DOC_BAR_FOLD).
 */
export function useOutputBarWidth(): number {
  const bar = useContext(BarSlot)?.slot?.closest<HTMLElement>('.cl-bar') ?? null;
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    if (!bar) { setW(0); return; }
    const measure = () => setW(Math.round(bar.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [bar]);
  return w;
}

/**
 * Keep toasts off the message box: while a conversation is on screen, the toast stack's bottom edge sits 16px above the
 * message box's top edge (its measured box, as `--toast-bottom` on the root element; ui.css .toasts). Also gives the
 * layout the composer's height (`--cl-foot`), so full view can end its outputs clear of the floating box.
 */
function useComposerClearance(root: HTMLElement | null, shown: ChatView) {
  useLayoutEffect(() => {
    if (!root) return;
    const docEl = document.documentElement;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = root.querySelector<HTMLElement>('.cl-chat .composer');
      const r = box?.getBoundingClientRect();
      if (!r || !r.height) { docEl.style.removeProperty('--toast-bottom'); root.style.removeProperty('--cl-foot'); return; }
      docEl.style.setProperty('--toast-bottom', `${Math.round(window.innerHeight - r.top + 16)}px`);
      root.style.setProperty('--cl-foot', `${Math.round(r.height)}px`);
    };
    const later = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    const ro = new ResizeObserver(later);
    ro.observe(root);
    // The composer grows with its text and is replaced when the chapter changes: watch the conversation's subtree.
    const mo = new MutationObserver(later);
    const chat = root.querySelector('.cl-chat');
    if (chat) mo.observe(chat, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
    window.addEventListener('resize', later);
    return () => {
      ro.disconnect(); mo.disconnect(); window.removeEventListener('resize', later);
      if (frame) cancelAnimationFrame(frame);
      docEl.style.removeProperty('--toast-bottom');
    };
  }, [root, shown]);
}

export interface ChatLayoutProps {
  /** Remembers the view and split (one per project's stage: chatLayouts.ts chatLayoutId). */
  id: string;
  /** false: the stage has no output yet (e.g. no spec written): chat view, whatever view is saved. */
  hasOutput?: boolean;
  /**
   * The output is prose (a document alone): in full view the message box floats over it and its scroll area ends with
   * the box's height (ChatGPT's canvas). Otherwise (tables, boards, panels) the output docks: it ends at the box's top.
   */
  prose?: boolean;
  conversation: ReactNode;
  output: ReactNode;
  /** What the output is ("Spec", "Screens", "Roadmap"): names the pane and its buttons. */
  outputLabel: string;
  /** The start of the output's bar: its views (underlined tabs) or its name. The output adds its state and action with <OutputBar>. */
  outputBar?: ReactNode;
  /** The end of the bar, after what the output adds (e.g. Design's Notes and Approve design…), before Full view and Close. */
  outputActions?: ReactNode;
  className?: string;
}

export function ChatLayout({ id, hasOutput = true, prose = false, conversation, output, outputLabel, outputBar, outputActions, className }: ChatLayoutProps) {
  const v = useChatView(id, hasOutput);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const share = drag ?? v.share;
  const label = outputLabel.toLowerCase();

  // ⌘\ chat ↔ split; ⌘⇧\ full view ↔ split. Not behind a dialog.
  const set = v.set, view = v.view;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!hasOutput || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (is('app.output', e)) { e.preventDefault(); set(view === 'chat' ? 'split' : 'chat'); }
      else if (is('app.fullView', e)) { e.preventDefault(); set(view === 'output' ? 'split' : 'output'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [set, view, hasOutput]);

  // The divider: dragging moves the output's share (the output is on the right: dragging left widens it).
  const start = useRef<{ x: number; f: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, f: v.share };
    setDrag(v.share);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const total = rootRef.current?.clientWidth || 1;
    setDrag(clamp(start.current.f + (start.current.x - e.clientX) / total));
  };
  const onPointerUp = () => {
    if (!start.current) return;
    start.current = null;
    if (drag !== null) v.setShare(drag);
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.08 : 0.02;
    const next = e.key === 'ArrowLeft' ? v.share + step : e.key === 'ArrowRight' ? v.share - step
      : e.key === 'Home' ? CHAT_SPLIT.minShare : e.key === 'End' ? CHAT_SPLIT.maxShare : null;
    if (next !== null) { e.preventDefault(); v.setShare(next); }
  };

  const shown = v.shown;
  useComposerClearance(root, shown);
  const barSlot = useMemo(() => ({ slot }), [slot]);
  return (
    // ui-allow: the output's share is the owner's dragged value (dynamic geometry)
    <div ref={el => { rootRef.current = el; setRoot(el); }} className={cx('cl', `is-${shown}`, prose && 'is-prose', drag !== null && 'is-dragging', className)} style={{ '--cl-share': String(share) } as CSSProperties}>
      <section className="cl-chat" aria-label="Conversation">{conversation}</section>
      {shown === 'split' && (
        <div className="cl-handle" role="separator" aria-orientation="vertical" aria-label={`Resize the ${label}`}
          aria-valuemin={CHAT_SPLIT.minShare * 100} aria-valuemax={CHAT_SPLIT.maxShare * 100} aria-valuenow={Math.round(share * 100)}
          aria-valuetext={`${Math.round(share * 100)}% of the width`} tabIndex={0}
          data-tip="Drag to resize · ← → with the keyboard · double-click to reset"
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onDoubleClick={() => v.setShare(CHAT_SPLIT.defaultShare)} onKeyDown={onKeyDown} />
      )}
      <section className="cl-output" aria-label={outputLabel} hidden={shown === 'chat' ? true : undefined}>
        <header className="cl-bar">
          <div className="cl-bar-main">{outputBar}<span className="cl-bar-slot" ref={setSlot} />{outputActions}</div>
          <span className="cl-bar-controls">
            {shown === 'output'
              ? <IconButton icon="minimize" size="sm" label={`Exit full view (${keysOf('app.fullView')})`} onClick={() => v.set(windowWidth() >= CHAT_SPLIT.splitAt ? 'split' : 'chat')} />
              : <IconButton icon="expand" size="sm" label={`Full view (${keysOf('app.fullView')})`} onClick={() => v.set('output')} />}
            <IconButton icon="close" size="sm" label={`Close the ${label} (${keysOf('app.output')})`} onClick={() => v.set('chat')} />
          </span>
        </header>
        <div className="cl-output-body"><BarSlot.Provider value={barSlot}>{output}</BarSlot.Provider></div>
      </section>
    </div>
  );
}
