import type { ReviewComment, ReviewCommentInput, ReviewCommentPatch } from '#shared';
import { ApiError } from '../api.ts';
import type { createCommentDrafts } from '../shell/commentDrafts.ts';
import type { KeyedLoads } from '../shell/keyedLoads.ts';
import type { createRequests } from '../shell/requests.ts';
import type { createTextDrafts } from '../shell/textDrafts.ts';

interface Deps {
  api: {
    createComment: (taskId: string, input: ReviewCommentInput) => Promise<unknown>;
    updateComment: (commentId: string, patch: ReviewCommentPatch) => Promise<unknown>;
    deleteComment: (commentId: string) => Promise<unknown>;
  };
  /** By task id. */
  comments: KeyedLoads<ReviewComment[]>;
  drafts: ReturnType<typeof createCommentDrafts>;
  texts: ReturnType<typeof createTextDrafts>;
  requests: ReturnType<typeof createRequests>;
}

/** What a comment's requests and its unsaved edit are kept under. */
export const commentKey = (commentId: string) => `comment:${commentId}`;

/**
 * Writing comments. The list is only ever what the server answers when it is asked for it: after a change it is loaded,
 * and until it was, the comment (or the draft it came from) shows as busy. Pure (no React/DOM).
 */
export function createCommentMutations({ api, comments, drafts, texts, requests }: Deps) {
  /** The list with the change in it. A load that fails says so with the list; the change was made all the same. */
  const reload = (taskId: string) => comments.load(taskId);

  return {
    /** Sends a draft as a comment on its own diff (`onSaved`: just before its editor goes). A failure keeps its text. */
    async send(id: string, onSaved: () => void): Promise<void> {
      const draft = drafts.send(id);
      if (!draft) return;
      const { taskId, baseSha, headSha, file, side, lineStart, lineEnd } = draft;
      try {
        await api.createComment(taskId, { baseSha, headSha, file, side, lineStart, lineEnd, body: draft.body.trim() });
      } catch (e) {
        drafts.failed(id, { message: (e as Error).message, diffChanged: e instanceof ApiError && e.code === 'DIFF_CHANGED' });
        return;
      }
      await reload(taskId);
      onSaved();
      drafts.saved(id);
    },
    async saveEdit(comment: ReviewComment): Promise<void> {
      const key = commentKey(comment.id);
      const text = texts.get(key);
      if (text === undefined || text.trim() === '') return;
      const saved = await requests.run(key, async () => {
        await api.updateComment(comment.id, { body: text.trim() });
        await reload(comment.taskId);
      });
      if (saved) texts.drop(key, text);
    },
    setStatus(comment: ReviewComment, status: 'open' | 'resolved'): Promise<boolean> {
      return requests.run(commentKey(comment.id), async () => {
        await api.updateComment(comment.id, { status });
        await reload(comment.taskId);
      });
    },
    remove(comment: ReviewComment): Promise<boolean> {
      return requests.run(commentKey(comment.id), async () => {
        await api.deleteComment(comment.id);
        await reload(comment.taskId);
        texts.drop(commentKey(comment.id));
      });
    },
  };
}
