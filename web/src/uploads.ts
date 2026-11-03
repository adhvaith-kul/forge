// What the sources endpoint accepts (server/sources/sources.ts and extract.ts), checked in the browser before any bytes are
// sent, so the owner gets a clear message at once. Pure: no DOM (test/attachments.test.ts keeps it equal to the server's).
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** The types sources accept (server/sources/extract.ts EXT_KIND), for the file picker and the early check. */
export const UPLOAD_EXTENSIONS = ['.pdf', '.docx', '.md', '.markdown', '.txt', '.text'];
export const UNSUPPORTED = (name: string) => `${name}: unsupported file type. Use PDF, Word (.docx), Markdown or plain text.`;
export const TOO_LARGE = (name: string) => `${name} is larger than 50 MB.`;

/** Why a file can't be uploaded as a source (its type or size), or null. Checked before any bytes are sent. */
export function uploadProblem(file: { name: string; size: number }): string | null {
  const dot = file.name.lastIndexOf('.');
  const ext = dot > 0 ? file.name.slice(dot).toLowerCase() : '';
  if (!UPLOAD_EXTENSIONS.includes(ext)) return UNSUPPORTED(file.name || 'This file');
  if (file.size > MAX_UPLOAD_BYTES) return TOO_LARGE(file.name);
  if (file.size === 0) return `${file.name} is empty.`;
  return null;
}
