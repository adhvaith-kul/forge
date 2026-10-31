// Responsive layout rules (docs/DESIGN.md → Responsive layout): explicit window-width breakpoints decide how the sidebar
// and the right pane sit next to the chat. Pure — tested in test/layout.test.ts. Nothing is measured or guessed: the
// window width and the owner's pin choice are the only inputs.

/** Window widths (CSS px) where the layout changes. */
export const BREAK = { docked: 1500, drawer: 1180, rail: 900 } as const;
/** Fixed widths (CSS px). */
export const SIDEBAR_W = 264;
export const RAIL_W = 44;
export const PANE_DOCKED_W = 440;
export const PANE_PINNED_W = 360;
export const PANE_DRAWER_W = 480;
/** The chat never gets narrower than this beside a docked pane (a readable measure plus its gutters). */
export const CHAT_MIN = 560;
/** Window padding and the gaps between panes, at most (Grid: 1ch gaps; Comfortable: 6px), counted generously. */
export const CHROME_W = 40;

/**
 * docked: the pane is a column beside the chat (open by default, remembered per discussion).
 * drawer: the pane opens over the chat from the right (closed by default; toggle, a chip or ⌥⌘3 opens it, Esc closes it).
 * overlay: as drawer, on narrow windows (the sidebar is an overlay too).
 */
export type PaneMode = 'docked' | 'drawer' | 'overlay';
/** full: the sidebar column; rail: a 44px column of stage numbers that expands over the chat on hover or focus; overlay. */
export type SidebarMode = 'full' | 'rail' | 'overlay';

export function sidebarMode(windowW: number): SidebarMode {
  if (windowW >= BREAK.drawer) return 'full';
  if (windowW >= BREAK.rail) return 'rail';
  return 'overlay';
}

const sidebarCol = (windowW: number) => { const m = sidebarMode(windowW); return m === 'full' ? SIDEBAR_W : m === 'rail' ? RAIL_W : 0; };

/** The chat's width when a pane of `paneW` is docked beside it. */
export const chatWidth = (windowW: number, paneW: number) => windowW - sidebarCol(windowW) - paneW - CHROME_W;

/** Whether the pane may be pinned (docked at the pinned width) at this window width: only if the chat keeps CHAT_MIN. */
export const canPin = (windowW: number) => windowW >= BREAK.drawer && chatWidth(windowW, PANE_PINNED_W) >= CHAT_MIN;

export interface PaneLayout {
  mode: PaneMode;
  /** The pane's width in px. */
  width: number;
  /** The owner pinned the pane but the window is too narrow to dock it (the pin control says why). */
  pinRefused: boolean;
}

export function paneLayout(windowW: number, pinned: boolean): PaneLayout {
  if (windowW >= BREAK.docked) return { mode: 'docked', width: PANE_DOCKED_W, pinRefused: false };
  if (windowW >= BREAK.drawer) {
    if (pinned && canPin(windowW)) return { mode: 'docked', width: PANE_PINNED_W, pinRefused: false };
    return { mode: 'drawer', width: PANE_DRAWER_W, pinRefused: pinned };
  }
  return { mode: 'overlay', width: Math.min(PANE_DRAWER_W, windowW - 16), pinRefused: pinned };
}

/** Whether the pane is open when a discussion opens: docked → the discussion's remembered state (open by default); drawer/overlay → closed. */
export const paneOpenOnEnter = (mode: PaneMode, remembered: boolean) => mode === 'docked' && remembered;
