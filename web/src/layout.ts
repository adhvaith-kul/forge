// Responsive layout rules (docs/DESIGN.md → Responsive layout): explicit window-width breakpoints decide how the sidebar
// sits next to the page. Pure — tested in test/layout.test.ts. Nothing is measured or guessed: the window width is the
// only input. (A stage's output or side panel docks or overlays by its own rule: ui/ChatLayout.tsx, ui/SplitView.tsx.)

/** Window widths (CSS px) where the sidebar changes. */
export const BREAK = { full: 1180, rail: 900 } as const;

/** full: the sidebar column; rail: a 44px column of stage numbers that expands over the page on hover or focus; overlay. */
export type SidebarMode = 'full' | 'rail' | 'overlay';

export function sidebarMode(windowW: number): SidebarMode {
  if (windowW >= BREAK.full) return 'full';
  if (windowW >= BREAK.rail) return 'rail';
  return 'overlay';
}

/**
 * The sidebar's width (Claude Code's: 288px, drag-resizable 240–400) and whether it is collapsed (its button at the top,
 * remembered). Collapse applies in the full and rail modes; the overlay (narrow windows) is hidden until opened anyway.
 */
export const SIDEBAR = { min: 240, max: 400, initial: 288 } as const;
export interface SidebarPref { w: number; collapsed: boolean }

/** A dragged or stored width as whole px within 240–400; anything that is not a finite number is the default 288. */
export function clampSidebarW(w: unknown): number {
  if (typeof w !== 'number' || !Number.isFinite(w)) return SIDEBAR.initial;
  return Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, Math.round(w)));
}

/** The stored preference (localStorage `al.sidebar`), read defensively: a missing or malformed field takes its default. */
export function parseSidebar(raw: unknown): SidebarPref {
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return { w: clampSidebarW(o.w), collapsed: o.collapsed === true };
}

/** Whether the sidebar is collapsed in this mode: only the full and rail modes collapse (the overlay is closed by default). */
export const sidebarCollapsed = (mode: SidebarMode, pref: SidebarPref) => mode !== 'overlay' && pref.collapsed;

/**
 * A room's page header folds its chapter actions (Wrap up, Close chapter) into ⋯ below this **page** width: the same
 * width where the breadcrumb's object (`Chapter n ▾`) and the project's name hide (shell.css, `@container page`).
 */
export const HEADER_FOLD = 900;
/** Whether the chapter actions sit in ⋯ rather than in the header, for a measured page width (0 = not measured yet). */
export const chapterActionsFolded = (pageW: number) => pageW > 0 && pageW < HEADER_FOLD;

/**
 * A document's output bar (the spec, Design's Document, Plan's Technical design) folds below this **bar** width — split
 * view at 1440: Edit moves into ⋯ and "n changed" becomes the count on Review ("Review 3 changes"), so the document's
 * name keeps at least 20ch (check:layout measures it). A menu's items are out of a container query's reach, hence a
 * measured width (ChatLayout useOutputBarWidth; 0 = not measured yet).
 */
export const DOC_BAR_FOLD = 760;
/** Whether a document's bar is folded, for a measured bar width. */
export const docBarFolded = (barW: number) => barW > 0 && barW < DOC_BAR_FOLD;
