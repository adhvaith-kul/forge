// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/hooks/useResizableWidth.ts

// The docked panel's width. Pure (no React/DOM).

export const PANEL_WIDTH_KEY = 'al.panelWidth';
export const DEFAULT_PANEL_WIDTH = 400;
export const MIN_PANEL_WIDTH = 320;
/** What the main column keeps. */
const MIN_MAIN_WIDTH = 480;
const STEP = 16;

/** The widest the panel may be where it shares `available` (the window less the sidebar) with the main column. */
export function maxPanelWidth(available: number): number {
  return Math.max(MIN_PANEL_WIDTH, available - MIN_MAIN_WIDTH);
}

export function clampPanelWidth(width: number, max: number): number {
  return Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(max, width)));
}

/** The saved width; anything but a finite number is the default. */
export function parsePanelWidth(raw: string | null): number {
  const width = raw === null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH;
}

/** What a key on the resize handle does: the handle is the panel's left edge, so Left widens it. Null: not its key. */
export function panelWidthForKey(key: string, width: number, max: number): number | null {
  switch (key) {
    case 'ArrowLeft':
      return clampPanelWidth(width + STEP, max);
    case 'ArrowRight':
      return clampPanelWidth(width - STEP, max);
    case 'Home':
      return MIN_PANEL_WIDTH;
    case 'End':
      return max;
    default:
      return null;
  }
}
