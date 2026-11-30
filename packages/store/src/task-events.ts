import {
  TASK_EVENT_LIMITS,
  TaskEventSchema,
  assert,
  clipText,
  type TaskEvent,
  type TaskEventInput,
  type TaskEventPage,
} from '#shared';
import { newId, nowIso, tx, type Db } from './db.ts';

type Row = Record<string, any>;

/** The persistent, per-task event log (`task_events`): append-only, bounded, ordered by `seq`. */
export class TaskEventLog {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** The number of the task's latest recorded run; 0 when it has none. The next run is this + 1. */
  latestRun(taskId: string): number {
    const row = this.db.prepare('SELECT MAX(run) AS run FROM task_events WHERE task_id = ?').get(taskId) as Row;
    return Number(row.run ?? 0);
  }

  /**
   * Appends one event and drops what no longer fits. Returns null, writing nothing, when the task no longer
   * exists (a run may still be finishing after its task was deleted).
   */
  append(taskId: string, run: number, input: TaskEventInput, at: string = nowIso()): TaskEvent | null {
    return tx(this.db, () => {
      const task = this.db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
      if (!task) return null;
      const last = this.db.prepare('SELECT MAX(seq) AS seq FROM task_events WHERE task_id = ?').get(taskId) as Row;
      const event = TaskEventSchema.parse({
        id: newId('evt_'),
        projectId: task.project_id,
        taskId,
        seq: Number(last.seq ?? 0) + 1,
        run,
        at,
        level: input.level ?? 'info',
        kind: input.kind,
        text: clipText(input.text, TASK_EVENT_LIMITS.maxText),
        data: input.data,
      });
      this.db
        .prepare('INSERT INTO task_events (id, project_id, task_id, seq, run, at, level, kind, text, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(event.id, event.projectId, taskId, event.seq, event.run, event.at, event.level, event.kind, event.text, JSON.stringify(event.data));
      this.db.prepare('DELETE FROM task_events WHERE task_id = ? AND seq <= ?').run(taskId, event.seq - TASK_EVENT_LIMITS.maxPerTask);
      return event;
    });
  }

  /** Events after `after`, oldest first. */
  page(taskId: string, opts: { after?: number; limit?: number } = {}): TaskEventPage {
    const after = opts.after ?? 0;
    const limit = opts.limit ?? TASK_EVENT_LIMITS.maxPage;
    assert(Number.isInteger(after) && after >= 0, 'EVENTS_AFTER', 'after must be a non-negative integer');
    assert(
      Number.isInteger(limit) && limit >= 1 && limit <= TASK_EVENT_LIMITS.maxPage,
      'EVENTS_LIMIT',
      `limit must be an integer from 1 to ${TASK_EVENT_LIMITS.maxPage}`,
    );
    const bounds = this.db.prepare('SELECT MIN(seq) AS first, MAX(seq) AS last FROM task_events WHERE task_id = ?').get(taskId) as Row;
    const rows = this.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(taskId, after, limit + 1) as Row[];
    return {
      events: rows.slice(0, limit).map((r) => this.map(r)),
      hasMore: rows.length > limit,
      firstSeq: Number(bounds.first ?? 0),
      lastSeq: Number(bounds.last ?? 0),
    };
  }

  private map(r: Row): TaskEvent {
    const common = { id: r.id, projectId: r.project_id, taskId: r.task_id, seq: r.seq, run: r.run, at: r.at, level: r.level, text: r.text };
    let data: unknown = null;
    try {
      data = JSON.parse(r.data_json);
    } catch {
      // unreadable data → falls through to the plain line below
    }
    const parsed = TaskEventSchema.safeParse({ ...common, kind: r.kind, data });
    // A row this build cannot read (e.g. written by a newer one) keeps its place and text as a plain line.
    return parsed.success ? parsed.data : { ...common, kind: 'log', data: {} };
  }
}
