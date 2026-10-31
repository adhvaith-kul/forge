// Mockup preview (pure; tested in test/design-web.test.ts). A mockup is the designer's self-contained HTML page. The server
// serves it on a short-lived link with its own policy (no network at all, forced sandbox; server/core/mockups.ts), and the
// app shows it in an iframe with `sandbox="allow-scripts"` (no same-origin, forms, popups or top navigation), so a page can
// reach neither the app, its API nor the internet. Clicking an element marked data-screen="<slug>" posts
// { type: 'al-mockup-navigate', screen } to the app, which accepts it only from that iframe and only for a screen of the
// same design document.

/** The iframe's sandbox: scripts may run (for interactions) in an opaque origin; nothing else is allowed. */
export const MOCKUP_SANDBOX = 'allow-scripts';

/** The message a mockup's links send (must match server/core/mockups.ts MOCKUP_NAVIGATE_TYPE). */
export const NAVIGATE_TYPE = 'al-mockup-navigate';

/** Device widths the preview offers (CSS px). */
export const DEVICE_WIDTHS = { mobile: 390, tablet: 834, desktop: 1280 } as const;
export type Device = keyof typeof DEVICE_WIDTHS;

/**
 * A navigate message, accepted only from the mockup's own iframe and only for a known screen. Returns the screen slug,
 * or null for anything else (other sources, other shapes, unknown screens).
 */
export function parseNavigateMessage(e: { source: unknown; data: unknown }, frame: unknown, screens: readonly string[]): string | null {
  if (!frame || e.source !== frame) return null;
  const d = e.data as { type?: unknown; screen?: unknown } | null;
  if (!d || typeof d !== 'object' || d.type !== NAVIGATE_TYPE || typeof d.screen !== 'string') return null;
  return screens.includes(d.screen) ? d.screen : null;
}
