// Undo for one-click approvals (docs/DESIGN.md → Undo; Linear's and Gmail's toast Undo). Every approval of a document
// version is recorded (document_approvals, migration 32, written by Artifacts.approveVersion) with exactly what it
// replaced: the previously approved version and the version's own status before. Undo reverts that one approval, only
// within a fixed window, and refuses with the reason when anything newer depends on it. Every rule is explicit.
import { nowIso, tx, type Db } from '../db/index.ts';
import { ArtifactError, type Artifacts, type ArtifactVersion } from './artifacts.ts';

/** How long the toast offers Undo (the web app's UNDO_WINDOW_MS is the same value). */
export const UNDO_WINDOW_MS = 10_000;
/** Allowance on top of the window for the request's own travel time. */
export const UNDO_GRACE_MS = 5_000;
/** Roadmap statuses whose gates read approved documents: a move into one of them after the approval depends on it. */
const GATED_STATUSES = ['specified', 'designed', 'ready'];

export interface Approval {
  id: string; projectId: string; artifactId: string; versionId: string; previousVersionId: string | null;
  previousStatus: 'draft' | 'approved'; at: string; undoneAt: string | null;
}
type Row = Record<string, any>;
const map = (r: Row): Approval => ({ id: r.id, projectId: r.project_id, artifactId: r.artifact_id, versionId: r.version_id,
  previousVersionId: r.previous_version_id ?? null, previousStatus: r.previous_status, at: r.at, undoneAt: r.undone_at ?? null });

export class Approvals {
  private readonly db: Db;
  private readonly artifacts: Artifacts;
  constructor(db: Db, artifacts: Artifacts) { this.db = db; this.artifacts = artifacts; }

  get(id: string) { const r = this.db.prepare('SELECT * FROM document_approvals WHERE id=?').get(id); return r ? map(r as Row) : undefined; }

  /** A document's latest approval (undone or not), or undefined (none recorded). */
  latest(artifactId: string) {
    const r = this.db.prepare('SELECT * FROM document_approvals WHERE artifact_id=? ORDER BY at DESC, rowid DESC LIMIT 1').get(artifactId);
    return r ? map(r as Row) : undefined;
  }

  /** Why this approval can't be undone now, or null. Checked in this order; the first reason found is the one given. */
  refusal(a: Approval, now = Date.now()): { status: number; message: string } | null {
    if (a.undoneAt) return { status: 409, message: 'This approval was already undone.' };
    if (now - Date.parse(a.at) > UNDO_WINDOW_MS + UNDO_GRACE_MS) return { status: 409, message: `Undo is only possible for ${UNDO_WINDOW_MS / 1000} seconds after approving.` };
    const doc = this.artifacts.get(a.artifactId);
    if (!doc) return { status: 404, message: 'Document not found.' };
    if (doc.kind === 'design') return { status: 409, message: 'A design\'s approval also approves its screens, so it can\'t be undone.' };
    if (doc.approvedVersionId !== a.versionId) return { status: 409, message: 'Another version was approved since.' };
    const later = this.db.prepare(`SELECT artifact_id, version_id FROM document_approvals WHERE project_id=? AND undone_at IS NULL
      AND rowid > (SELECT rowid FROM document_approvals WHERE id=?) ORDER BY rowid LIMIT 1`).get(a.projectId, a.id) as Row | undefined;
    if (later) {
      const d = this.artifacts.get(later.artifact_id);
      const v = this.artifacts.version(later.version_id);
      return { status: 409, message: `“${d?.title ?? 'A document'}” v${v?.number ?? '?'} was approved after it, so this approval can't be undone.` };
    }
    const moves = this.db.prepare(`SELECT after FROM roadmap_events WHERE project_id=? AND action='status' AND at >= ?`).all(a.projectId, a.at) as Row[];
    if (moves.some(m => GATED_STATUSES.includes(statusOf(m.after)))) return { status: 409, message: 'A roadmap step was marked Specified, Designed or Ready after it, so this approval can\'t be undone.' };
    const ticket = this.db.prepare('SELECT 1 FROM tickets WHERE project_id=? AND created_at >= ? LIMIT 1').get(a.projectId, a.at);
    if (ticket) return { status: 409, message: 'Build started a ticket after it, so this approval can\'t be undone.' };
    return null;
  }

  /**
   * Undo one approval: the document's approved version goes back to the one it replaced (or none), and the version's
   * status to what it was. Returns the approved version now in force (undefined: none).
   */
  undo(approvalId: string, artifactId: string, now = Date.now()): ArtifactVersion | undefined {
    const a = this.get(approvalId);
    if (!a || a.artifactId !== artifactId) throw new ArtifactError('Approval not found.', 404);
    const why = this.refusal(a, now);
    if (why) throw new ArtifactError(why.message, why.status);
    tx(this.db, () => {
      this.db.prepare('UPDATE artifacts SET approved_version_id=?, updated_at=? WHERE id=?').run(a.previousVersionId, nowIso(), a.artifactId);
      this.db.prepare('UPDATE artifact_versions SET status=? WHERE id=?').run(a.previousStatus, a.versionId);
      this.db.prepare('UPDATE document_approvals SET undone_at=? WHERE id=?').run(nowIso(), a.id);
    });
    return a.previousVersionId ? this.artifacts.version(a.previousVersionId) : undefined;
  }
}

const statusOf = (json: unknown): string => {
  if (typeof json !== 'string') return '';
  try { const v = JSON.parse(json) as { status?: unknown }; return typeof v.status === 'string' ? v.status : ''; } catch { return ''; }
};
