import type { ServerEvent } from '#shared';
import { createEmitter } from './emitter.ts';

/** A call this client made for one initiative that has not answered yet. */
export interface StudioRequest {
  readonly kind: 'chat' | 'structured' | 'approve';
  /** The message being sent (`chat` only). */
  readonly text: string | null;
  /** Who answers (first), e.g. `agent:pm`; null for an approval. */
  readonly authorId: string | null;
  readonly startedAt: string;
  /** Its first turn was announced: from then on the turns say what is happening. */
  readonly turnSeen: boolean;
}

/** What is going on for one initiative on this client. Lives outside the view, so it outlasts it. */
export interface StudioRequestState {
  readonly request: StudioRequest | null;
  /** Why the last call failed, until dismissed or the next call. */
  readonly error: string | null;
}

const IDLE: StudioRequestState = { request: null, error: null };
const MAX_ENTRIES = 50;

/** Studio calls by initiative, oldest first; at most one at a time each. Pure (no React/DOM). */
export function createStudioRequests(now: () => string = () => new Date().toISOString()) {
  const entries = new Map<string, StudioRequestState>();
  const { subscribe, emit } = createEmitter();

  function set(initiativeId: string, state: StudioRequestState): void {
    entries.delete(initiativeId);
    if (state.request !== null || state.error !== null) entries.set(initiativeId, state);
    if (entries.size > MAX_ENTRIES) {
      // Oldest finished entry first: a call in flight is never forgotten.
      const oldest = [...entries].find(([, s]) => s.request === null)?.[0];
      if (oldest !== undefined) entries.delete(oldest);
    }
    emit();
  }

  const get = (initiativeId: string): StudioRequestState => entries.get(initiativeId) ?? IDLE;

  return {
    subscribe,
    get,
    /** Runs one call; false when it failed (the reason stays here) or another one is still running. */
    async run(initiativeId: string, what: Pick<StudioRequest, 'kind' | 'text' | 'authorId'>, call: () => Promise<void>): Promise<boolean> {
      if (get(initiativeId).request !== null) return false;
      set(initiativeId, { request: { ...what, startedAt: now(), turnSeen: false }, error: null });
      try {
        await call();
        set(initiativeId, { ...get(initiativeId), request: null });
        return true;
      } catch (e) {
        set(initiativeId, { request: null, error: (e as Error).message });
        return false;
      }
    },
    /** Its first turn and its stored message replace what is shown for a call still waiting. */
    onEvent(event: ServerEvent): void {
      if (event.type === 'studio.turn' && event.state === 'start') {
        const { request, error } = get(event.initiativeId);
        if (request !== null && !request.turnSeen) set(event.initiativeId, { request: { ...request, turnSeen: true }, error });
      } else if (event.type === 'studio.message' && event.message.authorKind === 'human') {
        const { request, error } = get(event.initiativeId);
        if (request !== null && request.text === event.message.text) set(event.initiativeId, { request: { ...request, text: null }, error });
      }
    },
    fail(initiativeId: string, message: string): void {
      set(initiativeId, { ...get(initiativeId), error: message });
    },
    dismiss(initiativeId: string): void {
      set(initiativeId, { ...get(initiativeId), error: null });
    },
  };
}
