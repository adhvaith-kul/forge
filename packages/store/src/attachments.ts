import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ATTACHMENT_LIMITS, AttachmentInvariantError, InvariantError, assert, type AttachmentKind, type MessageAttachment } from '#shared';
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
  stopping: 'This server is stopping. Try again once it has restarted.',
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
 * How long a start's first try at the lock waits for another server that is taking it at the same moment. Without a
 * wait, two servers that start together can both be refused; with it, exactly one takes the lock. A server started
 * while another holds the lock waits this long, then uses the folder read-only (and keeps trying: see `LockRetry`).
 */
const LOCK_WAIT_MS = 200;
/** After a refused first try, the lock is tried again this often (without waiting) until `LOCK_RETRY_FAST_FOR_MS`. */
const LOCK_RETRY_FAST_MS = 250;
/** How long, from the first try, the lock is tried every `LOCK_RETRY_FAST_MS`; after that, every `LockRetry.everyMs`. */
const LOCK_RETRY_FAST_FOR_MS = 5_000;
/** How long stopping waits for the uploads, keeps and removals already under way before it gives up the lock. */
export const ATTACHMENT_DRAIN_MS = 10_000;

/** SQLite's result codes for a database another connection has locked. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/**
 * Takes the folder's lock (`FOLDER_LOCK`): the connection that holds it, or null when another connection holds it or
 * is using the lock file (it is then waited for up to `waitMs`). The lock is taken by an exclusive write transaction;
 * `locking_mode = EXCLUSIVE` keeps it after the commit, until the connection is closed or the process ends.
 */
function takeFolderLock(dir: string, waitMs: number): DatabaseSync | null {
  const db = new DatabaseSync(path.join(dir, FOLDER_LOCK));
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}`);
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

/**
 * Files that do not make a folder one with attachments in it: the lock and its journal, and `<uuid>.part` files (an
 * upload cut short, or a marker not yet published: neither is a complete file of any database).
 */
function isBookkeeping(name: string): boolean {
  return name === FOLDER_LOCK || name.startsWith(`${FOLDER_LOCK}-`) || PART_FILE.test(name);
}

/**
 * What the folder's marker holds. `missing`: there is none. `blank`: a file that was read and is zero bytes long, what
 * a first start that ended while writing it (an earlier build's) leaves. A marker that cannot be read (EACCES, a
 * directory at its place, ...) is an error (`ATTACHMENTS_FOLDER_MARKER`) that stops the start: it is never replaced.
 */
type MarkerState = { kind: 'missing' } | { kind: 'blank' } | { kind: 'id'; id: string };

function readMarker(marker: string): MarkerState {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(marker);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    const failure = new InvariantError(
      'ATTACHMENTS_FOLDER_MARKER',
      `The attachments folder's marker ${marker} cannot be read (${code ?? 'unknown error'}). Fix its permissions, or set attachmentsDir.`,
    );
    (failure as Error & { cause?: unknown }).cause = err;
    throw failure;
  }
  return bytes.length === 0 ? { kind: 'blank' } : { kind: 'id', id: bytes.toString('utf8').trim() };
}

/**
 * Writes the marker whole or not at all: the id goes to a `<uuid>.part` file, which is synced and then hard-linked to
 * the marker's name. The link fails where a marker exists, which is never replaced here. False then.
 */
