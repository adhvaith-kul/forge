import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { commitDiff, parsePreviewCommand, splitCommandSafe, type BuildOrchestrator, type PreviewManager } from '#build';
import { excerptOf, existingTaskWorktree } from '#git';
import {
  InvariantError,
  MergeStepKindSchema,
  REVIEW_COMMENT_LIMITS,
  RequestChangesSchema,
  ReviewCommentInputSchema,
  ReviewCommentPatchSchema,
  TASK_EVENT_LIMITS,
  type Project,
  type ServerEvent,
  type Task,
} from '#shared';
import type { Store } from '#store';
import { availableEditors, openInEditor, type EditorLaunch } from './editors.ts';
import { taskDiffPair } from './task-diff.ts';

/** Invariants that mean "not in the current state" rather than "bad request". */
const CONFLICT_CODES: ReadonlySet<string> = new Set([
  'ATTACHMENT_GONE',
  'ATTACHMENT_IN_USE',
  'AUTHOR_BUSY',
  'BASE_BRANCH_MISSING',
  'BASE_CHANGED',
  'BLUEPRINT_FILES_PENDING',
  'BLUEPRINT_FILE_CHANGED',
  'CHANGES_NOT_ALLOWED',
  'CI_FAILED',
  'COMMENT_LIMIT',
  'COMMENT_NOT_OPEN',
  'COMMITS_MISSING',
  'DIFF_CHANGED',
  'DOC_CHANGED',
  'DOC_EXISTS',
  'DOC_PATH_TAKEN',
  'HEAD_CHANGED',
  'MERGE_UNKNOWN',
  'MESSAGE_IN_PROGRESS',
  'MESSAGE_MISMATCH',
  'PLAN_BUSY',
  'PLAN_CHANGED',
  'PREVIEW_LIMIT',
  'PREVIEW_NOT_CONFIGURED',
  'PREVIEW_STOPPING',
  'PREVIEW_TASK_BUSY',
  'PREVIEW_UNAVAILABLE',
  'PR_AUTO_MERGE',
  'PR_BASE_MISMATCH',
  'PR_HEAD_MISMATCH',
  'REPO_UNAVAILABLE',
  'SIDE_CHAT_BUSY',
  'SIDE_CHAT_FULL',
  'SIDE_CHAT_LIMIT',
  'SIDE_CHAT_ROLE',
  'TASK_BUSY',
  'TASK_NOT_RUNNING',
  'TASK_RUN_CHANGED',
  'TASK_NO_PR',
  'TASK_NOT_MERGED',
  'TASK_NO_HEAD',
  'WORKTREE_CHANGED',
  'WORKTREE_MISSING',
  'WORKTREE_NOT_VERIFIED',
]);

/** Invariants with a status of their own. */
const STATUS_CODES: Readonly<Record<string, 404 | 413 | 415 | 503>> = {
  ATTACHMENT_NOT_FOUND: 404,
  ATTACHMENTS_FOLDER_MISMATCH: 503,
  ATTACHMENTS_FOLDER_BUSY: 503,
  ATTACHMENT_TOO_LARGE: 413,
  ATTACHMENT_TYPE: 415,
  ATTACHMENT_CONTENT: 415,
  ATTACHMENT_UPLOAD: 415,
};

export function statusOfInvariant(code: string): 400 | 404 | 409 | 413 | 415 | 503 {
  return STATUS_CODES[code] ?? (CONFLICT_CODES.has(code) ? 409 : 400);
}

/** A request body that may be absent (`{}`); a body that is not JSON is the client's error, never "absent". */
export async function optionalJson(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvariantError('INVALID_INPUT', 'Body must be valid JSON');
  }
}

/** Settings are checked by their schema in the store; what only the server can check is checked here, before saving. */
export function assertProjectSettings(settings: unknown): void {
  const given = settings as { preview?: { command?: unknown } | null; setupCommand?: unknown } | null | undefined;
  const preview = given?.preview;
  if (typeof preview?.command === 'string' && preview.command.trim().length > 0) parsePreviewCommand(preview.command.trim());
  const setup = given?.setupCommand;
  if (setup !== undefined) {
    if (typeof setup !== 'string') throw new InvariantError('SETUP_COMMAND', 'The worktree setup command must be text');
    if (setup.length > 500) throw new InvariantError('SETUP_COMMAND', 'The worktree setup command is longer than 500 characters');
    if (setup.trim().length > 0) {
      try {
        splitCommandSafe(setup.trim());
      } catch (err) {
        throw new InvariantError('SETUP_COMMAND', `Worktree setup command: ${(err as Error).message}`);
      }
    }
  }
}

/** The recorded head the caller reviewed; null where the task has no recorded commit. */
const ReviewedHead = z.string().min(1).max(64).nullable();

