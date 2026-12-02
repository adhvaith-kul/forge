import { z } from 'zod';

// Files, images and pasted text sent with a message. The server decides what a file is from an explicit table of
// extensions (below) and checks its bytes against that; nothing is guessed from what the browser says it is.

export const ATTACHMENT_LIMITS = {
  /** Attachments on one message. */
  maxPerMessage: 10,
  /** Bytes of one uploaded file. */
  maxFileBytes: 25 * 1024 * 1024,
  /** UTF-8 bytes of one pasted text. */
  maxPastedTextBytes: 512 * 1024,
  /** Characters of a file name as it is kept (longer ones are cut, the extension kept). */
  maxNameChars: 200,
  /**
   * An upload no message has taken is deleted this long after it was uploaded or last kept (`POST /api/attachments/keep`),
   * whichever is later. Browsers keep what their drafts and unsent messages hold, each time they load and once a day.
   */
  unclaimedTtlMs: 30 * 24 * 60 * 60 * 1000,
  /** Ids in one `POST /api/attachments/keep`. */
  maxKeepIds: 1_000,
  /** Tokens an image is counted as in a prompt's budget. */
  imageTokens: 1_600,
  /** Bytes of an image sent to a model as an image; a larger one is given as a note saying so. */
  maxModelImageBytes: 5 * 1024 * 1024,
} as const;

export type AttachmentKind = 'image' | 'file' | 'pasted-text';

/** How the server treats a file type. `text`: valid UTF-8 without NUL bytes, given to models as text. */
export type AttachmentFormat = 'image' | 'pdf' | 'text';

export interface AttachmentType {
  /** The MIME type the attachment is recorded and (for images and PDFs) served with. */
  mimeType: string;
  format: AttachmentFormat;
}

const text = (mimeType: string): AttachmentType => ({ mimeType, format: 'text' });

/** Every file type that can be attached, by lower-case extension (with the dot). Anything else is refused. */
export const ATTACHMENT_TYPES: Readonly<Record<string, AttachmentType>> = {
  '.png': { mimeType: 'image/png', format: 'image' },
  '.jpg': { mimeType: 'image/jpeg', format: 'image' },
  '.jpeg': { mimeType: 'image/jpeg', format: 'image' },
  '.gif': { mimeType: 'image/gif', format: 'image' },
  '.webp': { mimeType: 'image/webp', format: 'image' },
  '.pdf': { mimeType: 'application/pdf', format: 'pdf' },
  '.txt': text('text/plain'),
  '.log': text('text/plain'),
  '.md': text('text/markdown'),
  '.markdown': text('text/markdown'),
  '.csv': text('text/csv'),
  '.tsv': text('text/tab-separated-values'),
  '.json': text('application/json'),
  '.yaml': text('application/yaml'),
  '.yml': text('application/yaml'),
  '.toml': text('application/toml'),
  '.xml': text('application/xml'),
  '.html': text('text/html'),
  '.css': text('text/css'),
  '.js': text('text/javascript'),
  '.mjs': text('text/javascript'),
  '.cjs': text('text/javascript'),
  '.jsx': text('text/javascript'),
  '.ts': text('text/typescript'),
  '.tsx': text('text/typescript'),
  '.py': text('text/x-python'),
  '.rb': text('text/x-ruby'),
  '.go': text('text/x-go'),
  '.rs': text('text/x-rust'),
  '.java': text('text/x-java'),
  '.kt': text('text/x-kotlin'),
  '.swift': text('text/x-swift'),
  '.c': text('text/x-c'),
  '.h': text('text/x-c'),
  '.cpp': text('text/x-c++'),
  '.hpp': text('text/x-c++'),
  '.cs': text('text/x-csharp'),
  '.php': text('text/x-php'),
  '.sh': text('text/x-shellscript'),
  '.sql': text('application/sql'),
  '.graphql': text('application/graphql'),
  '.diff': text('text/x-diff'),
  '.patch': text('text/x-diff'),
};

/** The `accept` attribute for the file picker: exactly the extensions above. */
export const ATTACHMENT_ACCEPT = Object.keys(ATTACHMENT_TYPES).join(',');

/** The type of a file name by its last extension (case-insensitive); null when it cannot be attached. */
export function attachmentTypeOf(name: string): AttachmentType | null {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  return ATTACHMENT_TYPES[name.slice(dot).toLowerCase()] ?? null;
}

/** An attachment as messages carry it and `POST /api/attachments` answers it. */
export interface MessageAttachment {
  id: string;
  kind: AttachmentKind;
  /** The file name, or "Pasted text". */
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** `/api/attachments/:id`. */
  url: string;
  /** The whole text of a `pasted-text` attachment (only those). */
  text?: string;
  /** Lines of a `pasted-text` attachment (only those). */
  lineCount?: number;
  /** Its bytes are gone from the server (e.g. a partial restore): it is listed, but cannot be opened or given to a model. */
  unavailable?: true;
}

/** An attachment id as the server makes them (a UUID). */
export const AttachmentIdSchema = z.string().uuid();

/** The attachments field of a message send: uploaded ids, in the order they are shown. */
export const MessageAttachmentIdsSchema = z
  .array(AttachmentIdSchema)
  .max(ATTACHMENT_LIMITS.maxPerMessage)
  .refine((ids) => new Set(ids).size === ids.length, 'An attachment is listed twice');

/** `POST /api/attachments` with a JSON body: a pasted text. (A file is sent as multipart form data, field `file`.) */
export const PastedTextUploadSchema = z
  .object({
    kind: z.literal('pasted-text'),
    text: z
      .string()
      .min(1)
      .refine((t) => new TextEncoder().encode(t).length <= ATTACHMENT_LIMITS.maxPastedTextBytes, 'The pasted text is too long'),
  })
  .strict();

/**
 * `POST /api/attachments/keep`: the uploads a browser's drafts and unsent messages still hold. Each one that exists and
 * no message has taken is kept for another `unclaimedTtlMs`. Answer: `{ kept: string[]; claimed: string[] }`: the ids
 * kept, and those a stored message holds; any other id is gone from the server.
 */
export const KeepAttachmentsSchema = z
  .object({ ids: z.array(AttachmentIdSchema).max(ATTACHMENT_LIMITS.maxKeepIds) })
  .strict();
