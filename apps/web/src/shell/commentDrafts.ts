import type { ReviewCommentSide } from '#shared';
import { createEmitter } from './emitter.ts';

/** Which lines of a task's diff a comment is about. */
export interface CommentLines {
  readonly file: string;
  readonly side: ReviewCommentSide;
  readonly lineStart: number;
  readonly lineEnd: number;
}

/** A comment being written. It belongs to its lines' exact text: it never moves to other lines. */
export interface CommentDraft extends CommentLines {
  readonly excerpt: string;
  readonly body: string;
  /** It is on its way to the server; its text cannot change meanwhile. */
  readonly saving: boolean;
  readonly error: string | null;
  /** The server refused it because the diff is no longer the one shown. Cleared by a reload. */
  readonly diffChanged: boolean;
}

/** One draft per task, file, side and (last) line. */
export function draftKey(lines: Pick<CommentLines, 'file' | 'side' | 'lineEnd'>): string {
  return JSON.stringify([lines.file, lines.side, lines.lineEnd]);
}

const MAX_TASKS = 50;
const MAX_PER_TASK = 50;
const NONE: readonly CommentDraft[] = [];

/** Unsaved review comments by task, in the order they were begun, kept outside the views. Pure (no React/DOM). */
export function createCommentDrafts() {
  const byTask = new Map<string, readonly CommentDraft[]>();
  const { subscribe, emit } = createEmitter();

  function put(taskId: string, drafts: readonly CommentDraft[]): void {
    byTask.delete(taskId);
    if (drafts.length > 0) byTask.set(taskId, drafts);
    if (byTask.size > MAX_TASKS) byTask.delete(byTask.keys().next().value!);
    emit();
  }

  const list = (taskId: string): readonly CommentDraft[] => byTask.get(taskId) ?? NONE;

  function change(taskId: string, key: string, next: (d: CommentDraft) => CommentDraft): void {
    const drafts = list(taskId);
    const at = drafts.findIndex((d) => draftKey(d) === key);
    if (at === -1) return;
    const changed = next(drafts[at]!);
    if (changed !== drafts[at]) put(taskId, drafts.map((d, i) => (i === at ? changed : d)));
  }

  return {
    subscribe,
    /** Stable until it changes. */
    list,
    get: (taskId: string, key: string): CommentDraft | undefined => list(taskId).find((d) => draftKey(d) === key),
    /**
     * Begins a comment. One that already ends on that line gets the new range and keeps its text, unless it is being
     * saved. False when the task has no room for another one.
     */
    begin(taskId: string, lines: CommentLines, excerpt: string): boolean {
      const drafts = list(taskId);
      const key = draftKey(lines);
      const at = drafts.findIndex((d) => draftKey(d) === key);
      if (at !== -1) {
        change(taskId, key, (d) => (d.saving ? d : { ...d, lineStart: lines.lineStart, excerpt }));
        return true;
      }
      // Room is made from drafts nothing was typed into.
      const kept = drafts.length < MAX_PER_TASK ? drafts : drafts.filter((d) => d.saving || d.body.trim() !== '');
      if (kept.length >= MAX_PER_TASK) return false;
      put(taskId, [...kept, { ...lines, excerpt, body: '', saving: false, error: null, diffChanged: false }]);
      return true;
    },
    edit(taskId: string, key: string, body: string): void {
      change(taskId, key, (d) => (d.saving || d.body === body ? d : { ...d, body, error: null }));
    },
    /** Marks a draft as being sent; the sent draft, or null when there is nothing to send. */
    send(taskId: string, key: string): CommentDraft | null {
      const draft = list(taskId).find((d) => draftKey(d) === key);
      if (!draft || draft.saving || draft.body.trim() === '') return null;
      const sent: CommentDraft = { ...draft, saving: true, error: null, diffChanged: false };
      change(taskId, key, () => sent);
      return sent;
    },
    /** A draft could not be saved: it stays, editable, with the reason. */
    failed(taskId: string, key: string, reason: { message: string; diffChanged: boolean }): void {
      change(taskId, key, (d) => ({ ...d, saving: false, error: reason.diffChanged ? null : reason.message, diffChanged: reason.diffChanged }));
    },
    drop(taskId: string, key: string): void {
      const drafts = list(taskId);
      const kept = drafts.filter((d) => draftKey(d) !== key);
      if (kept.length !== drafts.length) put(taskId, kept);
    },
    /** The task's diff was loaded again: what "changed" was about is on screen now. */
    diffReloaded(taskId: string): void {
      const drafts = list(taskId);
      if (drafts.some((d) => d.diffChanged)) put(taskId, drafts.map((d) => (d.diffChanged ? { ...d, diffChanged: false } : d)));
    },
  };
}

/** Text the user would miss if it were gone. */
export function hasDraftText(drafts: readonly CommentDraft[]): boolean {
  return drafts.some((d) => d.saving || d.body.trim() !== '');
}
