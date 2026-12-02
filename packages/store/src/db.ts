import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { blueprintFileKey, blueprintFileOf, isSingleDocKind, type BlueprintKind } from '#shared';

export type Db = DatabaseSync;

export function newId(prefix: string): string {
  return `${prefix}${crypto.randomBytes(6).toString('hex')}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Now, or just after `previous` where the clock has not moved on: so two states of a record always have an order. */
export function laterThan(previous: string): string {
  const now = Date.now();
  const before = Date.parse(previous);
  return new Date(before >= now ? before + 1 : now).toISOString();
}

/** Runs `fn` atomically. Inside another `tx` it becomes a savepoint, so it still rolls back on its own. */
export function tx<T>(db: Db, fn: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT al_nested' : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? 'RELEASE al_nested' : 'COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec(nested ? 'ROLLBACK TO al_nested; RELEASE al_nested' : 'ROLLBACK');
    } catch {
      // ignore rollback failure when already rolled back
    }
    throw err;
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  repo_path TEXT NOT NULL,
  github_repo TEXT,
  icon TEXT NOT NULL DEFAULT 'layers',
  color TEXT NOT NULL DEFAULT 'neutral',
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blueprint_docs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  initiative_id TEXT,
  kind TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  approved_version INTEGER,
  repo_file_path TEXT,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- The file it is written to (see "blueprintFileKey"), unique in its project; null where another document owns it.
  file_key TEXT,
  UNIQUE(project_id, kind, slug)
);

CREATE TABLE IF NOT EXISTS blueprint_versions (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES blueprint_docs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  author_id TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(doc_id, version)
);

CREATE VIRTUAL TABLE IF NOT EXISTS blueprint_fts USING fts5(
  doc_id UNINDEXED,
  project_id UNINDEXED,
  title,
  content
);

-- Search index over the APPROVED snapshot of each doc only; agents never see draft heads.
CREATE VIRTUAL TABLE IF NOT EXISTS blueprint_approved_fts USING fts5(
  doc_id UNINDEXED,
  project_id UNINDEXED,
  title,
  content
);

-- Approved docs whose repo file may not have that version yet; a row is written with the approval it belongs to.
CREATE TABLE IF NOT EXISTS blueprint_file_outbox (
  doc_id TEXT PRIMARY KEY REFERENCES blueprint_docs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mockups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL REFERENCES blueprint_docs(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  html TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  approved INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  author_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(doc_id, slug, version)
);

CREATE TABLE IF NOT EXISTS initiatives (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'framing',
  phase TEXT NOT NULL DEFAULT 'scope',
  has_ui INTEGER NOT NULL DEFAULT 0,
  verification_oracle TEXT,
  scope_brief_json TEXT,
  architecture_draft_json TEXT,
  deepen_json TEXT,
  challenge_json TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  initiative_id TEXT NOT NULL REFERENCES initiatives(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_name TEXT NOT NULL,
  role TEXT,
  provider TEXT,
  model TEXT,
  text TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(initiative_id, seq)
);

CREATE VIRTUAL TABLE IF NOT EXISTS studio_messages_fts USING fts5(
  message_id UNINDEXED,
  project_id UNINDEXED,
  initiative_id UNINDEXED,
  text
);

-- Questions to one role beside an initiative's thread. "title" is empty until the first question names it.
CREATE TABLE IF NOT EXISTS side_chats (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  initiative_id TEXT NOT NULL REFERENCES initiatives(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS side_chat_messages (
  id TEXT PRIMARY KEY,
  side_chat_id TEXT NOT NULL REFERENCES side_chats(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  author_kind TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  text TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(side_chat_id, seq)
);

-- Uploaded files, images and pasted texts. The bytes are a file named by the id; message_id is set once a message
-- (studio_messages or side_chat_messages) takes it, with its place among that message's attachments.
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  line_count INTEGER,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  message_id TEXT,
  position INTEGER,
  claimed_at TEXT,
  -- When a browser last said it still holds this upload; an unclaimed one expires counting from this or created_at.
  kept_at TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  initiative_id TEXT REFERENCES initiatives(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  track TEXT NOT NULL DEFAULT 'feature',
  status TEXT NOT NULL DEFAULT 'backlog',
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  verification_oracle TEXT,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  branch TEXT,
  worktree_path TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  ci_status TEXT NOT NULL DEFAULT 'none',
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  verifications_json TEXT NOT NULL DEFAULT '[]',
  diffmap_json TEXT,
  reviews_json TEXT NOT NULL DEFAULT '[]',
  blocked_reason TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  chosen_option TEXT,
  resolution_note TEXT,
  requested_by TEXT NOT NULL,
  resolved_by TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_role TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  tier TEXT NOT NULL,
  model_window INTEGER NOT NULL DEFAULT 200000,
  handoff_threshold REAL NOT NULL DEFAULT 0.65,
  epoch INTEGER NOT NULL DEFAULT 1,
  handoff_count INTEGER NOT NULL DEFAULT 0,
  external_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_items (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  label TEXT NOT NULL,
  preview TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  tokens INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  pruned INTEGER NOT NULL DEFAULT 0,
  vault_handle TEXT,
  file_path TEXT,
  epoch INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_vault (
  handle TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT,
  source_tool TEXT NOT NULL,
  label TEXT NOT NULL,
  summary TEXT NOT NULL,
  raw_content TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  -- The side chat whose session captured it: only that side chat's sessions may read it.
  side_chat_id TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS context_vault_fts USING fts5(
  handle UNINDEXED,
  project_id UNINDEXED,
  label,
  raw_content
);

CREATE TABLE IF NOT EXISTS obs_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT,
  kind TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- What happened in a task's runs. "seq" counts 1, 2, 3… per task; the newest 5,000 are kept.
CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  run INTEGER NOT NULL,
  at TEXT NOT NULL,
  level TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(task_id, seq)
);

-- Human comments on lines of a task's diff, bound to the commit they were written on.
CREATE TABLE IF NOT EXISTS review_comments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  head_sha TEXT NOT NULL,
  file TEXT NOT NULL,
  side TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  excerpt TEXT NOT NULL,
  body TEXT NOT NULL,
  author_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  sent_run INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The diff of a commit pair, rendered once. Nothing ever changes a row.
CREATE TABLE IF NOT EXISTS diff_pairs (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  truncated INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, base_sha, head_sha)
);

CREATE TABLE IF NOT EXISTS diff_files (
  pair_id INTEGER NOT NULL REFERENCES diff_pairs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  path TEXT NOT NULL,
  old_path TEXT,
  status TEXT NOT NULL,
  additions INTEGER NOT NULL,
  deletions INTEGER NOT NULL,
  is_binary INTEGER NOT NULL,
  too_large INTEGER NOT NULL,
  patch BLOB NOT NULL,
  PRIMARY KEY (pair_id, position)
);

-- What belongs to a deleted record goes with it, also when the record goes with its initiative or project. Index tables
-- cannot have foreign keys. A project's index rows go first, so what cascades from it finds nothing left to look for.
CREATE TRIGGER IF NOT EXISTS projects_deleted BEFORE DELETE ON projects BEGIN
  DELETE FROM context_vault_fts WHERE project_id = OLD.id;
  DELETE FROM blueprint_fts WHERE project_id = OLD.id;
  DELETE FROM blueprint_approved_fts WHERE project_id = OLD.id;
  DELETE FROM studio_messages_fts WHERE project_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS initiatives_deleted AFTER DELETE ON initiatives BEGIN
  DELETE FROM agent_sessions WHERE scope_type = 'initiative' AND scope_id = OLD.id;
  DELETE FROM studio_messages_fts WHERE initiative_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS side_chats_deleted AFTER DELETE ON side_chats BEGIN
  DELETE FROM agent_sessions WHERE scope_type = 'side_chat' AND scope_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS agent_sessions_deleted AFTER DELETE ON agent_sessions BEGIN
  DELETE FROM context_vault_fts WHERE handle IN (SELECT handle FROM context_vault WHERE session_id = OLD.id);
  DELETE FROM context_vault WHERE session_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS blueprint_docs_deleted AFTER DELETE ON blueprint_docs BEGIN
  DELETE FROM blueprint_fts WHERE doc_id = OLD.id;
  DELETE FROM blueprint_approved_fts WHERE doc_id = OLD.id;
END;

CREATE INDEX IF NOT EXISTS idx_review_comments_task ON review_comments(task_id, status);
CREATE INDEX IF NOT EXISTS idx_blueprint_project ON blueprint_docs(project_id, kind);
CREATE INDEX IF NOT EXISTS idx_initiatives_project ON initiatives(project_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_messages_init ON studio_messages(initiative_id, seq);
CREATE INDEX IF NOT EXISTS idx_side_chats_project ON side_chats(project_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_inbox_project ON inbox_items(project_id, status);
CREATE INDEX IF NOT EXISTS idx_context_vault_session ON context_vault(session_id);
CREATE INDEX IF NOT EXISTS idx_context_items_session ON context_items(session_id, epoch, pruned);
CREATE INDEX IF NOT EXISTS idx_obs_project ON obs_events(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
`;

/** How long a statement waits for another connection's lock before it fails with `database is locked`. */
const BUSY_TIMEOUT_MS = 5000;
/** SQLite's result code for a database another connection has locked. */
const SQLITE_BUSY = 5;

/** Runs `fn`, again every 20 ms while it fails with SQLITE_BUSY, for up to `totalMs`; then its error is thrown. */
function retryWhileBusy(fn: () => void, totalMs: number): void {
  const end = Date.now() + totalMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fn();
      return;
    } catch (err) {
      if ((err as { errcode?: number }).errcode !== SQLITE_BUSY || Date.now() >= end) throw err;
      Atomics.wait(pause, 0, 0, 20); // a synchronous pause: opening the database is synchronous
    }
  }
}

