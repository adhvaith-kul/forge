import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { GitHubClient } from '#git';
import { assert, type ServerEvent, type Task } from '#shared';
import type { Store } from '#store';
import { optionalJson } from './task-routes.ts';

export interface PrRoutesDeps {
  store: Store;
  github: Pick<GitHubClient, 'getFailingCiLogs' | 'rerunFailedCi' | 'listReviewThreads' | 'replyToReviewThread' | 'reviewThreadBelongsToPr'>;
  broadcast: (event: ServerEvent) => void;
}

const CHECK = z.string().trim().min(1).max(200);
const CiLogsQuerySchema = z.object({ check: CHECK.optional(), tailLines: z.coerce.number().int().positive().max(1_000).optional() }).strict();
const CiRerunSchema = z.object({ check: CHECK.optional() }).strict();
const ThreadsQuerySchema = z.object({ resolved: z.enum(['0', '1']).default('0') }).strict();
const ThreadIdSchema = z.string().regex(/^[A-Za-z0-9_=-]{1,128}$/, 'a review thread id as GitHub gives it');
const ReplySchema = z.object({ body: z.string().trim().min(1).max(4_000) }).strict();

/** GitHub did not do what it was asked (gh missing or signed out, the repo or PR unreadable, a refusal). */
const githubFailed = (c: Context, error: string) => c.json({ error, code: 'GITHUB_FAILED' }, 502);
/** What the request names does not exist: 404, as everywhere under `/api/tasks/:id`. */
const notFound = (c: Context, code: string, error: string) => c.json({ error, code }, 404);

type PrOf = { task: Task; prNumber: number; cwd: string; repo: string | null };

/** The task, its PR, the repo gh runs in and its `owner/name`; a 404 response when the task or project is missing. */
function prOf(c: Context, store: Store, taskId: string): PrOf | Response {
  const task = store.getTask(taskId);
  if (!task) return notFound(c, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
  assert(task.prNumber !== null, 'TASK_NO_PR', `Task "${task.title}" has no pull request`);
  const project = store.getProject(task.projectId);
  if (!project) return notFound(c, 'PROJECT_NOT_FOUND', `Project ${task.projectId} not found`);
  return { task, prNumber: task.prNumber, cwd: project.repoPath, repo: project.githubRepo };
}

/** A task's PR on GitHub: its failing CI logs, a rerun of the failed jobs, and its review threads. */
export function mountPrRoutes(app: Hono, deps: PrRoutesDeps): void {
  const { store, github, broadcast } = deps;

  app.get('/api/tasks/:id/ci-logs', async (c) => {
    const query = CiLogsQuerySchema.parse(c.req.query());
    const pr = prOf(c, store, c.req.param('id'));
    if (pr instanceof Response) return pr;
    const { prNumber, cwd, repo } = pr;
    const res = await github.getFailingCiLogs(cwd, prNumber, { ...query, repo });
    if (!res.ok) return githubFailed(c, `Could not read the CI logs of PR #${prNumber}: ${res.error}`);
    return c.json({ prNumber, logs: res.logs, runIds: res.runIds, checkNames: res.checkNames });
  });

  app.post('/api/tasks/:id/ci-rerun', async (c) => {
    const body = CiRerunSchema.parse(await optionalJson(c));
    const pr = prOf(c, store, c.req.param('id'));
    if (pr instanceof Response) return pr;
    const { task, prNumber, cwd, repo } = pr;
    const res = await github.rerunFailedCi(cwd, prNumber, { ...body, repo });
    if (!res.ok) return githubFailed(c, `Could not rerun CI on PR #${prNumber}: ${res.error}`);
    let now = store.getTask(task.id);
    // Deleted meanwhile: the rerun happened, there is nothing to record.
    if (!now) return c.json({ rerunIds: res.rerunIds, task: null });
    // Only if the task still has that PR at that head: a run may have pushed another, or opened another PR, meanwhile.
    if (now.prNumber === prNumber && now.headSha === task.headSha && now.ciStatus !== 'pending') {
      now = store.updateTask(task.id, { ciStatus: 'pending' }) ?? now;
      broadcast({ type: 'task.updated', projectId: task.projectId, taskId: task.id });
    }
    return c.json({ rerunIds: res.rerunIds, task: now });
  });

  app.get('/api/tasks/:id/pr-threads', async (c) => {
    const { resolved } = ThreadsQuerySchema.parse(c.req.query());
    const pr = prOf(c, store, c.req.param('id'));
    if (pr instanceof Response) return pr;
    const { prNumber, cwd } = pr;
    const res = await github.listReviewThreads(cwd, prNumber, { includeResolved: resolved === '1' });
    if (!res.ok) return githubFailed(c, `Could not read the review threads of PR #${prNumber}: ${res.error}`);
    return c.json({ prNumber, threads: res.threads });
  });

  app.post('/api/tasks/:id/pr-threads/:threadId/reply', async (c) => {
    const threadId = ThreadIdSchema.parse(c.req.param('threadId'));
    const { body } = ReplySchema.parse(await optionalJson(c));
    const pr = prOf(c, store, c.req.param('id'));
    if (pr instanceof Response) return pr;
    const { prNumber, cwd, repo } = pr;
    const missing = () => notFound(c, 'PR_THREAD_NOT_FOUND', `PR #${prNumber} has no review thread ${threadId}`);
    // Only a thread of this task's PR in this project's repo: the id alone could name any thread gh can reach.
    if (!repo) return missing();
    const owner = await github.reviewThreadBelongsToPr(cwd, threadId, prNumber, repo);
    if (!owner.ok) return githubFailed(c, `Could not read review thread ${threadId}: ${owner.error}`);
    if (!owner.belongs) return missing();
    const res = await github.replyToReviewThread(cwd, threadId, body);
    if (!res.ok) return githubFailed(c, `Could not reply on PR #${prNumber}: ${res.error}`);
    return c.json({ commentId: res.commentId, url: res.url });
  });
}
