import { clipText, type StudioMessage } from '#shared';

/** What a thread's live region says: new replies, for people who do not see them arrive. Pure. */
export interface Announcements {
  readonly initiativeId: string;
  /** The newest few; a live region speaks each one when it is added. */
  readonly items: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  /** Replies announced already. */
  readonly heard: readonly string[];
}

const MAX_ITEMS = 3;
const MAX_HEARD = 50;
const MAX_TEXT = 300;

/** Adds a newly stored reply, once; a reply of another thread starts over. */
export function announceReply(said: Announcements | null, message: StudioMessage, author: string): Announcements | null {
  if (message.authorKind !== 'agent') return said;
  const current = said?.initiativeId === message.initiativeId ? said : { initiativeId: message.initiativeId, items: [], heard: [] };
  if (current.heard.includes(message.id)) return said;
  const item = { id: message.id, text: `${author} replied: ${clipText(message.text.trim(), MAX_TEXT)}` };
  return {
    ...current,
    items: [...current.items, item].slice(-MAX_ITEMS),
    heard: [...current.heard, message.id].slice(-MAX_HEARD),
  };
}
