import type { MessageAttachment, ServerEvent } from '#shared';
import type { ComposerTarget } from './composerDrafts.ts';
import { createEmitter } from './emitter.ts';

/** A message as this client sends it; the same `clientId` again never stores it twice. */
export interface OutgoingMessage {
  readonly text: string;
  readonly targets: readonly ComposerTarget[];
  readonly clientId: string;
  /** What is sent with it, in order; present only when there is something. */
  readonly attachments?: readonly MessageAttachment[];
}

/** A call this client made for one initiative that has not answered yet. */
export interface StudioRequest {
  readonly kind: 'chat' | 'structured' | 'approve';
  /** The message being sent (`chat` only). */
  readonly message: OutgoingMessage | null;
  /** The message is stored (the thread shows it). */
  readonly stored: boolean;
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
  /** A stored message whose replies failed: it can be answered again without being sent again. */
  readonly unanswered: OutgoingMessage | null;
}

/** The message is stored, but a reply could not be given. */
export class ReplyFailed extends Error {}

const IDLE: StudioRequestState = { request: null, error: null, unanswered: null };
const MAX_ENTRIES = 50;

/** Studio calls by initiative, oldest first; at most one at a time each. Pure (no React/DOM). */
export function createStudioRequests(now: () => string = () => new Date().toISOString()) {
  const entries = new Map<string, StudioRequestState>();
  /** The message an initiative's error is about, when it is about one. */
  const failedIds = new Map<string, string>();
  const { subscribe, emit } = createEmitter();

  function set(initiativeId: string, state: StudioRequestState): void {
    entries.delete(initiativeId);
    if (state.error === null) failedIds.delete(initiativeId);
    if (state.request !== null || state.error !== null) entries.set(initiativeId, state);
    if (entries.size > MAX_ENTRIES) {
      // Oldest finished entry first: a call in flight is never forgotten.
      const oldest = [...entries].find(([, s]) => s.request === null)?.[0];
      if (oldest !== undefined) {
        entries.delete(oldest);
        failedIds.delete(oldest);
      }
    }
    emit();
  }

  const get = (initiativeId: string): StudioRequestState => entries.get(initiativeId) ?? IDLE;

  return {
    subscribe,
    get,
    /**
     * Runs one call. False when it failed (the reason stays here) and nothing was stored, or when another one is
     * still running; a chat message that is stored counts as sent even when its replies failed.
     */
    async run(
      initiativeId: string,
      /** `stored`: the message is stored already, and is to be answered again. */
      what: Pick<StudioRequest, 'kind' | 'message' | 'authorId'> & { stored?: boolean },
      call: () => Promise<void>,
    ): Promise<boolean> {
      if (get(initiativeId).request !== null) return false;
      set(initiativeId, { request: { stored: false, ...what, startedAt: now(), turnSeen: false }, error: null, unanswered: null });
      try {
        await call();
        set(initiativeId, { ...get(initiativeId), request: null });
        return true;
      } catch (e) {
        const stored = e instanceof ReplyFailed || get(initiativeId).request?.stored === true;
        set(initiativeId, { request: null, error: (e as Error).message, unanswered: stored ? what.message : null });
        if (what.message) failedIds.set(initiativeId, what.message.clientId);
        return stored;
      }
    },
    /** Its first turn and its stored message replace what is shown for a call still waiting. */
    onEvent(event: ServerEvent): void {
      if (event.type === 'studio.turn' && event.state === 'start') {
        const state = get(event.initiativeId);
        if (state.request !== null && !state.request.turnSeen) set(event.initiativeId, { ...state, request: { ...state.request, turnSeen: true } });
      } else if (event.type === 'studio.message' && event.message.authorKind === 'human') {
        const state = get(event.initiativeId);
        if (state.request?.message && state.request.message.clientId === event.message.meta.clientId) {
          set(event.initiativeId, { ...state, request: { ...state.request, stored: true } });
        }
      }
    },
    fail(initiativeId: string, message: string): void {
      failedIds.delete(initiativeId);
      set(initiativeId, { ...get(initiativeId), error: message });
    },
    dismiss(initiativeId: string): void {
      set(initiativeId, { ...get(initiativeId), error: null, unanswered: null });
    },
    /** Dismisses the error if it is about this message. */
    dismissMessage(initiativeId: string, clientId: string): void {
      if (failedIds.get(initiativeId) === clientId) this.dismiss(initiativeId);
    },
  };
}
