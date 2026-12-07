import {
  ArchitectureDraftSchema,
  InboxPayloadSchema,
  InitiativePhaseSchema,
  MergeIntentSchema,
  MergeStepSchema,
  ScopeBriefSchema,
  ProjectSettingsSchema,
  assert,
  assertMemoryWithinCap,
  assertNonEmpty,
  blueprintFileKey,
  blueprintFileOf,
  isSingleDocKind,
  validateMockupHtml,
  SCREEN_SLUG_RE,
  type ArchitectureDraft,
  type BlueprintDoc,
  type BlueprintKind,
  type BlueprintVersion,
  type ChallengeReport,
  type ContextCategory,
  type ContextItem,
  type DeepenAnalysis,
  type Diffmap,
  type InboxItem,
  type InboxKind,
  type InboxOption,
  type InboxPayload,
  type Initiative,
  type InitiativePhase,
  type InitiativeStatus,
  type MergeIntent,
  type MergeStep,
  type MockupScreen,
  type ObsEvent,
  type OwedFeedback,
  type Project,
  type ProjectObservabilitySummary,
  type ProjectSettings,
  type ProviderKind,
  type ReviewVerdict,
  type RuntimeTier,
  type ScopeBrief,
  type StudioMessage,
  type Task,
  type TaskStatus,
  type TaskTrack,
  type VerificationResult,
} from '#shared';
import { AttachmentStore, type FillOptions, type LockRetry } from './attachments.ts';
import { laterThan, newId, nowIso, tx, type Db } from './db.ts';
import { DiffStore } from './diffs.ts';
import { planRevision } from './plan-revision.ts';
import { ReviewCommentStore, readOwedFeedback } from './review-comments.ts';
import { SideChatStore } from './side-chats.ts';
import { TaskEventLog } from './task-events.ts';

type Row = Record<string, any>;

/** Reads a JSON column through its schema; unreadable or out-of-contract data reads as null. */
function parseValidated<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T } }, raw: string | null | undefined): T | null {
  const value = parseJson<unknown>(raw, null);
  if (value === null) return null;
  const parsed = schema.safeParse(value);
  return parsed.success ? (parsed.data ?? null) : null;
}

