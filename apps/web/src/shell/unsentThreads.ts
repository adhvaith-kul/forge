import type { Initiative, SideChat } from '#shared';
import { composerDrafts, type ComposerDrafts, type ThreadHome } from './composerDrafts.ts';
import { outgoing, type Outgoing } from './outgoing.ts';

/**
 * Unsent text (drafts and outgoing messages) follows its thread: where a thread is gone, it goes, or moves to where the
 * user can still reach it. Pure (no React/DOM).
 */
export function createUnsentThreads(drafts: ComposerDrafts, out: Outgoing, now: () => string) {
  /** Threads being deleted from this window: their unsent text goes with them, as the user was told. */
  const discarding = new Set<string>();

  return {
    /** Threads this window has unsent text of; taken when a project load is asked for (see `loaded`). */
    known: (): ReadonlySet<string> => new Set([...drafts.threads(), ...out.get().map((e) => e.threadId)]),
    /**
     * A project's threads were loaded. Unsent text of that project's threads that are not among them is dropped; only
     * of threads `known` when the load was asked for, since a newer one may not be in it yet. Text this window's user
     * typed in a side chat that is gone moves to its main thread instead.
     */
    loaded(projectId: string, initiatives: readonly Initiative[], sideChats: readonly SideChat[], known: ReadonlySet<string>): void {
      const homes = new Map<string, ThreadHome>();
      for (const { id } of initiatives) homes.set(id, { projectId, initiativeId: id });
      for (const { id, initiativeId } of sideChats) homes.set(id, { projectId, initiativeId });
      drafts.learnHomes(homes);

      const isGone = (threadId: string, home: ThreadHome | undefined) =>
        home?.projectId === projectId && known.has(threadId) && !homes.has(threadId) && !discarding.has(threadId);
      for (const threadId of drafts.threads()) {
        const { draft, home, edited } = drafts.details(threadId);
        if (!isGone(threadId, home)) continue;
        const reachable = home !== undefined && home.initiativeId !== threadId && homes.has(home.initiativeId);
        // No room in the list: the text stays here until a later load finds some.
        if (edited && reachable && draft.text.trim() !== '' && !out.keepOrphan(home, draft, now())) continue;
        drafts.drop(threadId);
      }
      for (const { threadId, home } of out.get()) if (isGone(threadId, home)) out.dropThread(threadId);
    },
    /** Deletes a thread from this window, with its unsent text; a deletion that fails takes nothing. */
    async discard(threadId: string, remove: () => Promise<unknown>): Promise<void> {
      discarding.add(threadId);
      try {
        await remove();
        drafts.drop(threadId);
        out.dropThread(threadId);
      } finally {
        discarding.delete(threadId);
      }
    },
  };
}

/** The app's. */
export const unsentThreads = createUnsentThreads(composerDrafts, outgoing, () => new Date().toISOString());
