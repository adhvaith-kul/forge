import { DIFF_LIMITS, assert, type CommitDiff, type DiffFile, type DiffPair } from '#shared';
import { nowIso, tx, type Db } from './db.ts';

type Row = Record<string, any>;

/** The diffs of commit pairs (`diff_pairs`, `diff_files`): written once, in one transaction, and never changed. */
export class DiffStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** `patches` false: every file's `patch` is empty, and none is read. */
  get(projectId: string, pair: DiffPair, { patches = true }: { patches?: boolean } = {}): CommitDiff | null {
    const row = this.db
      .prepare('SELECT id, truncated FROM diff_pairs WHERE project_id = ? AND base_sha = ? AND head_sha = ?')
      .get(projectId, pair.baseSha, pair.headSha) as Row | undefined;
    if (!row) return null;
    const columns = `path, old_path, status, additions, deletions, is_binary, too_large${patches ? ', patch' : ''}`;
    const files = this.db.prepare(`SELECT ${columns} FROM diff_files WHERE pair_id = ? ORDER BY position ASC`).all(row.id) as Row[];
    return { files: files.map((f) => this.map(f)), truncated: row.truncated === 1 };
  }

  /** Stores the pair's diff, unless it has one: what is stored is what is returned. */
  save(projectId: string, pair: DiffPair, diff: CommitDiff): CommitDiff {
    assert(diff.files.length <= DIFF_LIMITS.maxFiles, 'DIFF_LIMIT', `A diff lists at most ${DIFF_LIMITS.maxFiles} files`);
    return tx(this.db, () => {
      const stored = this.get(projectId, pair);
      if (stored) return stored;
      const { lastInsertRowid } = this.db
        .prepare('INSERT INTO diff_pairs (project_id, base_sha, head_sha, truncated, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(projectId, pair.baseSha, pair.headSha, diff.truncated ? 1 : 0, nowIso());
      const insert = this.db.prepare(
        `INSERT INTO diff_files (pair_id, position, path, old_path, status, additions, deletions, is_binary, too_large, patch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      diff.files.forEach((f, position) => {
        // As bytes: text columns end at a NUL in some SQLite bindings.
        const patch = Buffer.from(f.patch, 'utf8');
        insert.run(lastInsertRowid, position, f.path, f.oldPath, f.status, f.additions, f.deletions, f.binary ? 1 : 0, f.tooLarge ? 1 : 0, patch);
      });
      return this.get(projectId, pair)!;
    });
  }

  /** Like {@link save}, but only while a task or comment refers to the pair (they may have been deleted meanwhile). */
  saveReferenced(projectId: string, pair: DiffPair, diff: CommitDiff): CommitDiff {
    return tx(this.db, () => {
      const referenced = this.db
        .prepare(
          `SELECT 1 FROM tasks WHERE project_id = ? AND base_sha = ? AND head_sha = ?
           UNION SELECT 1 FROM review_comments WHERE project_id = ? AND base_sha = ? AND head_sha = ? LIMIT 1`,
        )
        .get(projectId, pair.baseSha, pair.headSha, projectId, pair.baseSha, pair.headSha);
      return referenced ? this.save(projectId, pair, diff) : (this.get(projectId, pair) ?? diff);
    });
  }

  /** Deletes the project's diffs that no task has and no comment or commit event refers to any more. */
  prune(projectId: string): void {
    this.db
      .prepare(
        `DELETE FROM diff_pairs WHERE project_id = ?
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = diff_pairs.project_id AND t.base_sha = diff_pairs.base_sha AND t.head_sha = diff_pairs.head_sha)
         AND NOT EXISTS (SELECT 1 FROM review_comments c WHERE c.project_id = diff_pairs.project_id AND c.base_sha = diff_pairs.base_sha AND c.head_sha = diff_pairs.head_sha)
         AND head_sha NOT IN (
           SELECT sha FROM (
             SELECT CASE WHEN json_valid(e.data_json) THEN json_extract(e.data_json, '$.sha') END AS sha
             FROM task_events e WHERE e.kind = 'commit' AND e.task_id IN (SELECT id FROM tasks WHERE project_id = ?)
           ) WHERE sha IS NOT NULL
         )`,
      )
      .run(projectId, projectId);
  }

  private map(r: Row): DiffFile {
    return {
      path: r.path,
      oldPath: r.old_path ?? null,
      status: r.status,
      additions: r.additions,
      deletions: r.deletions,
      binary: r.is_binary === 1,
      tooLarge: r.too_large === 1,
      patch: r.patch === undefined ? '' : Buffer.from(r.patch as Uint8Array).toString('utf8'),
    };
  }
}