/** Writes a JSON column only after its schema accepts it (fail fast: never persist an invalid plan). */
function serializeValidated<T>(schema: { parse: (v: unknown) => T }, value: T | null): string | null {
  return value === null ? null : JSON.stringify(schema.parse(value));
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface AgentSessionRow {
  id: string;
  projectId: string;
  agentRole: string;
  scopeType: string;
  scopeId: string;
  provider: ProviderKind;
  model: string;
  tier: RuntimeTier;
  modelWindow: number;
  handoffThreshold: number;
  epoch: number;
  handoffCount: number;
  externalSessionId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

/** Who reads the vault: a project's session, in one of its side chats or not. */
export interface VaultReader {
  projectId: string;
  sideChatId: string | null;
}

export interface VaultEntry {
  handle: string;
  projectId: string;
  sessionId: string | null;
  sourceTool: string;
  label: string;
  summary: string;
  rawContent: string;
  byteLength: number;
  createdAt: string;
}

export class Store {
  readonly db: Db;
  readonly taskEvents: TaskEventLog;
  readonly comments: ReviewCommentStore;
  readonly sideChats: SideChatStore;
  readonly diffs: DiffStore;
  readonly attachments: AttachmentStore;

  /**
   * `attachmentsDir`: where uploaded bytes are kept; without it nothing can be uploaded. `attachmentsLockRetry`: a
   * server's store, which keeps trying to take the folder's lock while another server holds it (see `LockRetry`).
   */
  constructor(db: Db, opts: { attachmentsDir?: string; attachmentsLockRetry?: LockRetry } = {}) {
    this.db = db;
    this.taskEvents = new TaskEventLog(db);
    this.comments = new ReviewCommentStore(db);
    this.attachments = new AttachmentStore(db, opts.attachmentsDir, opts.attachmentsLockRetry);
    this.sideChats = new SideChatStore(db, this.attachments);
    this.diffs = new DiffStore(db);
  }

  /** Runs several writes atomically: all of them are kept, or (when `fn` throws) none. */
  transaction<T>(fn: () => T): T {
    return tx(this.db, fn);
  }

  // -------------------------------------------------------------------------
  // Global settings
  // -------------------------------------------------------------------------
  getSetting<T = unknown>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    return row ? parseJson<T>(row.value, fallback) : fallback;
  }

  /** Whether a row exists for the setting, whatever it holds (even a value that is not valid JSON). */
  hasSetting(key: string): boolean {
    return this.db.prepare('SELECT 1 AS one FROM settings WHERE key = ?').get(key) !== undefined;
  }

  setSetting(key: string, value: unknown): void {
    const now = nowIso();
    this.db
      .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, JSON.stringify(value), now);
  }

  /**
   * Removes a setting. The freed pages are overwritten and the write-ahead log emptied, so the old value is not left in
   * the database file (a setting that held a secret).
   */
  deleteSetting(key: string): void {
    const before = Number((this.db.prepare('PRAGMA secure_delete').get() as Row).secure_delete);
    // SQLite reads `secure_delete = 2` as ON, so FAST is restored by name.
    const restore = before === 2 ? 'FAST' : before === 1 ? 'ON' : 'OFF';
    this.db.exec('PRAGMA secure_delete = ON');
    try {
      this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    } finally {
      try {
        this.db.exec(`PRAGMA secure_delete = ${restore}`);
      } catch (err) {
        // Never hides an error from the delete.
        console.warn(`Could not restore PRAGMA secure_delete: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // A checkpoint cannot run inside a transaction. The freed pages are already overwritten; the log is emptied by the
    // next checkpoint.
    if (this.db.isTransaction) return;
    // A no-op for a database that does not use a write-ahead log (`busy` is 0 there).
    const checkpoint = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Row | undefined;
    if (checkpoint !== undefined && Number(checkpoint.busy) !== 0) {
      console.warn(`The write-ahead log could not be emptied after removing the setting ${JSON.stringify(key)}: the database is busy.`);
    }
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------
  private mapProject(r: Row): Project {
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      repoPath: r.repo_path,
      githubRepo: r.github_repo ?? null,
      icon: r.icon,
      color: r.color,
      settings: ProjectSettingsSchema.parse(parseJson(r.settings_json, {})),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listProjects(): Project[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as Row[];
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): Project | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapProject(row) : undefined;
  }

  createProject(input: {
    name: string;
    description?: string;
    repoPath: string;
    githubRepo?: string | null;
    icon?: string;
    color?: string;
    settings?: Partial<ProjectSettings>;
  }): Project {
    assertNonEmpty(input.name, 'PROJECT_NAME', 'Project name');
    assertNonEmpty(input.repoPath, 'PROJECT_REPO', 'Project repoPath');
    const id = newId('prj_');
    const now = nowIso();
    const settings = ProjectSettingsSchema.parse(input.settings ?? {});
    this.db
      .prepare(
        `INSERT INTO projects (id, name, description, repo_path, github_repo, icon, color, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.description?.trim() ?? '',
        input.repoPath.trim(),
        input.githubRepo ?? null,
        input.icon ?? 'layers',
        input.color ?? 'neutral',
        JSON.stringify(settings),
        now,
        now,
      );
    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      repoPath: string;
      githubRepo: string | null;
      icon: string;
      color: string;
      settings: Partial<ProjectSettings>;
    }>,
  ): Project | undefined {
    const existing = this.getProject(id);
    if (!existing) return undefined;
    const mergedSettings = patch.settings
      ? ProjectSettingsSchema.parse({ ...existing.settings, ...patch.settings })
      : existing.settings;
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE projects
         SET name = ?, description = ?, repo_path = ?, github_repo = ?, icon = ?, color = ?, settings_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name?.trim() ?? existing.name,
        patch.description ?? existing.description,
        patch.repoPath ?? existing.repoPath,
        patch.githubRepo !== undefined ? patch.githubRepo : existing.githubRepo,
        patch.icon ?? existing.icon,
        patch.color ?? existing.color,
        JSON.stringify(mergedSettings),
        now,
        id,
      );
    return this.getProject(id);
  }

  deleteProject(id: string): boolean {
    const res = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Blueprint Docs, Versions, FTS Search, Mockups
  // -------------------------------------------------------------------------
  private mapDoc(r: Row): BlueprintDoc {
    return {
      id: r.id,
      projectId: r.project_id,
      initiativeId: r.initiative_id ?? null,
      kind: r.kind as BlueprintKind,
      slug: r.slug,
      title: r.title,
      content: r.content,
      version: r.version,
      approvedVersion: r.approved_version ?? null,
      repoFilePath: r.repo_file_path ?? null,
      updatedBy: r.updated_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listBlueprintDocs(projectId: string, kind?: BlueprintKind): BlueprintDoc[] {
    const rows = kind
      ? (this.db
          .prepare('SELECT * FROM blueprint_docs WHERE project_id = ? AND kind = ? ORDER BY updated_at DESC')
          .all(projectId, kind) as Row[])
      : (this.db
          .prepare('SELECT * FROM blueprint_docs WHERE project_id = ? ORDER BY kind ASC, updated_at DESC')
          .all(projectId) as Row[]);
    return rows.map((r) => this.mapDoc(r));
  }

  getBlueprintDoc(id: string): BlueprintDoc | undefined {
    const row = this.db.prepare('SELECT * FROM blueprint_docs WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapDoc(row) : undefined;
  }

  getBlueprintDocBySlug(projectId: string, kind: BlueprintKind, slug: string): BlueprintDoc | undefined {
    const row = this.db
      .prepare('SELECT * FROM blueprint_docs WHERE project_id = ? AND kind = ? AND slug = ?')
      .get(projectId, kind, slug) as Row | undefined;
    return row ? this.mapDoc(row) : undefined;
  }

  /** The document that owns a file below the Blueprint directory. */
  getBlueprintDocByFile(projectId: string, file: string): BlueprintDoc | undefined {
    const row = this.db.prepare('SELECT * FROM blueprint_docs WHERE project_id = ? AND file_key = ?').get(projectId, blueprintFileKey(file)) as Row | undefined;
    return row ? this.mapDoc(row) : undefined;
  }

  /** Gives a document the file it is written to, unless that is another one's: then only its text cannot be approved. */
  private claimFile(doc: BlueprintDoc, approve: boolean): void {
    const file = blueprintFileOf(doc);
    const owner = this.getBlueprintDocByFile(doc.projectId, file);
    if (owner === undefined || owner.id === doc.id) {
      this.db.prepare('UPDATE blueprint_docs SET file_key = ? WHERE id = ?').run(blueprintFileKey(file), doc.id);
    } else {
      assert(!approve, 'DOC_PATH_TAKEN', `“${doc.title}” cannot be approved: its file ${file} belongs to “${owner.title}”`);
    }
  }

  upsertBlueprintDoc(input: {
    projectId: string;
    initiativeId?: string | null;
    kind: BlueprintKind;
    slug: string;
    title: string;
    content: string;
    summary?: string;
    authorId: string;
    approve?: boolean;
    repoFilePath?: string | null;
  }): BlueprintDoc {
    // TigerStyle: fail fast BEFORE SQLite ever holds an oversized memory.md.
    if (input.kind === 'memory') assertMemoryWithinCap(input.content);
    return tx(this.db, () => {
      const now = nowIso();
      const existing = this.getBlueprintDocBySlug(input.projectId, input.kind, input.slug);
      if (!existing) {
        assert(!isSingleDocKind(input.kind) || input.slug === input.kind, 'DOC_SLUG_FIXED', `A project has one ${input.kind} document, and its name is "${input.kind}"`);
        const file = blueprintFileOf({ kind: input.kind, slug: input.slug, repoFilePath: input.repoFilePath ?? null });
        const owner = this.getBlueprintDocByFile(input.projectId, file);
        assert(!owner, 'DOC_PATH_TAKEN', `Its file would be ${file}, which belongs to “${owner?.title}”. Choose another name.`);
        const id = newId('doc_');
        const approvedVersion = input.approve ? 1 : null;
        this.db
          .prepare(
            `INSERT INTO blueprint_docs
             (id, project_id, initiative_id, kind, slug, title, content, version, approved_version, repo_file_path, updated_by, created_at, updated_at, file_key)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.projectId,
            input.initiativeId ?? null,
            input.kind,
            input.slug,
            input.title.trim(),
            input.content,
            approvedVersion,
            input.repoFilePath ?? null,
            input.authorId,
            now,
            now,
            blueprintFileKey(file),
          );
        this.db
          .prepare(
            `INSERT INTO blueprint_versions (id, doc_id, version, content, summary, author_id, approved, created_at)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
          )
          .run(newId('ver_'), id, input.content, input.summary ?? 'Initial version', input.authorId, input.approve ? 1 : 0, now);
        this.db
          .prepare('INSERT INTO blueprint_fts (doc_id, project_id, title, content) VALUES (?, ?, ?, ?)')
          .run(id, input.projectId, input.title.trim(), input.content);
        this.syncApprovedFts(id);
        if (input.initiativeId) this.touchInitiative(input.initiativeId);
        return this.getBlueprintDoc(id)!;
      }

      const repoFilePath = input.repoFilePath !== undefined ? input.repoFilePath : existing.repoFilePath;
      this.claimFile({ ...existing, repoFilePath }, input.approve === true);
      const nextVersion = existing.version + 1;
      const approvedVersion = input.approve ? nextVersion : existing.approvedVersion;
      this.db
        .prepare(
          `UPDATE blueprint_docs
           SET title = ?, content = ?, version = ?, approved_version = ?, repo_file_path = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.title.trim(),
          input.content,
          nextVersion,
          approvedVersion,
          repoFilePath,
          input.authorId,
          now,
          existing.id,
        );
      this.db
        .prepare(
          `INSERT INTO blueprint_versions (id, doc_id, version, content, summary, author_id, approved, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId('ver_'),
          existing.id,
          nextVersion,
          input.content,
          input.summary ?? `Updated v${nextVersion}`,
          input.authorId,
          input.approve ? 1 : 0,
          now,
        );
      this.db.prepare('DELETE FROM blueprint_fts WHERE doc_id = ?').run(existing.id);
      this.db
        .prepare('INSERT INTO blueprint_fts (doc_id, project_id, title, content) VALUES (?, ?, ?, ?)')
        .run(existing.id, input.projectId, input.title.trim(), input.content);
      this.syncApprovedFts(existing.id);
      if (existing.initiativeId) this.touchInitiative(existing.initiativeId);
      return this.getBlueprintDoc(existing.id)!;
    });
  }

  approveBlueprintDoc(docId: string, version?: number): BlueprintDoc | undefined {
    return tx(this.db, () => {
      const doc = this.getBlueprintDoc(docId);
      if (!doc) return undefined;
      this.claimFile(doc, true);
      const target = version ?? doc.version;
      const exists = this.db.prepare('SELECT 1 FROM blueprint_versions WHERE doc_id = ? AND version = ?').get(docId, target);
      assert(exists, 'DOC_VERSION_NOT_FOUND', `Blueprint doc ${docId} has no version ${target}`);
      this.db.prepare('UPDATE blueprint_versions SET approved = 1 WHERE doc_id = ? AND version = ?').run(docId, target);
      this.db.prepare('UPDATE blueprint_docs SET approved_version = ?, updated_at = ? WHERE id = ?').run(target, nowIso(), docId);
      this.syncApprovedFts(docId);
      return this.getBlueprintDoc(docId);
    });
  }

  /** Re-index exactly the approved snapshot of one doc (or drop it when nothing is approved). */
  private syncApprovedFts(docId: string): void {
    this.db.prepare('DELETE FROM blueprint_approved_fts WHERE doc_id = ?').run(docId);
    const approved = this.getApprovedBlueprintContent(docId);
    if (!approved) return;
    this.db
      .prepare('INSERT INTO blueprint_approved_fts (doc_id, project_id, title, content) VALUES (?, ?, ?, ?)')
      .run(docId, approved.doc.projectId, approved.doc.title, approved.content);
  }

  /**
   * The exact approved snapshot (`blueprint_versions` at `approved_version`), never the draft head.
   * Agents, worker briefs and handoffs read Blueprint content ONLY through these approved accessors.
   */
  getApprovedBlueprintContent(docId: string): { doc: BlueprintDoc; version: number; content: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT d.*, v.content AS approved_content
         FROM blueprint_docs d
         JOIN blueprint_versions v ON v.doc_id = d.id AND v.version = d.approved_version
         WHERE d.id = ? AND d.approved_version IS NOT NULL`,
      )
      .get(docId) as Row | undefined;
    if (!row) return undefined;
    const doc = this.mapDoc(row);
    return { doc, version: row.approved_version, content: row.approved_content };
  }

  /** Approved docs with `content`/`version` replaced by the approved snapshot. Unapproved docs are omitted. */
  listApprovedBlueprintDocs(projectId: string, kind?: BlueprintKind): BlueprintDoc[] {
    const rows = this.db
      .prepare(
        `SELECT d.*, v.content AS approved_content
         FROM blueprint_docs d
         JOIN blueprint_versions v ON v.doc_id = d.id AND v.version = d.approved_version
         WHERE d.project_id = ? AND d.approved_version IS NOT NULL ${kind ? 'AND d.kind = ?' : ''}
         ORDER BY d.kind ASC, d.updated_at DESC`,
      )
      .all(...(kind ? [projectId, kind] : [projectId])) as Row[];
    return rows.map((r) => this.mapApprovedDoc(r));
  }

  getApprovedBlueprintDocBySlug(projectId: string, kind: BlueprintKind, slug: string): BlueprintDoc | undefined {
    const row = this.db
      .prepare(
        `SELECT d.*, v.content AS approved_content
         FROM blueprint_docs d
         JOIN blueprint_versions v ON v.doc_id = d.id AND v.version = d.approved_version
         WHERE d.project_id = ? AND d.kind = ? AND d.slug = ? AND d.approved_version IS NOT NULL`,
      )
      .get(projectId, kind, slug) as Row | undefined;
    return row ? this.mapApprovedDoc(row) : undefined;
  }

  private mapApprovedDoc(r: Row): BlueprintDoc {
    return { ...this.mapDoc(r), content: r.approved_content, version: r.approved_version };
  }

  /** Full-text search over approved snapshots only (agent-facing). */
  searchApprovedBlueprint(projectId: string, query: string, limit = 10): Array<{ docId: string; title: string; snippet: string }> {
    const sanitized = query.replace(/["'*^]/g, ' ').trim();
    if (!sanitized) return [];
    const rows = this.db
      .prepare(
        `SELECT doc_id, title, snippet(blueprint_approved_fts, 3, '«', '»', '…', 24) AS snippet
         FROM blueprint_approved_fts
         WHERE project_id = ? AND blueprint_approved_fts MATCH ?
         LIMIT ?`,
      )
      .all(projectId, sanitized, limit) as Row[];
    return rows.map((r) => ({ docId: r.doc_id, title: r.title, snippet: r.snippet }));
  }

  /** Record where a doc lives in the repo without minting a new content version. */
  setBlueprintRepoFilePath(docId: string, repoFilePath: string): BlueprintDoc | undefined {
    return tx(this.db, () => {
      const doc = this.getBlueprintDoc(docId);
      if (!doc) return undefined;
      this.claimFile({ ...doc, repoFilePath }, true);
      this.db.prepare('UPDATE blueprint_docs SET repo_file_path = ? WHERE id = ?').run(repoFilePath, docId);
      return this.getBlueprintDoc(docId);
    });
  }

  /** Records that the repo file of an approved doc is to be written. */
  queueBlueprintFile(docId: string, version: number): void {
    this.db
      .prepare(
        `INSERT INTO blueprint_file_outbox (doc_id, version, created_at) VALUES (?, ?, ?)
         ON CONFLICT (doc_id) DO UPDATE SET version = excluded.version, created_at = excluded.created_at`,
      )
      .run(docId, version, nowIso());
  }

  /** The repo file has this version (a newer one that is still to be written stays). */
  unqueueBlueprintFile(docId: string, version: number): void {
    this.db.prepare('DELETE FROM blueprint_file_outbox WHERE doc_id = ? AND version = ?').run(docId, version);
  }

  /** Docs of a project whose repo file is still to be written, with the approved version it was recorded for. */
  listQueuedBlueprintFiles(projectId: string): Array<{ docId: string; version: number }> {
    const rows = this.db
      .prepare(
        `SELECT o.doc_id, o.version FROM blueprint_file_outbox o
         JOIN blueprint_docs d ON d.id = o.doc_id WHERE d.project_id = ? ORDER BY o.created_at, o.doc_id`,
      )
      .all(projectId) as Row[];
    return rows.map((r) => ({ docId: r.doc_id, version: r.version }));
  }

  /** Whether any version of a doc, newest first, has a text like that. */
  hasBlueprintText(docId: string, matches: (content: string) => boolean): boolean {
    const rows = this.db.prepare('SELECT content FROM blueprint_versions WHERE doc_id = ? ORDER BY version DESC').iterate(docId) as Iterable<Row>;
    for (const r of rows) if (matches(r.content)) return true;
    return false;
  }

  listBlueprintVersions(docId: string): BlueprintVersion[] {
    const rows = this.db
      .prepare('SELECT * FROM blueprint_versions WHERE doc_id = ? ORDER BY version DESC')
      .all(docId) as Row[];
    return rows.map((r) => ({
      id: r.id,
      docId: r.doc_id,
      version: r.version,
      content: r.content,
      summary: r.summary,
      authorId: r.author_id,
      approved: Boolean(r.approved),
      createdAt: r.created_at,
    }));
  }

  searchBlueprint(projectId: string, query: string, limit = 10): Array<{ docId: string; title: string; snippet: string }> {
    const sanitized = query.replace(/["'*^]/g, ' ').trim();
    if (!sanitized) return [];
    const rows = this.db
      .prepare(
        `SELECT doc_id, title, snippet(blueprint_fts, 3, '«', '»', '…', 24) AS snippet
         FROM blueprint_fts
         WHERE project_id = ? AND blueprint_fts MATCH ?
         LIMIT ?`,
      )
      .all(projectId, sanitized, limit) as Row[];
    return rows.map((r) => ({ docId: r.doc_id, title: r.title, snippet: r.snippet }));
  }

  // Mockups
  saveMockup(input: {
    projectId: string;
    docId: string;
    slug: string;
    title: string;
    html: string;
    summary?: string;
    authorId: string;
    approved?: boolean;
  }): MockupScreen {
    if (!SCREEN_SLUG_RE.test(input.slug)) {
      throw new Error(`Invalid screen slug "${input.slug}". Use lowercase letters, numbers, and dashes.`);
    }
    const cleanHtml = validateMockupHtml(input.html);
    const latest = this.db
      .prepare('SELECT MAX(version) AS v FROM mockups WHERE doc_id = ? AND slug = ?')
      .get(input.docId, input.slug) as Row | undefined;
    const version = (latest?.v ?? 0) + 1;
    const id = newId('mkp_');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO mockups (id, project_id, doc_id, slug, title, html, version, approved, summary, author_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.docId,
        input.slug,
        input.title.trim(),
        cleanHtml,
        version,
        input.approved ? 1 : 0,
        input.summary ?? '',
        input.authorId,
        now,
      );
    return this.getMockup(id)!;
  }

  getMockup(id: string): MockupScreen | undefined {
    const r = this.db.prepare('SELECT * FROM mockups WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      id: r.id,
      projectId: r.project_id,
      docId: r.doc_id,
      slug: r.slug,
      title: r.title,
      html: r.html,
      version: r.version,
      approved: Boolean(r.approved),
      summary: r.summary,
      authorId: r.author_id,
      createdAt: r.created_at,
    };
  }

  listMockups(projectId: string, docId?: string): MockupScreen[] {
    const rows = docId
      ? (this.db
          .prepare(
            `SELECT m.* FROM mockups m
             JOIN (SELECT doc_id, slug, MAX(version) AS v FROM mockups WHERE doc_id = ? GROUP BY doc_id, slug) latest
             ON m.doc_id = latest.doc_id AND m.slug = latest.slug AND m.version = latest.v
             ORDER BY m.created_at ASC`,
          )
          .all(docId) as Row[])
      : (this.db
          .prepare(
            `SELECT m.* FROM mockups m
             JOIN (SELECT doc_id, slug, MAX(version) AS v FROM mockups WHERE project_id = ? GROUP BY doc_id, slug) latest
             ON m.doc_id = latest.doc_id AND m.slug = latest.slug AND m.version = latest.v
             ORDER BY m.created_at ASC`,
          )
          .all(projectId) as Row[]);
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      docId: r.doc_id,
      slug: r.slug,
      title: r.title,
      html: r.html,
      version: r.version,
      approved: Boolean(r.approved),
      summary: r.summary,
      authorId: r.author_id,
      createdAt: r.created_at,
    }));
  }

  approveMockup(id: string): MockupScreen | undefined {
    this.db.prepare('UPDATE mockups SET approved = 1 WHERE id = ?').run(id);
    return this.getMockup(id);
  }

  // -------------------------------------------------------------------------
  // Initiatives & Studio Messages
  // -------------------------------------------------------------------------
  private mapInitiative(r: Row): Initiative {
    const initiative = {
      id: r.id,
      projectId: r.project_id,
      title: r.title,
      intent: r.intent,
      status: r.status as InitiativeStatus,
      phase: InitiativePhaseSchema.safeParse(r.phase).data ?? 'scope',
      hasUi: Number(r.has_ui ?? 0) === 1,
      verificationOracle: r.verification_oracle ?? null,
      scopeBrief: parseValidated(ScopeBriefSchema, r.scope_brief_json),
      architectureDraft: parseValidated(ArchitectureDraftSchema, r.architecture_draft_json),
      deepen: parseJson<DeepenAnalysis | null>(r.deepen_json, null),
      challenge: parseJson<ChallengeReport | null>(r.challenge_json, null),
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
    return { ...initiative, planRevision: planRevision(initiative, this.listInitiativeDocs(initiative)) };
  }

  /** The documents an approval of the initiative approves. */
  listInitiativeDocs({ id, projectId }: Pick<Initiative, 'id' | 'projectId'>): Array<Pick<BlueprintDoc, 'id' | 'version'>> {
    const rows = this.db
      .prepare('SELECT id, version FROM blueprint_docs WHERE project_id = ? AND initiative_id = ? ORDER BY id')
      .all(projectId, id) as Row[];
    return rows.map((r) => ({ id: r.id, version: r.version }));
  }

  listInitiatives(projectId: string): Initiative[] {
    const rows = this.db
      .prepare('SELECT * FROM initiatives WHERE project_id = ? ORDER BY updated_at DESC')
      .all(projectId) as Row[];
    return rows.map((r) => this.mapInitiative(r));
  }

  getInitiative(id: string): Initiative | undefined {
    const r = this.db.prepare('SELECT * FROM initiatives WHERE id = ?').get(id) as Row | undefined;
    return r ? this.mapInitiative(r) : undefined;
  }

  createInitiative(input: {
    projectId: string;
    title: string;
    intent: string;
    verificationOracle?: string | null;
    phase?: InitiativePhase;
    hasUi?: boolean;
    scopeBrief?: ScopeBrief | null;
    architectureDraft?: ArchitectureDraft | null;
    createdBy?: string;
  }): Initiative {
    assertNonEmpty(input.title, 'INITIATIVE_TITLE', 'Initiative title');
    const id = newId('ini_');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO initiatives
         (id, project_id, title, intent, status, phase, has_ui, verification_oracle, scope_brief_json, architecture_draft_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'framing', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.title.trim(),
        input.intent.trim(),
        InitiativePhaseSchema.parse(input.phase ?? 'scope'),
        input.hasUi ? 1 : 0,
        input.verificationOracle ?? null,
        serializeValidated(ScopeBriefSchema, input.scopeBrief ?? null),
        serializeValidated(ArchitectureDraftSchema, input.architectureDraft ?? null),
        input.createdBy ?? 'human:local',
        now,
        now,
      );
    return this.getInitiative(id)!;
  }

  updateInitiative(
    id: string,
    patch: Partial<{
      title: string;
      intent: string;
      status: InitiativeStatus;
      phase: InitiativePhase;
      hasUi: boolean;
      verificationOracle: string | null;
      scopeBrief: ScopeBrief | null;
      architectureDraft: ArchitectureDraft | null;
      deepen: DeepenAnalysis | null;
      challenge: ChallengeReport | null;
    }>,
  ): Initiative | undefined {
    const existing = this.getInitiative(id);
    if (!existing) return undefined;
    this.db
      .prepare(
        `UPDATE initiatives
         SET title = ?, intent = ?, status = ?, phase = ?, has_ui = ?, verification_oracle = ?,
             scope_brief_json = ?, architecture_draft_json = ?, deepen_json = ?, challenge_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? existing.title,
        patch.intent ?? existing.intent,
        patch.status ?? existing.status,
        InitiativePhaseSchema.parse(patch.phase ?? existing.phase),
        (patch.hasUi ?? existing.hasUi) ? 1 : 0,
        patch.verificationOracle !== undefined ? patch.verificationOracle : existing.verificationOracle,
        serializeValidated(ScopeBriefSchema, patch.scopeBrief !== undefined ? patch.scopeBrief : existing.scopeBrief),
        serializeValidated(
          ArchitectureDraftSchema,
          patch.architectureDraft !== undefined ? patch.architectureDraft : existing.architectureDraft,
        ),
        JSON.stringify(patch.deepen !== undefined ? patch.deepen : existing.deepen),
        JSON.stringify(patch.challenge !== undefined ? patch.challenge : existing.challenge),
        laterThan(existing.updatedAt),
        id,
      );
    return this.getInitiative(id);
  }

  /** A document of the initiative has a new version: its plan is another one. */
  private touchInitiative(id: string): void {
    const existing = this.getInitiative(id);
    if (existing) this.db.prepare('UPDATE initiatives SET updated_at = ? WHERE id = ?').run(laterThan(existing.updatedAt), id);
  }

  appendStudioMessage(input: {
    projectId: string;
    initiativeId: string;
    authorId: string;
    authorKind: 'human' | 'agent' | 'system';
    authorName: string;
    role?: string | null;
    provider?: string | null;
    model?: string | null;
    text: string;
    meta?: Record<string, unknown>;
    /** Uploads the message takes, in order (see `AttachmentStore.claim`). */
    attachmentIds?: readonly string[];
  }): StudioMessage {
    return tx(this.db, () => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM studio_messages WHERE initiative_id = ?')
        .get(input.initiativeId) as Row;
      const seq = Number(row.m) + 1;
      const id = newId('msg_');
      const now = nowIso();
      this.db
        .prepare(
          `INSERT INTO studio_messages
           (id, project_id, initiative_id, seq, author_id, author_kind, author_name, role, provider, model, text, meta_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.initiativeId,
          seq,
          input.authorId,
          input.authorKind,
          input.authorName,
          input.role ?? null,
          input.provider ?? null,
          input.model ?? null,
          input.text,
          JSON.stringify(input.meta ?? {}),
          now,
        );
      this.db
        .prepare('INSERT INTO studio_messages_fts (message_id, project_id, initiative_id, text) VALUES (?, ?, ?, ?)')
        .run(id, input.projectId, input.initiativeId, input.text);
      this.db.prepare('UPDATE initiatives SET updated_at = ? WHERE id = ?').run(now, input.initiativeId);
      this.attachments.claim(input.attachmentIds ?? [], id);
      const message: StudioMessage = {
        id,
        projectId: input.projectId,
        initiativeId: input.initiativeId,
        seq,
        authorId: input.authorId,
        authorKind: input.authorKind,
        authorName: input.authorName,
        role: input.role ?? null,
        provider: input.provider ?? null,
        model: input.model ?? null,
        text: input.text,
        meta: input.meta ?? {},
        createdAt: now,
      };
      return this.attachments.fill([message])[0]!;
    });
  }

  /** An initiative's thread, oldest first. `{ pastedText: false }`: without pasted texts' bodies (for building prompts). */
  listStudioMessages(initiativeId: string, options: FillOptions = {}): StudioMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM studio_messages WHERE initiative_id = ? ORDER BY seq ASC')
      .all(initiativeId) as Row[];
    const messages = rows.map((r): StudioMessage => ({
      id: r.id,
      projectId: r.project_id,
      initiativeId: r.initiative_id,
      seq: r.seq,
      authorId: r.author_id,
      authorKind: r.author_kind,
      authorName: r.author_name,
      role: r.role ?? null,
      provider: r.provider ?? null,
      model: r.model ?? null,
      text: r.text,
      meta: parseJson<Record<string, unknown>>(r.meta_json, {}),
      createdAt: r.created_at,
    }));
    return this.attachments.fill(messages, options);
  }

  // -------------------------------------------------------------------------
  // Tasks (Plan & Build)
  // -------------------------------------------------------------------------
  private mapTask(r: Row): Task {
    return {
      id: r.id,
      projectId: r.project_id,
      initiativeId: r.initiative_id ?? null,
      title: r.title,
      description: r.description,
      track: r.track as TaskTrack,
      status: r.status as TaskStatus,
      acceptanceCriteria: parseJson<string[]>(r.acceptance_json, []),
      verificationOracle: r.verification_oracle ?? null,
      dependsOn: parseJson<string[]>(r.depends_on_json, []),
      branch: r.branch ?? null,
      worktreePath: r.worktree_path ?? null,
      prNumber: r.pr_number ?? null,
      prUrl: r.pr_url ?? null,
      ciStatus: r.ci_status,
      changedFiles: parseJson<string[]>(r.changed_files_json, []),
      verifications: parseJson<VerificationResult[]>(r.verifications_json, []),
      diffmap: parseJson<Diffmap | null>(r.diffmap_json, null),
      reviews: parseJson<ReviewVerdict[]>(r.reviews_json, []),
      headSha: r.head_sha ?? null,
      baseSha: r.base_sha ?? null,
      mergeIntent: parseValidated(MergeIntentSchema, r.merge_intent_json),
      mergeSteps: parseValidated(MergeStepSchema.array(), r.merge_steps_json) ?? [],
      blockedReason: r.blocked_reason ?? null,
      retryCount: r.retry_count ?? 0,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listTasks(projectId: string, status?: TaskStatus): Task[] {
    const rows = status
      ? (this.db
          .prepare('SELECT * FROM tasks WHERE project_id = ? AND status = ? ORDER BY updated_at DESC')
          .all(projectId, status) as Row[])
      : (this.db
          .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC')
          .all(projectId) as Row[]);
    return rows.map((r) => this.mapTask(r));
  }

  getTask(id: string): Task | undefined {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return r ? this.mapTask(r) : undefined;
  }

  createTask(input: {
    projectId: string;
    initiativeId?: string | null;
    title: string;
    description?: string;
    track?: TaskTrack;
    status?: TaskStatus;
    acceptanceCriteria?: string[];
    verificationOracle?: string | null;
    dependsOn?: string[];
    createdBy?: string;
  }): Task {
    assertNonEmpty(input.title, 'TASK_TITLE', 'Task title');
    const id = newId('tsk_');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO tasks
         (id, project_id, initiative_id, title, description, track, status, acceptance_json, verification_oracle, depends_on_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.initiativeId ?? null,
        input.title.trim(),
        input.description?.trim() ?? '',
        input.track ?? 'feature',
        input.status ?? 'ready',
        JSON.stringify(input.acceptanceCriteria ?? []),
        input.verificationOracle ?? null,
        JSON.stringify(input.dependsOn ?? []),
        input.createdBy ?? 'human:local',
        now,
        now,
      );
    return this.getTask(id)!;
  }

  updateTask(
    id: string,
    patch: Partial<
      Omit<Task, 'id' | 'projectId' | 'createdAt' | 'updatedAt' | 'createdBy' | 'mergeIntent' | 'mergeSteps'>
    >,
  ): Task | undefined {
    const cur = this.getTask(id);
    if (!cur) return undefined;
    // A base belongs to its head: a new head without one has none.
    const newHead = patch.headSha !== undefined && patch.headSha !== cur.headSha;
    this.db
      .prepare(
        `UPDATE tasks SET
         initiative_id = ?, title = ?, description = ?, track = ?, status = ?,
         acceptance_json = ?, verification_oracle = ?, depends_on_json = ?,
         branch = ?, worktree_path = ?, pr_number = ?, pr_url = ?, ci_status = ?,
         changed_files_json = ?, verifications_json = ?, diffmap_json = ?, reviews_json = ?,
         head_sha = ?, base_sha = ?, blocked_reason = ?, retry_count = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.initiativeId !== undefined ? patch.initiativeId : cur.initiativeId,
        patch.title ?? cur.title,
        patch.description ?? cur.description,
        patch.track ?? cur.track,
        patch.status ?? cur.status,
        JSON.stringify(patch.acceptanceCriteria ?? cur.acceptanceCriteria),
        patch.verificationOracle !== undefined ? patch.verificationOracle : cur.verificationOracle,
        JSON.stringify(patch.dependsOn ?? cur.dependsOn),
        patch.branch !== undefined ? patch.branch : cur.branch,
        patch.worktreePath !== undefined ? patch.worktreePath : cur.worktreePath,
        patch.prNumber !== undefined ? patch.prNumber : cur.prNumber,
        patch.prUrl !== undefined ? patch.prUrl : cur.prUrl,
        patch.ciStatus ?? cur.ciStatus,
        JSON.stringify(patch.changedFiles ?? cur.changedFiles),
        JSON.stringify(patch.verifications ?? cur.verifications),
        JSON.stringify(patch.diffmap !== undefined ? patch.diffmap : cur.diffmap),
        JSON.stringify(patch.reviews ?? cur.reviews),
        patch.headSha !== undefined ? patch.headSha : cur.headSha,
        patch.baseSha !== undefined ? patch.baseSha : newHead ? null : cur.baseSha,
        patch.blockedReason !== undefined ? patch.blockedReason : cur.blockedReason,
        patch.retryCount ?? cur.retryCount,
        nowIso(),
        id,
      );
    return this.getTask(id);
  }

  /** Records the base of a head from before bases were recorded. Changes nothing when either has changed since. */
  saveTaskBase(taskId: string, headSha: string, baseSha: string): void {
    this.db.prepare('UPDATE tasks SET base_sha = ? WHERE id = ? AND head_sha = ? AND base_sha IS NULL').run(baseSha, taskId, headSha);
  }

  /** Feedback the task's worker has not finished a turn with yet. */
  getOwedFeedback(taskId: string): OwedFeedback | null {
    return readOwedFeedback(this.db, taskId);
  }

  setOwedFeedback(taskId: string, owed: OwedFeedback | null): void {
    this.db.prepare('UPDATE tasks SET owed_feedback_json = ? WHERE id = ?').run(owed === null ? null : JSON.stringify(owed), taskId);
  }

  /** The merge that was begun for a task; null once its outcome is recorded. */
  setMergeIntent(taskId: string, intent: MergeIntent | null): void {
    this.db.prepare('UPDATE tasks SET merge_intent_json = ?, updated_at = ? WHERE id = ?').run(intent === null ? null : JSON.stringify(intent), nowIso(), taskId);
  }

  /** What is still to do after a task's merge, in order. */
  setMergeSteps(taskId: string, steps: readonly MergeStep[]): void {
    this.db.prepare('UPDATE tasks SET merge_steps_json = ?, updated_at = ? WHERE id = ?').run(steps.length === 0 ? null : JSON.stringify(steps), nowIso(), taskId);
  }

  /** Every task with a merge whose outcome is not recorded, or with steps left to do after one. */
  listUnsettledMerges(): Task[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE merge_intent_json IS NOT NULL OR merge_steps_json IS NOT NULL ORDER BY created_at ASC').all() as Row[];
    return rows.map((r) => this.mapTask(r));
  }

  deleteTask(id: string): boolean {
    return this.transaction(() => {
      const task = this.getTask(id);
      if (!task) return false;
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      this.diffs.prune(task.projectId);
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Sacred Inbox (Decisions, Sign-offs, Blockers ONLY)
  // -------------------------------------------------------------------------
  private mapInbox(r: Row): InboxItem {
    return {
      id: r.id,
      projectId: r.project_id,
      kind: r.kind as InboxKind,
      title: r.title,
      body: r.body,
      entityType: r.entity_type,
      entityId: r.entity_id,
      options: parseJson<InboxOption[]>(r.options_json, []),
      payload: this.parseInboxPayload(r.payload_json),
      status: r.status,
      chosenOption: r.chosen_option ?? null,
      resolutionNote: r.resolution_note ?? null,
      requestedBy: r.requested_by,
      resolvedBy: r.resolved_by ?? null,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at ?? null,
    };
  }

  private parseInboxPayload(raw: string | null | undefined): InboxPayload | null {
    if (!raw) return null;
    const parsed = InboxPayloadSchema.safeParse(parseJson<unknown>(raw, null));
    return parsed.success ? parsed.data : null;
  }

  listInbox(projectId: string, includeResolved = false): InboxItem[] {
    const rows = includeResolved
      ? (this.db
          .prepare('SELECT * FROM inbox_items WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Row[])
      : (this.db
          .prepare("SELECT * FROM inbox_items WHERE project_id = ? AND status = 'open' ORDER BY created_at DESC")
          .all(projectId) as Row[]);
    return rows.map((r) => this.mapInbox(r));
  }

  getInboxItem(id: string): InboxItem | undefined {
    const r = this.db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id) as Row | undefined;
    return r ? this.mapInbox(r) : undefined;
  }

  createInboxItem(input: {
    projectId: string;
    kind: InboxKind;
    title: string;
    body: string;
    entityType: InboxItem['entityType'];
    entityId: string;
    options?: InboxOption[];
    payload?: InboxPayload | null;
    requestedBy: string;
  }): InboxItem {
    const id = newId('ibx_');
    const now = nowIso();
    const payload = input.payload ? InboxPayloadSchema.parse(input.payload) : null;
    this.db
      .prepare(
        `INSERT INTO inbox_items
         (id, project_id, kind, title, body, entity_type, entity_id, options_json, payload_json, status, requested_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.kind,
        input.title.trim(),
        input.body,
        input.entityType,
        input.entityId,
        JSON.stringify(input.options ?? []),
        payload ? JSON.stringify(payload) : null,
        input.requestedBy,
        now,
      );
    return this.getInboxItem(id)!;
  }

  resolveInboxItem(
    id: string,
    input: { status?: 'resolved' | 'dismissed'; chosenOption?: string | null; note?: string | null; resolvedBy?: string },
  ): InboxItem | undefined {
    const cur = this.getInboxItem(id);
    if (!cur) return undefined;
    // Only an OPEN item can be resolved; a resolved/dismissed item is immutable history.
    const res = this.db
      .prepare(
        `UPDATE inbox_items
         SET status = ?, chosen_option = ?, resolution_note = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(
        input.status ?? 'resolved',
        input.chosenOption ?? null,
        input.note ?? null,
        input.resolvedBy ?? 'human:local',
        nowIso(),
        id,
      );
    assert(Number(res.changes) === 1, 'INBOX_NOT_OPEN', `Inbox item ${id} is already ${cur.status}`);
    return this.getInboxItem(id);
  }

  // -------------------------------------------------------------------------
  // Agent Sessions, Context Items, Context Vault
  // -------------------------------------------------------------------------
  private mapSession(r: Row): AgentSessionRow {
    return {
      id: r.id,
      projectId: r.project_id,
      agentRole: r.agent_role,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      provider: r.provider as ProviderKind,
      model: r.model,
      tier: r.tier as RuntimeTier,
      modelWindow: r.model_window,
      handoffThreshold: r.handoff_threshold,
      epoch: r.epoch,
      handoffCount: r.handoff_count,
      externalSessionId: r.external_session_id ?? null,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  createSession(input: {
    projectId: string;
    agentRole: string;
    scopeType: string;
    scopeId: string;
    provider: ProviderKind;
    model: string;
    tier: RuntimeTier;
    modelWindow?: number;
    handoffThreshold?: number;
  }): AgentSessionRow {
    const id = newId('ses_');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO agent_sessions
         (id, project_id, agent_role, scope_type, scope_id, provider, model, tier, model_window, handoff_threshold, epoch, handoff_count, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'active', ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.agentRole,
        input.scopeType,
        input.scopeId,
        input.provider,
        input.model,
        input.tier,
        input.modelWindow ?? 200_000,
        input.handoffThreshold ?? 0.65,
        now,
        now,
      );
    return this.getSession(id)!;
  }

  getSession(id: string): AgentSessionRow | undefined {
    const r = this.db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(id) as Row | undefined;
    return r ? this.mapSession(r) : undefined;
  }

  findSession(projectId: string, scopeType: string, scopeId: string, agentRole: string): AgentSessionRow | undefined {
    const r = this.db
      .prepare(
        `SELECT * FROM agent_sessions
         WHERE project_id = ? AND scope_type = ? AND scope_id = ? AND agent_role = ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(projectId, scopeType, scopeId, agentRole) as Row | undefined;
    return r ? this.mapSession(r) : undefined;
  }

  listSessions(projectId: string): AgentSessionRow[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_sessions WHERE project_id = ? ORDER BY updated_at DESC')
      .all(projectId) as Row[];
    return rows.map((r) => this.mapSession(r));
  }

  updateSession(
    id: string,
    patch: Partial<{
      provider: ProviderKind;
      model: string;
      tier: RuntimeTier;
      modelWindow: number;
      handoffThreshold: number;
      epoch: number;
      handoffCount: number;
      externalSessionId: string | null;
      status: string;
    }>,
  ): AgentSessionRow | undefined {
    const cur = this.getSession(id);
    if (!cur) return undefined;
    this.db
      .prepare(
        `UPDATE agent_sessions
         SET provider = ?, model = ?, tier = ?, model_window = ?, handoff_threshold = ?, epoch = ?, handoff_count = ?, external_session_id = ?, status = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.provider ?? cur.provider,
        patch.model ?? cur.model,
        patch.tier ?? cur.tier,
        patch.modelWindow ?? cur.modelWindow,
        patch.handoffThreshold ?? cur.handoffThreshold,
        patch.epoch ?? cur.epoch,
        patch.handoffCount ?? cur.handoffCount,
        patch.externalSessionId !== undefined ? patch.externalSessionId : cur.externalSessionId,
        patch.status ?? cur.status,
        nowIso(),
        id,
      );
    return this.getSession(id);
  }

  addContextItem(input: {
    sessionId: string;
    category: Exclude<ContextCategory, 'free'>;
    label: string;
    preview: string;
    content: string;
    tokens: number;
    pinned?: boolean;
    vaultHandle?: string | null;
    filePath?: string | null;
    epoch: number;
  }): ContextItem & { content: string } {
    const id = newId('ctx_');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO context_items
         (id, session_id, category, label, preview, content, tokens, pinned, pruned, vault_handle, file_path, epoch, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.category,
        input.label,
        input.preview,
        input.content,
        input.tokens,
        input.pinned ? 1 : 0,
        input.vaultHandle ?? null,
        input.filePath ?? null,
        input.epoch,
        now,
      );
    return {
      id,
      sessionId: input.sessionId,
      category: input.category,
      label: input.label,
      preview: input.preview,
      content: input.content,
      tokens: input.tokens,
      pinned: Boolean(input.pinned),
      pruned: false,
      vaultHandle: input.vaultHandle ?? null,
      filePath: input.filePath ?? null,
      epoch: input.epoch,
      createdAt: now,
    };
  }

  listContextItems(sessionId: string, epoch?: number): Array<ContextItem & { content: string }> {
    const rows = epoch !== undefined
      ? (this.db
          .prepare('SELECT * FROM context_items WHERE session_id = ? AND epoch = ? ORDER BY created_at ASC')
          .all(sessionId, epoch) as Row[])
      : (this.db
          .prepare('SELECT * FROM context_items WHERE session_id = ? ORDER BY created_at ASC')
          .all(sessionId) as Row[]);
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      category: r.category,
      label: r.label,
      preview: r.preview,
      content: r.content,
      tokens: r.tokens,
      pinned: Boolean(r.pinned),
      pruned: Boolean(r.pruned),
      vaultHandle: r.vault_handle ?? null,
      filePath: r.file_path ?? null,
      epoch: r.epoch,
      createdAt: r.created_at,
    }));
  }

  setContextItemPin(itemId: string, pinned: boolean): void {
    this.db.prepare('UPDATE context_items SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, itemId);
  }

  pruneContextItem(itemId: string, replacementPreview: string, newTokens: number): void {
    this.db
      .prepare('UPDATE context_items SET pruned = 1, preview = ?, content = ?, tokens = ? WHERE id = ?')
      .run(replacementPreview, replacementPreview, newTokens, itemId);
  }

  putVaultEntry(input: {
    projectId: string;
    sessionId?: string | null;
    sourceTool: string;
    label: string;
    summary: string;
    rawContent: string;
  }): VaultEntry {
    const handle = newId('vlt_');
    const now = nowIso();
    const byteLength = Buffer.byteLength(input.rawContent, 'utf8');
    tx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO context_vault (handle, project_id, session_id, source_tool, label, summary, raw_content, byte_length, created_at, side_chat_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          handle,
          input.projectId,
          input.sessionId ?? null,
          input.sourceTool,
          input.label,
          input.summary,
          input.rawContent,
          byteLength,
          now,
          input.sessionId ? this.sideChatOf(input.sessionId) : null,
        );
      this.db
        .prepare('INSERT INTO context_vault_fts (handle, project_id, label, raw_content) VALUES (?, ?, ?, ?)')
        .run(handle, input.projectId, input.label, input.rawContent);
    });
    return {
      handle,
      projectId: input.projectId,
      sessionId: input.sessionId ?? null,
      sourceTool: input.sourceTool,
      label: input.label,
      summary: input.summary,
      rawContent: input.rawContent,
      byteLength,
      createdAt: now,
    };
  }

  /** The side chat a session answers in; null for every other session. */
  sideChatOf(sessionId: string): string | null {
    const session = this.getSession(sessionId);
    return session?.scopeType === 'side_chat' ? session.scopeId : null;
  }

  /** An entry the asking session may read: its project's, less those of (other) side chats. */
  getVaultEntry(handle: string, asking: VaultReader): VaultEntry | undefined {
    const r = this.db
      .prepare('SELECT * FROM context_vault WHERE handle = ? AND project_id = ? AND (side_chat_id IS NULL OR side_chat_id = ?)')
      .get(handle, asking.projectId, asking.sideChatId) as Row | undefined;
    if (!r) return undefined;
    return {
      handle: r.handle,
      projectId: r.project_id,
      sessionId: r.session_id ?? null,
      sourceTool: r.source_tool,
      label: r.label,
      summary: r.summary,
      rawContent: r.raw_content,
      byteLength: r.byte_length,
      createdAt: r.created_at,
    };
  }

  /** Full-text search over the entries the asking session may read (see `getVaultEntry`). */
  searchVault(asking: VaultReader, query: string, limit = 8): Array<{ handle: string; label: string; snippet: string }> {
    const sanitized = query.replace(/["'*^]/g, ' ').trim();
    if (!sanitized) return [];
    const rows = this.db
      .prepare(
        `SELECT v.handle, v.label, snippet(context_vault_fts, 3, '«', '»', '…', 24) AS snippet
         FROM context_vault_fts JOIN context_vault v ON v.handle = context_vault_fts.handle
         WHERE v.project_id = ? AND (v.side_chat_id IS NULL OR v.side_chat_id = ?) AND context_vault_fts MATCH ?
         LIMIT ?`,
      )
      .all(asking.projectId, asking.sideChatId, sanitized, limit) as Row[];
    return rows.map((r) => ({ handle: r.handle, label: r.label, snippet: r.snippet }));
  }

  // -------------------------------------------------------------------------
  // Local Zero-Telemetry Observability
  // -------------------------------------------------------------------------
  recordObs(input: Omit<ObsEvent, 'id' | 'createdAt'>): ObsEvent {
    const id = newId('obs_');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO obs_events
         (id, project_id, session_id, kind, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, duration_ms, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.sessionId,
        input.kind,
        input.provider,
        input.model,
        input.inputTokens,
        input.outputTokens,
        input.cacheReadTokens,
        input.cacheWriteTokens,
        input.costUsd,
        input.durationMs,
        JSON.stringify(input.meta ?? {}),
        now,
      );
    return { ...input, id, createdAt: now };
  }

  getObservabilitySummary(projectId: string): ProjectObservabilitySummary {
    const agg = this.db
      .prepare(
        `SELECT
           COUNT(CASE WHEN kind = 'turn' THEN 1 END) AS turns,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cost_usd), 0) AS cost_usd,
           COUNT(CASE WHEN kind = 'handoff' THEN 1 END) AS handoffs
         FROM obs_events WHERE project_id = ?`,
      )
      .get(projectId) as Row;

    const pruneRows = this.db
      .prepare("SELECT meta_json FROM obs_events WHERE project_id = ? AND kind = 'prune'")
      .all(projectId) as Row[];
    let prunedTokensTotal = 0;
    for (const r of pruneRows) {
      const m = parseJson<Record<string, unknown>>(r.meta_json, {});
      if (typeof m.tokensSaved === 'number') prunedTokensTotal += m.tokensSaved;
    }

    const reviewRows = this.db
      .prepare("SELECT meta_json FROM obs_events WHERE project_id = ? AND kind = 'review'")
      .all(projectId) as Row[];
    const reviewCatchesByFamily: Record<string, number> = {};
    for (const r of reviewRows) {
      const m = parseJson<Record<string, unknown>>(r.meta_json, {});
      const family = typeof m.family === 'string' ? m.family : 'unknown';
      const findings = typeof m.findingsCount === 'number' ? m.findingsCount : 0;
      reviewCatchesByFamily[family] = (reviewCatchesByFamily[family] ?? 0) + findings;
    }

    const byProviderRows = this.db
      .prepare(
        `SELECT
           COALESCE(provider, 'unknown') AS provider,
           COUNT(CASE WHEN kind = 'turn' THEN 1 END) AS turns,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM obs_events
         WHERE project_id = ? AND provider IS NOT NULL
         GROUP BY provider`,
      )
      .all(projectId) as Row[];

    const totalInput = Number(agg.input_tokens ?? 0);
    const totalCacheRead = Number(agg.cache_read_tokens ?? 0);
    const denom = totalInput + totalCacheRead;

    return {
      totalTurns: Number(agg.turns ?? 0),
      totalInputTokens: totalInput,
      totalOutputTokens: Number(agg.output_tokens ?? 0),
      totalCacheReadTokens: totalCacheRead,
      cacheHitRatio: denom > 0 ? totalCacheRead / denom : 0,
      totalCostUsd: Number(agg.cost_usd ?? 0),
      handoffCount: Number(agg.handoffs ?? 0),
      prunedTokensTotal,
      reviewCatchesByFamily,
      byProvider: byProviderRows.map((r) => ({
        provider: r.provider,
        turns: Number(r.turns),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        cacheReadTokens: Number(r.cache_read_tokens),
        costUsd: Number(r.cost_usd),
      })),
    };
  }
}
