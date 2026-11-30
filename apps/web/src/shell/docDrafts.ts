import { createEmitter } from './emitter.ts';

/**
 * Unsaved document edits by doc id, shared by every view of a document: a doc with a draft is being edited,
 * wherever it is shown. A view unmounts whenever its tab, selection, space or panel is switched away; the draft
 * waits here until it is saved, cancelled, or the page is closed. Pure (no React/DOM).
 */
export interface DocDraft {
  readonly content: string;
  /** The doc version the edit was started from. */
  readonly baseVersion: number;
  /** Why saving it failed; cleared by the next edit. */
  readonly saveError?: string;
}

const drafts = new Map<string, DocDraft>();
const { subscribe, emit } = createEmitter();

export const subscribeDocDrafts = subscribe;

/** The draft object itself is its revision: every edit replaces it. */
export function getDocDraft(docId: string): DocDraft | undefined {
  return drafts.get(docId);
}

export function keepDocDraft(docId: string, draft: DocDraft): void {
  drafts.set(docId, draft);
  emit();
}

/** Drops a draft. With `revision`, only when the draft is still exactly that one (a newer edit stays). */
export function dropDocDraft(docId: string, revision?: DocDraft): void {
  if (revision !== undefined && drafts.get(docId) !== revision) return;
  if (drafts.delete(docId)) emit();
}

/** Marks a draft whose save failed, so the reason is still there when the document is shown again. */
export function failDocDraft(docId: string, revision: DocDraft, saveError: string): void {
  if (drafts.get(docId) === revision) keepDocDraft(docId, { ...revision, saveError });
}
