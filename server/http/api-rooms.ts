// Rooms with chapters (docs/ARCHITECTURE.md §6.7): the project's rooms (one per discussion stage), their chapters, and
// the owner's explicit chapter actions — New topic, Close chapter, and confirming (or editing, or skipping) a proposal.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import { RoomError, type Rooms } from '../core/rooms.ts';

export function registerRoomRoutes(r: Router, deps: { store: Store; rooms: Rooms }) {
  const { store, rooms } = deps;
  const wrap = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { if (e instanceof RoomError) throw new HttpError(e.status, e.message); throw e; }
  };
  const room = (groupId: string) => {
    const g = store.group(groupId);
    if (!g || !rooms.isRoom(g)) throw new HttpError(404, 'Chat not found.');
    return g;
  };

  /** The project's rooms with their members, lead, current chapter and chapters (created on first use; idempotent). */
  r.get('/projects/:id/rooms', ({ params }) => wrap(async () => {
    if (!store.project(params.id)) throw new HttpError(404, 'Project not found.');
    await rooms.ensure(params.id);
    return { rooms: rooms.view(params.id) };
  }));
  r.get('/rooms/:id/chapters', ({ params }) => wrap(() => ({ chapters: rooms.chapters(room(params.id).id) })));
  /** The conversation map: per chapter, the owner's messages (id, seq, createdAt, first line ≤ 120 characters). */
  r.get('/rooms/:id/map', ({ params }) => wrap(() => ({ chapters: rooms.ownerTurns(room(params.id).id) })));
  /** New topic: closes the current chapter if it has messages (its lead proposes a title) and opens the next one. */
  r.post('/rooms/:id/new-topic', ({ params }) => wrap(() => rooms.newTopic(room(params.id).id)));
  /** Close chapter: files the open chapter (its lead proposes a title and summary) and opens the next one. */
  r.post('/discussions/:id/close-chapter', ({ params }) => wrap(() => {
    const d = store.discussion(params.id);
    if (!d) throw new HttpError(404, 'Chapter not found.');
    room(d.groupId);
    return rooms.closeChapter(d.id);
  }));
  /** The owner confirms the proposal (optionally edited) or skips it ("Chapter n · <date>"). */
  r.post('/discussions/:id/chapter', ({ params, body }) => wrap(async () => {
    const d = store.discussion(params.id);
    if (!d) throw new HttpError(404, 'Chapter not found.');
    room(d.groupId);
    const title = body.title === undefined ? undefined : String(body.title);
    const summary = body.summary === undefined ? undefined : String(body.summary);
    return { chapter: await rooms.confirm(d.id, { title, summary, skip: body.skip === true }) };
  }));
  /** Undo a confirmation within its window: the chapter waits for confirmation again, as before. */
  r.post('/discussions/:id/chapter/undo', ({ params }) => wrap(() => {
    const d = store.discussion(params.id);
    if (!d) throw new HttpError(404, 'Chapter not found.');
    room(d.groupId);
    return { chapter: rooms.unconfirm(d.id) };
  }));
}
