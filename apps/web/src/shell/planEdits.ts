import type { ArchitectureDraft, Initiative, InitiativePlanPatch, ProposedTask } from '#shared';
import { createEmitter } from './emitter.ts';

/**
 * A change the user made to a plan: what to write on the plan it is given, so it can be made again on a newer one.
 * Made twice it changes nothing more. Null when what it changes is not in that plan (any more).
 */
export type PlanEdit = (plan: Initiative) => InitiativePlanPatch | null;

/** An initiative's plan edits that are not saved yet, and what is in their way. */
export interface PlanEditState {
  /** In the order they were made. */
  readonly unsaved: readonly PlanEdit[];
  /** Set when the oldest unsaved edit failed; nothing more is sent until it is retried or discarded. */
  readonly error: string | null;
  /**
   * Set when the plan the edits were made on is not the server's any more: that plan's `updatedAt`. Nothing more is
   * sent until the user applies the edits to the newer plan, or discards them.
   */
  readonly changedFrom: string | null;
  /** The newest version the server returned here. */
  readonly latest: Initiative | null;
}

const EMPTY: PlanEditState = { unsaved: [], error: null, changedFrom: null, latest: null };

export interface PlanEdits {
  subscribe: (listener: () => void) => () => void;
  /** Stable until it changes. */
  get: (initiativeId: string) => PlanEditState;
  /** Records a server version from another call (a pipeline call). */
  noteLatest: (initiative: Initiative) => void;
  /** Queues an edit made on `shown` (see `serverPlan`) and saves it after the ones before it. */
  add: (initiativeId: string, edit: PlanEdit, shown: Initiative, onSaved: () => void) => void;
  retry: (initiativeId: string) => void;
  /** After a change elsewhere: makes the unsaved edits on `shown`, the newer plan, and saves them. */
  apply: (initiativeId: string, shown: Initiative) => void;
  /** Drops every unsaved edit that is not already being sent. */
  discard: (initiativeId: string) => void;
  /** Resolves once nothing more is being sent: whether every edit is saved, and the plan's revision when one was. */
  flush: (initiativeId: string) => Promise<{ saved: boolean; revision: string | null }>;
}

/**
 * Plan edits, saved one at a time in order, each naming the plan it is made on. They live outside the view, so leaving
 * Studio neither loses an edit nor hides a failure. Pure (no React/DOM).
 */
export function createPlanEdits(server: {
  save: (initiativeId: string, patch: InitiativePlanPatch, revision: string) => Promise<Initiative>;
  load: (initiativeId: string) => Promise<Initiative>;
  /** The save was refused because the plan is another one now. */
  isChanged: (error: unknown) => boolean;
}): PlanEdits {
  const states = new Map<string, PlanEditState>();
  /** The plan the oldest unsaved edit is made on. */
  const bases = new Map<string, Initiative>();
  const callbacks = new Map<PlanEdit, () => void>();
  const draining = new Map<string, Promise<void>>();
  const { subscribe, emit } = createEmitter();

  const get = (id: string) => states.get(id) ?? EMPTY;

  function set(id: string, next: Partial<PlanEditState>) {
    states.set(id, { ...get(id), ...next });
    emit();
  }

  function noteLatest(initiative: Initiative): void {
    const { latest } = get(initiative.id);
    if (latest === null || initiative.updatedAt >= latest.updatedAt) set(initiative.id, { latest: initiative });
  }

  /** The next edit to send, or null when there is none or something is in the way. */
  function nextEdit(id: string): PlanEdit | null {
    const { unsaved, error, changedFrom } = get(id);
    return error === null && changedFrom === null ? (unsaved[0] ?? null) : null;
  }

  async function saveAll(id: string, first: PlanEdit): Promise<void> {
    for (let edit: PlanEdit | null = first; edit !== null; edit = nextEdit(id)) {
      const sent = edit;
      const base = bases.get(id)!;
      const patch = sent(base);
      try {
        if (patch !== null) {
          const latest = await server.save(id, patch, base.planRevision);
          bases.set(id, latest);
          noteLatest(latest);
        }
        set(id, { unsaved: get(id).unsaved.filter((e) => e !== sent) });
        callbacks.get(sent)?.();
        callbacks.delete(sent);
      } catch (e) {
        if (server.isChanged(e)) {
          set(id, { changedFrom: base.updatedAt });
          // A load that fails is made up for by the project's next one.
          server.load(id).then(noteLatest, () => {});
        } else {
          set(id, { error: e instanceof Error ? e.message : String(e) });
        }
      }
    }
    // In the same step as the last check, so an edit added right after starts a new round.
    draining.delete(id);
  }

  function drain(id: string): Promise<void> {
    const running = draining.get(id);
    if (running) return running;
    const first = nextEdit(id);
    if (first === null) return Promise.resolve();
    const round = saveAll(id, first);
    draining.set(id, round);
    return round;
  }

  return {
    subscribe,
    get,
    noteLatest,
    add: (id, edit, shown, onSaved) => {
      callbacks.set(edit, onSaved);
      if (get(id).unsaved.length === 0) bases.set(id, shown);
      // A new edit is a new attempt: earlier failed edits are sent first.
      set(id, { unsaved: [...get(id).unsaved, edit], error: null });
      void drain(id);
    },
    retry: (id) => {
      set(id, { error: null });
      void drain(id);
    },
    apply: (id, shown) => {
      if (!canApplyEdits(shown, get(id))) return;
      bases.set(id, shown);
      set(id, { changedFrom: null, error: null });
      void drain(id);
    },
    discard: (id) => {
      const sending = draining.has(id) ? get(id).unsaved.slice(0, 1) : [];
      for (const edit of get(id).unsaved) if (!sending.includes(edit)) callbacks.delete(edit);
      set(id, { unsaved: sending, error: null, changedFrom: null });
    },
    flush: async (id) => {
      const pending = get(id).unsaved.length > 0;
      await drain(id);
      return { saved: get(id).unsaved.length === 0, revision: pending ? bases.get(id)!.planRevision : null };
    },
  };
}

