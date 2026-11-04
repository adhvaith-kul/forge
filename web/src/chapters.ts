// Chapters of a room (docs/ARCHITECTURE.md §6.7): the folded divider's label and the sidebar's list, from the explicit
// records the server reports (server/core/rooms.ts ChapterView). Pure — tested in test/rooms-web.test.ts.
import type { ChapterView } from './types.ts';
import { dayLabel } from './lib.ts';

/** "31 Oct" (local time, like the server's fallback title). */
export function chapterDate(iso: string): string {
  const at = new Date(iso);
  return dayLabel(at, at);  // the chapter's own year as "now": the day and month only, like the server's title
}

/** The chapter's title as shown: the confirmed one; while it waits for the owner, the proposal or "Chapter n". */
export function chapterTitle(c: ChapterView): string {
  if (c.state === 'closed') return c.title;
  if (c.state === 'open') return c.title || `Chapter ${c.n}`;
  return c.proposedTitle ?? `Chapter ${c.n}`;
}

/**
 * The folded divider: `<title> · <date> · <n> decisions · <document> v<to>` — each part only when there is something to
 * say (decisions proposed in the chapter, the last version of each document its replies wrote, roadmap changes).
 */
export function dividerParts(c: ChapterView): string[] {
  const parts = [chapterTitle(c), chapterDate(c.closedAt ?? c.createdAt)];
  if (c.decisions) parts.push(`${c.decisions} decision${c.decisions === 1 ? '' : 's'}`);
  for (const d of c.documents) parts.push(`${d.title} v${d.to}`);
  if (c.roadmapChanges) parts.push(`${c.roadmapChanges} roadmap change${c.roadmapChanges === 1 ? '' : 's'}`);
  return parts;
}

/** Chapters that are filed (closed, or waiting for the owner's confirmation): the dividers and the sidebar list. */
export const pastChapters = (chapters: readonly ChapterView[]) => chapters.filter(c => c.state !== 'open');
/** The oldest chapter waiting for the owner (its lead is proposing, or has proposed, a title): the confirm sheet's. */
export const pendingChapter = (chapters: readonly ChapterView[]) => chapters.find(c => c.state === 'closing' || c.state === 'proposed') ?? null;

/**
 * Why the open chapter's actions (Wrap up, Close chapter) are unavailable, or null when they are available — from
 * explicit records: the chapter must be open (its discussion not ended, its state `open`) and hold a message from the
 * owner or an agent (the server refuses to close an empty chapter; an empty one has nothing to wrap up).
 */
export function chapterActionReason(o: { ended: boolean; state: ChapterView['state']; messages: readonly { authorKind: string }[] }): string | null {
  if (o.ended || o.state !== 'open') return 'This chapter is closed';
  if (!o.messages.some(m => m.authorKind !== 'system')) return 'This chapter has no messages yet';
  return null;
}

/** One row of the breadcrumb's chapter switcher. */
export interface SwitcherRow { id: string; group: 'Current' | 'Past chapters'; title: string; detail: string; checked: boolean }
/**
 * The chapter switcher's rows (`Chapter n ▾`): the open chapter ("open"), then the filed ones newest first — each with
 * its title and its closed date, or "to confirm" while it waits for the owner (the sidebar's list). The shown chapter is
 * checked.
 */
export function switcherRows(chapters: readonly ChapterView[], shownId: string): SwitcherRow[] {
  const open = chapters.filter(c => c.state === 'open').map(c => ({ c, group: 'Current' as const, detail: 'open' }));
  const past = pastChapters(chapters).slice().reverse()
    .map(c => ({ c, group: 'Past chapters' as const, detail: c.state === 'closed' ? chapterDate(c.closedAt ?? c.createdAt) : 'to confirm' }));
  return [...open, ...past].map(({ c, group, detail }) => ({ id: c.id, group, title: chapterTitle(c), detail, checked: c.id === shownId }));
}