function publishMarker(dir: string, id: string): boolean {
  const temp = path.join(dir, `${crypto.randomUUID()}.part`);
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${id}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(temp, path.join(dir, FOLDER_MARKER));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/**
 * Whether this database may write to and clean its attachments folder. `owned`: the folder's marker holds this
 * database's id (or the folder was empty and was adopted). `foreign`: the marker is missing from a folder that has
 * files, is blank there (see `MarkerState`), or holds another id: uploads, removals, claims and `keep` are refused and
 * nothing is swept; existing attachments are still read. A store that finds its folder foreign (a mismatch) holds the
 * folder's lock no longer, and never tries to take it again until it is made anew (the server restarts).
 */
export type FolderOwnership = 'owned' | 'foreign';

/**
 * A server that starts while another holds the folder's lock keeps trying to take it, so the folder has an owner again
 * once that server ends: every `LOCK_RETRY_FAST_MS` for `LOCK_RETRY_FAST_FOR_MS` from the start, then every `everyMs`.
 * Without it (a store that is not a server's), a store refused the lock stays read-only.
 */
export interface LockRetry {
  everyMs: number;
}

/**
 * One request tracked from the moment it arrives (see `AttachmentStore.arrive`). `admitted`: it arrived before the
 * server began to stop; stopping then waits for it (up to `ATTACHMENT_DRAIN_MS`) until `end` is called.
 */
export interface Arrival {
  readonly admitted: boolean;
  /** Runs `fn` as admitted work where `admitted` (its writes are not refused for the server stopping); else just runs it. */
  run<T>(fn: () => T): T;
  /** Stopping waits for this request no longer. Calling it again does nothing. */
  end(): void;
}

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
  private ownership: FolderOwnership = 'owned';
  /** The connection that holds the folder's lock, while this store holds it. */
  private lock: DatabaseSync | null = null;
  /** Set by `stopAccepting` (the server is stopping) or `release`: no new operation starts, and the lock is never retaken. */
  private closing = false;
  private released = false;
  /** The folder was found to be another database's (`claimFolder` decided `foreign`): the lock is never taken again. */
  private mismatch = false;
  /** Operations admitted by `admit` that have not ended; stopping waits for them before it gives up the lock. */
  private inFlight = 0;
  private readonly idle = new Set<() => void>();
  private readonly admitted = new AsyncLocalStorage<true>();
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly ownerListeners = new Set<() => void>();

  constructor(db: Db, dir?: string, retry?: LockRetry) {
    this.db = db;
    this.dir = dir;
    if (dir === undefined) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const startedAt = Date.now();
    this.lock = takeFolderLock(dir, LOCK_WAIT_MS);
    try {
      if (this.lock !== null) removeLegacyLock(dir);
      const claimed = this.claimFolder(dir);
      this.ownership = claimed.folder;
      if (claimed.folder === 'foreign' && claimed.decided) this.foundMismatch(dir);
    } catch (err) {
      // A start that fails gives the lock back: the folder is free for the next try, in this process or another.
      this.release();
      throw err;
    }
    if (this.lock === null && !this.mismatch) {
      console.error(`Attachments folder ${dir}: ${ATTACHMENT_ERRORS.folderBusy}`);
      if (retry !== undefined) this.scheduleRetry(dir, startedAt, retry);
    }
  }

  /** Whether `dir` is this database's (see `FolderOwnership`); `owned` without a `dir`. */
  get folder(): FolderOwnership {
    return this.ownership;
  }

  /**
   * This store does not hold the folder's lock (`FOLDER_LOCK`): another running server does, or this one gave it up. It
   * uses the folder read-only: uploads, removals, claims and `keep` are refused, and the sweep removes nothing;
   * attachments are still read. False without a `dir`.
   */
  get busy(): boolean {
    return this.dir !== undefined && !this.holdsLock();
  }

  private holdsLock(): boolean {
    return this.lock !== null && this.lock.isOpen;
  }

  /** Runs `listener` when this store takes the folder's lock after it started without it (see `LockRetry`). */
  onOwner(listener: () => void): void {
    this.ownerListeners.add(listener);
  }

  /**
   * The folder is another database's: the lock, if held, is given up at once, so the folder's owner can take it; it is
   * never tried again (no retry is scheduled, and one that is pending is cancelled). Logged here, once.
   */
  private foundMismatch(dir: string): void {
    this.mismatch = true;
    this.ownership = 'foreign';
    this.lock?.close();
    this.lock = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    console.error(`Attachments folder ${dir}: ${ATTACHMENT_ERRORS.folderMismatch}`);
  }

  private scheduleRetry(dir: string, startedAt: number, retry: LockRetry): void {
    if (this.released || this.mismatch) return;
    const delay = Date.now() - startedAt < LOCK_RETRY_FAST_FOR_MS ? LOCK_RETRY_FAST_MS : retry.everyMs;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.released || this.closing || this.mismatch) return;
      if (!this.retakeLock(dir)) this.scheduleRetry(dir, startedAt, retry);
    }, delay);
    this.retryTimer.unref();
  }

  /**
   * One try at the lock, without waiting. On success the folder is set up as at a start that took it. True when no
   * further try is needed: the lock is held, or the folder was found to be another database's (and the lock given up).
   */
  private retakeLock(dir: string): boolean {
    let lock: DatabaseSync | null;
    try {
      lock = takeFolderLock(dir, 0);
    } catch (err) {
      console.error(`Attachments folder ${dir}: the lock could not be taken:`, err);
      return false;
    }
    if (lock === null) return false;
    this.lock = lock;
    let folder: FolderOwnership;
    try {
      removeLegacyLock(dir);
      folder = this.claimFolder(dir).folder;
    } catch (err) {
      this.lock.close();
      this.lock = null;
      console.error(`Attachments folder ${dir}: the folder could not be set up:`, err);
      return false;
    }
    // Holding the lock, `claimFolder` always decides: `foreign` is a mismatch.
    if (folder === 'foreign') {
      this.foundMismatch(dir);
      return true;
    }
    this.ownership = folder;
    console.log(`Attachments folder ${dir}: this server now holds the folder's lock and uses the folder.`);
    for (const listener of this.ownerListeners) {
      try {
        listener();
      } catch (err) {
        console.error(`Attachments folder ${dir}:`, err);
      }
    }
    return true;
  }

  /**
   * Runs one request that may write to the folder (an upload, `keep`, a removal). Refused once the server is stopping
   * (`stopAccepting`); one admitted before that may still finish, and stopping waits for it (`drained`).
   */
  async admit<T>(run: () => Promise<T>): Promise<T> {
    assert(!this.closing, 'ATTACHMENTS_FOLDER_BUSY', ATTACHMENT_ERRORS.stopping);
    const arrival = this.arrive();
    try {
      return await arrival.run(run);
    } finally {
      arrival.end();
    }
  }

  /**
   * Tracks a request from the moment it arrives, before it is known whether it will write (a message, whose body says
   * whether it claims uploads). One that arrives before the server begins to stop is `admitted`: stopping waits for it
   * until `end`. One that arrives after is not tracked, and runs as any other request.
   */
  arrive(): Arrival {
    const admitted = !this.closing;
    if (admitted) this.inFlight += 1;
    let ended = !admitted;
    return {
      admitted,
      run: <T>(fn: () => T): T => (admitted ? this.admitted.run(true, fn) : fn()),
      end: () => {
        if (ended) return;
        ended = true;
        this.inFlight -= 1;
        if (this.inFlight === 0) for (const done of [...this.idle]) done();
      },
    };
  }

  /** The server is stopping: no new operation starts, and the lock is not tried again. */
  stopAccepting(): void {
    this.closing = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Whether no admitted operation is under way. */
  get idleNow(): boolean {
    return this.inFlight === 0;
  }

  /** Resolves once no admitted operation is under way, or after `timeoutMs`, whichever is first. */
  drained(timeoutMs: number = ATTACHMENT_DRAIN_MS): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.idle.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      this.idle.add(done);
    });
  }

  /** Gives up the folder's lock (when the server stops): its connection is closed, and it is never taken again. */
  release(): void {
    this.stopAccepting();
    this.released = true;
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
   * The holder of the folder's lock adopts a folder with no attachments in it (only `isBookkeeping` files): it writes
   * the marker, replacing a blank one (see `MarkerState`). Otherwise the folder is this database's only if its marker
   * holds this database's id. `decided` is false for a store without the lock that finds no id in the marker: the
   * server that holds the lock may be about to write it, so the folder is `foreign` here without being a mismatch.
   */
  private claimFolder(dir: string): { folder: FolderOwnership; decided: boolean } {
    const id = this.folderId();
    const marker = path.join(dir, FOLDER_MARKER);
    const found = readMarker(marker);
    if (found.kind === 'id') return { folder: found.id === id ? 'owned' : 'foreign', decided: true };
    // A folder in use by another server is not adopted: it is written to by that server only.
    if (this.lock === null) return { folder: 'foreign', decided: false };
    if (id === null || fs.readdirSync(dir).some((name) => name !== FOLDER_MARKER && !isBookkeeping(name))) return { folder: 'foreign', decided: true };
    if (found.kind === 'blank') fs.rmSync(marker, { force: true });
    if (publishMarker(dir, id)) return { folder: 'owned', decided: true };
    const now = readMarker(marker);
    return { folder: now.kind === 'id' && now.id === id ? 'owned' : 'foreign', decided: true };
  }

  /**
   * Refuses what only the folder's owner may decide (`writableDir`, claims, `keep`), checked when it runs: a folder that
   * is not this database's (`ATTACHMENTS_FOLDER_MISMATCH`), a server that is stopping (unless the operation was admitted
   * before it began to: see `admit`), or a store that does not hold the folder's lock now (`ATTACHMENTS_FOLDER_BUSY`).
   */
  private assertAuthoritative(): void {
    assert(this.ownership === 'owned', 'ATTACHMENTS_FOLDER_MISMATCH', ATTACHMENT_ERRORS.folderMismatch);
    assert(!this.closing || this.admitted.getStore() === true, 'ATTACHMENTS_FOLDER_BUSY', ATTACHMENT_ERRORS.stopping);
    assert(this.dir === undefined || this.holdsLock(), 'ATTACHMENTS_FOLDER_BUSY', ATTACHMENT_ERRORS.folderBusy);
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
   * or taken (`ATTACHMENT_IN_USE`). The refusal's code is that of the first refused id, in the order given; its
   * `attachmentIds` are every id refused for that code, in that order (see `AttachmentInvariantError`). Any ids at all
   * are refused where this store does not own the folder or another server holds it (`assertAuthoritative`): the
   * owner's sweep could remove them; a message with none is not refused.
   */
  assertClaimable(ids: readonly string[]): AttachmentRecord[] {
    if (ids.length === 0) return [];
    this.assertAuthoritative();
    const records = this.many(ids);
    const refused: Array<{ id: string; code: 'ATTACHMENT_GONE' | 'ATTACHMENT_IN_USE' }> = [];
    for (const id of ids) {
      const record = records.get(id);
      if (!record) refused.push({ id, code: 'ATTACHMENT_GONE' });
      else if (record.messageId !== null) refused.push({ id, code: 'ATTACHMENT_IN_USE' });
      else if (!this.isIntact(record.id, record.sizeBytes)) refused.push({ id, code: 'ATTACHMENT_GONE' });
    }
    if (refused.length > 0) {
      const code = refused[0]!.code;
      const attachmentIds = [...new Set(refused.filter((r) => r.code === code).map((r) => r.id))];
      throw new AttachmentInvariantError(code, code === 'ATTACHMENT_GONE' ? ATTACHMENT_ERRORS.gone : ATTACHMENT_ERRORS.inUse, attachmentIds);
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
    if (this.ownership !== 'owned' || this.closing || (this.dir !== undefined && !this.holdsLock())) return { rows: 0, files: 0 };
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
