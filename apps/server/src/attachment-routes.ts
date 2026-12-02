import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  ATTACHMENT_LIMITS,
  InvariantError,
  KeepAttachmentsSchema,
  PastedTextUploadSchema,
  assert,
  attachmentTypeOf,
  type AttachmentFormat,
  type AttachmentType,
} from '#shared';
import { countLines, formatBytes } from '#shared/attachment-text';
import { ATTACHMENT_ERRORS, sanitizeAttachmentName, type Arrival, type AttachmentRecord, type Store } from '#store';
import { optionalJson } from './task-routes.ts';
import { isJsonContentType } from './trust.ts';

/** What an upload may be; smaller in tests. */
export interface AttachmentLimits {
  maxFileBytes: number;
}

/** The body may be this much larger than the file it carries (multipart framing). */
const FORM_OVERHEAD_BYTES = 1024 * 1024;

/** The start of each image format's file. */
const IMAGE_SIGNATURES: Record<string, { label: string; matches: (b: Uint8Array) => boolean }> = {
  'image/png': { label: 'PNG', matches: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  'image/jpeg': { label: 'JPEG', matches: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  'image/gif': { label: 'GIF', matches: (b) => startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a')) },
  'image/webp': { label: 'WebP', matches: (b) => startsWith(b, ascii('RIFF')) && startsWith(b.subarray(8), ascii('WEBP')) },
};

function ascii(s: string): number[] {
  return Array.from(s, (ch) => ch.charCodeAt(0));
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((b, i) => bytes[i] === b);
}

/** Valid UTF-8 without U+0000. */
function isText(bytes: Uint8Array): boolean {
  try {
    return !new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\u0000');
  } catch {
    return false;
  }
}

/** Refuses bytes that are not what the file's type says (`ATTACHMENT_CONTENT`). */
function assertContent(name: string, type: AttachmentType, bytes: Uint8Array): void {
  let label: string;
  let ok: boolean;
  if (type.format === 'image') {
    const signature = IMAGE_SIGNATURES[type.mimeType];
    assert(signature, 'ATTACHMENT_TYPE', `${name} can't be attached. Attach images (PNG, JPEG, GIF, WebP), PDFs, or text and code files.`);
    label = signature.label;
    ok = signature.matches(bytes);
  } else if (type.format === 'pdf') {
    label = 'PDF';
    ok = startsWith(bytes, ascii('%PDF-'));
  } else {
    label = 'text';
    ok = isText(bytes);
  }
  assert(ok, 'ATTACHMENT_CONTENT', `${name} is not a valid ${label} file.`);
}

/** How an attachment's bytes are served. */
function formatOf(record: AttachmentRecord): AttachmentFormat | null {
  if (record.kind === 'image') return 'image';
  if (record.kind === 'pasted-text') return 'text';
  return attachmentTypeOf(record.name)?.format ?? null;
}

/** `Content-Disposition`: an ASCII `filename` (anything else, `"` and `\` as `_`) and the exact UTF-8 `filename*`. */
export function contentDisposition(disposition: 'inline' | 'attachment', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/gu, '_');
  // encodeURIComponent leaves ' ( ) * as they are; RFC 8187 does not allow them unencoded.
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** Text that can be stored as UTF-8 and read back the same: no U+0000 and no lone surrogate. */
export function isStorableText(text: string): boolean {
  // ES2024 (Node 20+); the server's TypeScript lib is ES2023.
  return !text.includes('\u0000') && (text as string & { isWellFormed(): boolean }).isWellFormed();
}

const notFound = () => new InvariantError('ATTACHMENT_NOT_FOUND', 'This attachment is no longer on the server.');

const tooLarge = (what: string, limits: AttachmentLimits) =>
  new InvariantError('ATTACHMENT_TOO_LARGE', `${what} is larger than ${formatBytes(limits.maxFileBytes)}. Attach a smaller file.`);

/** Each message request's arrival (see `trackMessageArrival`), by its request. */
const arrivals = new WeakMap<Request, Arrival>();

/**
 * For the routes that send a message (`POST /api/initiatives/:id/messages`, `POST /api/side-chats/:id/messages`),
 * mounted before anything reads the body: each POST is tracked from the moment it arrives (`AttachmentStore.arrive`),
 * as its body may claim uploads; `sendClaiming` decides once the body is read. Tracking ends when the request does,
 * at the latest.
 */
export function trackMessageArrival(store: Store): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const arrival = store.attachments.arrive();
    arrivals.set(c.req.raw, arrival);
    try {
      await next();
    } finally {
      arrival.end();
    }
  };
}

/**
 * Sends a message whose body has been read. Without attachments it is tracked no longer, and never refused here. With
 * attachments: one that arrived after the server began to stop is refused (`ATTACHMENTS_FOLDER_BUSY`); one that arrived
 * before claims them as admitted work, and is tracked until its claim is done. `send` claims before it first awaits
 * (the studio and side chats store the question, with its claim, synchronously), so tracking ends when it returns.
 */
export function sendClaiming<T>(c: Context, attachmentIds: readonly string[] | undefined, send: () => Promise<T>): Promise<T> {
  const arrival = arrivals.get(c.req.raw);
  if (arrival === undefined || attachmentIds === undefined || attachmentIds.length === 0) {
    arrival?.end();
    return send();
  }
  assert(arrival.admitted, 'ATTACHMENTS_FOLDER_BUSY', ATTACHMENT_ERRORS.stopping);
  try {
    return arrival.run(send);
  } finally {
    arrival.end();
  }
}

/** Uploading, reading and removing attachments. Messages take them by id (see the message routes). */
export function mountAttachmentRoutes(app: Hono, { store, limits }: { store: Store; limits: AttachmentLimits }): void {
  // Each request that writes to the folder is admitted before it reads its body: once the server is stopping, a new one
  // is refused, and one admitted before still finishes before the folder's lock is given up (see `dispose`).
  const admitted: MiddlewareHandler = (_c, next) => store.attachments.admit(next);

  app.post(
    '/api/attachments',
    admitted,
    bodyLimit({
      maxSize: limits.maxFileBytes + FORM_OVERHEAD_BYTES,
      onError: () => {
        throw tooLarge('The file', limits);
      },
    }),
    async (c) => {
      const contentType = c.req.header('content-type');
      if (isJsonContentType(contentType)) {
        const { text } = PastedTextUploadSchema.parse(await optionalJson(c));
        assert(isStorableText(text), 'ATTACHMENT_CONTENT', "The pasted text contains characters that can't be stored.");
        const attachment = store.attachments.create({
          kind: 'pasted-text',
          name: 'Pasted text',
          mimeType: 'text/plain',
          bytes: new TextEncoder().encode(text),
          lineCount: countLines(text),
        });
        return c.json(attachment, 201);
      }
      const isForm = (contentType ?? '').split(';')[0]!.trim().toLowerCase() === 'multipart/form-data';
      assert(isForm, 'ATTACHMENT_UPLOAD', 'Send a file as multipart form data, or pasted text as JSON.');

      let form: FormData;
      try {
        form = await c.req.raw.formData();
      } catch (err) {
        if (err instanceof InvariantError) throw err;
        throw new InvariantError('ATTACHMENT_FORM', 'The upload could not be read. Attach the file again.');
      }
      const entries = [...form.entries()];
      const file = entries[0]?.[1];
      assert(
        entries.length === 1 && entries[0]![0] === 'file' && typeof file !== 'string' && file !== undefined,
        'ATTACHMENT_FORM',
        'Send one file, in the form field "file".',
      );

      const name = sanitizeAttachmentName(file.name);
      assert(name !== null, 'ATTACHMENT_NAME', 'This file has no usable name. Rename it and attach it again.');
      const type = attachmentTypeOf(name);
      assert(type, 'ATTACHMENT_TYPE', `${name} can't be attached. Attach images (PNG, JPEG, GIF, WebP), PDFs, or text and code files.`);
      assert(file.size > 0, 'ATTACHMENT_EMPTY', `${name} is empty. Attach a file with something in it.`);
      if (file.size > limits.maxFileBytes) throw tooLarge(name, limits);
      const bytes = new Uint8Array(await file.arrayBuffer());
      assertContent(name, type, bytes);
      const attachment = store.attachments.create({
        kind: type.format === 'image' ? 'image' : 'file',
        name,
        mimeType: type.mimeType,
        bytes,
      });
      return c.json(attachment, 201);
    },
  );

  // The uploads a browser's drafts and unsent messages still hold: kept for another `unclaimedTtlMs` (see the schema).
  app.post('/api/attachments/keep', admitted, async (c) => {
    const { ids } = KeepAttachmentsSchema.parse(await optionalJson(c));
    return c.json(store.attachments.keep(ids, Date.now()));
  });

  // Hono answers HEAD with this handler (its body dropped): HEAD only looks at the file, GET opens it once and sends
  // what it opened. A file that is missing, or not the size its row says, is not found.
  app.get('/api/attachments/:id', async (c) => {
    const record = store.attachments.get(c.req.param('id'));
    if (!record) throw notFound();
    const file = store.attachments.pathOf(record.id);
    let handle: FileHandle | null = null;
    let size: number;
    try {
      if (c.req.method === 'HEAD') {
        size = (await fs.promises.stat(file)).size;
      } else {
        handle = await fs.promises.open(file, 'r');
        size = (await handle.stat()).size;
      }
    } catch (err) {
      await handle?.close();
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw notFound();
      throw err;
    }
    if (size !== record.sizeBytes) {
      await handle?.close();
      throw notFound();
    }
    const format = formatOf(record);
    const headers = new Headers({
      'Content-Type': format === 'image' ? record.mimeType : format === 'pdf' ? 'application/pdf' : format === 'text' ? 'text/plain; charset=utf-8' : 'application/octet-stream',
      'Content-Disposition': contentDisposition(format === 'image' ? 'inline' : 'attachment', record.name),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Length': String(size),
    });
    if (handle === null) return new Response(null, { status: 200, headers });
    const body = Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
    return new Response(body, { status: 200, headers });
  });

  app.delete('/api/attachments/:id', admitted, (c) => {
    const outcome = store.attachments.delete(c.req.param('id'));
    assert(outcome !== 'missing', 'ATTACHMENT_NOT_FOUND', 'This attachment is no longer on the server.');
    assert(outcome !== 'in-use', 'ATTACHMENT_IN_USE', 'This attachment belongs to a sent message and stays with it.');
    return c.json({ ok: true });
  });
}

export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = { maxFileBytes: ATTACHMENT_LIMITS.maxFileBytes };
