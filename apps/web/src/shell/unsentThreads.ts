import type { Initiative, SideChat } from '#shared';
import { composerAttachments, type ComposerAttachments } from './composerAttachments.ts';
import { composerDrafts, type ComposerDrafts, type DraftVersion, type ThreadHome } from './composerDrafts.ts';
import { outgoing, type Outgoing } from './outgoing.ts';

/**
 * Unsent text (drafts and outgoing messages) and the attachments in the message box follow their thread: where a side
 * chat is gone, they move to its main thread, where the user can still reach them. Only what the user deleted, or what
 * belonged to an initiative that is gone, goes; nothing is deleted on the server for it (what no message took expires
 * there). Pure (no React/DOM).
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
     * thread, from every window alike: each stored version of its text as a message that cannot be sent as it is
     * (`keepOrphan`), the newest with the box's uploaded attachments; its messages as such messages (`keepGone`); and
     * what is not uploaded into the main thread's box. Where the list cannot take the attachments (no room, or more
     * than a kept message takes), they go into the main thread's box too. Where something cannot be stored, what is
     * stored of it stays as it was, so a reload finds it again; with no room in the list, the text stays until a later
     * load finds some. What is unsent in a thread whose initiative is gone goes with it.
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
          attachments.drop(threadId);
          continue;
        }
        const versions = drafts.versions(threadId);
        const newest = versions.at(-1);
        /** The versions whose message is stored: only they go from storage. */
        const moved = new Set<string>();
        let full = false;
        const keep = (version: DraftVersion, withAttachments: boolean) => {
          const kept = out.keepOrphan(threadId, home, version, now(), { withAttachments });
          if (kept === 'full') full = true;
          else if (kept === 'stored') for (const rev of version.revs) moved.add(rev);
          return kept;
        };
        const first = out.keepOrphan(threadId, home, newest ?? { text: '', targets: details.draft.targets }, now());
        if (first === 'full') {
          // The list cannot take its attachments: they go into the main thread's box, which says how many to remove.
          attachments.move(threadId, home.initiativeId, home, { ready: true });
          if (newest) keep(newest, false);
        } else if (first === 'stored') for (const rev of newest?.revs ?? []) moved.add(rev);
        for (const version of versions.slice(0, -1)) keep(version, false);
        // No room in the list: the text stays here until a later load finds some (what was kept is there once).
        if (full) continue;
        attachments.move(threadId, home.initiativeId, home);
        drafts.drop(threadId, { moved });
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
        attachments.drop(threadId);
        out.dropThread(threadId);
      } finally {
        discarding.delete(threadId);
      }
    },
  };
}

/** The app's. */
export const unsentThreads = createUnsentThreads(composerDrafts, outgoing, () => new Date().toISOString(), composerAttachments);