export function openDatabase(dbPath: string): Db {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  // First, before anything that takes a lock (`journal_mode` on a new file does): servers that open one database at the
  // same moment wait for each other instead of failing with `database is locked`.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  // Switching a new file to WAL upgrades a read lock to a write lock, and SQLite answers a busy upgrade at once instead
  // of waiting (so two connections cannot wait for each other): it is tried again, for up to BUSY_TIMEOUT_MS.
  retryWhileBusy(() => db.exec('PRAGMA journal_mode = WAL;'), BUSY_TIMEOUT_MS);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA synchronous = NORMAL;');
  // The schema and every migration in one write transaction: of servers that start together, one sets the database up
  // and the others then find it set up (each step checks before it changes anything).
  tx(db, () => {
    const hadApprovedFts = tableExists(db, 'blueprint_approved_fts');
    db.exec(SCHEMA_SQL);
    migrate(db, { backfillApprovedFts: !hadApprovedFts });
  });
  return db;
}

function tableExists(db: Db, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) !== undefined;
}

/** True when the column was added just now. */
function ensureColumn(db: Db, table: string, column: string, ddl: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  return true;
}

/**
 * Gives each Blueprint file to one document. Of several an earlier build let share it: the one Import has been
 * writing into (named exactly like the file), else the one that was written to the repo, else the oldest.
 */
