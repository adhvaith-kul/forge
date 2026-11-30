import { TASK_EVENT_LIMITS, type TaskEvent, type TaskEventPage } from '#shared';
import { createEmitter } from './emitter.ts';

/** What is loaded of one task's event log: one run of events without gaps, oldest first. */
export interface TaskLog {
  readonly events: readonly TaskEvent[];
  /** The log's newest page has been loaded. */
  readonly loaded: boolean;
  /** Nothing older than `events` exists. */
  readonly complete: boolean;
  /** Older events are being loaded. */
  readonly loadingOlder: boolean;
  /** Why the last load failed; cleared by the next one that works. */
  readonly error: string | null;
}

type FetchEvents = (taskId: string, page: { after: number; limit: number }) => Promise<TaskEventPage>;

interface TaskEventsOptions {
  /** Events per request. */
  page: number;
  /** Task logs kept, least recently opened first out. */
  maxTasks: number;
}

interface Entry {
  log: TaskLog;
  /** Live events that came before the ones between them and `log`. */
  ahead: TaskEvent[];
  /** Counts resets: an answer from before one is dropped. */
  generation: number;
  opening: Promise<void> | null;
  older: Promise<void> | null;
  newer: Promise<void> | null;
  /** More newer events were announced while some were being loaded. */
  newerAgain: boolean;
}

const EMPTY: TaskLog = { events: [], loaded: false, complete: false, loadingOlder: false, error: null };
const MAX_AHEAD = 1_000;
/** Enough pages for a whole log at any page size, so a loop over pages always ends. */
const maxPages = (page: number) => Math.ceil(TASK_EVENT_LIMITS.maxPerTask / page) + 2;

/**
 * Task event logs of every task that was opened: the newest page first, older ones on request, and live events merged
 * by `seq`. A gap in `seq` (or the event stream opening again) loads what is missing. Pure (no React/DOM).
 */
