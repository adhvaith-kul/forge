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
