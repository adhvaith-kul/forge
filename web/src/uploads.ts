// What the sources endpoint accepts (server/sources/sources.ts and extract.ts), checked in the browser before any bytes are
// sent, so the owner gets a clear message at once. Pure: no DOM (test/attachments.test.ts keeps it equal to the server's).
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Images are smaller (server/sources/extract.ts MAX_IMAGE_BYTES: Claude's 5 MB limit on the base64-encoded image). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024 * 3 / 4;
/** Image types: extension → its exact MIME type (server/sources/extract.ts KIND_MIME). */
export const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const isImageMime = (mime: string) => IMAGE_MIMES.includes(mime);
/** The types sources accept (server/sources/extract.ts EXT_KIND), for the file picker and the early check. */
export const UPLOAD_EXTENSIONS = ['.pdf', '.docx', '.md', '.markdown', '.txt', '.text', ...Object.keys(IMAGE_TYPES)];
export const UNSUPPORTED = (name: string) => `${name}: unsupported file type. Use PDF, Word (.docx), Markdown, plain text, or a PNG, JPEG, GIF or WebP image.`;
export const TOO_LARGE = (name: string) => `${name} is larger than 50 MB.`;
export const IMAGE_TOO_LARGE = (name: string) => `${name} is larger than 3.75 MB, the most an image can be for Claude to see it.`;

const extOf = (name: string) => { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot).toLowerCase() : ''; };

/**
 * Why a file can't be uploaded as a source (its type or size), or null. Checked before any bytes are sent. An image needs
 * both: an image extension and the browser's exact MIME type for it (`type`; a file with another type is refused).
 */
export function uploadProblem(file: { name: string; size: number; type?: string }): string | null {
  const ext = extOf(file.name);
  if (!UPLOAD_EXTENSIONS.includes(ext)) return UNSUPPORTED(file.name || 'This file');
  const image = IMAGE_TYPES[ext];
  if (image && file.type !== undefined && file.type !== image) return UNSUPPORTED(file.name);
  if (file.size === 0) return `${file.name} is empty.`;
  if (image && file.size > MAX_IMAGE_BYTES) return IMAGE_TOO_LARGE(file.name);
  if (file.size > MAX_UPLOAD_BYTES) return TOO_LARGE(file.name);
  return null;
}

/** A pasted image's extension by its exact MIME type (clipboard files come named "image.png" or unnamed). */
export const PASTE_EXTENSION: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
/** The name a pasted image is given: "Pasted image 1.png", numbered within the message box. Undefined for other types. */
export function pastedName(mime: string, n: number): string | undefined {
  const ext = PASTE_EXTENSION[mime];
  return ext ? `Pasted image ${n}${ext}` : undefined;
}
