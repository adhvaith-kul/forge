import type { InboxItem, InboxKind } from '#shared';
import type { NotificationMode } from './prefs.ts';

/** The only Inbox kinds that ever notify: the Inbox stays sacred, so bookkeeping never reaches the owner this way. */
const SACRED_KINDS: ReadonlySet<InboxKind> = new Set<InboxKind>(['decision', 'signoff', 'blocker']);

/** Open Inbox items of a Sacred kind (what the favicon badge counts and what may notify). */
export function sacredOpen(items: readonly InboxItem[]): InboxItem[] {
  return items.filter((i) => i.status === 'open' && SACRED_KINDS.has(i.kind));
}

/** The open item ids seen so far for one project. */
export interface SeenInbox {
  projectId: string;
  ids: ReadonlySet<string>;
}

/**
 * Which open Sacred items are new since `prev`. The first look at a project (no `prev`, or `prev` is another project's)
 * only seeds the seen set and reports nothing, so opening the app or switching projects never notifies for what was
 * already waiting. Ids stay seen after they close, so a refresh that briefly drops and returns an item does not repeat it.
 */
export function observeInbox(
  prev: SeenInbox | null,
  projectId: string,
  items: readonly InboxItem[],
): { seen: SeenInbox; fresh: InboxItem[] } {
  const open = sacredOpen(items);
  if (prev === null || prev.projectId !== projectId) {
    return { seen: { projectId, ids: new Set(open.map((i) => i.id)) }, fresh: [] };
  }
  const fresh = open.filter((i) => !prev.ids.has(i.id));
  if (fresh.length === 0) return { seen: prev, fresh };
  return { seen: { projectId, ids: new Set([...prev.ids, ...fresh.map((i) => i.id)]) }, fresh };
}

export type NotificationPermissionState = 'default' | 'granted' | 'denied' | 'unsupported';

/** What to do about newly opened Sacred items. */
export interface NotificationPlan {
  /** Items to show as a browser notification (empty: none). */
  notify: InboxItem[];
  chime: boolean;
}

/**
 * By explicit rule: a browser notification only when the mode asks for one, the owner granted permission, and the page
 * is hidden or unfocused (a page they are looking at needs none); the chime whenever the mode asks for sound.
 */
export function planNotification(input: {
  mode: NotificationMode;
  permission: NotificationPermissionState;
  /** The tab is hidden or the window does not have focus. */
  away: boolean;
  fresh: readonly InboxItem[];
}): NotificationPlan {
  const { mode, permission, away, fresh } = input;
  if (fresh.length === 0 || mode === 'off') return { notify: [], chime: false };
  const wantsNotice = mode === 'notify' || mode === 'both';
  const wantsSound = mode === 'sound' || mode === 'both';
  return { notify: wantsNotice && permission === 'granted' && away ? [...fresh] : [], chime: wantsSound };
}

const KIND_LABEL: Record<InboxKind, string> = { decision: 'Decision', signoff: 'Sign-off', blocker: 'Blocker' };

/** The notification's text for the new items: the item itself when one, a count when several. */
export function describeNotification(items: readonly InboxItem[]): { title: string; body: string; tag: string } {
  const [first] = items;
  if (first === undefined) return { title: 'Assembly Line', body: '', tag: 'al-inbox' };
  if (items.length === 1) return { title: `${KIND_LABEL[first.kind]} needs you`, body: first.title, tag: `al-inbox-${first.id}` };
  return { title: `${items.length} items need you`, body: items.map((i) => i.title).join(' · '), tag: `al-inbox-${first.id}+${items.length - 1}` };
}

// ---- Browser effects (no-ops where the browser lacks the API) ------------------------------------------------------

export function notificationPermission(): NotificationPermissionState {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** Asks the browser for permission. Only ever called from a click: browsers refuse (or the owner resents) anything else. */
export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  if (typeof Notification === 'undefined') return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return notificationPermission();
  }
}

/** The tab is not in front of the owner. */
export function isAway(): boolean {
  return typeof document !== 'undefined' && (document.visibilityState === 'hidden' || !document.hasFocus());
}