const MergeSchema = z.object({ headSha: ReviewedHead }).strict();
const CancelSchema = z.object({ run: z.number().int().positive().optional() }).strict();

const RemoveWorktreeSchema = z
  .object({
    force: z.literal(true),
    /** Of what the person was shown would be lost. */
    fingerprint: z.string().max(100).optional(),
  })
  .strict();

const InboxResolveSchema = z.object({
  chosenOption: z.string().nullish(),
  note: z.string().max(20_000).nullish(),
  dismiss: z.boolean().optional(),
  headSha: ReviewedHead.optional(),
});

const EventsQuerySchema = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(TASK_EVENT_LIMITS.maxPage).default(TASK_EVENT_LIMITS.maxPage),
});

const OpenEditorSchema = z.object({ editor: z.string().min(1).max(40) }).strict();

export interface TaskRoutesDeps {
  store: Store;
  build: BuildOrchestrator;
  previews: PreviewManager;
  broadcast: (event: ServerEvent) => void;
  /** Injectable for tests. */
  editors?: { list: () => EditorLaunch[]; open: (editor: EditorLaunch, dir: string) => Promise<string | null> };
}

/** Task runs, events, review comments, editors and app previews. */
export function mountTaskRoutes(app: Hono, deps: TaskRoutesDeps): void {
  const { store, build, previews, broadcast } = deps;
  const editors = deps.editors ?? { list: availableEditors, open: openInEditor };

  const find = (id: string): { task: Task; project: Project } | null => {
    const task = store.getTask(id);
    const project = task && store.getProject(task.projectId);
    return task && project ? { task, project } : null;
  };
  const taskUpdated = (task: { projectId: string; id: string }) => broadcast({ type: 'task.updated', projectId: task.projectId, taskId: task.id });

  // -------------------------------------------------------------------------
  // Runs and merges. A run is accepted or refused here; what happens afterwards is on the task and its events
  // -------------------------------------------------------------------------
  app.post('/api/tasks/:id/run', (c) => {
    const { task, run } = build.startTask(c.req.param('id'));
    return c.json({ task, run }, 202);
  });

  /**
   * Stops a running build; the task is blocked ("Cancelled by user") when this answers. With `run`, only that run:
   * a newer one is not stopped (409 `TASK_RUN_CHANGED`).
   */
  app.post('/api/tasks/:id/cancel', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    const body = CancelSchema.parse(await optionalJson(c));
    return c.json({ task: build.cancelTask(c.req.param('id'), body) });
  });

  /** Reads the CI status of the task's PR from GitHub and records it on the task. */
  app.post('/api/tasks/:id/refresh-ci', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    return c.json({ task: await build.refreshPrStatus(c.req.param('id')) });
  });

  app.post('/api/tasks/:id/request-changes', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    const body = RequestChangesSchema.parse(await optionalJson(c));
    const { task, run, started } = await build.requestChanges(c.req.param('id'), body);
    return c.json({ task, run, started }, 202);
  });

  app.post('/api/tasks/:id/merge', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    const task = await build.mergeTask(c.req.param('id'), MergeSchema.parse(await optionalJson(c)));
    return c.json({ task });
  });

  /** Finds out what came of a merge whose outcome is not known. */
  app.post('/api/tasks/:id/merge/check', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    return c.json({ task: await build.merger.check(c.req.param('id')) });
  });

  /** Does what follows a merge again; whether it worked is on the task. */
  app.post('/api/tasks/:id/merge-steps/:kind/retry', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    return c.json({ task: await build.merger.retryStep(c.req.param('id'), MergeStepKindSchema.parse(c.req.param('kind'))) });
  });

  app.get('/api/tasks/:id/worktree', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    return c.json({ worktree: await build.merger.describeWorktree(c.req.param('id')) });
  });

  app.post('/api/tasks/:id/worktree/remove', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    const { fingerprint } = RemoveWorktreeSchema.parse(await optionalJson(c));
    return c.json({ task: await build.merger.removeWorktree(c.req.param('id'), fingerprint ?? '') });
  });

  app.post('/api/inbox/:id/resolve', async (c) => {
    const body = InboxResolveSchema.parse(await optionalJson(c));
    const { item } = await build.startInboxResolution(c.req.param('id'), body);
    return c.json({ item });
  });

  app.get('/api/tasks/:id/events', (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    const query = EventsQuerySchema.parse({ after: c.req.query('after'), limit: c.req.query('limit') });
    return c.json(store.taskEvents.page(c.req.param('id'), query));
  });

  // -------------------------------------------------------------------------
  // Review comments
  // -------------------------------------------------------------------------
  app.get('/api/tasks/:id/comments', (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    return c.json({ comments: store.comments.list(c.req.param('id')) });
  });

  app.post('/api/tasks/:id/comments', async (c) => {
    const found = find(c.req.param('id'));
    if (!found) return c.json({ error: 'Task not found' }, 404);
    const { task, project } = found;
    const input = ReviewCommentInputSchema.parse(await optionalJson(c));
    if (!task.headSha) throw new InvariantError('TASK_NO_HEAD', `Task "${task.title}" has no commit to comment on yet`);
    // The comment names the diff its author saw. It is refused, not moved, when that is no longer the task's.
    const assertShown = (pair: { baseSha: string | null; headSha: string | null } | null) => {
      if (pair?.baseSha === input.baseSha && pair.headSha === input.headSha) return;
      throw new InvariantError('DIFF_CHANGED', `The diff of "${task.title}" has changed. Reload it before commenting.`);
    };
    assertShown(await taskDiffPair(store, project, task));
    const { files } = await commitDiff(store, project, input);
    const file = files.find((f) => f.path === input.file);
    if (file?.binary || file?.tooLarge) {
      throw new InvariantError('COMMENT_LINES', `${input.file} is ${file.binary ? 'binary' : 'too large'}; its lines are not shown and cannot be commented on`);
    }
    const excerpt = file ? excerptOf(file.patch, input.side, input.lineStart, input.lineEnd) : null;
    if (excerpt === null) {
      throw new InvariantError(
        'COMMENT_LINES',
        `${input.file}:${input.lineStart}-${input.lineEnd} (${input.side}) is not in the diff of ${input.headSha.slice(0, 7)}`,
      );
    }
    if (excerpt.length > REVIEW_COMMENT_LIMITS.maxExcerpt) {
      throw new InvariantError('COMMENT_LINES', `The selected lines are longer than ${REVIEW_COMMENT_LIMITS.maxExcerpt} characters; select fewer`);
    }
    // The task may have been deleted, or a run may have recorded a new pair, while the diff was read.
    const now = store.getTask(task.id);
    if (!now) return c.json({ error: 'Task not found' }, 404);
    assertShown(now);
    const { comment, created } = store.comments.create({
      ...input,
      projectId: project.id,
      taskId: task.id,
      excerpt,
      authorId: 'human:local',
    });
    if (created) taskUpdated(task);
    return c.json({ comment }, created ? 201 : 200);
  });

  app.patch('/api/comments/:id', async (c) => {
    const patch = ReviewCommentPatchSchema.parse(await optionalJson(c));
    const comment = store.comments.update(c.req.param('id'), patch);
    if (!comment) return c.json({ error: 'Comment not found' }, 404);
    taskUpdated({ projectId: comment.projectId, id: comment.taskId });
    return c.json({ comment });
  });

  app.delete('/api/comments/:id', (c) => {
    const comment = store.comments.delete(c.req.param('id'));
    if (!comment) return c.json({ error: 'Comment not found' }, 404);
    taskUpdated({ projectId: comment.projectId, id: comment.taskId });
    return c.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // Open in editor
  // -------------------------------------------------------------------------
  app.get('/api/editors', (c) => c.json({ editors: editors.list().map(({ id, label }) => ({ id, label })) }));

  app.post('/api/tasks/:id/open-editor', async (c) => {
    const found = find(c.req.param('id'));
    if (!found) return c.json({ error: 'Task not found' }, 404);
    const body = OpenEditorSchema.parse(await optionalJson(c));
    const editor = editors.list().find((e) => e.id === body.editor);
    if (!editor) return c.json({ error: 'This editor is not available', code: 'EDITOR_UNAVAILABLE' }, 400);
    const dir = existingTaskWorktree(found.project.repoPath, found.task.worktreePath);
    if (!dir) throw new InvariantError('WORKTREE_MISSING', `"${found.task.title}" has no worktree on disk`);
    const error = await editors.open(editor, dir);
    return error ? c.json({ error, code: 'EDITOR_FAILED' }, 502) : c.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // App preview
  // -------------------------------------------------------------------------
  app.get('/api/tasks/:id/preview', (c) => {
    const found = find(c.req.param('id'));
    if (!found) return c.json({ error: 'Task not found' }, 404);
    return c.json({ preview: previews.get(found.project.id, found.task.id) });
  });

  app.post('/api/tasks/:id/preview/start', async (c) => {
    if (!find(c.req.param('id'))) return c.json({ error: 'Task not found' }, 404);
    return c.json({ preview: await previews.start(c.req.param('id')) });
  });

  app.post('/api/tasks/:id/preview/stop', async (c) => {
    const found = find(c.req.param('id'));
    if (!found) return c.json({ error: 'Task not found' }, 404);
    await previews.stop(found.task.id);
    return c.json({ preview: previews.get(found.project.id, found.task.id) });
  });
}
