import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** A secret's name: ASCII letters, digits, `.`, `_` and `-` only (so never a path separator or a NUL byte). */
const SECRET_NAME = /^[a-zA-Z0-9._-]+$/;

/** A secret's value is written in a temporary file of this form; `~` is outside `SECRET_NAME`, so it never names a secret. */
const TEMP_PREFIX = '~tmp-';

/** The longest secret name: well under the 255-byte file name limit, so a name that passes never fails to be created. */
const MAX_NAME_LENGTH = 128;

/** A temporary file younger than this may belong to a write in progress (in another process): it is left alone. */
const DEFAULT_TEMP_GRACE_MS = 60_000;

/** What a folder sync reports where it is not supported. */
const SKIPPABLE_SYNC = new Set(['EINVAL', 'EPERM', 'EBADF', 'EISDIR', 'EACCES', 'ENOTSUP']);

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Thrown for a secret name or value that is refused, and for a secrets folder or file that is not what it should be. */
export class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreError';
  }
}

/** Whether `name` may name a secret. */
export function isSecretName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= MAX_NAME_LENGTH && name !== '.' && name !== '..' && SECRET_NAME.test(name);
}

/**
 * The default secrets directory for a database: `<file>.secrets` beside it (e.g. `assembly-line.sqlite.secrets/`);
 * null for an in-memory database (the caller then uses a temporary folder it removes when it stops). Same convention as
 * the attachments folder.
 */
export function defaultSecretsDir(dbPath: string | undefined): string | null {
  if (dbPath === undefined || dbPath === ':memory:') return null;
  return path.join(path.dirname(dbPath), `${path.basename(dbPath)}.secrets`);
}

/**
 * Secrets (API keys) kept one per file in a private folder, never in the database. The folder is `0700` and each file
 * `0600` (on POSIX); a value is written to a `0600` temporary file in the same folder and renamed over the old one, so a
 * secret is never readable by others, and never half written.
 */
export class SecretStore {
  readonly dir: string;

