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
export const GIF_TOO_LARGE = (name: string) =>
  `${name} is larger than 3.75 MB. GIFs aren't shrunk (that would lose their animation), so use a smaller GIF.`;

const extOf = (name: string) => { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot).toLowerCase() : ''; };

/**
 * Why a file's type rules it out (an image needs both an image extension and the browser's exact MIME type for it), or
 * that it is empty; null otherwise. The size limits are separate (uploadProblem), since a large image is shrunk first.
 */
export function typeProblem(file: { name: string; size: number; type?: string }): string | null {
  const ext = extOf(file.name);
  if (!UPLOAD_EXTENSIONS.includes(ext)) return UNSUPPORTED(file.name || 'This file');
  const image = IMAGE_TYPES[ext];
  if (image && file.type !== undefined && file.type !== image) return UNSUPPORTED(file.name);
  if (file.size === 0) return `${file.name} is empty.`;
  return null;
}

/** Why a file can't be uploaded as a source (its type or size), or null. Checked before any bytes are sent. */
export function uploadProblem(file: { name: string; size: number; type?: string }): string | null {
  const t = typeProblem(file);
  if (t) return t;
  const image = IMAGE_TYPES[extOf(file.name)];
  if (image === 'image/gif' && file.size > MAX_IMAGE_BYTES) return GIF_TOO_LARGE(file.name);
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

// ------------------------------------------------------------------ shrinking large images (owner, Nov 2026)
// Like ChatGPT and Claude.ai, a large image is shrunk in the browser before upload, by one fixed rule (shrinkPlan). The
// canvas work is in imageShrink.ts; this part is pure.

/** The longest side an uploaded image keeps; a longer one is scaled down to it, keeping the aspect ratio. */
export const MAX_IMAGE_SIDE = 2000;
/** One way to encode the image: its type and, for JPEG and WebP, the quality. */
export interface Encoding { mime: string; quality?: number }
/** The fallbacks when the image in its own format is still over MAX_IMAGE_BYTES: JPEG at 0.85, then 0.7. */
export const JPEG_FALLBACKS: Encoding[] = [{ mime: 'image/jpeg', quality: 0.85 }, { mime: 'image/jpeg', quality: 0.7 }];

/**
 * What to do with an image before upload, from its pixel size, byte size and exact type:
 * - `keep`: a GIF within the limit (GIFs are never resized: a canvas would drop their frames), or any other image whose
 *   long side is at most MAX_IMAGE_SIDE and size at most MAX_IMAGE_BYTES — uploaded unchanged;
 * - `refuse`: a GIF over the limit;
 * - `scale`: the long side is over MAX_IMAGE_SIDE — drawn at `width`×`height` (long side MAX_IMAGE_SIDE, same ratio);
 * - `re-encode`: within MAX_IMAGE_SIDE but over the byte limit — drawn at its own size.
 * `scale` and `re-encode` try `attempts` in order — its own format (PNG; JPEG and WebP at 0.9), then JPEG 0.85 and 0.7 —
 * and keep the first result within MAX_IMAGE_BYTES (firstWithin); when none is, the image is refused (IMAGE_TOO_LARGE).
 */
export type ShrinkPlan =
  | { action: 'keep' }
  | { action: 'refuse'; reason: string }
  | { action: 'scale' | 're-encode'; width: number; height: number; attempts: Encoding[] };

export function shrinkPlan(img: { name: string; mime: string; width: number; height: number; size: number }): ShrinkPlan {
  if (img.mime === 'image/gif') return img.size <= MAX_IMAGE_BYTES ? { action: 'keep' } : { action: 'refuse', reason: GIF_TOO_LARGE(img.name) };
  const long = Math.max(img.width, img.height);
  if (long <= MAX_IMAGE_SIDE && img.size <= MAX_IMAGE_BYTES) return { action: 'keep' };
  const own: Encoding = img.mime === 'image/png' ? { mime: 'image/png' } : { mime: img.mime, quality: 0.9 };
  const attempts = [own, ...JPEG_FALLBACKS];
  if (long <= MAX_IMAGE_SIDE) return { action: 're-encode', width: img.width, height: img.height, attempts };
  const k = MAX_IMAGE_SIDE / long;
  return { action: 'scale', width: Math.max(1, Math.round(img.width * k)), height: Math.max(1, Math.round(img.height * k)), attempts };
}

/** The index of the first encoded result within MAX_IMAGE_BYTES (sizes in the attempts' order), or -1 when none is. */
export const firstWithin = (sizes: number[]) => sizes.findIndex(s => s <= MAX_IMAGE_BYTES);

/** A re-encoded image's file name: the same name, with the extension changed when the type changed. */
export function renameFor(name: string, mime: string): string {
  const ext = extOf(name);
  if (IMAGE_TYPES[ext] === mime) return name;
  return `${ext ? name.slice(0, -ext.length) : name}${PASTE_EXTENSION[mime]}`;
}
