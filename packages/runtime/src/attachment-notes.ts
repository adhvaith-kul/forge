import { formatBytes } from '#shared/attachment-text';
import type { RuntimeAttachment } from './types.ts';

// What a model is given in place of an attachment it cannot take as it is. The same words for every runtime.

export const attachmentNotes = {
  /** An image for a model without image input. */
  imageUnreadable: (name: string, modelId: string) =>
    `[Image "${name}" was attached, but ${modelId} cannot read images. Tell the user if it matters.]`,
  /** A text file or pasted text, inline. */
  textBlock: (a: Extract<RuntimeAttachment, { kind: 'text' }>) =>
    `<attachment name="${a.name.replaceAll('"', '&quot;')}" type="${a.mimeType}">\n${a.text}\n</attachment>`,
  /** A PDF, where only text and images are given. */
  pdfUnreadable: (a: Extract<RuntimeAttachment, { kind: 'file' }>) =>
    `[PDF "${a.name}" (${formatBytes(a.sizeBytes)}) was attached, but this model is given only text and images. Tell the user if it matters.]`,
} as const;
