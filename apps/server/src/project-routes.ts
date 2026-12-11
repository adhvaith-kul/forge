import type { Hono } from 'hono';
import type { PreviewManager } from '#build';
import { inspectRepo, type RepoInspection } from '#git';
import { assert, type ProjectSettings, type ServerEvent, type Task } from '#shared';
import type { Store } from '#store';
import type { StudioService } from '#studio';
import { assertProjectSettings } from './task-routes.ts';

export interface ProjectRoutesDeps {
  store: Store;
  studio: StudioService;
  previews: PreviewManager;
  broadcast: (event: ServerEvent) => void;
  /** Throws when a run or merge is using the task's records and worktree. */
  assertNotBusy: (task: Task) => void;
  /** Removes attachments nobody holds any more; run after a project is deleted. */
  sweepAttachments: () => void;
}

/** A project's base branch is one of the repo's; nothing is taken for it when the repo does not say which. */
function assertBaseBranch(repo: RepoInspection, branch: unknown): void {
  assert(repo.isGitRepo, 'REPO_UNAVAILABLE', 'The repository cannot be read, so its branches are not known');
  assert(typeof branch === 'string' && branch !== '', 'BASE_BRANCH_REQUIRED', 'Choose the branch tasks start from and merge into');
  const there = repo.branches.length === 0 ? branch === repo.currentBranch : repo.branches.includes(branch);
  assert(there, 'BASE_BRANCH_MISSING', `There is no branch "${branch}" in this repository`);
}

/** Projects and repo inspection. */
export function mountProjectRoutes(app: Hono, { store, studio, previews, broadcast, assertNotBusy, sweepAttachments }: ProjectRoutesDeps): void {
  app.post('/api/projects/inspect-repo', async (c) => {
    const { repoPath } = (await c.req.json()) as { repoPath: string };
    return c.json(await inspectRepo(repoPath));
  });

  app.get('/api/projects', (c) => c.json({ projects: store.listProjects() }));

  app.post('/api/projects', async (c) => {
    const body = (await c.req.json()) as {
      name: string;
      description?: string;
      repoPath: string;
      githubRepo?: string | null;
      icon?: string;
      color?: string;
      settings?: Partial<ProjectSettings>;
    };
    assertProjectSettings(body.settings);
    const inspection = await inspectRepo(body.repoPath);
    const defaultBranch = body.settings?.defaultBranch ?? inspection.defaultBranch;
    if (inspection.isGitRepo) assertBaseBranch(inspection, defaultBranch);
    const project = store.createProject({
      ...body,
      githubRepo: body.githubRepo ?? inspection.githubRepo,
      settings: {
        ...(body.settings ?? {}),
        ...(defaultBranch === null ? {} : { defaultBranch }),
      },
    });
    try {
      // Auto-import existing .assembly-line/ Blueprint docs if present
      studio.importRepoBlueprints(project.id);
    } catch (err) {
      // Refused: there is no half-made project, so it can be asked for again.
      store.deleteProject(project.id);
      throw err;
    }
    broadcast({ type: 'project.updated', projectId: project.id });
    return c.json({ project, inspection }, 201);
  });

  app.get('/api/projects/:id', (c) => {
    const project = store.getProject(c.req.param('id'));
    if (!project) return c.json({ error: 'Project not found' }, 404);
    return c.json({ project });
  });

  app.patch('/api/projects/:id', async (c) => {
    const patch = await c.req.json();
    assertProjectSettings(patch?.settings);
    const now = store.getProject(c.req.param('id'));
    const defaultBranch = patch?.settings?.defaultBranch;
    if (now && defaultBranch !== undefined && defaultBranch !== now.settings.defaultBranch) {
      assertBaseBranch(await inspectRepo(patch.repoPath ?? now.repoPath), defaultBranch);
    }
    const project = store.updateProject(c.req.param('id'), patch);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    broadcast({ type: 'project.updated', projectId: project.id });
    return c.json({ project });
  });

  app.delete('/api/projects/:id', async (c) => {
    // Studio turns write replies and plans into the project: stop them (or let them end) first.
    if (studio.hasActiveWork(c.req.param('id'))) {
      return c.json({ error: 'An agent is still working in this project; stop it or wait for it to finish before deleting', code: 'STUDIO_BUSY' }, 409);
    }
    const tasks = store.listTasks(c.req.param('id'));
    tasks.forEach(assertNotBusy);
    const taskIds = tasks.map((t) => t.id);
    const deleted = store.deleteProject(c.req.param('id'));
    if (deleted) sweepAttachments();
    if (deleted) await Promise.all(taskIds.map((id) => previews.forget(id)));
    return deleted ? c.json({ ok: true }) : c.json({ error: 'Project not found' }, 404);
  });
}