// ---- What is shown ------------------------------------------------------------

/** The newer of the loaded and the last returned version. `updatedAt` grows with every change of a plan. */
export function serverPlan(loaded: Initiative, state: PlanEditState): Initiative {
  return state.latest !== null && state.latest.updatedAt >= loaded.updatedAt ? state.latest : loaded;
}

/** What to show: the server's plan with the unsaved edits on top. */
export function withPlanEdits(loaded: Initiative, state: PlanEditState): Initiative {
  return state.unsaved.reduce((plan, edit) => applyPlanPatch(plan, edit(plan)), serverPlan(loaded, state));
}

/** The newer plan is here, so the user can say whether the edits belong in it. */
export function canApplyEdits(loaded: Initiative, state: PlanEditState): boolean {
  return state.changedFrom !== null && serverPlan(loaded, state).updatedAt > state.changedFrom;
}

/** How many unsaved edits change something the server's plan does not have. */
export function lostEdits(loaded: Initiative, state: PlanEditState): number {
  let plan = serverPlan(loaded, state);
  let lost = 0;
  for (const edit of state.unsaved) {
    const patch = edit(plan);
    if (patch === null) lost += 1;
    plan = applyPlanPatch(plan, patch);
  }
  return lost;
}

/** The initiative with a plan edit applied, as the server will apply it. */
function applyPlanPatch(initiative: Initiative, patch: InitiativePlanPatch | null): Initiative {
  if (patch === null) return initiative;
  const { scopeBrief: _scope, architectureDraft, ...fields } = patch;
  const next: Initiative = { ...initiative, ...fields };
  if (architectureDraft && initiative.architectureDraft) {
    next.architectureDraft = { ...initiative.architectureDraft, ...architectureDraft } as Initiative['architectureDraft'];
    if (typeof architectureDraft.verification === 'string') next.verificationOracle = architectureDraft.verification;
  }
  return next;
}

// ---- The edits of an Architecture draft -----------------------------------------

export type ArchitecturePatch = Partial<Pick<ArchitectureDraft, 'verification' | 'proposedTasks' | 'simplicityCuts'>>;
export type DraftEdit = (draft: ArchitectureDraft) => ArchitecturePatch | null;

export function draftEdit(edit: DraftEdit): PlanEdit {
  return ({ architectureDraft }) => {
    const patch = architectureDraft && edit(architectureDraft);
    return patch && { architectureDraft: patch };
  };
}

export const setVerification =
  (verification: string): DraftEdit =>
  () => ({ verification });

export const setTaskEnabled =
  (id: string, enabled: boolean): DraftEdit =>
  ({ proposedTasks }) =>
    proposedTasks.some((t) => t.id === id) ? { proposedTasks: proposedTasks.map((t) => (t.id === id ? { ...t, enabled } : t)) } : null;

export const removeTask =
  (id: string): DraftEdit =>
  ({ proposedTasks }) =>
    proposedTasks.some((t) => t.id === id)
      ? { proposedTasks: proposedTasks.filter((t) => t.id !== id).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => d !== id) })) }
      : null;

/** Adds a task once; where its id is another task's, it gets the next free one. */
export const addTask =
  ({ id, title, track }: Pick<ProposedTask, 'id' | 'title' | 'track'>): DraftEdit =>
  ({ proposedTasks }) => {
    if (proposedTasks.some((t) => t.id === id && t.title === title && t.track === track)) return { proposedTasks };
    const added = { id: freeTaskId(id, proposedTasks), title, description: '', track, acceptanceCriteria: [], verification: '', enabled: true, dependsOn: [] };
    return { proposedTasks: [...proposedTasks, added] };
  };

/** `base`, or `base-2`, `base-3`… where that is taken. */
export function freeTaskId(base: string, tasks: readonly ProposedTask[]): string {
  const taken = new Set(tasks.map((t) => t.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

export const setCutApplied =
  (id: string, applied: boolean): DraftEdit =>
  ({ simplicityCuts }) =>
    simplicityCuts.some((c) => c.id === id) ? { simplicityCuts: simplicityCuts.map((c) => (c.id === id ? { ...c, applied } : c)) } : null;