  /**
   * @param opts.tempGraceMs A leftover `~tmp-*` file is removed only when older than this (default 60 s), so a server
   *   starting while another writes a secret never removes the other's temporary file.
   */
  constructor(dir: string, opts: { tempGraceMs?: number } = {}) {
    this.dir = path.resolve(dir);
    const existing = fs.lstatSync(this.dir, { throwIfNoEntry: false });
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isDirectory())) {
      throw new SecretStoreError(`The secrets path is not a folder: ${this.dir}`);
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTDIR') throw new SecretStoreError(`The secrets path is not a folder: ${this.dir}`);
      throw err;
    }
    const info = fs.lstatSync(this.dir);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new SecretStoreError(`The secrets path is not a folder: ${this.dir}`);
    // `mkdir` is limited by the umask and leaves an existing folder as it was.
    fs.chmodSync(this.dir, DIR_MODE);
    // A temporary file left by a stopped process holds a secret: remove it. Only plain files that are old enough, so a
    // write in progress elsewhere is not disturbed, and a folder or a link is never followed.
    const grace = opts.tempGraceMs ?? DEFAULT_TEMP_GRACE_MS;
    const now = Date.now();
    for (const entry of fs.readdirSync(this.dir)) {
      if (!entry.startsWith(TEMP_PREFIX)) continue;
      const file = path.join(this.dir, entry);
      try {
        const info = fs.lstatSync(file);
        if (info.isFile() && now - info.mtimeMs >= grace) fs.unlinkSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  }

  private fileOf(name: string): string {
    if (!isSecretName(name)) throw new SecretStoreError('A secret name may only hold letters, digits, ".", "_" and "-".');
    return path.join(this.dir, name);
  }

  /** The secret's value; null when there is none. Throws for a name that is refused or a file that is not a plain file. */
  get(name: string): string | null {
    const file = this.fileOf(name);
    const noFollow = fs.constants.O_NOFOLLOW;
    if (noFollow === undefined) {
      // No O_NOFOLLOW here (Windows): look first.
      const info = fs.lstatSync(file, { throwIfNoEntry: false });
      if (info === undefined) return null;
      if (info.isSymbolicLink()) throw new SecretStoreError(`The secret "${name}" is a symbolic link.`);
    }
    let fd: number;
    try {
      // O_NOFOLLOW: a symbolic link in the folder is refused, never followed. O_NONBLOCK: opening a FIFO never waits
      // for a writer (it is then refused below, as not a plain file).
      fd = fs.openSync(file, fs.constants.O_RDONLY | (noFollow ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (code === 'ELOOP' || code === 'EMLINK' || code === 'EFTYPE') throw new SecretStoreError(`The secret "${name}" is a symbolic link.`);
      if (code === 'EISDIR') throw new SecretStoreError(`The secret "${name}" is not a plain file.`);
      throw err;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) throw new SecretStoreError(`The secret "${name}" is not a plain file.`);
      return fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Stores `value` (not empty, no NUL byte) under `name`, replacing any earlier value atomically. */
  set(name: string, value: string): void {
    const file = this.fileOf(name);
    if (typeof value !== 'string' || value.length === 0) throw new SecretStoreError('A secret value must be a non-empty string.');
    if (value.includes('\0')) throw new SecretStoreError('A secret value may not hold a NUL byte.');
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    if (existing !== undefined && !existing.isFile()) throw new SecretStoreError(`The secret "${name}" is not a plain file.`);
    const temp = path.join(this.dir, `${TEMP_PREFIX}${crypto.randomUUID()}`);
    try {
      const fd = fs.openSync(temp, 'wx', FILE_MODE);
      try {
        fs.fchmodSync(fd, FILE_MODE);
        fs.writeFileSync(fd, value, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, file);
      this.syncDir();
    } catch (err) {
      // Cleaning up never hides the error that made it necessary.
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        /* the original error is the one to report */
      }
      throw err;
    }
  }

  /** Makes the rename durable. Not every platform or file system can sync a folder: those say so, and it is skipped. */
  private syncDir(): void {
    let fd: number;
    try {
      fd = fs.openSync(this.dir, fs.constants.O_RDONLY);
    } catch (err) {
      if (SKIPPABLE_SYNC.has((err as NodeJS.ErrnoException).code ?? '')) return;
      throw err;
    }
    try {
      fs.fsyncSync(fd);
    } catch (err) {
      if (!SKIPPABLE_SYNC.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Removes the secret; nothing happens when there is none. */
  delete(name: string): void {
    const file = this.fileOf(name);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info === undefined) return;
    if (info.isDirectory()) throw new SecretStoreError(`The secret "${name}" is not a plain file.`);
    try {
      fs.unlinkSync(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code === 'EISDIR') throw new SecretStoreError(`The secret "${name}" is not a plain file.`);
      throw err;
    }
  }

  /** The names of the secrets held (plain files only), sorted. */
  listNames(): string[] {
    return fs
      .readdirSync(this.dir, { withFileTypes: true })
      .filter((e) => isSecretName(e.name) && this.isPlainFile(e))
      .map((e) => e.name)
      .sort();
  }

  /** Whether a folder entry is a plain file; an entry whose type the file system did not say is looked up. */
  private isPlainFile(entry: fs.Dirent): boolean {
    if (entry.isFile()) return true;
    if (entry.isDirectory() || entry.isSymbolicLink()) return false;
    try {
      return fs.lstatSync(path.join(this.dir, entry.name)).isFile();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  /** Every secret, by name. */
  getAll(): Record<string, string> {
    const all: Array<[string, string]> = [];
    for (const name of this.listNames()) {
      const value = this.get(name);
      if (value !== null) all.push([name, value]);
    }
    // `fromEntries` defines own properties, so a secret named `__proto__` is held like any other.
    return Object.fromEntries(all);
  }
}
