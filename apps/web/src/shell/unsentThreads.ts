import type { Initiative, SideChat } from '#shared';
import { composerAttachments, type ComposerAttachments } from './composerAttachments.ts';
import { composerDrafts, type ComposerDrafts, type ThreadHome } from './composerDrafts.ts';
import { outgoing, type Outgoing } from './outgoing.ts';

/**
 * Unsent text (drafts and outgoing messages) and the attachments in the message box follow their thread: where a
 * thread is gone, they go, or move to where the user can still reach them. Pure (no React/DOM).
 */
export function createUnsentThreads(drafts: ComposerDrafts, out: Outgoing, now: () => string, attachments: ComposerAttachments) {
  /** Threads being deleted from this window: their unsent text goes with them, as the user was told. */
  const discarding = new Set<string>();

  return {
    /** Threads this window has unsent text of; taken when a project load is asked for (see `loaded`). */
    known: (): ReadonlySet<string> => new Set([...drafts.threads(), ...attachments.threads(), ...out.get().map((e) => e.threadId)]),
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
      for (const threadId of new Set([...drafts.threads(), ...attachments.threads()])) {
        const details = drafts.details(threadId);
        const { draft, edited } = details;
        // A box of attachments only has no draft to say where it belongs: its attachments do.
        const home = details.home ?? attachments.home(threadId);
        if (!isGone(threadId, home)) continue;
        const reachable = home !== undefined && home.initiativeId !== threadId && homes.has(home.initiativeId);
        const something = draft.text.trim() !== '' || attachments.get(threadId).some((i) => i.status === 'ready');
        // No room in the list: the text and attachments stay here until a later load finds some.
        if ((edited || attachments.editedHere(threadId)) && reachable && something && !out.keepOrphan(threadId, home, draft, now())) continue;
        drafts.drop(threadId);
        // Deleted elsewhere: what is left of them here is not deleted on the server (an upload no message took expires).
        attachments.drop(threadId, { discard: false });
      }
      for (const { threadId, home } of out.get()) if (isGone(threadId, home)) out.dropThread(threadId);
    },
    /** Deletes a thread from this window, with its unsent text; a deletion that fails takes nothing. */
    async discard(threadId: string, remove: () => Promise<unknown>): Promise<void> {
      discarding.add(threadId);
      try {
        await remove();
        drafts.drop(threadId);
        attachments.drop(threadId, { discard: true });
        out.dropThread(threadId, { discard: true });
      } finally {
        discarding.delete(threadId);
      }
    },
  };
}

/** The app's. */
export const unsentThreads = createUnsentThreads(composerDrafts, outgoing, () => new Date().toISOString(), composerAttachments);
