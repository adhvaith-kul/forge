import type { StudioMessage } from '#shared';
import { createEmitter } from './emitter.ts';
import { mergeMessages } from './thread.ts';

const MAX_THREADS = 50;

/** Messages of the side chats shown on this page, so a tab that comes back shows them at once. Pure (no React/DOM). */
export function createSideThreads() {
  const threads = new Map<string, readonly StudioMessage[]>();
  const { subscribe, emit } = createEmitter();

  function merge(sideChatId: string, messages: readonly StudioMessage[]): void {
    const merged = mergeMessages(threads.get(sideChatId) ?? [], messages);
    threads.delete(sideChatId);
    threads.set(sideChatId, merged);
    if (threads.size > MAX_THREADS) threads.delete(threads.keys().next().value!);
    emit();
  }

  return {
    subscribe,
    /** Null until loaded. */
    get: (sideChatId: string): readonly StudioMessage[] | null => threads.get(sideChatId) ?? null,
    /** All of a side chat's messages; ones that arrived meanwhile stay. */
    loaded: merge,
    /** New messages. Those of a side chat that was not loaded come with its load. */
    add(sideChatId: string, messages: readonly StudioMessage[]): void {
      if (threads.has(sideChatId)) merge(sideChatId, messages);
    },
    drop(sideChatId: string): void {
      if (threads.delete(sideChatId)) emit();
    },
  };
}
