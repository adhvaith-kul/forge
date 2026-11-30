import { randomUUID } from 'node:crypto';
import { assert, type Turn } from '#shared';
import { authorLabel } from './questions.ts';

/**
 * Model calls in flight, by thread (an initiative or a side chat), then author: at most one turn per (thread, author).
 * An author at work is refused, before anything is stored, until it has answered.
 */
export class TurnsInFlight<T extends Turn> {
  /** `turn` is null while its author is taken but not answering: a message's recipients answer one after the other. */
  private readonly threads = new Map<string, Map<string, { projectId: string; turn: T | null }>>();
  private readonly announce: (projectId: string, turn: T, state: 'start' | 'end') => void;

  constructor(announce: (projectId: string, turn: T, state: 'start' | 'end') => void) {
    this.announce = announce;
  }

  /** The project's turns in flight. */
  list(projectId: string): T[] {
    return [...this.threads.values()]
      .flatMap((byAuthor) => [...byAuthor.values()])
      .flatMap((entry) => (entry.projectId === projectId && entry.turn !== null ? [entry.turn] : []));
  }

  /** An author is taken in this thread. */
  has(threadId: string): boolean {
    return this.threads.has(threadId);
  }

  /** Takes these authors of a thread, or none of them when one is at work there already. */
  take(projectId: string, threadId: string, authorIds: Iterable<string>): void {
    const wanted = [...authorIds];
    const byAuthor = this.threads.get(threadId) ?? new Map<string, { projectId: string; turn: T | null }>();
    for (const authorId of wanted) {
      assert(!byAuthor.has(authorId), 'AUTHOR_BUSY', `${authorLabel(authorId)} is still answering here; wait for that reply`);
    }
    for (const authorId of wanted) byAuthor.set(authorId, { projectId, turn: null });
    if (byAuthor.size > 0) this.threads.set(threadId, byAuthor);
  }

  release(threadId: string, authorIds: Iterable<string>): void {
    const byAuthor = this.threads.get(threadId);
    for (const authorId of authorIds) byAuthor?.delete(authorId);
    if (byAuthor?.size === 0) this.threads.delete(threadId);
  }

  /** The turn of an author already taken: announced before the model call, ended once its message is stored or it failed. */
  async answer<R>(threadId: string, start: Omit<T, 'turnId' | 'startedAt'>, work: (turn: T) => Promise<R>): Promise<R> {
    const entry = this.threads.get(threadId)?.get(start.authorId);
    assert(entry, 'AUTHOR_NOT_TAKEN', `${start.authorId} answers in ${threadId} without having been taken`);
    const turn = { ...start, turnId: `turn_${randomUUID()}`, startedAt: new Date().toISOString() } as T;
    entry.turn = turn;
    this.announce(entry.projectId, turn, 'start');
    try {
      return await work(turn);
    } finally {
      entry.turn = null;
      this.announce(entry.projectId, turn, 'end');
    }
  }

  /** One model call as its author's turn; refused while that author has another one in the thread. */
  async run<R>(projectId: string, threadId: string, start: Omit<T, 'turnId' | 'startedAt'>, work: (turn: T) => Promise<R>): Promise<R> {
    this.take(projectId, threadId, [start.authorId]);
    try {
      return await this.answer(threadId, start, work);
    } finally {
      this.release(threadId, [start.authorId]);
    }
  }
}
