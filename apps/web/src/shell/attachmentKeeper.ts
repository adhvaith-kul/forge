import { ATTACHMENT_LIMITS, AttachmentIdSchema } from '#shared';

/** How often an open page keeps what this browser holds again (it also does so each time it loads). */
export const KEEP_EVERY_MS = 24 * 60 * 60 * 1000;

export interface KeeperDeps {
  /** `POST /api/attachments/keep` with these ids; resolves with its answer, rejects when it failed (offline, not 2xx). */
  readonly keep: (ids: readonly string[]) => Promise<unknown>;
  /** The ids of every upload this browser holds: its boxes' and its outgoing messages', here and in storage. */
  readonly held: () => Iterable<string>;
  /** Uploads the server no longer has (neither kept nor claimed). */
  readonly gone: (ids: ReadonlySet<string>) => void;
  /** Runs `run` every `ms` (the page's timer). */
  readonly every: (run: () => void, ms: number) => void;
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
 * uploaded or last kept (`ATTACHMENT_LIMITS.unclaimedTtlMs`). `start` keeps them now and then once a day, in calls of
 * at most `ATTACHMENT_LIMITS.maxKeepIds` ids. An id a call's answer neither kept nor names as claimed is gone from the
 * server (`deps.gone`); a call that fails changes nothing (the next one tries again). Pure: the server and the timer
 * come in `deps`.
 */
export function createAttachmentKeeper(deps: KeeperDeps) {
  let busy = false;

  async function run(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      let held: string[];
      try {
        held = [...new Set(deps.held())].filter((id) => AttachmentIdSchema.safeParse(id).success);
      } catch {
        return;
      }
      const gone = new Set<string>();
      for (let i = 0; i < held.length; i += ATTACHMENT_LIMITS.maxKeepIds) {
        const ids = held.slice(i, i + ATTACHMENT_LIMITS.maxKeepIds);
        let answer: ReturnType<typeof parseKeepAnswer>;
        try {
          answer = parseKeepAnswer(await deps.keep(ids));
        } catch {
          answer = null;
        }
        // Failed, or an answer that says nothing: nothing changes.
        if (answer === null) continue;
        for (const id of ids) if (!answer.kept.has(id) && !answer.claimed.has(id)) gone.add(id);
      }
      if (gone.size > 0) deps.gone(gone);
    } finally {
      busy = false;
    }
  }

  return {
    /** Keeps what is held now. */
    run,
    /** Keeps what is held now, and every `KEEP_EVERY_MS` while the page is open. */
    start(): void {
      void run();
      deps.every(() => void run(), KEEP_EVERY_MS);
    },
  };
}
