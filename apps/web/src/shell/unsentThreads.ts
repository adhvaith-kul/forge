import type { Initiative, SideChat } from '#shared';
import { composerAttachments, type ComposerAttachments } from './composerAttachments.ts';
import { composerDrafts, type ComposerDrafts, type ThreadHome } from './composerDrafts.ts';
import { outgoing, type Outgoing } from './outgoing.ts';

/**
 * Unsent text (drafts and outgoing messages) and the attachments in the message box follow their thread: where a side
 * chat is gone, they move to its main thread, where the user can still reach them. Only what the user deleted, or what
 * belonged to an initiative that is gone, goes. Pure (no React/DOM).
 */
export function createUnsentThreads(drafts: ComposerDrafts, out: Outgoing, now: () => string, attachments: ComposerAttachments) {
  /** Threads being deleted from this window: their unsent text goes with them, as the user was told. */
  const discarding = new Set<string>();

  return {
    /** Threads this window has unsent text of; taken when a project load is asked for (see `loaded`). */
    known: (): ReadonlySet<string> => new Set([...drafts.threads(), ...attachments.threads(), ...out.get().map((e) => e.threadId)]),
    /**
     * A project's threads were loaded; only threads `known` when the load was asked for count, since a newer one may not
     * be in it yet. What is unsent in a side chat that is gone (and that this window did not delete) moves to its main
     * thread, from every window alike: its text and uploaded attachments as one message that cannot be sent as it is
     * (`keepOrphan`), each of the other windows' copies of its text as one too, its messages as such messages
     * (`keepGone`), and what is not uploaded into the main thread's box. Where that cannot be stored, what is stored
     * stays as it was, so a reload finds it again; with no room in the list, all of it stays until a later load finds
     * some. What is unsent in a thread whose initiative is gone goes with it.
     */
    loaded(projectId: string, initiatives: readonly Initiative[], sideChats: readonly SideChat[], known: ReadonlySet<string>): void {
      const homes = new Map<string, ThreadHome>();
      for (const { id } of initiatives) homes.set(id, { projectId, initiativeId: id });
      for (const { id, initiativeId } of sideChats) homes.set(id, { projectId, initiativeId });
      drafts.learnHomes(homes);

      const isGone = (threadId: string, home: ThreadHome | undefined) =>
        home?.projectId === projectId && known.has(threadId) && !homes.has(threadId) && !discarding.has(threadId);
      /** A side chat's main thread is there, to keep what it held. */
      const reachable = (threadId: string, home: ThreadHome | undefined): home is ThreadHome =>
        home !== undefined && home.initiativeId !== threadId && homes.has(home.initiativeId);
      for (const threadId of new Set([...drafts.threads(), ...attachments.threads()])) {
        const details = drafts.details(threadId);
        // A box of attachments only has no draft to say where it belongs: its attachments do.
        const home = details.home ?? attachments.home(threadId);
        if (!isGone(threadId, home)) continue;
        if (!reachable(threadId, home)) {
          drafts.drop(threadId);
          // Its initiative is gone: what is left of it here is not deleted on the server (an upload no message took expires).
          attachments.drop(threadId, { discard: false });
          continue;
        }
        const copies = drafts.left().filter((d) => d.threadId === threadId);
        const kept = [
          out.keepOrphan(threadId, home, details.draft, now()),
          ...copies.map((copy) => out.keepOrphan(threadId, home, copy, now(), { withAttachments: false })),
        ];
        // No room in the list: the rest stays here until a later load finds some (what was kept is there once).
        if (kept.includes('full')) continue;
        attachments.moveWaiting(threadId, home.initiativeId, home);
        drafts.drop(threadId, { keepStored: kept.some((k) => k !== 'stored') });
      }
      for (const { threadId, home } of out.get()) {
        if (!isGone(threadId, home)) continue;
        if (reachable(threadId, home)) out.keepGone(threadId, home);
        else out.dropThread(threadId);
      }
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
