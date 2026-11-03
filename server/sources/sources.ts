// Uploaded sources: originals on disk (content-addressed, 0600), extracted chunks in SQLite + FTS5.
// Status: pending → ready | failed. Scanned PDFs without a text layer become ready with a note (no OCR).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { newId, nowIso, tx, type Db } from '../db/index.ts';
import { ftsQuery } from '../core/store.ts';
import { chunkSections, detectKind, extract, IMAGE_MIMES, isImageKind, isImageMime, KIND_MIME, MAX_IMAGE_BYTES, SUPPORTED_EXTENSIONS, type SourceKind } from './extract.ts';

export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

export type SourceStatus = 'pending' | 'ready' | 'failed';

export interface Source {
  id: string; projectId: string; groupId: string | null; title: string; filename: string; mime: string;
  sha256: string; size: number; storedPath: string; status: SourceStatus; error: string | null; note: string | null;
  pages: number | null; createdAt: string; chunkCount: number;
}
export interface SourceChunk { id: string; sourceId: string; ord: number; locator: string; text: string }
export interface SourceHit { source: Source; chunk: Omit<SourceChunk, 'text'>; snippet: string }

type Row = Record<string, any>;
const mapSource = (r: Row): Source => ({
  id: r.id, projectId: r.project_id, groupId: r.group_id, title: r.title, filename: r.filename, mime: r.mime,
  sha256: r.sha256, size: r.size, storedPath: r.stored_path, status: r.status, error: r.error, note: r.note ?? null,
  pages: r.pages ?? null, createdAt: r.created_at, chunkCount: Number(r.chunk_count ?? 0),
});
const mapChunk = (r: Row): SourceChunk => ({ id: r.id, sourceId: r.source_id, ord: r.ord, locator: r.locator, text: r.text });

export class SourceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** Scope seen by a run: project-wide sources plus the run's group. Owner views pass `groupId: undefined` (all). */
export interface Scope { groupId?: string | null }

const SELECT = `SELECT s.*, (SELECT COUNT(*) FROM source_chunks c WHERE c.source_id = s.id) AS chunk_count FROM sources s`;

export class Sources {
  readonly db: Db;
  readonly dir: string;
  constructor(db: Db, dataDir: string) {
    this.db = db;
    this.dir = path.join(dataDir, 'sources');
  }

  /**
   * Store and index a file. Re-uploading identical bytes to the same project returns the existing source.
   * Extraction runs before this resolves; failures are recorded on the source (status 'failed'), not thrown.
   */
  async ingest(input: { data: Uint8Array; filename: string; mime?: string; projectId: string; groupId?: string | null; title?: string }):
    Promise<{ source: Source; duplicate: boolean }> {
    const { data, projectId } = input;
    const filename = cleanFilename(input.filename);
    if (!filename) throw new SourceError(400, 'A filename is required');
    if (!data.length) throw new SourceError(400, 'The file is empty');
    if (data.length > MAX_SOURCE_BYTES) throw new SourceError(413, `File is larger than ${MAX_SOURCE_BYTES / 1024 / 1024} MB`);
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new SourceError(404, 'project not found');
    const groupId = input.groupId || null;
    if (groupId && !this.db.prepare('SELECT 1 FROM groups WHERE id=? AND project_id=?').get(groupId, projectId)) {
      throw new SourceError(400, 'group does not belong to this project');
    }
    const kind = detectKind(filename, data);
    if (!kind) throw new SourceError(415, `Unsupported or mislabelled file. Supported: ${SUPPORTED_EXTENSIONS.join(', ')}`);
    if (isImageKind(kind) && data.length > MAX_IMAGE_BYTES) throw new SourceError(413, `Image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);

    const sha = createHash('sha256').update(data).digest('hex');
    const dup = this.db.prepare(`${SELECT} WHERE s.project_id=? AND s.sha256=? ORDER BY s.created_at LIMIT 1`).get(projectId, sha);
    if (dup) {
      const existing = mapSource(dup);
      if (existing.status === 'failed') await this.process(existing.id, kind, data);   // retry a failed extraction
      return { source: this.get(existing.id)!, duplicate: true };
    }

    const ext = path.extname(filename).toLowerCase();
    const stored = path.join(this.dir, `${sha}${ext}`);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(stored)) {
      const tmp = `${stored}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, stored);
    }
    fs.chmodSync(stored, 0o600);

