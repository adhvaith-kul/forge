import { ATTACHMENT_LIMITS, AttachmentIdSchema } from '#shared';

/** How often an open page keeps what this browser holds again (it also does so each time it loads). */
export const KEEP_EVERY_MS = 24 * 60 * 60 * 1000;
/** How long one keep call may take: then it is stopped, and counts as failed. */
export const KEEP_DEADLINE_MS = 30 * 1000;

/** What this browser holds, as one run saw it when it started, and what to do with those the server no longer has. */
export interface Holding {
  readonly ids: Iterable<string>;
  /** Uploads the server no longer has (neither kept nor claimed); changes only what is still as it was seen. */
  readonly gone: (ids: ReadonlySet<string>) => void;
}

export interface KeeperDeps {
  /**
   * `POST /api/attachments/keep` with these ids; resolves with its answer, rejects when it failed (offline, not 2xx).
   * `signal` stops it.
   */
  readonly keep: (ids: readonly string[], signal: AbortSignal) => Promise<unknown>;
  /** What every box and outgoing message of this browser holds now, here and in storage. */
  readonly held: () => Holding;
  /** Runs `run` every `ms` (the page's timer). */
  readonly every: (run: () => void, ms: number) => void;
  /** Runs `run` each time the browser is back online (the window's `online` event). */
  readonly online: (run: () => void) => void;
  /** Runs `run` once, `ms` from now; the function it returns cancels that. */
  readonly after: (ms: number, run: () => void) => () => void;
  /** Deletes the kept bytes of files whose lease is over and that nothing references (`composerAttachments.collect`). */
  readonly collect?: (() => Promise<void>) | undefined;
}

/** The answer of `POST /api/attachments/keep`; null when it is not exactly `{ kept: string[], claimed: string[] }`. */
export function parseKeepAnswer(value: unknown): { kept: ReadonlySet<string>; claimed: ReadonlySet<string> } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { kept, claimed } = value as Record<string, unknown>;
  const ids = (list: unknown) => (Array.isArray(list) && list.every((id) => typeof id === 'string') ? new Set<string>(list) : null);
  const k = ids(kept);
  const c = ids(claimed);
  return k === null || c === null ? null : { kept: k, claimed: c };
}

/**
 * Keeps the uploads this browser holds on the server: an upload no message took expires there some time after it was
 * uploaded or last kept (`ATTACHMENT_LIMITS.unclaimedTtlMs`). `start` keeps them now, once a day, and each time the
 * browser is back online, in calls of at most `ATTACHMENT_LIMITS.maxKeepIds` ids. Each call is stopped after
 * `KEEP_DEADLINE_MS`; a call that fails or is stopped changes nothing (the next run tries again) and does not stop the
 * other calls. An id a call's answer neither kept nor names as claimed is gone from the server (`Holding.gone`). Each
 * run then collects the kept bytes of files nothing references any more (`deps.collect`). One run
 * at a time: a run asked for while one is going follows it. Pure: the server and the timers come in `deps`.
 */
export function createAttachmentKeeper(deps: KeeperDeps) {
  let current: Promise<void> | null = null;
  let again = false;

  /** One call, ended by its deadline even if the call itself never answers. */
  async function keepOnce(ids: readonly string[]): Promise<ReturnType<typeof parseKeepAnswer>> {
    const controller = new AbortController();
    let cancel: () => void = () => undefined;
    const deadline = new Promise<never>((_, reject) => {
      cancel = deps.after(KEEP_DEADLINE_MS, () => {
        controller.abort();
        reject(new Error('Keep timed out'));
      });
    });
    try {
      return parseKeepAnswer(await Promise.race([deps.keep(ids, controller.signal), deadline]));
    } catch {
      return null;
    } finally {
      cancel();
    }
  }

  async function once(): Promise<void> {
    let holding: Holding;
    let held: string[];
    try {
      holding = deps.held();
      held = [...new Set(holding.ids)].filter((id) => AttachmentIdSchema.safeParse(id).success);
    } catch {
      return;
    }
    const gone = new Set<string>();
    for (let i = 0; i < held.length; i += ATTACHMENT_LIMITS.maxKeepIds) {
      const ids = held.slice(i, i + ATTACHMENT_LIMITS.maxKeepIds);
      const answer = await keepOnce(ids);
      // Failed, stopped, or an answer that says nothing: nothing changes.
      if (answer === null) continue;
      for (const id of ids) if (!answer.kept.has(id) && !answer.claimed.has(id)) gone.add(id);
    }
    if (gone.size > 0) holding.gone(gone);
    // Each run also collects the kept bytes nothing needs any more.
    try {
      await deps.collect?.();
    } catch {
      // tried again by the next run
    }
  }

  function run(): Promise<void> {
    if (current !== null) {
      again = true;
      return current;
    }
    current = (async () => {
      try {
        do {
          again = false;
          await once();
        } while (again);
      } finally {
        current = null;
      }
    })();
    return current;
  }

  return {
    /** Keeps what is held now (after the run that is going, if one is). */
    run,
    /** Keeps what is held now, every `KEEP_EVERY_MS` while the page is open, and each time the browser is back online. */
    start(): void {
      void run();
      deps.every(() => void run(), KEEP_EVERY_MS);
      deps.online(() => void run());
    },
  };
}
