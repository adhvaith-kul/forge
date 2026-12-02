import { ATTACHMENT_LIMITS, AttachmentIdSchema, type AttachmentKind, type MessageAttachment } from '#shared';

// Attachments as this client keeps them (in storage, on outgoing messages) and reads them from the server. Pure.

/** Where the server serves an attachment: this and its id. */
export const ATTACHMENT_URL_PREFIX = '/api/attachments/';

const KINDS: ReadonlySet<unknown> = new Set<AttachmentKind>(['image', 'file', 'pasted-text']);
const FIELDS: ReadonlySet<string> = new Set(['id', 'kind', 'name', 'mimeType', 'sizeBytes', 'url', 'text', 'lineCount']);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * An attachment as it is kept; null when the value is not exactly that shape: no other fields, an attachment id, one of
 * the kinds, a name and a type, a size, its url on this server, and `text` / `lineCount` only on a pasted text.
 */
export function parseAttachment(value: unknown): MessageAttachment | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some((key) => !FIELDS.has(key))) return null;
  const { id, kind, name, mimeType, sizeBytes, url, text, lineCount } = v;
  if (typeof id !== 'string' || !AttachmentIdSchema.safeParse(id).success || !KINDS.has(kind)) return null;
  if (typeof name !== 'string' || name === '' || typeof mimeType !== 'string' || mimeType === '' || !isCount(sizeBytes)) return null;
  if (typeof url !== 'string' || !url.startsWith(ATTACHMENT_URL_PREFIX)) return null;
  const pasted = kind === 'pasted-text';
  if (text !== undefined && (!pasted || typeof text !== 'string')) return null;
  if (lineCount !== undefined && (!pasted || !isCount(lineCount))) return null;
  return {
    id,
    kind: kind as AttachmentKind,
    name,
    mimeType,
    sizeBytes,
    url,
    ...(text !== undefined ? { text: text as string } : {}),
    ...(lineCount !== undefined ? { lineCount: lineCount as number } : {}),
  };
}

/** A message's attachments: at most one message's worth, each once, every one exactly that shape; null otherwise. */
export function parseAttachments(value: unknown): MessageAttachment[] | null {
  if (!Array.isArray(value) || value.length > ATTACHMENT_LIMITS.maxPerMessage) return null;
  const out: MessageAttachment[] = [];
  for (const item of value) {
    const attachment = parseAttachment(item);
    if (attachment === null || out.some((a) => a.id === attachment.id)) return null;
    out.push(attachment);
  }
  return out;
}

/** Exactly the fields of a `MessageAttachment`, of anything that has them (an item of the message box, a server answer). */
export function toMessageAttachment(item: {
  readonly id: string;
  readonly kind: AttachmentKind;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly url?: string | undefined;
  readonly text?: string | undefined;
  readonly lineCount?: number | undefined;
}): MessageAttachment {
  const { id, kind, name, mimeType, sizeBytes, url, text, lineCount } = item;
  return {
    id,
    kind,
    name,
    mimeType,
    sizeBytes,
    // The server serves every attachment here (see the contract); an item that is ready has it as its url.
    url: url ?? `${ATTACHMENT_URL_PREFIX}${id}`,
    ...(text !== undefined ? { text } : {}),
    ...(lineCount !== undefined ? { lineCount } : {}),
  };
}

/** The same attachments in the same order (none and an empty list are the same). */
export function sameAttachmentIds(a: readonly { readonly id: string }[] | undefined, b: readonly { readonly id: string }[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((item, i) => item.id === y[i]!.id);
}
