import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ATTACHMENT_LIMITS, assert, type AttachmentKind, type MessageAttachment } from '#shared';
import { nowIso, tx, type Db } from './db.ts';

type Row = Record<string, any>;

/** An upload's `<id>.part` file is removed once it is this old (an upload cut short). No other file a row does not name is. */
export const STRAY_FILE_AGE_MS = 60 * 60 * 1000;

/** The name of an upload's file while it is being written: `<uuid>.part`. */
const PART_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;

/** An attachment's row. */
export interface AttachmentRecord {
  id: string;
  kind: AttachmentKind;
  name: string;
  mimeType: string;
  sizeBytes: number;
  lineCount: number | null;
  sha256: string;
  createdAt: string;
  messageId: string | null;
  position: number | null;
  claimedAt: string | null;
  /** When a browser last said it still holds this upload (`keep`); null if never. */
  keptAt: string | null;
}

/**
 * The name a file is kept under: what follows the last `/` or `\`, without control characters (U+0000–U+001F, U+007F),
 * trimmed, at most `maxNameChars` characters with the extension kept. Null when nothing is left.
 */
export function sanitizeAttachmentName(raw: string, maxChars: number = ATTACHMENT_LIMITS.maxNameChars): string | null {
  const base = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
  const name = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const chars = Array.from(name);
  if (chars.length === 0) return null;
  if (chars.length <= maxChars) return name;
  const dot = chars.lastIndexOf('.');
  const ext = dot > 0 ? chars.slice(dot) : [];
  if (ext.length === 0 || ext.length >= maxChars) return chars.slice(0, maxChars).join('');
  return [...chars.slice(0, maxChars - ext.length), ...ext].join('');
}

export const ATTACHMENT_ERRORS = {
  gone: 'An attachment is no longer on the server. Remove it and attach it again.',
  inUse: 'An attachment already belongs to another message. Attach the file again.',
  folderMismatch: 'The attachments folder belongs to another database. Move it or set attachmentsDir.',
  folderBusy: 'Another Assembly Line server is using the attachments folder. Stop it, or set attachmentsDir.',
} as const;

/** The file in an attachments folder that names the database it belongs to (its `attachments_folder_id`). */
export const FOLDER_MARKER = '.database-id';
/** The `settings` key of the id this database writes into its attachments folder's marker. */
export const FOLDER_ID_SETTING = 'attachments_folder_id';
/**
 * The SQLite file in an attachments folder whose exclusive file lock the server using the folder holds, for as long as
 * it runs. The operating system releases the lock when that process ends, however it ends. The file's rows name the
 * holder (`holder`: pid, started_at); only the lock decides.
 */
export const FOLDER_LOCK = '.lock.sqlite';
/** The lock file of the earlier format (`{ pid, startedAt }`), and its drafts `.lock.<uuid>`: removed by the lock's holder. */
const LEGACY_LOCK = '.lock';
const LEGACY_LOCK_DRAFT = /^\.lock\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * How long taking the lock waits for another server that is taking it at the same moment. Without a wait, two servers
 * that start together can both be refused; with it, exactly one takes the lock. A server started while another holds
 * the lock waits this long, then uses the folder read-only.
 */
const LOCK_WAIT_MS = 200;

/** SQLite's result codes for a database another connection has locked. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/**
 * Takes the folder's lock (`FOLDER_LOCK`): the connection that holds it, or null when another server holds it. The
 * lock is taken by an exclusive write transaction; `locking_mode = EXCLUSIVE` keeps it after the commit, until the
 * connection is closed or the process ends.
 */
function takeFolderLock(dir: string): DatabaseSync | null {
  const db = new DatabaseSync(path.join(dir, FOLDER_LOCK));
  try {
    db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
    // Locked in the default mode first: a server refused here holds nothing (see LOCK_WAIT_MS).
    db.exec('BEGIN EXCLUSIVE');
    db.exec('CREATE TABLE IF NOT EXISTS holder (pid INTEGER NOT NULL, started_at TEXT NOT NULL)');
    db.exec('DELETE FROM holder');
    db.prepare('INSERT INTO holder (pid, started_at) VALUES (?, ?)').run(process.pid, nowIso());
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.exec('COMMIT');
    return db;
  } catch (err) {
    db.close();
    const code = (err as { errcode?: number }).errcode;
    if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return null;
    throw err;
  }
}

