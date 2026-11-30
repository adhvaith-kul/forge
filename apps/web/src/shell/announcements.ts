import { clipText, type StudioMessage } from '#shared';
import { createEmitter } from './emitter.ts';

/** What a thread's live region says: new replies, for people who do not see them arrive. */
export interface Announcements {
  /** The newest few; a live region speaks each one when it is added. */
  readonly items: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  /** Replies announced already. */
  readonly heard: readonly string[];
}

export const SILENT: Announcements = { items: [], heard: [] };
const MAX_ITEMS = 3;
const MAX_HEARD = 50;
const MAX_TEXT = 300;

/** Adds a newly stored reply, once. */
export function announceReply(said: Announcements, message: StudioMessage, author: string): Announcements {
  if (message.authorKind !== 'agent' || said.heard.includes(message.id)) return said;
  const item = { id: message.id, text: `${author} replied: ${clipText(message.text.trim(), MAX_TEXT)}` };
  return { items: [...said.items, item].slice(-MAX_ITEMS), heard: [...said.heard, message.id].slice(-MAX_HEARD) };
}

/** What is said in the threads on screen, by thread id. A thread starts silent each time it is shown. Pure (no React/DOM). */
export function createAnnouncer() {
  const shown = new Map<string, Announcements>();
  const { subscribe, emit } = createEmitter();
  return {
    subscribe,
    get: (threadId: string): Announcements => shown.get(threadId) ?? SILENT,
    /** The thread is on screen until the returned function is called. */
    show(threadId: string): () => void {
      shown.set(threadId, SILENT);
      emit();
      return () => {
        if (shown.delete(threadId)) emit();
      };
    },
    /** A newly stored reply; nothing is said in a thread that is not on screen. */
    announce(threadId: string, message: StudioMessage, author: string): void {
      const said = shown.get(threadId);
      const next = said && announceReply(said, message, author);
      if (!next || next === said) return;
      shown.set(threadId, next);
      emit();
    },
  };
}

/** The app's. */
export const announcer = createAnnouncer();
