import { createEmitter } from './emitter.ts';

export type ComposerTarget = 'pm' | 'architect' | 'designer';

/** An unsent Studio message and who it is for. */
export interface ComposerDraft {
  readonly text: string;
  readonly targets: readonly ComposerTarget[];
}

export const EMPTY_COMPOSER: ComposerDraft = { text: '', targets: ['pm', 'architect'] };
const MAX_DRAFTS = 50;

// Unsent messages by initiative id, oldest edit first. Pure (no React/DOM).
const drafts = new Map<string, ComposerDraft>();
const { subscribe, emit } = createEmitter();

export const subscribeComposerDrafts = subscribe;

export function getComposerDraft(initiativeId: string): ComposerDraft {
  return drafts.get(initiativeId) ?? EMPTY_COMPOSER;
}

export function setComposerDraft(initiativeId: string, draft: ComposerDraft): void {
  drafts.delete(initiativeId);
  drafts.set(initiativeId, draft);
  if (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value!);
  emit();
}
