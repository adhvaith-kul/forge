import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_LIMITS, assert, type AttachmentKind, type MessageAttachment } from '#shared';
import { nowIso, tx, type Db } from './db.ts';

type Row = Record<string, any>;

/** A file in the attachments directory that no row names is removed once it is this old (an upload cut short). */
export const STRAY_FILE_AGE_MS = 60 * 60 * 1000;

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
} as const;

/**
 * Uploaded files, images and pasted texts (`attachments`). The bytes are files in one directory, named by the id; a
 * row is written only once its file is complete. An upload belongs to no message until a message claims it.
 */
export class AttachmentStore {
  private readonly db: Db;
  /** Where the bytes are; absent for a store that only reads (then nothing can be uploaded). */
  readonly dir: string | undefined;

  constructor(db: Db, dir?: string) {
    this.db = db;
    this.dir = dir;
    if (dir !== undefined) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
  }

  private requireDir(): string {
    assert(this.dir !== undefined, 'ATTACHMENTS_UNAVAILABLE', 'Attachments cannot be stored on this server.');
    return this.dir;
  }

  /** The stored bytes of an attachment. */
  pathOf(id: string): string {
    return path.join(this.requireDir(), id);
  }

  /** Stores the bytes, then the row: a row always has its whole file. */
  create(input: { kind: AttachmentKind; name: string; mimeType: string; bytes: Uint8Array; lineCount?: number | null }): MessageAttachment {
    const dir = this.requireDir();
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

  /** As messages carry it. A pasted text comes with its text. */
  toMessageAttachment(record: AttachmentRecord): MessageAttachment {
    const attachment: MessageAttachment = {
      id: record.id,
      kind: record.kind,
      name: record.name,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      url: `/api/attachments/${record.id}`,
    };
    if (record.kind === 'pasted-text') {
      attachment.text = this.readText(record.id);
      attachment.lineCount = record.lineCount ?? 0;
    }
    return attachment;
  }

  /** The stored bytes as UTF-8 text; '' when the file is gone. */
  readText(id: string): string {
    try {
      return fs.readFileSync(this.pathOf(id), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw err;
    }
  }

  readBytes(id: string): Buffer {
    return fs.readFileSync(this.pathOf(id));
  }

  /** Refuses ids that are not uploads a new message can take: unknown (`ATTACHMENT_GONE`) or taken (`ATTACHMENT_IN_USE`). */
  assertClaimable(ids: readonly string[]): AttachmentRecord[] {
    const records = this.many(ids);
    for (const id of ids) {
      const record = records.get(id);
      assert(record, 'ATTACHMENT_GONE', ATTACHMENT_ERRORS.gone);
      assert(record.messageId === null, 'ATTACHMENT_IN_USE', ATTACHMENT_ERRORS.inUse);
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

  private many(ids: readonly string[]): Map<string, AttachmentRecord> {
    if (ids.length === 0) return new Map();
    const rows = this.db.prepare('SELECT * FROM attachments WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as Row[];
    return new Map(rows.map((r) => [r.id as string, mapRow(r)]));
  }

  /** The attachments of these messages, each message's in order; a message without any is not in the map. */
  forMessages(messageIds: readonly string[]): Map<string, MessageAttachment[]> {
    const byMessage = new Map<string, MessageAttachment[]>();
    if (messageIds.length === 0) return byMessage;
    const rows = this.db
      .prepare('SELECT * FROM attachments WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id, position')
      .all(JSON.stringify(messageIds)) as Row[];
    for (const row of rows) {
      const record = mapRow(row);
      const list = byMessage.get(record.messageId!) ?? [];
      list.push(this.toMessageAttachment(record));
      byMessage.set(record.messageId!, list);
    }
    return byMessage;
  }

  /** Messages with their attachments filled in (the property stays absent on those without). */
  fill<M extends { id: string; attachments?: MessageAttachment[] }>(messages: M[]): M[] {
    const byMessage = this.forMessages(messages.map((m) => m.id));
    if (byMessage.size === 0) return messages;
    return messages.map((m) => {
      const attachments = byMessage.get(m.id);
      return attachments ? { ...m, attachments } : m;
    });
  }

  /** Deletes an upload no message has: the row, then its file. */
  delete(id: string): 'deleted' | 'in-use' | 'missing' {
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
   * Keeps an attachment only while it is unclaimed and younger than `unclaimedTtlMs`, or its message exists. Removes
   * the files no row names whose last change is over an hour old (uploads cut short). Returns what it removed.
   */
  sweep(now: number = Date.now()): { rows: number; files: number } {
    const cutoff = new Date(now - ATTACHMENT_LIMITS.unclaimedTtlMs).toISOString();
    const removed = tx(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id FROM attachments
           WHERE NOT (
             (message_id IS NULL AND created_at > ?)
             OR (message_id IS NOT NULL AND (
               EXISTS (SELECT 1 FROM studio_messages m WHERE m.id = attachments.message_id)
               OR EXISTS (SELECT 1 FROM side_chat_messages s WHERE s.id = attachments.message_id)
             ))
           )`,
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
    const known = this.db.prepare('SELECT 1 FROM attachments WHERE id = ?');
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isFile() || known.get(entry.name) !== undefined) continue;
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
  };
}
