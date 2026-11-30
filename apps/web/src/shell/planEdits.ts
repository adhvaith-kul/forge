import type { Initiative, InitiativePlanPatch } from '#shared';
import { createEmitter } from './emitter.ts';

/** An initiative's plan edits that are not saved yet, and why the last save failed. */
export interface PlanEditState {
  /** In the order they were made. */
  readonly unsaved: readonly InitiativePlanPatch[];
  /** Set when the oldest unsaved edit failed; nothing more is sent until it is retried or discarded. */
  readonly error: string | null;
  /** The newest version the server returned to one of our writes. */
  readonly latest: Initiative | null;
}

const EMPTY: PlanEditState = { unsaved: [], error: null, latest: null };

export interface PlanEdits {
  subscribe: (listener: () => void) => () => void;
  /** Stable until it changes. */
  get: (initiativeId: string) => PlanEditState;
  /** Records a server version from another write (a pipeline call). */
  noteLatest: (initiative: Initiative) => void;
  /** Queues an edit and saves it after the ones before it. */
  add: (initiativeId: string, patch: InitiativePlanPatch, onSaved: () => void) => void;
  retry: (initiativeId: string) => void;
  /** Drops every unsaved edit that is not already being sent. */
  discard: (initiativeId: string) => void;
  /** Resolves once nothing more is being sent: true when every edit is saved, false when one failed (see `error`). */
  flush: (initiativeId: string) => Promise<boolean>;
}

/**
 * Plan edits, saved one at a time in order. They live outside the view, so leaving Studio neither loses an edit
 * nor hides a failure. Pure (no React/DOM).
 */
export function createPlanEdits(save: (initiativeId: string, patch: InitiativePlanPatch) => Promise<Initiative>): PlanEdits {
  const states = new Map<string, PlanEditState>();
  const callbacks = new Map<InitiativePlanPatch, () => void>();
  const draining = new Map<string, Promise<void>>();
  const { subscribe, emit } = createEmitter();

  const get = (id: string) => states.get(id) ?? EMPTY;

  function set(id: string, next: Partial<PlanEditState>) {
    states.set(id, { ...get(id), ...next });
    emit();
  }

  /** The next edit to send, or null when there is none or the last one failed. */
  function nextPatch(id: string): InitiativePlanPatch | null {
    const { unsaved, error } = get(id);
    return error === null ? (unsaved[0] ?? null) : null;
  }

  async function saveAll(id: string, first: InitiativePlanPatch): Promise<void> {
    for (let patch: InitiativePlanPatch | null = first; patch !== null; patch = nextPatch(id)) {
      const sent = patch;
      try {
        const latest = await save(id, sent);
        set(id, { unsaved: get(id).unsaved.filter((p) => p !== sent), latest });
        callbacks.get(sent)?.();
        callbacks.delete(sent);
      } catch (e) {
        set(id, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    // In the same step as the last check, so an edit added right after starts a new round.
    draining.delete(id);
  }

  function drain(id: string): Promise<void> {
    const running = draining.get(id);
    if (running) return running;
    const first = nextPatch(id);
    if (first === null) return Promise.resolve();
    const round = saveAll(id, first);
    draining.set(id, round);
    return round;
  }

  return {
    subscribe,
    get,
    noteLatest: (initiative) => set(initiative.id, { latest: initiative }),
    add: (id, patch, onSaved) => {
      callbacks.set(patch, onSaved);
      // A new edit is a new attempt: earlier failed edits are sent first.
      set(id, { unsaved: [...get(id).unsaved, patch], error: null });
      void drain(id);
    },
    retry: (id) => {
      set(id, { error: null });
      void drain(id);
    },
    discard: (id) => {
      const sending = draining.has(id) ? get(id).unsaved.slice(0, 1) : [];
      for (const patch of get(id).unsaved) if (!sending.includes(patch)) callbacks.delete(patch);
      set(id, { unsaved: sending, error: null });
    },
    flush: async (id) => {
      await drain(id);
      return get(id).unsaved.length === 0;
    },
  };
}

/** The initiative with a plan edit applied, as the server will apply it. */
export function applyPlanPatch(initiative: Initiative, patch: InitiativePlanPatch): Initiative {
  const { scopeBrief: _scope, architectureDraft, ...fields } = patch;
  const next: Initiative = { ...initiative, ...fields };
  if (architectureDraft && initiative.architectureDraft) {
    next.architectureDraft = { ...initiative.architectureDraft, ...architectureDraft } as Initiative['architectureDraft'];
    if (typeof architectureDraft.verification === 'string') next.verificationOracle = architectureDraft.verification;
  }
  return next;
}

/** What to show: the newer of the loaded and the last returned version, with the unsaved edits on top. */
export function withPlanEdits(loaded: Initiative, state: PlanEditState): Initiative {
  const server = state.latest !== null && state.latest.updatedAt >= loaded.updatedAt ? state.latest : loaded;
  return state.unsaved.reduce(applyPlanPatch, server);
}
