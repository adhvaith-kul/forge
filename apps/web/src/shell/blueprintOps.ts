import { createEmitter } from './emitter.ts';

/**
 * Blueprint mutations in flight, per project and shared by every view: one at a time per document, and Sync
 * (which can rewrite any document) excludes them all. Pure (no React/DOM).
 */
const SYNC = Symbol('sync');
type Op = string | typeof SYNC;

const inFlight = new Map<string, Set<Op>>();
const { subscribe, emit } = createEmitter();

export const subscribeBlueprintOps = subscribe;

/** A save or approval of this document, or a Sync of its project, is running. */
export function docBlocked(projectId: string, docId: string): boolean {
  const ops = inFlight.get(projectId);
  return ops !== undefined && (ops.has(SYNC) || ops.has(docId));
}

/** Any Blueprint mutation of the project is running. */
export function syncBlocked(projectId: string): boolean {
  return (inFlight.get(projectId)?.size ?? 0) > 0;
}

async function exclusive<T>(projectId: string, op: Op, action: () => Promise<T>): Promise<T> {
  const ops = inFlight.get(projectId) ?? new Set<Op>();
  inFlight.set(projectId, ops.add(op));
  emit();
  try {
    return await action();
  } finally {
    ops.delete(op);
    if (ops.size === 0) inFlight.delete(projectId);
    emit();
  }
}

/** Runs a document save or approval; refused while `docBlocked`. */
export function runDocOp<T>(projectId: string, docId: string, action: () => Promise<T>): Promise<T> {
  if (docBlocked(projectId, docId)) return Promise.reject(new Error('Another change to this document is being saved.'));
  return exclusive(projectId, docId, action);
}

/** Runs a Sync; refused while `syncBlocked`. */
export function runSync<T>(projectId: string, action: () => Promise<T>): Promise<T> {
  if (syncBlocked(projectId)) return Promise.reject(new Error('A Blueprint change is being saved.'));
  return exclusive(projectId, SYNC, action);
}
