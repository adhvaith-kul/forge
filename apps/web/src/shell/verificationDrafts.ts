import { putBounded } from './bounded.ts';
import { createEmitter } from './emitter.ts';

/**
 * Verification text that is not saved, by initiative id. The field unmounts whenever its tab, panel, selection or
 * space is switched away, and cannot save while an agent writes the plan; the text waits here until it is saved,
 * cancelled, or the page is closed. Pure (no React/DOM).
 */
interface VerificationDraft {
  readonly text: string;
  /** The saved value it was typed over. */
  readonly base: string;
}

const MAX_DRAFTS = 50;

export function createVerificationDrafts() {
  const drafts = new Map<string, VerificationDraft>();
  const { subscribe, emit } = createEmitter();

  /** What the field shows when `value` is the saved one. Text that says the same as its base follows a new value. */
  function shown(initiativeId: string, value: string): string {
    const draft = drafts.get(initiativeId);
    if (!draft) return value;
    return draft.text.trim() !== draft.base.trim() || draft.base === value ? draft.text : value;
  }

  return {
    subscribe,
    shown,
    /** The edit to save, or null when there is none (an emptied field is not saved). */
    unsaved(initiativeId: string, value: string): string | null {
      const text = shown(initiativeId, value).trim();
      return text !== '' && text !== value.trim() ? text : null;
    },
    /** What was typed while `value` was the saved one. An edit stays one of the value it was begun on. */
    keep(initiativeId: string, text: string, value: string): void {
      const draft = drafts.get(initiativeId);
      const begun = draft !== undefined && draft.text.trim() !== draft.base.trim();
      putBounded(drafts, initiativeId, { text, base: begun ? draft.base : value }, MAX_DRAFTS);
      emit();
    },
    /** There is an edit, and another value was saved since it was begun. */
    overtaken(initiativeId: string, value: string): boolean {
      const draft = drafts.get(initiativeId);
      return draft !== undefined && this.unsaved(initiativeId, value) !== null && draft.base.trim() !== value.trim();
    },
    drop(initiativeId: string): void {
      if (drafts.delete(initiativeId)) emit();
    },
  };
}

/** The app's. */
export const verificationDrafts = createVerificationDrafts();