/** Removes the earlier format's lock files. Run only by the holder of the folder's lock. */
function removeLegacyLock(dir: string): void {
  for (const name of fs.readdirSync(dir)) {
    if (name === LEGACY_LOCK || LEGACY_LOCK_DRAFT.test(name)) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/** Files of the folder's own bookkeeping, which do not make it a folder with attachments in it: the lock and its journal. */
function isBookkeeping(name: string): boolean {
  return name === FOLDER_LOCK || name.startsWith(`${FOLDER_LOCK}-`);
}

/**
 * Whether this database may write to and clean its attachments folder. `owned`: the folder's marker holds this
 * database's id (or the folder was empty and was adopted). `foreign`: the marker is missing from a folder that has
 * files, or holds another id: uploads, removals, claims and `keep` are refused and nothing is swept; existing attachments
 * are still read.
 */
export type FolderOwnership = 'owned' | 'foreign';

/** How a message's attachments are listed. `pastedText: false` leaves out pasted texts' bodies (nothing is read). */
export interface FillOptions {
  pastedText?: boolean;
}

/**
 * Uploaded files, images and pasted texts (`attachments`). The bytes are files in one directory, named by the id; a
 * row is written only once its file is complete. An upload belongs to no message until a message claims it.
 */
export class AttachmentStore {
  private readonly db: Db;
  /** Where the bytes are; absent for a store that only reads (then nothing can be uploaded). */
  readonly dir: string | undefined;
  /** Whether `dir` is this database's (see `FolderOwnership`); `owned` without a `dir`. */
  readonly folder: FolderOwnership;
  /**
   * Another running server holds the folder's lock (`FOLDER_LOCK`): this store uses it read-only. Uploads, removals,
   * claims and `keep` are refused, and the sweep removes nothing; attachments are still read.
   */
  readonly busy: boolean;
  /** The connection that holds the folder's lock, while this store holds it. */
  private lock: DatabaseSync | null = null;

  constructor(db: Db, dir?: string) {
    this.db = db;
    this.dir = dir;
    this.folder = 'owned';
    this.busy = false;
    if (dir !== undefined) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      this.lock = takeFolderLock(dir);
      this.busy = this.lock === null;
      if (this.lock !== null) removeLegacyLock(dir);
      this.folder = this.claimFolder(dir);
      if (this.folder === 'foreign') console.error(`Attachments folder ${dir}: ${ATTACHMENT_ERRORS.folderMismatch}`);
      if (this.busy) console.error(`Attachments folder ${dir}: ${ATTACHMENT_ERRORS.folderBusy}`);
    }
  }

  /** Gives up the folder's lock (when the server stops): its connection is closed. */
  release(): void {
    this.lock?.close();
    this.lock = null;
  }

  /**
   * This database's folder id. Made only by the holder of the folder's lock, and never replaced: of two servers that
   * start on a new database together, the id is the lock holder's. Null where none is stored and this store does not
   * hold the lock.
   */
  private folderId(): string | null {
    const read = () => {
      const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(FOLDER_ID_SETTING) as Row | undefined;
      if (!row) return null;
      let stored: unknown;
      try {
        stored = JSON.parse(row.value);
      } catch {
        return null;
      }
      return typeof stored === 'string' && stored.length > 0 ? stored : null;
    };
    const stored = read();
    if (stored !== null || this.lock === null) return stored;
    // A stored value that is not an id (not a non-empty JSON string) is replaced; an id never is.
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         WHERE CASE WHEN json_valid(settings.value) THEN json_type(settings.value) <> 'text' OR json_extract(settings.value, '$') = '' ELSE 1 END`,
      )
      .run(FOLDER_ID_SETTING, JSON.stringify(crypto.randomUUID()), nowIso());
    const id = read();
    assert(id !== null, 'ATTACHMENTS_FOLDER_ID', 'The attachments folder id could not be stored. Restart the server.');
    return id;
  }

  /**
   * The holder of the folder's lock adopts an empty folder (writes the marker); otherwise the folder is this
   * database's only if its marker holds this database's id.
   */
  private claimFolder(dir: string): FolderOwnership {
    const id = this.folderId();
    const marker = path.join(dir, FOLDER_MARKER);
    let found: string;
    try {
      found = fs.readFileSync(marker, 'utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // A folder in use by another server is not adopted: it is written to by that server only.
      if (this.lock === null || id === null || fs.readdirSync(dir).some((name) => !isBookkeeping(name))) return 'foreign';
      fs.writeFileSync(marker, `${id}\n`, { mode: 0o600, flag: 'wx' });
      return 'owned';
    }
    return found === id ? 'owned' : 'foreign';
  }

  /**
   * Refuses what only the folder's owner may decide (`writableDir`, claims, `keep`): a folder that is not this
   * database's (`ATTACHMENTS_FOLDER_MISMATCH`), or that another server holds (`ATTACHMENTS_FOLDER_BUSY`).
   */
  private assertAuthoritative(): void {
    assert(this.folder === 'owned', 'ATTACHMENTS_FOLDER_MISMATCH', ATTACHMENT_ERRORS.folderMismatch);
    assert(!this.busy, 'ATTACHMENTS_FOLDER_BUSY', ATTACHMENT_ERRORS.folderBusy);
  }

  private requireDir(): string {
    assert(this.dir !== undefined, 'ATTACHMENTS_UNAVAILABLE', 'Attachments cannot be stored on this server.');
    return this.dir;
  }

  /** The directory uploads are written to and deleted from: only a folder this database owns, and no other server uses. */
  private writableDir(): string {
    const dir = this.requireDir();
    this.assertAuthoritative();
    return dir;
  }

  /** The stored bytes of an attachment. */
  pathOf(id: string): string {
    return path.join(this.requireDir(), id);
  }

  /** Stores the bytes, then the row: a row always has its whole file. */
  create(input: { kind: AttachmentKind; name: string; mimeType: string; bytes: Uint8Array; lineCount?: number | null }): MessageAttachment {
    const dir = this.writableDir();
    assert(input.name.length > 0, 'ATTACHMENT_NAME', 'This file has no name. Rename it and attach it again.');
    const id = crypto.randomUUID();
    const part = path.join(dir, `${id}.part`);
    const final = path.join(dir, id);
    try {
      const fd = fs.openSync(part, 'wx', 0o600);
      try {
        let written = 0;
        while (written < input.bytes.length) written += fs.writeSync(fd, input.bytes, written);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(part, final);
    } catch (err) {
      fs.rmSync(part, { force: true });
      throw err;
    }
    const record: AttachmentRecord = {
      id,
      kind: input.kind,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.bytes.length,
      lineCount: input.lineCount ?? null,
      sha256: crypto.createHash('sha256').update(input.bytes).digest('hex'),
      createdAt: nowIso(),
      messageId: null,
      position: null,
      claimedAt: null,
      keptAt: null,
    };
    try {
      this.db
        .prepare(
          `INSERT INTO attachments (id, kind, name, mime_type, size_bytes, line_count, sha256, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(record.id, record.kind, record.name, record.mimeType, record.sizeBytes, record.lineCount, record.sha256, record.createdAt);
    } catch (err) {
      fs.rmSync(final, { force: true });
      throw err;
    }
    return this.toMessageAttachment(record);
  }

  get(id: string): AttachmentRecord | undefined {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as Row | undefined;
    return row ? mapRow(row) : undefined;
  }

  /**
   * As messages carry it. A pasted text comes with its text unless `pastedText` is false. An attachment whose file is
   * missing or not `sizeBytes` long is `unavailable`, and a pasted text then has no text.
   */
  toMessageAttachment(record: AttachmentRecord, { pastedText = true }: FillOptions = {}): MessageAttachment {
    const attachment: MessageAttachment = {
      id: record.id,
      kind: record.kind,
      name: record.name,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      url: `/api/attachments/${record.id}`,
    };
    if (record.kind === 'pasted-text') {
      attachment.lineCount = record.lineCount ?? 0;
      if (pastedText) {
        const bytes = this.readIntact(record.id, record.sizeBytes);
        if (bytes === null) attachment.unavailable = true;
        else attachment.text = bytes.toString('utf8');
        return attachment;
      }
    }
    if (!this.isIntact(record.id, record.sizeBytes)) attachment.unavailable = true;
    return attachment;
  }

  /** Whether an attachment's file is there and `sizeBytes` long. False on a store without a directory. */
  isIntact(id: string, sizeBytes: number): boolean {
    if (this.dir === undefined) return false;
    try {
      const stat = fs.statSync(this.pathOf(id));
      return stat.isFile() && stat.size === sizeBytes;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  /** An attachment's bytes; null when the file is missing or not `sizeBytes` long (or the store has no directory). */
  readIntact(id: string, sizeBytes: number): Buffer | null {
    if (this.dir === undefined) return null;
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(this.pathOf(id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    return bytes.length === sizeBytes ? bytes : null;
  }

  /**
   * Refuses ids that are not uploads a new message can take: unknown, or without their whole file (`ATTACHMENT_GONE`),
   * or taken (`ATTACHMENT_IN_USE`). Any ids at all are refused where this store does not own the folder or another
   * server holds it (`assertAuthoritative`): the owner's sweep could remove them; a message with none is not refused.
   */
  assertClaimable(ids: readonly string[]): AttachmentRecord[] {
    if (ids.length === 0) return [];
    this.assertAuthoritative();
    const records = this.many(ids);
    for (const id of ids) {
      const record = records.get(id);
      assert(record, 'ATTACHMENT_GONE', ATTACHMENT_ERRORS.gone);
      assert(record.messageId === null, 'ATTACHMENT_IN_USE', ATTACHMENT_ERRORS.inUse);
      assert(this.isIntact(record.id, record.sizeBytes), 'ATTACHMENT_GONE', ATTACHMENT_ERRORS.gone);
    }
    return ids.map((id) => records.get(id)!);
  }

  /** Gives the uploads to a message, in this order. Run it in the transaction that stores the message. */
  claim(ids: readonly string[], messageId: string): void {
    if (ids.length === 0) return;
    tx(this.db, () => {
      this.assertClaimable(ids);
      const now = nowIso();
      const update = this.db.prepare('UPDATE attachments SET message_id = ?, position = ?, claimed_at = ? WHERE id = ? AND message_id IS NULL');
      ids.forEach((id, position) => update.run(messageId, position, now, id));
    });
  }

  /**
   * What a browser's drafts and unsent messages still hold (`POST /api/attachments/keep`), in one transaction. Each id
   * that is unclaimed and has its whole file is kept: its lifetime counts from `now` (see `sweep`). `kept`: those ids;
   * `claimed`: the ids a stored message holds. Any other id is gone. Each list is in the order asked, without repeats.
   * Refused where this store does not own the folder or another server holds it (`assertAuthoritative`): its answer
   * would not be the owner's.
   */
  keep(ids: readonly string[], now: number = Date.now()): { kept: string[]; claimed: string[] } {
    this.assertAuthoritative();
    const unique = [...new Set(ids)];
    return tx(this.db, () => {
      const records = this.many(unique);
      const keptAt = new Date(now).toISOString();
      const update = this.db.prepare('UPDATE attachments SET kept_at = ? WHERE id = ? AND message_id IS NULL');
      const stored = this.db.prepare(
        `SELECT EXISTS (SELECT 1 FROM studio_messages WHERE id = ?1) OR EXISTS (SELECT 1 FROM side_chat_messages WHERE id = ?1) AS held`,
      );
      const kept: string[] = [];
      const claimed: string[] = [];
      for (const id of unique) {
        const record = records.get(id);
        if (!record) continue;
        if (record.messageId !== null) {
          if (Number((stored.get(record.messageId) as Row).held) === 1) claimed.push(id);
          continue;
        }
        if (!this.isIntact(id, record.sizeBytes)) continue;
        update.run(keptAt, id);
        kept.push(id);
      }
      return { kept, claimed };
    });
  }

  private many(ids: readonly string[]): Map<string, AttachmentRecord> {
    if (ids.length === 0) return new Map();
    const rows = this.db.prepare('SELECT * FROM attachments WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as Row[];
    return new Map(rows.map((r) => [r.id as string, mapRow(r)]));
  }

  /** The attachments of these messages, each message's in order; a message without any is not in the map. */
  forMessages(messageIds: readonly string[], options: FillOptions = {}): Map<string, MessageAttachment[]> {
    const byMessage = new Map<string, MessageAttachment[]>();
    if (messageIds.length === 0) return byMessage;
    const rows = this.db
      .prepare('SELECT * FROM attachments WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id, position')
      .all(JSON.stringify(messageIds)) as Row[];
    for (const row of rows) {
      const record = mapRow(row);
      const list = byMessage.get(record.messageId!) ?? [];
      list.push(this.toMessageAttachment(record, options));
      byMessage.set(record.messageId!, list);
    }
    return byMessage;
  }

  /** Messages with their attachments filled in (the property stays absent on those without). */
  fill<M extends { id: string; attachments?: MessageAttachment[] }>(messages: M[], options: FillOptions = {}): M[] {
    const byMessage = this.forMessages(messages.map((m) => m.id), options);
    if (byMessage.size === 0) return messages;
    return messages.map((m) => {
      const attachments = byMessage.get(m.id);
      return attachments ? { ...m, attachments } : m;
    });
  }

  /** Deletes an upload no message has: the row, then its file. Refused where the folder is not writable (`writableDir`). */
  delete(id: string): 'deleted' | 'in-use' | 'missing' {
    this.writableDir();
    const outcome = tx(this.db, () => {
      const record = this.get(id);
      if (!record) return 'missing' as const;
      if (record.messageId !== null) return 'in-use' as const;
      this.db.prepare('DELETE FROM attachments WHERE id = ?').run(id);
      return 'deleted' as const;
    });
    if (outcome === 'deleted') fs.rmSync(this.pathOf(id), { force: true });
    return outcome;
  }

  /**
   * Removes the rows of attachments that are unclaimed and expired (uploaded or last kept, whichever is later, over
   * `unclaimedTtlMs` before `now`), and of those whose message is gone, with their files; `<uuid>.part` files over an
   * hour old are removed too (uploads cut short): never a complete file without a row, which may be a restored or newer
   * database's. Only a store that owns its folder (its marker matches) and holds its lock sweeps: elsewhere no row and
   * no file is removed (`assertAuthoritative`). Returns what it removed.
   *
   * Known limitation: an older copy of this database restored in its place has the same marker. It removes the files of
   * uploads that are unclaimed and expired in its own rows, though the newer database may have had a message claim
   * them since. Without a registry the databases share, that cannot be told apart.
   */
  sweep(now: number = Date.now()): { rows: number; files: number } {
    if (this.busy || this.folder !== 'owned') return { rows: 0, files: 0 };
    const cutoff = new Date(now - ATTACHMENT_LIMITS.unclaimedTtlMs).toISOString();
    const removed = tx(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id FROM attachments
           WHERE (message_id IS NULL AND MAX(created_at, COALESCE(kept_at, created_at)) < ?)
             OR (message_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM studio_messages m WHERE m.id = attachments.message_id)
               AND NOT EXISTS (SELECT 1 FROM side_chat_messages s WHERE s.id = attachments.message_id))`,
        )
        .all(cutoff) as Row[];
      const del = this.db.prepare('DELETE FROM attachments WHERE id = ?');
      for (const r of rows) del.run(r.id);
      return rows.map((r) => r.id as string);
    });
    if (this.dir === undefined) return { rows: removed.length, files: 0 };
    let files = 0;
    for (const id of removed) {
      fs.rmSync(path.join(this.dir, id), { force: true });
      files += 1;
    }
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isFile() || !PART_FILE.test(entry.name)) continue;
      const file = path.join(this.dir, entry.name);
      let mtimeMs: number;
      try {
        mtimeMs = fs.statSync(file).mtimeMs;
      } catch {
        continue; // removed meanwhile
      }
      if (now - mtimeMs > STRAY_FILE_AGE_MS) {
        fs.rmSync(file, { force: true });
        files += 1;
      }
    }
    return { rows: removed.length, files };
  }
}

function mapRow(r: Row): AttachmentRecord {
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    mimeType: r.mime_type,
    sizeBytes: Number(r.size_bytes),
    lineCount: r.line_count === null ? null : Number(r.line_count),
    sha256: r.sha256,
    createdAt: r.created_at,
    messageId: r.message_id ?? null,
    position: r.position === null ? null : Number(r.position),
    claimedAt: r.claimed_at ?? null,
    keptAt: r.kept_at ?? null,
  };
}
