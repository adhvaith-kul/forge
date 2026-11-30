import { createEmitter } from './emitter.ts';

/** What a person can ask of a task: start it, send it back, merge it, find out whether it was, or settle an Inbox item of it otherwise. */
export type TaskAction = 'run' | 'changes' | 'merge' | 'check' | 'resolve';

export interface TaskActionState {
  /** The one in flight. */
  readonly pending: TaskAction | null;
  /** Why the last one failed; until it is dismissed or the next one begins. */
  readonly failed: { readonly action: TaskAction; readonly message: string } | null;
}

const IDLE: TaskActionState = { pending: null, failed: null };
const MAX_ENTRIES = 200;

/**
 * The actions of every task, whichever view began them: one at a time per task, and a failure stays with its task.
 * An Inbox item that is about no task has its own. Pure (no React/DOM).
 */
export function createTaskActions() {
  const states = new Map<string, TaskActionState>();
  const { subscribe, emit } = createEmitter();

  function set(subject: string, state: TaskActionState): void {
    states.delete(subject);
    if (state !== IDLE) states.set(subject, state);
    if (states.size > MAX_ENTRIES) {
      const oldest = [...states].find(([, s]) => s.pending === null)?.[0];
      if (oldest !== undefined) states.delete(oldest);
    }
    emit();
  }

  const get = (subject: string): TaskActionState => states.get(subject) ?? IDLE;

  return {
    subscribe,
    /** Stable until it changes. */
    get,
    /** Does one, unless another one of the same task is in flight. False when it was not done. */
    async run(subject: string, action: TaskAction, call: () => Promise<unknown>): Promise<boolean> {
      if (get(subject).pending !== null) return false;
      set(subject, { pending: action, failed: null });
      try {
        await call();
        set(subject, IDLE);
        return true;
      } catch (e) {
        set(subject, { pending: null, failed: { action, message: (e as Error).message } });
        return false;
      }
    },
    /** Forgets why the last one failed. */
    dismiss(subject: string): void {
      const state = get(subject);
      if (state.failed !== null && state.pending === null) set(subject, IDLE);
    },
  };
}
