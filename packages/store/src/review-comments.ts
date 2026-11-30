import {
  OwedFeedbackSchema,
  REVIEW_COMMENT_LIMITS,
  assert,
  type OwedFeedback,
  type ReviewComment,
  type ReviewCommentInput,
  type ReviewCommentPatch,
  type ReviewCommentStatus,
  type SentComment,
} from '#shared';
import { newId, nowIso, tx, type Db } from './db.ts';

type Row = Record<string, any>;

/** Feedback the task's worker has not finished a turn with yet (`tasks.owed_feedback_json`). Unreadable reads as none. */
export function readOwedFeedback(db: Db, taskId: string): OwedFeedback | null {
  const row = db.prepare('SELECT owed_feedback_json AS json FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
  try {
    const parsed = OwedFeedbackSchema.safeParse(JSON.parse(row?.json ?? 'null'));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Review comments (`review_comments`). Every status change is checked against the current row, in one transaction. */
export class ReviewCommentStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  private map(r: Row): ReviewComment {
    return {
      id: r.id,
      projectId: r.project_id,
      taskId: r.task_id,
      baseSha: r.base_sha,
      headSha: r.head_sha,
      file: r.file,
      side: r.side,
      lineStart: r.line_start,
      lineEnd: r.line_end,
      excerpt: r.excerpt,
      body: r.body,
      authorId: r.author_id,
      status: r.status,
      sentRun: r.sent_run ?? null,
      firstSentRun: r.first_sent_run ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  get(id: string): ReviewComment | undefined {
    const row = this.db.prepare('SELECT * FROM review_comments WHERE id = ?').get(id) as Row | undefined;
    return row ? this.map(row) : undefined;
  }

  /** The task's comments in the order they were written. */
  list(taskId: string, status?: ReviewCommentStatus): ReviewComment[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM review_comments WHERE task_id = ? AND status = ? ORDER BY created_at ASC, rowid ASC').all(taskId, status)
      : this.db.prepare('SELECT * FROM review_comments WHERE task_id = ? ORDER BY created_at ASC, rowid ASC').all(taskId);
    return (rows as Row[]).map((r) => this.map(r));
  }

  /**
   * Adds a comment whose lines the caller has proved to be in the diff `baseSha..headSha`. An identical comment that is
   * still open is returned instead of written twice, so a retried request changes nothing.
   */
  create(
    input: ReviewCommentInput & { projectId: string; taskId: string; excerpt: string; authorId: string; at?: string },
  ): { comment: ReviewComment; created: boolean } {
    return tx(this.db, () => {
      const same = this.list(input.taskId, 'open').find(
        (c) =>
          c.baseSha === input.baseSha &&
          c.headSha === input.headSha &&
          c.file === input.file &&
          c.side === input.side &&
          c.lineStart === input.lineStart &&
          c.lineEnd === input.lineEnd &&
          c.body === input.body &&
          c.authorId === input.authorId,
      );
      if (same) return { comment: same, created: false };
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM review_comments WHERE task_id = ?').get(input.taskId) as Row;
      assert(
        Number(count.n) < REVIEW_COMMENT_LIMITS.maxPerTask,
        'COMMENT_LIMIT',
        `A task can have at most ${REVIEW_COMMENT_LIMITS.maxPerTask} comments`,
      );
      const id = newId('cmt_');
      const now = input.at ?? nowIso();
      this.db
        .prepare(
          `INSERT INTO review_comments
           (id, project_id, task_id, base_sha, head_sha, file, side, line_start, line_end, excerpt, body, author_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.taskId,
          input.baseSha,
          input.headSha,
          input.file,
          input.side,
          input.lineStart,
          input.lineEnd,
          input.excerpt,
          input.body,
          input.authorId,
          now,
          now,
        );
      return { comment: this.get(id)!, created: true };
    });
  }

  /** What a worker has read, or may be reading, stays as it was: only an open comment that was never sent can be changed. */
  private assertChangeable(c: ReviewComment, verb: 'edited' | 'deleted'): void {
    assert(c.status === 'open', 'COMMENT_NOT_OPEN', `This comment is ${c.status}; only an open comment can be ${verb}`);
    assert(c.firstSentRun === null, 'COMMENT_NOT_OPEN', `This comment was sent to the worker with run ${c.firstSentRun}; it can no longer be ${verb}`);
    const owed = readOwedFeedback(this.db, c.taskId);
    const pending = owed?.pending?.comments.some((p) => p.id === c.id) === true;
    assert(!pending, 'COMMENT_NOT_OPEN', `This comment is being sent to the worker with run ${owed?.run}; it cannot be ${verb} now`);
  }

  /** Body: only while open and never sent. Status: open ↔ resolved, sent → resolved. Setting the current status changes nothing. */
  update(id: string, patch: ReviewCommentPatch): ReviewComment | undefined {
    return tx(this.db, () => {
      const cur = this.get(id);
      if (!cur) return undefined;
      if (patch.body !== undefined && patch.body !== cur.body) {
        this.assertChangeable(cur, 'edited');
        this.db.prepare('UPDATE review_comments SET body = ?, updated_at = ? WHERE id = ?').run(patch.body, nowIso(), id);
      }
      if (patch.status !== undefined && patch.status !== cur.status) {
        assert(cur.status !== 'sent' || patch.status === 'resolved', 'COMMENT_NOT_OPEN', 'A sent comment can only be resolved');
        // A reopened comment has not been sent again yet (`first_sent_run` stays).
        const sentRun = patch.status === 'open' ? null : cur.sentRun;
        this.db
          .prepare('UPDATE review_comments SET status = ?, sent_run = ?, updated_at = ? WHERE id = ?')
          .run(patch.status, sentRun, nowIso(), id);
      }
      return this.get(id);
    });
  }

  delete(id: string): ReviewComment | undefined {
    return tx(this.db, () => {
      const cur = this.get(id);
      if (!cur) return undefined;
      this.assertChangeable(cur, 'deleted');
      this.db.prepare('DELETE FROM review_comments WHERE id = ?').run(id);
      return cur;
    });
  }

  /** What a run sends: the open comments, and (`againFrom`) the ones an earlier run took whose worker did not finish. */
  toSend(taskId: string, againFrom: number | null): ReviewComment[] {
    return this.list(taskId).filter((c) => c.status === 'open' || (c.status === 'sent' && againFrom !== null && c.sentRun === againFrom));
  }

  /**
   * Marks exactly these comments (see {@link toSend}) as sent with `run`, and answers with what they were before:
   * {@link confirmSent} or {@link returnSent} follows.
   */
  markSent(ids: readonly string[], run: number, againFrom: number | null = null): SentComment[] {
    return tx(this.db, () => {
      const now = nowIso();
      return ids.map((id) => {
        const before = this.get(id);
        const sendable = before?.status === 'open' || (before?.status === 'sent' && againFrom !== null && before.sentRun === againFrom);
        assert(before && sendable, 'COMMENT_NOT_OPEN', `Comment ${id} is not open`);
        this.db.prepare("UPDATE review_comments SET status = 'sent', sent_run = ?, updated_at = ? WHERE id = ?").run(run, now, id);
        return { id, status: before.status, sentRun: before.sentRun };
      });
    });
  }

  /** The worker of `run` got them, whatever was done with them since. */
  confirmSent(ids: readonly string[], run: number): void {
    tx(this.db, () => {
      const update = this.db.prepare('UPDATE review_comments SET first_sent_run = ?, updated_at = ? WHERE id = ? AND first_sent_run IS NULL');
      for (const id of ids) update.run(run, nowIso(), id);
    });
  }

  /** The worker never got them: each is again what it was before that send, except that a resolved one stays resolved. */
  returnSent(before: readonly SentComment[]): void {
    tx(this.db, () => {
      const update = this.db.prepare(
        "UPDATE review_comments SET status = CASE status WHEN 'resolved' THEN 'resolved' ELSE ? END, sent_run = ?, updated_at = ? WHERE id = ?",
      );
      for (const c of before) update.run(c.status, c.sentRun, nowIso(), c.id);
    });
  }
}
