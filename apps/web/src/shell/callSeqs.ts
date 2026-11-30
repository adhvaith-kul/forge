import type { Initiative, Turn } from '#shared';
import { putBounded } from './bounded.ts';

/**
 * The side panel's sequence when a pipeline call started in this window, by initiative. Its result may be seen here
 * before the call answers, or without it ever answering (a lost connection), and must still respect what the user did
 * to the panel since. Kept until the server operation is over: its successful answer, or a project load that shows
 * its turn has ended. Pure (no React/DOM).
 */
interface PipelineCall {
  readonly seq: number;
  /** Loads asked for after this one tell whether it is over; null until its turn started or it failed. */
  readonly after: number | null;
}

const MAX_CALLS = 50;

export function createCallSeqs() {
  const calls = new Map<string, PipelineCall>();
  let asked = 0;
  return {
    start(initiativeId: string, seq: number): void {
      putBounded(calls, initiativeId, { seq, after: null }, MAX_CALLS);
    },
    get: (initiativeId: string): number | undefined => calls.get(initiativeId)?.seq,
    /** It answered, or was never made. */
    over(initiativeId: string): void {
      calls.delete(initiativeId);
    },
    /** A turn of it started, or its answer will not come: from now on the project's turns tell when it is over. */
    watch(initiativeId: string): void {
      const call = calls.get(initiativeId);
      if (call && call.after === null) calls.set(initiativeId, { ...call, after: asked });
    },
    /** A project load is asked for; its number goes to `loaded`. */
    asking(): number {
      asked += 1;
      return asked;
    },
    /** That load was applied and drawn: what it brought has been followed. */
    loaded(load: number, initiatives: readonly Initiative[], turns: readonly Turn[]): void {
      for (const { id } of initiatives) {
        const call = calls.get(id);
        if (!call || call.after === null || load <= call.after) continue;
        if (!turns.some((t) => t.initiativeId === id && t.kind === 'structured')) calls.delete(id);
      }
    },
  };
}

/** The app's. */
export const callSeqs = createCallSeqs();
