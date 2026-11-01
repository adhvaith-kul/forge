// Chapters of a room (docs/ARCHITECTURE.md §6.7): the folded divider's label and the sidebar's list, from the explicit
// records the server reports (server/core/rooms.ts ChapterView). Pure — tested in test/rooms-web.test.ts.
import type { ChapterView } from './types.ts';

/** "31 Oct" (local time, like the server's fallback title). */
export function chapterDate(iso: string): string {
  const at = new Date(iso);
  return `${at.getDate()} ${at.toLocaleString('en-GB', { month: 'short' })}`;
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
 * Whether a stage's "n past chapters" list is unfolded in the sidebar (explicit rule): a chapter waiting for the owner's
 * confirmation keeps it open (it needs you); otherwise the owner's own toggle for that stage, remembered per project;
 * otherwise only the stage being shown is open.
 */
export function chapterListOpen(o: { current: boolean; pending: boolean; toggled: boolean | undefined }): boolean {
  if (o.pending) return true;
  return o.toggled ?? o.current;
}
