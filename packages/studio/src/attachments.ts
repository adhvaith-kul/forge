import { ATTACHMENT_LIMITS, AttachmentInvariantError, assert, attachmentTypeOf, type MessageAttachment } from '#shared';
import { attachmentNotes, type RuntimeAttachment } from '#runtime';
import type { Store } from '#store';
import type { AttachmentLoader } from './prompt-budget.ts';

/** What a loader is given: a stored attachment as messages carry it (or an upload's row). */
export type StoredAttachment = Pick<MessageAttachment, 'id' | 'kind' | 'name' | 'mimeType' | 'sizeBytes' | 'unavailable'>;

/**
 * How a model is given an attachment: an image as an image, a pasted text and a text file as text, a PDF as a file. A
 * file's format is the one its name's extension has in `ATTACHMENT_TYPES` (as when it was uploaded).
 */
function formatOf(a: StoredAttachment): 'image' | 'text' | 'file' {
  if (a.kind === 'image') return 'image';
  if (a.kind === 'pasted-text') return 'text';
  const format = attachmentTypeOf(a.name)?.format;
  assert(format === 'text' || format === 'pdf', 'ATTACHMENT_TYPE', `${a.name} can't be given to a model.`);
  return format === 'text' ? 'text' : 'file';
}

const unavailable = (a: StoredAttachment): RuntimeAttachment => ({ kind: 'note', name: a.name, text: attachmentNotes.unavailable(a.name) });

/**
 * An attachment as a model is given it. One whose file is missing or not its recorded size is a note saying it is no
 * longer available; an image over `maxModelImageBytes` is a note saying it is too large. A text is read now; an image's
 * bytes only when a runtime sends it as an image.
 */
function load(store: Store, a: StoredAttachment): RuntimeAttachment {
  if (a.unavailable) return unavailable(a);
  const path = store.attachments.pathOf(a.id);
  const base = { name: a.name, mimeType: a.mimeType, path };
  switch (formatOf(a)) {
    case 'image': {
      if (a.sizeBytes > ATTACHMENT_LIMITS.maxModelImageBytes) return { kind: 'note', name: a.name, text: attachmentNotes.imageTooLarge(a.name, a.sizeBytes) };
      if (!store.attachments.isIntact(a.id, a.sizeBytes)) return unavailable(a);
      let data: string | undefined;
      const read = (): string => {
        const bytes = store.attachments.readIntact(a.id, a.sizeBytes);
        if (bytes === null) throw new AttachmentInvariantError('ATTACHMENT_GONE', `The image ${a.name} is no longer on the server. Send the message again without it.`, [a.id]);
        return bytes.toString('base64');
      };
      return { kind: 'image', ...base, sizeBytes: a.sizeBytes, data: () => (data ??= read()) };
    }
    case 'text': {
      const bytes = store.attachments.readIntact(a.id, a.sizeBytes);
      return bytes === null ? unavailable(a) : { kind: 'text', ...base, text: bytes.toString('utf8') };
    }
    case 'file':
      return store.attachments.isIntact(a.id, a.sizeBytes) ? { kind: 'file', ...base, sizeBytes: a.sizeBytes } : unavailable(a);
  }
}

/**
 * Gives the attachments of the message being answered their content, each read at most once: make one for a fit
 * check, and one for a turn (shared by its fresh and resumed prompts).
 */
export function attachmentLoader(store: Store): AttachmentLoader {
  const loaded = new Map<string, RuntimeAttachment>();
  return (a) => {
    let found = loaded.get(a.id);
    if (found === undefined) {
      found = load(store, a);
      loaded.set(a.id, found);
    }
    return found;
  };
}
