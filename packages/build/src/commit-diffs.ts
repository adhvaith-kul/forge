import { renderCommitDiff } from '#git';
import type { CommitDiff, DiffPair, Project } from '#shared';
import type { Store } from '#store';

/**
 * The one reading of a commit pair's diff: what is stored, or, the first time, what git renders and is stored from
 * then on. What is displayed, what comments are checked against and what models read all come from here.
 */
export async function commitDiff(store: Store, project: Project, pair: DiffPair): Promise<CommitDiff> {
  const stored = store.diffs.get(project.id, pair);
  if (stored) return stored;
  const rendered = await renderCommitDiff(project.repoPath, pair);
  // The project may have been deleted meanwhile: there is nothing to keep it for then.
  return store.getProject(project.id) ? store.diffs.save(project.id, pair, rendered) : rendered;
}
