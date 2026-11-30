import { createEmitter } from './emitter.ts';

/**
 * Unsent text by what it belongs to (e.g. `note:<task id>`), kept outside the views so it survives tab, task, space
 * and project switches and a failed request. Oldest edit first out. Pure (no React/DOM).
 */
const MAX_DRAFTS = 200;

export function createTextDrafts() {
  const drafts = new Map<string, string>();
  const { subscribe, emit } = createEmitter();
  return {
    subscribe,
    get: (key: string): string | undefined => drafts.get(key),
    set(key: string, text: string): void {
      drafts.delete(key);
      drafts.set(key, text);
      if (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value!);
      emit();
    },
    /** Drops a draft. With `sent`, only while it is still exactly that text (anything newer stays). */
    drop(key: string, sent?: string): void {
      if (sent !== undefined && drafts.get(key) !== sent) return;
      if (drafts.delete(key)) emit();
    },
  };
}
