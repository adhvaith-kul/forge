// SQLite storage (node:sqlite). WAL + synchronous=FULL: every committed message/run survives a crash.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MIGRATIONS } from './migrations.ts';

export type Db = DatabaseSync;

export function openDb(dataDir: string | ':memory:'): Db {
  const file = dataDir === ':memory:' ? ':memory:' : path.join(dataDir, 'assembly-line.db');
  if (dataDir !== ':memory:') migrateLegacyDbFile(dataDir, file);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

/** One-time rename of the database file from before the rename to Assembly Line (with its WAL/SHM side files). */
function migrateLegacyDbFile(dataDir: string, file: string) {
  const legacy = path.join(dataDir, 'founders-office.db');
  if (fs.existsSync(file) || !fs.existsSync(legacy)) return;
  for (const suffix of ['-wal', '-shm']) if (fs.existsSync(legacy + suffix)) fs.renameSync(legacy + suffix, file + suffix);
  fs.renameSync(legacy, file);
}

function migrate(db: Db) {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  let v = row.user_version;
  while (v < MIGRATIONS.length) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
    v++;
  }
}

/** Run fn inside a transaction. Nested calls join the outer transaction. */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Time-sortable unique id: 10 chars base36 time + 12 hex random. */
export function newId(prefix = ''): string {
  const t = Date.now().toString(36).padStart(10, '0');
  return prefix + t + randomBytes(6).toString('hex');
}

export const nowIso = () => new Date().toISOString();

export function json<T>(v: string | null | undefined, fallback: T): T {
  if (v == null || v === '') return fallback;
  try { return JSON.parse(v) as T; } catch { return fallback; }
}
