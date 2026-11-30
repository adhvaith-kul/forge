import type { SideChat } from '#shared';
import { api } from '../api.ts';
import { sideLiveStore } from '../live.ts';
import { outgoing } from '../shell/outgoing.ts';
import { applySideChat } from '../shell/sideChatRecords.ts';
import { createSideThreads } from '../shell/sideThreads.ts';
import { createStudioRequests } from '../shell/studioRequests.ts';
import type { UpdateSideChats } from './types.ts';

/** One of each for the whole app: a question, its answer and its error outlive the tab they were asked in. */
export const sideThreads = createSideThreads();
export const sideRequests = createStudioRequests();
sideLiveStore.onEvent((event) => {
  sideRequests.onEvent(event);
  if (event.type === 'studio.message') {
    outgoing.noteStored(event.message);
    sideThreads.add(event.initiativeId, [event.message]);
  }
});

/** Initiatives a side chat is being created for; asking again meanwhile means the same one. */
const creating = new Map<string, Promise<SideChat>>();
/** Created here and not shown yet: its message box takes focus when it is. */
let focusFor: string | null = null;

export function createSideChat(initiativeId: string, update: UpdateSideChats): Promise<SideChat> {
  const running = creating.get(initiativeId);
  if (running) return running;
  const created = api
    .createSideChat(initiativeId)
    .then(({ sideChat }) => {
      // Nothing was said in it yet.
      sideThreads.loaded(sideChat.id, []);
      focusFor = sideChat.id;
      update(sideChat.projectId, (chats) => applySideChat(chats, sideChat, true));
      return sideChat;
    })
    .finally(() => creating.delete(initiativeId));
  creating.set(initiativeId, created);
  return created;
}

/** Whether this side chat was just created here; asked once, by the tab that shows it. */
export function takeFocus(sideChatId: string): boolean {
  const own = focusFor === sideChatId;
  focusFor = null;
  return own;
}