function claimBlueprintFiles(db: Db): void {
  const docs = db.prepare('SELECT id, project_id, kind, slug, repo_file_path FROM blueprint_docs ORDER BY created_at, id').all() as Array<{
    id: string;
    project_id: string;
    kind: BlueprintKind;
    slug: string;
    repo_file_path: string | null;
  }>;
  const claims = new Map<string, typeof docs>();
  const keyOf = (d: (typeof docs)[number]) => blueprintFileKey(blueprintFileOf({ kind: d.kind, slug: d.slug, repoFilePath: d.repo_file_path }));
  for (const d of docs) {
    const file = `${d.project_id} ${keyOf(d)}`;
    claims.set(file, [...(claims.get(file) ?? []), d]);
  }
  for (const sharing of claims.values()) {
    const { kind } = sharing[0]!;
    const file = keyOf(sharing[0]!);
    const named = (slug: string) => (isSingleDocKind(kind) ? slug === kind : `${kind}/${slug}.md` === file);
    const owner = sharing.find((d) => named(d.slug)) ?? sharing.find((d) => d.repo_file_path !== null) ?? sharing[0]!;
    db.prepare('UPDATE blueprint_docs SET file_key = ?, slug = ? WHERE id = ?').run(file, isSingleDocKind(kind) ? kind : owner.slug, owner.id);
  }
  db.exec('DELETE FROM blueprint_file_outbox WHERE doc_id IN (SELECT id FROM blueprint_docs WHERE file_key IS NULL)');
}

