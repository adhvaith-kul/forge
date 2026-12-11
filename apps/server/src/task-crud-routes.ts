import type { Hono } from 'hono';
import { z } from 'zod';
import type { BuildOrchestrator, PreviewManager } from '#build';
import { assert, TaskTrackSchema, type ServerEvent, type Task } from '#shared';
import type { Store } from '#store';
import { readTaskDiff } from './task-diff.ts';

export interface TaskCrudRoutesDeps {
  store: Store;
  build: BuildOrchestrator;
  previews: PreviewManager;
  broadcast: (event: ServerEvent) => void;
  /** Throws when a run or merge is using the task's records and worktree. */
  assertNotBusy: (task: Task) => void;
}

/**
 * The ONLY task fields a human may PATCH. Build-owned fields (prNumber, prUrl, worktreePath, branch,
 * ciStatus, reviews, diffmap, verifications, headSha, …) are rejected, and status may only move
 * between backlog ↔ ready.
 */
const TaskPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(20_000),
    track: TaskTrackSchema,
    acceptanceCriteria: z.array(z.string().max(2_000)).max(50),
    verificationOracle: z.string().max(4_000).nullable(),
    dependsOn: z.array(z.string().min(1)).max(50),
    status: z.enum(['backlog', 'ready']),
  })
  .partial()
  .strict();

/** `patches=0`: only what changed and how much. */
const DiffQuerySchema = z.object({ patches: z.enum(['0', '1']).default('1') });

/** Plan & Build: a project's tasks (list, create, edit, delete), a task's diff, and the orchestrator overview. */
export function mountTaskCrudRoutes(app: Hono, { store, build, previews, broadcast, assertNotBusy }: TaskCrudRoutesDeps): void {
  app.get('/api/projects/:id/tasks', (c) => {
    return c.json({ tasks: store.listTasks(c.req.param('id')) });
  });

  app.post('/api/projects/:id/tasks', async (c) => {
    const body = (await c.req.json()) as {
      initiativeId?: string | null;
      title: string;
      description?: string;
      track?: string;
      acceptanceCriteria?: string[];
      verificationOracle?: string | null;
      dependsOn?: string[];
    };
    const task = store.createTask({
      projectId: c.req.param('id'),
      initiativeId: body.initiativeId,
      title: body.title,
      description: body.description,
      track: body.track ? TaskTrackSchema.parse(body.track) : 'feature',
      acceptanceCriteria: body.acceptanceCriteria,
      verificationOracle: body.verificationOracle,
      dependsOn: body.dependsOn,
    });
    broadcast({ type: 'task.updated', projectId: task.projectId, taskId: task.id });
    return c.json({ task }, 201);
  });

  app.patch('/api/tasks/:id', async (c) => {
    const current = store.getTask(c.req.param('id'));
    if (!current) return c.json({ error: 'Task not found' }, 404);
    const patch = TaskPatchSchema.parse(await c.req.json());
    if (patch.status !== undefined) {
      assert(
        current.status === 'backlog' || current.status === 'ready',
        'TASK_STATUS_LOCKED',
        `Task is ${current.status}; only backlog ↔ ready can be changed by hand`,
      );
    }
    if (patch.dependsOn !== undefined) {
      const projectTaskIds = new Set(store.listTasks(current.projectId).map((t) => t.id));
      for (const dep of patch.dependsOn) {
        assert(dep !== current.id, 'TASK_DEP_SELF', 'A task cannot depend on itself');
        assert(projectTaskIds.has(dep), 'TASK_DEP_UNKNOWN', `Unknown dependency ${dep}`);
      }
    }
    const allowed: Partial<Task> = patch;
    const task = store.updateTask(current.id, allowed)!;
    broadcast({ type: 'task.updated', projectId: task.projectId, taskId: task.id });
    return c.json({ task });
  });

  app.delete('/api/tasks/:id', async (c) => {
    const task = store.getTask(c.req.param('id'));
    if (task) assertNotBusy(task);
    const deleted = store.deleteTask(c.req.param('id'));
    if (deleted) await previews.forget(c.req.param('id'));
    return deleted ? c.json({ ok: true }) : c.json({ error: 'Task not found' }, 404);
  });

  app.get('/api/tasks/:id/diff', async (c) => {
    const task = store.getTask(c.req.param('id'));
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const project = store.getProject(task.projectId);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    const { patches } = DiffQuerySchema.parse({ patches: c.req.query('patches') });
    return c.json(await readTaskDiff(store, project, task, patches === '1'));
  });

  app.get('/api/projects/:id/orchestrator', (c) => {
    return c.json(build.getOverview(c.req.param('id')));
  });
}