/** Shows a browser notification; clicking it focuses this window and calls `onOpen`. Returns false if it could not show. */
export function showInboxNotification(items: readonly InboxItem[], onOpen: (item: InboxItem) => void): boolean {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  const first = items[0];
  if (first === undefined) return false;
  const { title, body, tag } = describeNotification(items);
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      onOpen(first);
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

let audio: AudioContext | undefined;
let suspendTimer: ReturnType<typeof setTimeout> | undefined;

/** How long after the last sound the audio context is suspended again, so the OS audio pipeline is not held open. */
export const CHIME_SUSPEND_MS = 500;

/** Suspends `ctx` once the chime has finished; a later sound pushes it back. */
function suspendSoon(ctx: AudioContext): void {
  clearTimeout(suspendTimer);
  suspendTimer = setTimeout(() => void ctx.suspend().catch(() => undefined), CHIME_SUSPEND_MS);
}

/** Called from a click or key press so the browser lets later chimes play in the background. */
export async function unlockAudio(): Promise<void> {
  try {
    audio ??= new AudioContext();
    await audio.resume();
    suspendSoon(audio);
  } catch {
    // no Web Audio: sound is unavailable, nothing else is
  }
}

/**
 * A soft two-note chime. Waits for a suspended context to resume before scheduling the notes, and suspends it again
 * afterwards. Silent where Web Audio is missing, blocked, or not yet unlocked by a click.
 */
export function playChime(): Promise<void> {
  try {
    audio ??= new AudioContext();
    const ctx = audio;
    const play = () => {
      if (ctx.state !== 'running') return;
      const start = ctx.currentTime;
      [660, 880].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const t = start + i * 0.14;
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(0.08, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.4);
      });
      suspendSoon(ctx);
    };
    if (ctx.state === 'suspended') return ctx.resume().then(play).catch(() => undefined);
    play();
  } catch {
    // blocked or unsupported: no chime
  }
  return Promise.resolve();
}

/** A transparent 1x1 PNG. */
const BLANK_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';

let originalIcons: HTMLLinkElement[] | undefined;
let badgeIcon: HTMLLinkElement | undefined;

/** The label drawn in the badge: the count, `9+` above nine. */
export function badgeLabel(count: number): string {
  return count > 9 ? '9+' : String(count);
}

/**
 * Draws the open Sacred count on the favicon. A count of 0 puts the page's own favicon back exactly as it was (or a
 * blank one, when it had none).
 */
export function setFaviconBadge(count: number): void {
  if (typeof document === 'undefined') return;
  if (count <= 0) {
    if (!badgeIcon) return;
    badgeIcon.remove();
    badgeIcon = undefined;
    if (originalIcons && originalIcons.length > 0) {
      for (const link of originalIcons) document.head.append(link);
    } else {
      // The page had no icon of its own: a blank one replaces the badge, since browsers keep showing a removed one.
      const blank = document.createElement('link');
      blank.rel = 'icon';
      blank.href = BLANK_ICON;
      document.head.append(blank);
    }
    originalIcons = undefined;
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = '#e5484d';
  ctx.beginPath();
  ctx.arc(32, 32, 28, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = `600 ${count > 9 ? 28 : 38}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(badgeLabel(count), 32, 34);
  if (!badgeIcon) {
    originalIcons = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'));
    for (const link of originalIcons) link.remove();
    badgeIcon = document.createElement('link');
    badgeIcon.rel = 'icon';
    badgeIcon.type = 'image/png';
    document.head.append(badgeIcon);
  }
  badgeIcon.href = canvas.toDataURL('image/png');
}

/** A test notification: shown at once, whether or not the page is in front. Returns what happened. */
export function showTestNotification(): 'shown' | 'blocked' | 'unsupported' {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'granted') return 'blocked';
  try {
    new Notification('Assembly Line', { body: 'Notifications are on. Decisions, sign-offs and blockers will show up here.', tag: 'al-test' });
    return 'shown';
  } catch {
    return 'blocked';
  }
}
