import { assert, attachmentTypeOf, type MessageAttachment } from '#shared';
import type { RuntimeAttachment } from '#runtime';
import type { Store } from '#store';
import type { AttachmentLoader, AttachmentSize } from './prompt-budget.ts';

type Stored = Pick<MessageAttachment, 'id' | 'kind' | 'name' | 'mimeType' | 'sizeBytes'>;

/**
 * How a model is given an attachment: an image as an image, a pasted text and a text file as text, a PDF as a file. A
 * file's format is the one its name's extension has in `ATTACHMENT_TYPES` (as when it was uploaded).
 */
function formatOf(a: Stored): RuntimeAttachment['kind'] {
  if (a.kind === 'image') return 'image';
  if (a.kind === 'pasted-text') return 'text';
  const format = attachmentTypeOf(a.name)?.format;
  assert(format === 'text' || format === 'pdf', 'ATTACHMENT_TYPE', `${a.name} can't be given to a model.`);
  return format === 'text' ? 'text' : 'file';
}

/** Reads an attachment's bytes for the message being answered. */
export function attachmentLoader(store: Store): AttachmentLoader {
  return (a) => {
    const path = store.attachments.pathOf(a.id);
    const base = { name: a.name, mimeType: a.mimeType, path };
    switch (formatOf(a)) {
      case 'image':
        return { kind: 'image', ...base, data: store.attachments.readBytes(a.id).toString('base64') };
      case 'text':
        return { kind: 'text', ...base, text: store.attachments.readText(a.id) };
      case 'file':
        return { kind: 'file', ...base, sizeBytes: a.sizeBytes };
    }
  };
}

/** What a fit check counts of each attachment; only texts are read. */
export function attachmentSizes(store: Store, attachments: readonly Stored[]): AttachmentSize[] {
  return attachments.map((a): AttachmentSize => {
    switch (formatOf(a)) {
      case 'image':
        return { kind: 'image' };
      case 'text':
        return { kind: 'text', text: store.attachments.readText(a.id) };
      case 'file':
        return { kind: 'file', name: a.name, mimeType: a.mimeType, sizeBytes: a.sizeBytes };
    }
  });
}
