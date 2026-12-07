type Listener = (projectId: string) => void;

const listeners = new Set<Listener>();

/** Hears of projects deleted from this app; returns what stops listening. */
export function onProjectDeleted(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Tells the project list that the server has deleted a project, so it leaves the screen at once. */
export function notifyProjectDeleted(projectId: string): void {
  for (const listener of [...listeners]) listener(projectId);
}
