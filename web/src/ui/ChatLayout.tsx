// ChatLayout: a stage's conversation with its output attached (Define, Design, Plan; docs/DESIGN.md → Rooms), modelled
// on ChatGPT's documents. The conversation is on the left and the output (the spec, the screens, the roadmap) on the
// right, in one of three views:
//
//   chat    [ conversation, full width (centred reading column)            ]   the output is closed
//   split   [ conversation ┃ output (≈ 62%, resizable)                      ]   reading the output beside the chat
//   output  [ output, full width                                            ]   full view; the message box floats
//           [                 floating message box                          ]   at the bottom
//
// Explicit only: the output's bar has Full view / Exit full view and Close; the page header has Open (in chat view);
// ⌘\ toggles chat ↔ split and ⌘⇧\ full view (app.output, app.fullView). Opening something in the output from the
// chat (a document chip, the Inbox, a link) goes to split; a deliberate review (Review changes) goes to full view.
// Nothing changes the view because an agent replied.
// Both panes keep their place in the React tree in every view (CSS places them), so changing the view never
// remounts them: scroll positions and a half-written message survive.
// Each id remembers its view and the output's share of the width (this browser). Every stage starts in chat
// view (the owner's choice). Windows under 1180px have no room for split: split shows as full view.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { IconButton, cx } from './Button.tsx';
import { is, keysOf } from '../shortcuts.ts';

export type ChatView = 'chat' | 'split' | 'output';
/** The output's share of the workspace in split view: the golden-ratio split by default (62:38), within 45–75%. */
export const CHAT_SPLIT = { defaultShare: 0.618, minShare: 0.45, maxShare: 0.75, splitAt: 1180 } as const;
interface Pref { view: ChatView; share: number }
const KEY = (id: string) => `al.chat.${id}`;
const clamp = (f: number) => Math.round(Math.min(CHAT_SPLIT.maxShare, Math.max(CHAT_SPLIT.minShare, f)) * 1000) / 1000;
const DEFAULT: Pref = { view: 'chat', share: CHAT_SPLIT.defaultShare };

const prefs = new Map<string, Pref>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
function readPref(id: string): Pref {
  const have = prefs.get(id);
  if (have) return have;
  let p = DEFAULT;
  try {
    const v = JSON.parse(localStorage.getItem(KEY(id)) ?? 'null') as Partial<Pref> | null;
    if (v) p = { view: v.view === 'split' || v.view === 'output' ? v.view : 'chat', share: typeof v.share === 'number' ? clamp(v.share) : DEFAULT.share };
  } catch { /* storage unavailable: defaults */ }
  prefs.set(id, p);
  return p;
}
function writePref(id: string, p: Pref) {
  prefs.set(id, p);
  try { localStorage.setItem(KEY(id), JSON.stringify(p)); } catch { /* ignore */ }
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

/** A layout's view (as shown: split on a narrow window shows as full view) and its actions. */
export function useChatView(id: string) {
  const pref = useSyncExternalStore(subscribe, () => readPref(id));
  const wide = useWide();
  const shown: ChatView = pref.view === 'split' && !wide ? 'output' : pref.view;
  return {
    view: pref.view, shown, share: pref.share,
    set: (v: ChatView) => setChatView(id, v),
    setShare: (f: number) => writePref(id, { ...readPref(id), share: clamp(f) }),
  };
}

/** The page header's control in chat view: open the output beside the chat (⌘\). Renders nothing otherwise. */
export function OpenOutputButton({ id, label }: { id: string; label: string }) {
  const v = useChatView(id);
  if (v.view !== 'chat') return null;
  return <IconButton icon="column" label={`Open the ${label.toLowerCase()} (${keysOf('app.output')})`} onClick={() => v.set('split')} />;
}

export interface ChatLayoutProps {
  /** Remembers the view and split (one per stage, e.g. "define"). */
  id: string;
  conversation: ReactNode;
  output: ReactNode;
  /** What the output is ("Spec", "Screens", "Roadmap"): names the pane and its buttons. */
  outputLabel: string;
  /** The output's bar, before Full view and Close (a title, a document switch, its state and one action). */
  outputBar?: ReactNode;
  className?: string;
}

export function ChatLayout({ id, conversation, output, outputLabel, outputBar, className }: ChatLayoutProps) {
  const v = useChatView(id);
  const rootRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const share = drag ?? v.share;
  const label = outputLabel.toLowerCase();

  // ⌘\ chat ↔ split; ⌘⇧\ full view ↔ split. Not behind a dialog.
  const set = v.set, view = v.view;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (is('app.output', e)) { e.preventDefault(); set(view === 'chat' ? 'split' : 'chat'); }
      else if (is('app.fullView', e)) { e.preventDefault(); set(view === 'output' ? 'split' : 'output'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [set, view]);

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
  return (
    // ui-allow: the output's share is the owner's dragged value (dynamic geometry)
    <div ref={rootRef} className={cx('cl', `is-${shown}`, drag !== null && 'is-dragging', className)} style={{ '--cl-share': String(share) } as CSSProperties}>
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
          <div className="cl-bar-main">{outputBar}</div>
          <span className="cl-bar-controls">
            {shown === 'output'
              ? <IconButton icon="minimize" size="sm" label={`Exit full view (${keysOf('app.fullView')})`} onClick={() => v.set(windowWidth() >= CHAT_SPLIT.splitAt ? 'split' : 'chat')} />
              : <IconButton icon="expand" size="sm" label={`Full view (${keysOf('app.fullView')})`} onClick={() => v.set('output')} />}
            <IconButton icon="close" size="sm" label={`Close the ${label} (${keysOf('app.output')})`} onClick={() => v.set('chat')} />
          </span>
        </header>
        <div className="cl-output-body">{output}</div>
      </section>
    </div>
  );
}