/** Additive, idempotent migrations for databases created by earlier builds. Run inside `openDatabase`'s transaction. */
function migrate(db: Db, opts: { backfillApprovedFts: boolean }): void {
  ensureColumn(db, 'tasks', 'head_sha', 'head_sha TEXT');
  ensureColumn(db, 'tasks', 'base_sha', 'base_sha TEXT');
  ensureColumn(db, 'review_comments', 'base_sha', "base_sha TEXT NOT NULL DEFAULT ''");
  tx(db, () => {
    if (!ensureColumn(db, 'review_comments', 'first_sent_run', 'first_sent_run INTEGER')) return;
    // What an earlier build recorded as sent was sent.
    db.exec('UPDATE review_comments SET first_sent_run = sent_run WHERE sent_run IS NOT NULL');
  });
  ensureColumn(db, 'tasks', 'owed_feedback_json', 'owed_feedback_json TEXT');
  ensureColumn(db, 'tasks', 'merge_intent_json', 'merge_intent_json TEXT');
  ensureColumn(db, 'tasks', 'merge_steps_json', 'merge_steps_json TEXT');
  ensureColumn(db, 'inbox_items', 'payload_json', 'payload_json TEXT');
  ensureColumn(db, 'attachments', 'kept_at', 'kept_at TEXT');
  // Studio pipeline (scope → architecture → design → build).
  ensureColumn(db, 'initiatives', 'phase', "phase TEXT NOT NULL DEFAULT 'scope'");
  ensureColumn(db, 'initiatives', 'has_ui', 'has_ui INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'initiatives', 'scope_brief_json', 'scope_brief_json TEXT');
  ensureColumn(db, 'initiatives', 'architecture_draft_json', 'architecture_draft_json TEXT');
  tx(db, () => {
    if (!ensureColumn(db, 'context_vault', 'side_chat_id', 'side_chat_id TEXT')) return;
    db.exec(`
      UPDATE context_vault SET side_chat_id =
        (SELECT s.scope_id FROM agent_sessions s WHERE s.id = context_vault.session_id AND s.scope_type = 'side_chat');
      -- Only side chats were ever deleted with their sessions, and left their entries behind.
      DELETE FROM context_vault WHERE session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM agent_sessions);
      DELETE FROM context_vault_fts WHERE handle NOT IN (SELECT handle FROM context_vault);
      DELETE FROM blueprint_fts WHERE doc_id NOT IN (SELECT id FROM blueprint_docs);
      DELETE FROM blueprint_approved_fts WHERE doc_id NOT IN (SELECT id FROM blueprint_docs);
      DELETE FROM studio_messages_fts WHERE message_id NOT IN (SELECT id FROM studio_messages);
    `);
  });
  tx(db, () => {
    if (ensureColumn(db, 'blueprint_docs', 'file_key', 'file_key TEXT')) claimBlueprintFiles(db);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_blueprint_file ON blueprint_docs(project_id, file_key)');
  });
  if (opts.backfillApprovedFts) {
    db.exec(`
      INSERT INTO blueprint_approved_fts (doc_id, project_id, title, content)
      SELECT d.id, d.project_id, d.title, v.content
      FROM blueprint_docs d
      JOIN blueprint_versions v ON v.doc_id = d.id AND v.version = d.approved_version
      WHERE d.approved_version IS NOT NULL
    `);
  }
}