    const id = newId('src_');
    const title = (input.title?.trim() || filename.replace(/\.[^.]+$/, '')).slice(0, 200);
    this.db.prepare(`INSERT INTO sources (id, project_id, group_id, title, filename, mime, sha256, size, stored_path, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(id, projectId, groupId, title, filename, KIND_MIME[kind], sha, data.length, stored, nowIso());
    await this.process(id, kind, data);
    return { source: this.get(id)!, duplicate: false };
  }

  /** (Re)extract a source from bytes and replace its chunks. An image has nothing to extract: it is ready at once. */
  private async process(id: string, kind: SourceKind, data: Uint8Array) {
    if (isImageKind(kind)) {
      this.db.prepare(`UPDATE sources SET status='ready', error=NULL, note=NULL, pages=NULL WHERE id=?`).run(id);
      return;
    }
    try {
      const ex = await extract(kind, data);
      const chunks = chunkSections(ex.sections, kind);
      tx(this.db, () => {
        this.db.prepare('DELETE FROM source_chunks WHERE source_id=?').run(id);
        const ins = this.db.prepare('INSERT INTO source_chunks (id, source_id, ord, locator, text) VALUES (?, ?, ?, ?, ?)');
        chunks.forEach((c, i) => ins.run(newId('chk_'), id, i, c.locator, c.text));
        const note = ex.note ?? (chunks.length ? null : 'no text found');
        this.db.prepare(`UPDATE sources SET status='ready', error=NULL, note=?, pages=? WHERE id=?`).run(note, ex.pages ?? null, id);
      });
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 500);
      this.db.prepare(`UPDATE sources SET status='failed', error=? WHERE id=?`).run(`Could not extract text: ${msg}`, id);
    }
  }

  /** At startup: finish sources interrupted mid-extraction (local and deterministic, so safe to redo). */
  async recover() {
    const pending = this.db.prepare(`SELECT id, filename, stored_path FROM sources WHERE status='pending'`).all() as Row[];
    for (const r of pending) {
      try {
        const data = fs.readFileSync(r.stored_path);
        const kind = detectKind(r.filename, data);
        if (!kind) throw new Error('unsupported file');
        await this.process(r.id, kind, data);
      } catch (e) {
        this.db.prepare(`UPDATE sources SET status='failed', error=? WHERE id=?`).run(`Interrupted: ${(e as Error).message}`, r.id);
      }
    }
  }

  get(id: string): Source | undefined {
    const r = this.db.prepare(`${SELECT} WHERE s.id=?`).get(id);
    return r ? mapSource(r) : undefined;
  }

  /** Sources of a project. With `scope.groupId` set (a run), only project-wide ones plus that group's. */
  list(projectId: string, scope: Scope = {}): Source[] {
    const rows = scope.groupId === undefined
      ? this.db.prepare(`${SELECT} WHERE s.project_id=? ORDER BY s.created_at DESC`).all(projectId)
      : this.db.prepare(`${SELECT} WHERE s.project_id=? AND (s.group_id IS NULL OR s.group_id=?) ORDER BY s.created_at DESC`).all(projectId, scope.groupId);
    return rows.map(mapSource);
  }

  /** Whether a run in (projectId, groupId) may see this source. */
  visible(s: Source | undefined, projectId: string, groupId: string): s is Source {
    return !!s && s.projectId === projectId && (s.groupId === null || s.groupId === groupId);
  }

  update(id: string, patch: { title?: string; groupId?: string | null }): Source {
    const s = this.get(id);
    if (!s) throw new SourceError(404, 'source not found');
    if (patch.groupId && !this.db.prepare('SELECT 1 FROM groups WHERE id=? AND project_id=?').get(patch.groupId, s.projectId)) {
      throw new SourceError(400, 'group does not belong to this project');
    }
    if (patch.title !== undefined) this.db.prepare('UPDATE sources SET title=? WHERE id=?').run(patch.title.trim().slice(0, 200) || s.title, id);
    if (patch.groupId !== undefined) this.db.prepare('UPDATE sources SET group_id=? WHERE id=?').run(patch.groupId || null, id);
    return this.get(id)!;
  }

  /** Delete the source and its chunks; the original file goes too unless another source shares it. */
  delete(id: string): boolean {
    const s = this.get(id);
    if (!s) return false;
    this.db.prepare('DELETE FROM sources WHERE id=?').run(id);
    const shared = this.db.prepare('SELECT 1 FROM sources WHERE stored_path=?').get(s.storedPath);
    if (!shared && path.dirname(path.resolve(s.storedPath)) === path.resolve(this.dir)) fs.rmSync(s.storedPath, { force: true });
    return true;
  }

  /** An image source's bytes and MIME type (read from the stored original), or undefined for any other source. */
  image(id: string): { mime: string; data: Buffer } | undefined {
    const s = this.get(id);
    if (!s || !isImageMime(s.mime) || s.status !== 'ready') return undefined;
    try { return { mime: s.mime, data: fs.readFileSync(s.storedPath) }; } catch { return undefined; }
  }

  chunks(sourceId: string): SourceChunk[] {
    return (this.db.prepare('SELECT * FROM source_chunks WHERE source_id=? ORDER BY ord').all(sourceId) as Row[]).map(mapChunk);
  }

  /** Chunk metadata only (no text): what a UI or a model needs to navigate a source. */
  outline(sourceId: string): { id: string; ord: number; locator: string; chars: number }[] {
    return this.db.prepare('SELECT id, ord, locator, length(text) AS chars FROM source_chunks WHERE source_id=? ORDER BY ord')
      .all(sourceId) as { id: string; ord: number; locator: string; chars: number }[];
  }

  chunk(id: string): SourceChunk | undefined {
    const r = this.db.prepare('SELECT * FROM source_chunks WHERE id=?').get(id);
    return r ? mapChunk(r) : undefined;
  }

  search(projectId: string, query: string, opts: Scope & { limit?: number } = {}): SourceHit[] {
    const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
    const groupFilter = opts.groupId === undefined ? '' : 'AND (s.group_id IS NULL OR s.group_id = ?)';
    // Images have no text: they are never search results (by MIME type).
    const args: (string | number)[] = [ftsQuery(query), projectId, ...IMAGE_MIMES];
    if (opts.groupId !== undefined) args.push(opts.groupId ?? '');
    args.push(limit);
    const rows = this.db.prepare(`SELECT c.id AS c_id, c.ord AS c_ord, c.locator AS c_locator, c.source_id AS c_source,
        snippet(source_fts, 0, '[', ']', '…', 24) AS snip, s.*, 0 AS chunk_count
      FROM source_fts JOIN source_chunks c ON c.rowid = source_fts.rowid JOIN sources s ON s.id = c.source_id
      WHERE source_fts MATCH ? AND s.project_id = ? AND s.status = 'ready' AND s.mime NOT IN (${IMAGE_MIMES.map(() => '?').join(', ')}) ${groupFilter}
      ORDER BY rank LIMIT ?`).all(...args) as Row[];
    return rows.map(r => ({
      source: mapSource(r), chunk: { id: r.c_id, sourceId: r.c_source, ord: r.c_ord, locator: r.c_locator }, snippet: r.snip,
    }));
  }
}

/** Strip any path, control characters and odd whitespace from a client-supplied filename. */
export function cleanFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? '';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').trim().slice(0, 255);
}

/** Normalize a page reference the model typed ("5", "page 5", "p5", "P. 5") to the stored "p. 5". */
export function normalizeLocator(q: string): string {
  const t = q.trim();
  const m = t.match(/^(?:p(?:age)?\.?\s*)?(\d+)$/i);
  return m ? `p. ${m[1]}` : t;
}
