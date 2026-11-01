// The Design stage's pure rules (tested in test/design-stage-web.test.ts): screen status words, the board's scales, the
// focused view's fit, version stepping, the "unseen" rule, frame-link freshness, and the approval sheet's wording. Every
// rule reads explicit fields (server/core/mockups.ts overview, the approval preview); nothing is guessed.
import type { MockupScreen, ScreenState } from './types.ts';
import { DEVICE_WIDTHS, type Device } from './mockup.ts';

export const DEVICES = Object.keys(DEVICE_WIDTHS) as Device[];
export const DEVICE_LABEL: Record<Device, string> = { mobile: 'Mobile', tablet: 'Tablet', desktop: 'Desktop' };
/** The page height a frame shows at 100% (CSS px): a common viewport height for each width. */
export const DEVICE_HEIGHTS: Record<Device, number> = { mobile: 844, tablet: 1112, desktop: 800 };

/** The board's zoom steps (one shared scale for every frame on it), and the default per device. */
export const BOARD_SCALES = [0.25, 0.33, 0.5, 0.75] as const;
export type BoardScale = typeof BOARD_SCALES[number];
export const BOARD_DEFAULT_SCALE: Record<Device, BoardScale> = { mobile: 0.5, tablet: 0.33, desktop: 0.25 };
export const scaleLabel = (s: number) => `${Math.round(s * 100)}%`;

/** The focused view: Fit scales the page to the available width (never above 100%); 100% shows it at its real size. */
export type Zoom = 'fit' | 'actual';
export function frameScale(zoom: Zoom, available: number, device: Device): number {
  if (zoom === 'actual' || available <= 0) return 1;
  return Math.min(1, available / DEVICE_WIDTHS[device]);
}

/** The state of a screen, as a word for its row and a status kind for its colour. */
export const STATE_WORD: Record<ScreenState, string> = { approved: 'Approved', changed: 'Changed', new: 'Not approved' };
export const STATE_TIP = (s: Pick<MockupScreen, 'state' | 'approvedVersion' | 'version'>) =>
  s.state === 'approved' ? `v${s.version} is approved`
    : s.state === 'changed' ? `v${s.approvedVersion} is approved; v${s.version} is new`
      : 'Not in any approval yet';

/** The next or previous version in a screen's version list (any order), or null at either end. */
export function stepVersion(versions: readonly number[], current: number, dir: 1 | -1): number | null {
  const sorted = [...versions].sort((a, b) => a - b);
  const i = sorted.indexOf(current);
  if (i < 0) return null;
  return sorted[i + dir] ?? null;
}

/** The next or previous screen (wrapping), by slug in list order. */
export function stepScreen(screens: readonly { screen: string }[], current: string | null, dir: 1 | -1): string | null {
  if (!screens.length) return null;
  const i = current ? screens.findIndex(s => s.screen === current) : -1;
  if (i < 0) return screens[dir === 1 ? 0 : screens.length - 1].screen;
  return screens[(i + dir + screens.length) % screens.length].screen;
}

/**
 * "Unseen": the screen's current version is newer than the version the owner last opened in the focused view. The
 * record starts (on the first visit to a design) with every screen's current version, so a first visit marks nothing.
 */
export type SeenMap = Record<string, number>;
export function unseen(seen: SeenMap | null, s: Pick<MockupScreen, 'screen' | 'version'>): boolean {
  if (!seen) return false;
  const v = seen[s.screen];
  return v === undefined || v < s.version;
}
export const seenBaseline = (screens: readonly Pick<MockupScreen, 'screen' | 'version'>[]): SeenMap =>
  Object.fromEntries(screens.map(s => [s.screen, s.version]));

/** A frame link is requested again this long after it was issued (the server's links last FRAME_TTL_MS, 10 minutes). */
export const FRAME_REFRESH_MS = 8 * 60_000;
export const frameLinkFresh = (issuedAt: number, now: number, ttlMs = 10 * 60_000) => now - issuedAt < Math.min(FRAME_REFRESH_MS, ttlMs - 60_000);

/** What GET /documents/:id/design-approval returns. */
export interface ApprovalPreview {
  document: { id: string; title: string };
  head: { id: string; number: number; createdAt: string } | null;
  approved: { id: string; number: number } | null;
  documentChanged: boolean;
  set: { id: string; number: number; approvedAt: string } | null;
  screens: { screen: string; title: string; version: number; approvedVersion: number | null; state: ScreenState; summary: string }[];
  nothingNew: boolean;
  draftNotes: number;
  items: { id: string; title: string; status: string; designDocuments: string[]; missing: string[] }[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The approve button's label: exactly what the click approves. */
export function approveLabel(p: Pick<ApprovalPreview, 'documentChanged' | 'head' | 'screens'>): string {
  const screens = p.screens.filter(s => s.state !== 'approved').length;
  if (p.documentChanged && p.head) return screens ? `Approve v${p.head.number} and ${plural(screens, 'screen')}` : `Approve v${p.head.number}`;
  return `Approve ${plural(screens, 'screen')}`;
}

/** The header's one-line approval state, e.g. "v1 approved · 1 screen changed". */
export function approvalMeta(o: { approvedNumber: number | null; headNumber: number | null; screens: readonly Pick<MockupScreen, 'state'>[] }): string {
  const changed = o.screens.filter(s => s.state === 'changed').length;
  const fresh = o.screens.filter(s => s.state === 'new').length;
  const parts: string[] = [];
  if (o.approvedNumber === null) parts.push(o.headNumber ? `v${o.headNumber} not approved` : 'no document yet');
  else if (o.headNumber !== null && o.headNumber !== o.approvedNumber) parts.push(`v${o.approvedNumber} approved · v${o.headNumber} draft`);
  else parts.push(`v${o.approvedNumber} approved`);
  if (changed) parts.push(`${plural(changed, 'screen')} changed`);
  if (fresh && o.approvedNumber !== null) parts.push(`${plural(fresh, 'new screen')}`);
  return parts.join(' · ');
}
