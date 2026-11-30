import { renderCommitDiff } from '#git';
import type { CommitDiff, DiffPair, Project } from '#shared';
import type { Store } from '#store';

/** Renders under way, by store, then project and pair: everyone who asks for a pair at once gets the same one. */
const rendering = new WeakMap<Store, Map<string, Promise<CommitDiff>>>();

/** The pair's stored diff, or a rendering of it that is not stored yet. */
export function readPair(store: Store, project: Project, pair: DiffPair): Promise<CommitDiff> {
  const stored = store.diffs.get(project.id, pair);
  if (stored) return Promise.resolve(stored);
  const ofStore = rendering.get(store) ?? new Map<string, Promise<CommitDiff>>();
  rendering.set(store, ofStore);
  const key = `${project.id} ${pair.baseSha} ${pair.headSha}`;
  const running = ofStore.get(key);
  if (running) return running;
  const render = renderCommitDiff(project.repoPath, pair).finally(() => ofStore.delete(key));
  ofStore.set(key, render);
  return render;
}

/**
 * The one reading of a commit pair's diff: what is stored, or, the first time, what git renders and is stored from
 * then on. What is displayed, what comments are checked against and what models read all come from here.
 */
export async function commitDiff(store: Store, project: Project, pair: DiffPair): Promise<CommitDiff> {
  return store.diffs.saveReferenced(project.id, pair, await readPair(store, project, pair));
}

/** The same with every `patch` empty: which files changed, and how much. */
export async function commitDiffFiles(store: Store, project: Project, pair: DiffPair): Promise<CommitDiff> {
  return store.diffs.get(project.id, pair, { patches: false }) ?? withoutPatches(await commitDiff(store, project, pair));
}

export function withoutPatches(diff: CommitDiff): CommitDiff {
  return { ...diff, files: diff.files.map((f) => ({ ...f, patch: '' })) };
}
