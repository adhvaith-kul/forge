// The browser half of shrinking a large image before upload (uploads.ts shrinkPlan decides; this only draws and encodes).
import { firstWithin, IMAGE_TOO_LARGE, isImageMime, renameFor, shrinkPlan, typeProblem, uploadProblem, type Encoding } from './uploads.ts';

/**
 * The file to upload: unchanged (not an image, or within the limits), or the image drawn on a canvas and re-encoded by
 * shrinkPlan; or why it can't be uploaded. Every attach route (Upload files, drop, paste) goes through this.
 */
export async function prepareUpload(file: File): Promise<{ file: File } | { error: string }> {
  const t = typeProblem(file);
  if (t) return { error: t };
  if (!isImageMime(file.type) || file.type === 'image/gif') {
    const p = uploadProblem(file);
    return p ? { error: p } : { file };
  }
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); } catch { return { error: `${file.name}: the image could not be read.` }; }
  try {
    const plan = shrinkPlan({ name: file.name, mime: file.type, width: bitmap.width, height: bitmap.height, size: file.size });
    if (plan.action === 'keep') return { file };
    if (plan.action === 'refuse') return { error: plan.reason };
    const sizes: number[] = [];
    for (const enc of plan.attempts) {
      const blob = await draw(bitmap, plan.width, plan.height, enc);
      sizes.push(blob?.size ?? Infinity);
      if (blob && firstWithin(sizes) === sizes.length - 1) {
        return { file: new File([blob], renameFor(file.name, blob.type || enc.mime), { type: blob.type || enc.mime, lastModified: file.lastModified }) };
      }
    }
    return { error: IMAGE_TOO_LARGE(file.name) };
  } finally {
    bitmap.close();
  }
}

/** The bitmap at width×height, encoded. JPEG has no transparency, so it is drawn on white. */
function draw(bitmap: ImageBitmap, width: number, height: number, enc: Encoding): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) return Promise.resolve(null);
  if (enc.mime === 'image/jpeg') { g.fillStyle = '#fff'; g.fillRect(0, 0, width, height); }
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, width, height);
  return new Promise(resolve => canvas.toBlob(resolve, enc.mime, enc.quality));
}
