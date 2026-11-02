// The conversation map (docs/DESIGN.md → Shell → Conversation map): one tick per message the owner sent, across every
// chapter of a room, and the ⌥↑ / ⌥↓ steps between them. Pure — tested in test/conversation-map.test.ts. Data comes
// from explicit fields only: owner messages are `authorKind === 'owner'` (notices excluded), chapters are the room's
// chapter list, and past chapters' owner messages come from GET /rooms/:id/map (server/core/rooms.ts ownerTurns).
import type { ChapterView, Message } from './types.ts';

/** One message the owner sent (the server's OwnerTurn). */
export interface MapTurn { id: string; seq: number; createdAt: string; firstLine: string }
/** One chapter's owner messages, as GET /rooms/:id/map returns them. */
export interface ChapterTurns { id: string; turns: MapTurn[] }
/** A chapter on the map: the room's chapter record and its owner messages, in order. */
export interface MapChapter { chapter: ChapterView; current: boolean; turns: MapTurn[] }

/**
 * The message's first line: leading whitespace dropped, cut at the first newline, trimmed, at most `max` characters (an
 * ellipsis marks a cut). The same rule as server/core/rooms.ts firstLine.
 */
export function firstLine(text: string, max = 120): string {
  const line = text.trimStart().split('\n', 1)[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The owner's messages in a loaded chapter (the current one, from the live view). */
export function ownerTurns(messages: readonly Message[]): MapTurn[] {
  return messages.filter(m => m.authorKind === 'owner' && m.kind !== 'notice')
    .map(m => ({ id: m.id, seq: m.seq, createdAt: m.createdAt, firstLine: firstLine(m.text) }));
}

/**
 * The map: every chapter of the room in the room's order. The current chapter's turns come from its live messages; every
 * other chapter's from the server's map (none until it has loaded).
 */
export function buildMap(chapters: readonly ChapterView[], currentId: string, current: readonly Message[], fetched: readonly ChapterTurns[] | null): MapChapter[] {
  const byId = new Map((fetched ?? []).map(c => [c.id, c.turns]));
  return chapters.map(c => ({ chapter: c, current: c.id === currentId, turns: c.id === currentId ? ownerTurns(current) : byId.get(c.id) ?? [] }));
}

/** The number of owner messages on the map (the map shows from 2). */
export const turnCount = (map: readonly MapChapter[]) => map.reduce((n, c) => n + c.turns.length, 0);

/** Where a turn is relative to the conversation's viewport. */
export type TurnPosition = 'above' | 'in' | 'below';

/**
 * ⌥↑ / ⌥↓: the turn to go to, as an index into the map's turns in order (null: nothing that way). The anchor is the turn
 * the last map jump went to while it is still in view, otherwise the topmost turn in view; previous / next is the one
 * before / after it. With no turn in view: ⌥↓ goes to the first turn below the viewport, ⌥↑ to the last one above it.
 */
export function stepTurn(positions: readonly TurnPosition[], dir: -1 | 1, lastJump = -1): number | null {
  const anchor = positions[lastJump] === 'in' ? lastJump : positions.indexOf('in');
  if (anchor >= 0) { const i = anchor + dir; return i >= 0 && i < positions.length ? i : null; }
  if (dir === 1) { const i = positions.indexOf('below'); return i >= 0 ? i : null; }
  const i = positions.lastIndexOf('above');
  return i >= 0 ? i : null;
}
