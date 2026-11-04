// Every keyboard shortcut in the app, in one registry. Handlers test keys only through `is` / `digitOf` with an id
// from here, and Settings → Shortcuts lists this registry, so the list cannot drift from what the keys do.
// Platform keys (an explicit rule): ⌘ on macOS, Ctrl elsewhere; ⌃1–⌃9 / ⌥⌘1–3 on macOS, where ⌘1–⌘9 belong to the
// browser's tabs. (Plain typing keys inside fields — Enter to rename, Escape to clear a search — are field behaviour,
// not shortcuts, and are not listed.)

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** The fields of a keyboard event the matchers read (DOM and React events both have them). */
export interface Keys { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing?: boolean }

export type ShortcutGroup = 'Anywhere' | 'Message box' | 'Documents' | 'Lists and trees' | 'Roadmap' | 'Views';
export interface Shortcut {
  id: ShortcutId;
  group: ShortcutGroup;
  /** What it does, as shown in Settings → Shortcuts. */
  label: string;
  /** How to press it on this platform. */
  keys: (mac: boolean) => string;
  match: (e: Keys, mac: boolean) => boolean;
}

const plain = (e: Keys) => !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
/** ⌘ on macOS, Ctrl elsewhere, with no other modifier. */
const cmd = (e: Keys, mac: boolean) => (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey;
const digit = (e: Keys, from: number, to: number) => {
  const m = /^Digit([1-9])$/.exec(e.code ?? '');
  return m ? Number(m[1]) >= from && Number(m[1]) <= to : false;
};

const LIST = [
  { id: 'app.palette', group: 'Anywhere', label: 'Search and commands: go to a stage, chapter, document, roadmap item, ticket, setting or project', keys: m => (m ? '⌘K' : 'Ctrl+K'),
    match: (e, m) => cmd(e, m) && e.key.toLowerCase() === 'k' },
  // Find in the pane (VS Code's and Chrome's find bar, components/FindBar.tsx).
  { id: 'app.find', group: 'Anywhere', label: 'Find in the document or chat you are reading', keys: m => (m ? '⌘F' : 'Ctrl+F'),
    match: (e, m) => cmd(e, m) && e.key.toLowerCase() === 'f' },
  { id: 'find.next', group: 'Anywhere', label: 'Find: next match (also Enter in the find field)', keys: m => (m ? '⌘G' : 'Ctrl+G'),
    match: (e, m) => cmd(e, m) && e.key.toLowerCase() === 'g' },
  { id: 'find.prev', group: 'Anywhere', label: 'Find: previous match (also ⇧Enter in the find field)', keys: m => (m ? '⇧⌘G' : 'Ctrl+Shift+G'),
    match: (e, m) => (m ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'g' },
  { id: 'find.fieldNext', group: 'Anywhere', label: 'Find: next match, in the find field', keys: () => 'Enter',
    match: e => e.key === 'Enter' && plain(e) && !e.isComposing },
  { id: 'find.fieldPrev', group: 'Anywhere', label: 'Find: previous match, in the find field', keys: m => (m ? '⇧Enter' : 'Shift+Enter'),
    match: e => e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey },
  { id: 'find.close', group: 'Anywhere', label: 'Find: close the find bar', keys: () => 'Esc', match: e => e.key === 'Escape' && plain(e) },
  { id: 'palette.kind', group: 'Anywhere', label: 'Search: next (or with ⇧, previous) kind filter — All, Chapters, Documents…', keys: m => (m ? 'Tab / ⇧Tab' : 'Tab / Shift+Tab'),
    match: e => e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey },
  // e.code, not e.key: ⌥0 types "º" on macOS.
  { id: 'app.inbox', group: 'Anywhere', label: 'Open the Inbox', keys: m => (m ? '⌥0' : 'Alt+Shift+0'),
    match: (e, m) => (m ? e.altKey && !e.shiftKey : e.altKey && e.shiftKey) && !e.metaKey && !e.ctrlKey && e.code === 'Digit0' },
  { id: 'app.project', group: 'Anywhere', label: 'Open the Nth project (in switcher order)', keys: m => (m ? '⌃1 – ⌃9' : 'Alt+1 – Alt+9'),
    match: (e, m) => (m ? e.ctrlKey && !e.metaKey && !e.altKey : e.altKey && !e.ctrlKey && !e.metaKey) && !e.shiftKey && digit(e, 1, 9) },
  { id: 'app.pane', group: 'Anywhere', label: 'Focus 1 the sidebar, 2 the page, 3 the right column', keys: m => (m ? '⌥⌘1 – ⌥⌘3' : 'Ctrl+Alt+1 – Ctrl+Alt+3'),
    match: (e, m) => (m ? e.metaKey && e.altKey && !e.ctrlKey : e.ctrlKey && e.altKey && !e.metaKey) && !e.shiftKey && digit(e, 1, 3) },
  { id: 'app.stage', group: 'Anywhere', label: 'Go to stage 1 Define, 2 Design, 3 Plan, 4 Build', keys: m => (m ? '⌥1 – ⌥4' : 'Alt+Shift+1 – Alt+Shift+4'),
    match: (e, m) => (m ? e.altKey && !e.shiftKey : e.altKey && e.shiftKey) && !e.metaKey && !e.ctrlKey && digit(e, 1, 4) },
  { id: 'app.output', group: 'Anywhere', label: 'Open or close the stage\'s output beside the chat (spec, screens, roadmap)', keys: m => (m ? '⌘\\' : 'Ctrl+\\'),
    match: (e, m) => cmd(e, m) && e.key === '\\' },
  // e.code: ⇧\ types "|".
  { id: 'app.fullView', group: 'Anywhere', label: 'Show the stage\'s output in full view, or leave full view', keys: m => (m ? '⌘⇧\\' : 'Ctrl+Shift+\\'),
    match: (e, m) => (m ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && e.shiftKey && !e.altKey && e.code === 'Backslash' },
  { id: 'app.settings', group: 'Anywhere', label: 'Open Settings', keys: m => (m ? '⌘,' : 'Ctrl+,'),
    match: (e, m) => cmd(e, m) && e.key === ',' },
  // VS Code's and Claude Code's sidebar key; nothing else here uses ⌘B (there is no bold in the message box).
  { id: 'app.sidebar', group: 'Anywhere', label: 'Collapse or show the sidebar', keys: m => (m ? '⌘B' : 'Ctrl+B'),
    match: (e, m) => cmd(e, m) && e.key.toLowerCase() === 'b' },

  { id: 'composer.send', group: 'Message box', label: 'Send', keys: () => 'Enter',
    match: e => e.key === 'Enter' && plain(e) && !e.isComposing },
  { id: 'composer.newline', group: 'Message box', label: 'New line', keys: m => (m ? '⇧Enter' : 'Shift+Enter'),
    match: e => e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey },
  { id: 'composer.acceptMention', group: 'Message box', label: 'Accept the highlighted @name suggestion', keys: () => 'Tab',
    match: e => e.key === 'Tab' && plain(e) },
  // e.code, not e.key: ⌥N is a dead key on macOS.
  { id: 'room.newTopic', group: 'Message box', label: 'Close chapter: file this chapter and start the next; the lead agent proposes a title', keys: m => (m ? '⌥N' : 'Alt+N'),
    match: e => e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyN' },
  { id: 'composer.cancel', group: 'Message box', label: 'Close suggestions, or cancel a reply or edit', keys: () => 'Esc',
    match: e => e.key === 'Escape' && plain(e) },

  { id: 'docs.save', group: 'Documents', label: 'Save the document you are editing', keys: m => (m ? '⌘S' : 'Ctrl+S'),
    match: (e, m) => cmd(e, m) && e.key.toLowerCase() === 's' },

  { id: 'tree.down', group: 'Lists and trees', label: 'Next row (roadmap, org chart, conversation map)', keys: () => '↓', match: e => e.key === 'ArrowDown' && plain(e) },
  { id: 'tree.up', group: 'Lists and trees', label: 'Previous row', keys: () => '↑', match: e => e.key === 'ArrowUp' && plain(e) },
  { id: 'tree.first', group: 'Lists and trees', label: 'First row', keys: () => 'Home', match: e => e.key === 'Home' && plain(e) },
  { id: 'tree.last', group: 'Lists and trees', label: 'Last row', keys: () => 'End', match: e => e.key === 'End' && plain(e) },
  { id: 'tree.collapse', group: 'Lists and trees', label: 'Collapse a branch, or go to its parent', keys: () => '←', match: e => e.key === 'ArrowLeft' && plain(e) },
  { id: 'tree.expand', group: 'Lists and trees', label: 'Expand a branch', keys: () => '→', match: e => e.key === 'ArrowRight' && plain(e) },
  { id: 'tree.open', group: 'Lists and trees', label: 'Open or close the row\'s details', keys: () => 'Enter / Space',
    match: e => (e.key === 'Enter' || e.key === ' ') && plain(e) },
  { id: 'tree.nextSection', group: 'Lists and trees', label: 'Next section (org chart table)', keys: m => (m ? '⌥↓' : 'Alt+↓'),
    match: e => e.key === 'ArrowDown' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey },
  { id: 'tree.prevSection', group: 'Lists and trees', label: 'Previous section (org chart table)', keys: m => (m ? '⌥↑' : 'Alt+↑'),
    match: e => e.key === 'ArrowUp' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey },

  { id: 'roadmap.moveUp', group: 'Roadmap', label: 'Move the item up among its siblings', keys: m => (m ? '⌥↑' : 'Alt+↑'),
    match: e => e.key === 'ArrowUp' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey },
  { id: 'roadmap.moveDown', group: 'Roadmap', label: 'Move the item down among its siblings', keys: m => (m ? '⌥↓' : 'Alt+↓'),
    match: e => e.key === 'ArrowDown' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey },

  { id: 'plan.check', group: 'Roadmap', label: 'Plan: check or uncheck the row (for Mark Ready on several)', keys: () => 'X',
    match: e => e.key.toLowerCase() === 'x' && plain(e) },
  { id: 'plan.ready', group: 'Roadmap', label: 'Plan: Mark Ready (the checked rows, or the focused one)', keys: () => 'R',
    match: e => e.key.toLowerCase() === 'r' && plain(e) },
  { id: 'plan.add', group: 'Roadmap', label: 'Plan: add an item next to the focused one', keys: () => 'N',
    match: e => e.key.toLowerCase() === 'n' && plain(e) },
  { id: 'plan.search', group: 'Roadmap', label: 'Plan: search the roadmap', keys: () => '/',
    match: e => e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey },

  // Design › Screens (single keys, never while typing in a field).
  { id: 'design.next', group: 'Views', label: 'Design: next screen', keys: () => 'J', match: e => e.key.toLowerCase() === 'j' && plain(e) },
  { id: 'design.prev', group: 'Views', label: 'Design: previous screen', keys: () => 'K', match: e => e.key.toLowerCase() === 'k' && plain(e) },
  { id: 'design.olderVersion', group: 'Views', label: 'Design: previous version of the screen', keys: () => '[', match: e => e.key === '[' && !e.metaKey && !e.ctrlKey && !e.altKey },
  { id: 'design.newerVersion', group: 'Views', label: 'Design: next version of the screen', keys: () => ']', match: e => e.key === ']' && !e.metaKey && !e.ctrlKey && !e.altKey },
  { id: 'design.device', group: 'Views', label: 'Design: device width 1 Mobile, 2 Tablet, 3 Desktop', keys: () => '1 – 3', match: e => plain(e) && digit(e, 1, 3) },
  { id: 'design.zoom', group: 'Views', label: 'Design: Fit or 100%', keys: () => 'F', match: e => e.key.toLowerCase() === 'f' && plain(e) },
  { id: 'design.compare', group: 'Views', label: 'Design: compare two versions of the screen', keys: () => 'C', match: e => e.key.toLowerCase() === 'c' && plain(e) },
  { id: 'design.note', group: 'Views', label: 'Design: write a note on the screen', keys: () => 'N', match: e => e.key.toLowerCase() === 'n' && plain(e) },
  { id: 'design.saveNote', group: 'Views', label: 'Design: add (or save) the note you are writing', keys: m => (m ? '⌘Enter' : 'Ctrl+Enter'),
    match: e => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && !e.isComposing },
  { id: 'design.board', group: 'Views', label: 'Design: back to all screens', keys: () => 'Esc', match: e => e.key === 'Escape' && plain(e) },
  { id: 'chart.enterPane', group: 'Views', label: 'Org chart: move into the selected box\'s side pane', keys: () => 'Enter',
    match: e => e.key === 'Enter' && plain(e) },
  // The conversation map (RoomConversation). ⌥↑/⌥↓ are also the roadmap's move and the org chart's section keys: those
  // handle them on their own rows (and prevent the default), so a room handles them only when focus is not in a text
  // field, a tree, grid or listbox, or a dialog (ConversationMap.tsx mapKeyTarget).
  { id: 'conv.prevTurn', group: 'Views', label: 'Conversation: go to your previous message (outside text fields, trees and lists)', keys: m => (m ? '⌥↑' : 'Alt+↑'),
    match: e => e.key === 'ArrowUp' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey },
  { id: 'conv.nextTurn', group: 'Views', label: 'Conversation: go to your next message (outside text fields, trees and lists)', keys: m => (m ? '⌥↓' : 'Alt+↓'),
    match: e => e.key === 'ArrowDown' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey },
  { id: 'pane.full', group: 'Views', label: 'Side pane: full width / back', keys: m => (m ? '⌥Enter' : 'Alt+Enter'),
    match: e => e.key === 'Enter' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey },
  { id: 'view.close', group: 'Views', label: 'Close details, a transcript or a ticket; leave Settings', keys: () => 'Esc',
    match: e => e.key === 'Escape' && plain(e) },
  { id: 'cto.send', group: 'Views', label: 'Send a message to the CTO (Build)', keys: () => 'Enter',
    match: e => e.key === 'Enter' && plain(e) && !e.isComposing },
  { id: 'build.next', group: 'Views', label: 'Open the next ticket (Build › Tickets, outside text fields)', keys: () => 'J',
    match: e => e.key.toLowerCase() === 'j' && plain(e) },
  { id: 'build.prev', group: 'Views', label: 'Open the previous ticket (Build › Tickets, outside text fields)', keys: () => 'K',
    match: e => e.key.toLowerCase() === 'k' && plain(e) },
  // The Inbox page (Linear's Inbox keys; outside text fields, dialogs and menus — inboxKeys.ts).
  { id: 'inbox.next', group: 'Views', label: 'Inbox: next item', keys: () => 'J', match: e => e.key.toLowerCase() === 'j' && plain(e) },
  { id: 'inbox.prev', group: 'Views', label: 'Inbox: previous item', keys: () => 'K', match: e => e.key.toLowerCase() === 'k' && plain(e) },
  { id: 'inbox.open', group: 'Views', label: 'Inbox: open the item', keys: () => 'Enter', match: e => e.key === 'Enter' && plain(e) },
  { id: 'inbox.act', group: 'Views', label: 'Inbox: the item\'s inline action (Approve, Answer…, Confirm, Review…)', keys: () => 'A',
    match: e => e.key.toLowerCase() === 'a' && plain(e) },
  { id: 'agent.reply', group: 'Views', label: 'Send a reply to an agent from its transcript (Build)', keys: m => (m ? '⌘Enter' : 'Ctrl+Enter'),
    match: e => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && !e.isComposing },
] as const satisfies ReadonlyArray<Omit<Shortcut, 'id'> & { id: string }>;

export type ShortcutId = typeof LIST[number]['id'];
export const SHORTCUTS: readonly Shortcut[] = LIST as unknown as Shortcut[];
const byId = new Map(SHORTCUTS.map(s => [s.id, s]));

/** Whether a key event is the shortcut `id` (on this platform). */
export function is(id: ShortcutId, e: Keys, mac = IS_MAC): boolean { return byId.get(id)!.match(e, mac); }
/** For the digit shortcuts (app.project, app.pane, app.stage): the digit pressed, or null. */
export function digitOf(id: 'app.project' | 'app.pane' | 'app.stage', e: Keys, mac = IS_MAC): number | null {
  return is(id, e, mac) ? Number((e.code ?? '').slice(5)) : null;
}
/** How to press a shortcut here, e.g. for a menu hint. */
export function keysOf(id: ShortcutId, mac = IS_MAC): string { return byId.get(id)!.keys(mac); }
/** One key of a digit shortcut, e.g. ⌃3 (menu hints). */
export function digitKeys(id: 'app.project' | 'app.pane' | 'app.stage', n: number, mac = IS_MAC): string {
  if (id === 'app.project') return mac ? `⌃${n}` : `Alt+${n}`;
  if (id === 'app.stage') return mac ? `⌥${n}` : `Alt+Shift+${n}`;
  return mac ? `⌥⌘${n}` : `Ctrl+Alt+${n}`;
}