export function createTaskEvents(fetch: FetchEvents, { page, maxTasks }: TaskEventsOptions) {
  const entries = new Map<string, Entry>();
  const { subscribe, emit } = createEmitter();

  const firstSeq = (e: Entry) => e.log.events[0]?.seq ?? 0;
  const lastSeq = (e: Entry) => e.log.events.at(-1)?.seq ?? 0;

  function change(entry: Entry, log: Partial<TaskLog>): void {
    entry.log = { ...entry.log, ...log };
    emit();
  }

  /** Appends what directly follows, from `added` and from the events that came early; the newest 5,000 stay. */
  function append(entry: Entry, added: readonly TaskEvent[]): void {
    const pending = new Map([...entry.ahead, ...added].map((e) => [e.seq, e]));
    const events = [...entry.log.events];
    for (let seq = lastSeq(entry) + 1; events.length === 0 ? pending.size > 0 : pending.has(seq); seq++) {
      if (events.length === 0) seq = Math.min(...pending.keys());
      events.push(pending.get(seq)!);
      pending.delete(seq);
    }
    const last = events.at(-1)?.seq ?? 0;
    entry.ahead = [...pending.values()].filter((e) => e.seq > last).sort((a, b) => a.seq - b.seq).slice(-MAX_AHEAD);
    change(entry, { events: events.slice(-TASK_EVENT_LIMITS.maxPerTask) });
  }

  async function open(entry: Entry, taskId: string): Promise<void> {
    const { generation } = entry;
    try {
      let got = await fetch(taskId, { after: 0, limit: page });
      // A log longer than a page: what was wanted is its other end.
      if (got.hasMore) got = await fetch(taskId, { after: Math.max(got.firstSeq - 1, got.lastSeq - page), limit: page });
      if (entry.generation !== generation) return;
      append(entry, got.events);
      change(entry, { loaded: true, complete: entry.log.events.length === 0 || firstSeq(entry) <= Math.max(got.firstSeq, 1), error: null });
      if (got.hasMore || entry.ahead.length > 0) void newer(entry, taskId);
    } catch (e) {
      if (entry.generation === generation) change(entry, { error: (e as Error).message });
    }
  }

  async function loadNewer(entry: Entry, taskId: string): Promise<void> {
    const { generation } = entry;
    try {
      for (let i = 0; i < maxPages(page); i++) {
        const after = lastSeq(entry);
        const got = await fetch(taskId, { after, limit: page });
        if (entry.generation !== generation) return;
        if (got.lastSeq < after) {
          // Not the log these events came from (it starts over): begin again.
          reset(entry);
          return start(entry, taskId);
        }
        // Dropped on the server before they were seen here: the log now begins later.
        if (got.firstSeq > after + 1 && after > 0) change(entry, { events: [], complete: true });
        append(entry, got.events);
        change(entry, { error: null });
        if (!got.hasMore) return;
      }
    } catch (e) {
      if (entry.generation === generation) change(entry, { error: (e as Error).message });
    }
  }

  function newer(entry: Entry, taskId: string): Promise<void> {
    if (entry.newer) {
      entry.newerAgain = true;
      return entry.newer;
    }
    entry.newerAgain = false;
    entry.newer = loadNewer(entry, taskId).finally(() => {
      entry.newer = null;
      if (entry.newerAgain) void newer(entry, taskId);
    });
    return entry.newer;
  }

  async function loadOlder(entry: Entry, taskId: string): Promise<void> {
    const { generation } = entry;
    const before = firstSeq(entry);
    change(entry, { loadingOlder: true });
    try {
      const got = await fetch(taskId, { after: Math.max(0, before - 1 - page), limit: page });
      if (entry.generation !== generation || firstSeq(entry) !== before) return;
      const added = got.events.filter((e) => e.seq < before);
      const contiguous = added.at(-1)?.seq === before - 1;
      const events = contiguous ? [...added, ...entry.log.events] : entry.log.events;
      change(entry, { events, complete: !contiguous || events[0]!.seq <= got.firstSeq, error: null });
    } catch (e) {
      if (entry.generation === generation) change(entry, { error: (e as Error).message });
    } finally {
      if (entry.generation === generation) change(entry, { loadingOlder: false });
    }
  }

  function older(entry: Entry, taskId: string): Promise<void> {
    if (!entry.log.loaded || entry.log.complete) return Promise.resolve();
    entry.older ??= loadOlder(entry, taskId).finally(() => {
      entry.older = null;
    });
    return entry.older;
  }

  function reset(entry: Entry): void {
    entry.generation += 1;
    entry.ahead = [];
    entry.opening = null;
    entry.older = null;
    change(entry, EMPTY);
  }

  function start(entry: Entry, taskId: string): Promise<void> {
    entry.opening ??= open(entry, taskId).finally(() => {
      entry.opening = null;
    });
    return entry.opening;
  }

  /** Loads a task's newest events, once; a failed load is tried again. */
  function openTask(taskId: string): Promise<void> {
    const entry = entries.get(taskId) ?? { log: EMPTY, ahead: [], generation: 0, opening: null, older: null, newer: null, newerAgain: false };
    entries.delete(taskId);
    entries.set(taskId, entry);
    if (entries.size > maxTasks) {
      const oldest = entries.keys().next().value!;
      entries.get(oldest)!.generation += 1;
      entries.delete(oldest);
    }
    return entry.log.loaded ? Promise.resolve() : start(entry, taskId);
  }

  return {
    subscribe,
    /** Stable until it changes. */
    get: (taskId: string): TaskLog => entries.get(taskId)?.log ?? EMPTY,
    open: openTask,
    /** Loads the page before the oldest loaded event; one at a time. */
    async loadOlder(taskId: string): Promise<void> {
      const entry = entries.get(taskId);
      if (entry) await older(entry, taskId);
    },
    /** Loads every older event, or stops at the first failure. */
    async loadAll(taskId: string): Promise<void> {
      await openTask(taskId);
      const entry = entries.get(taskId);
      for (let i = 0; entry && i < maxPages(page) && entry.log.loaded && !entry.log.complete; i++) {
        const from = firstSeq(entry);
        await older(entry, taskId);
        if (firstSeq(entry) === from && !entry.log.complete) return;
      }
    },
    /** After a failure: loads what is newer (older events are asked for again where they are needed). */
    async retry(taskId: string): Promise<void> {
      const entry = entries.get(taskId);
      if (entry?.log.loaded) await newer(entry, taskId);
      else await openTask(taskId);
    },
    /** A live event. Only tasks that were opened are followed. */
    onEvent(event: TaskEvent): void {
      const entry = entries.get(event.taskId);
      if (!entry || event.seq <= lastSeq(entry)) return;
      if (!entry.log.loaded) {
        entry.ahead = [...entry.ahead, event].slice(-MAX_AHEAD);
        return;
      }
      append(entry, [event]);
      if (entry.ahead.length > 0) void newer(entry, event.taskId);
    },
    /** The event stream opened again: whatever came meanwhile is missing. */
    reopened(): void {
      for (const [taskId, entry] of entries) {
        if (entry.log.loaded) void newer(entry, taskId);
        else void start(entry, taskId);
      }
    },
  };
}
