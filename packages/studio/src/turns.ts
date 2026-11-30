import type { Turn } from '#shared';

/**
 * Model calls in flight, by thread (an initiative or a side chat), then author: at most one entry per
 * (thread, author).
 */
export class TurnsInFlight<T extends Turn> {
  private readonly threads = new Map<string, Map<string, { projectId: string; turn: T }>>();
  private readonly announce: (projectId: string, turn: T, state: 'start' | 'end') => void;

  constructor(announce: (projectId: string, turn: T, state: 'start' | 'end') => void) {
    this.announce = announce;
  }

  /** The project's turns in flight. */
  list(projectId: string): T[] {
    return [...this.threads.values()]
      .flatMap((byAuthor) => [...byAuthor.values()])
      .filter((entry) => entry.projectId === projectId)
      .map((entry) => entry.turn);
  }

  /** A turn is running in this thread. */
  has(threadId: string): boolean {
    return this.threads.has(threadId);
  }

  /**
   * Runs one model call as a turn: announced before it starts, ended once its message is stored or it failed.
   * A second turn of the same author in the same thread takes the entry over, so the first one's end is
   * announced then, not later.
   */
  async run<R>(projectId: string, threadId: string, turn: T, work: (turn: T) => Promise<R>): Promise<R> {
    const byAuthor = this.threads.get(threadId) ?? new Map<string, { projectId: string; turn: T }>();
    this.threads.set(threadId, byAuthor);
    const replaced = byAuthor.get(turn.authorId);
    byAuthor.set(turn.authorId, { projectId, turn });
    if (replaced) this.announce(projectId, replaced.turn, 'end');
    this.announce(projectId, turn, 'start');
    try {
      return await work(turn);
    } finally {
      const current = this.threads.get(threadId);
      if (current?.get(turn.authorId)?.turn.turnId === turn.turnId) {
        current.delete(turn.authorId);
        if (current.size === 0) this.threads.delete(threadId);
        this.announce(projectId, turn, 'end');
      }
    }
  }
}
