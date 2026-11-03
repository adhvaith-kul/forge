// Image sources (docs/DESIGN.md → Message box → Attachments): a thumbnail wherever an image is listed (the message box
// chip, the sent message, the Library's Sources) and the image viewer, a dialog showing the full image. The bytes come from
// GET /sources/:id/image with the API token (an <img src> can't send it), so each image is fetched once and shown from a
// blob: URL.
import { useEffect, useState } from 'react';
import { token } from '../api.ts';
import { fileSize } from '../lib.ts';
import { openSource } from '../store.ts';
import { Button, Dialog, cx } from '../ui/index.ts';

const urls = new Map<string, Promise<string>>();

/** The image source's blob: URL (fetched once per source), null while loading, or 'error'. */
export function useSourceImage(sourceId: string | null | undefined): string | null | 'error' {
  const [url, setUrl] = useState<string | null | 'error'>(null);
  useEffect(() => {
    if (!sourceId) { setUrl(null); return; }
    let live = true;
    if (!urls.has(sourceId)) {
      const p = fetch(`/api/sources/${sourceId}/image`, { headers: { 'x-al-token': token } })
        .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.blob(); })
        .then(b => URL.createObjectURL(b));
      p.catch(() => urls.delete(sourceId));
      urls.set(sourceId, p);
    }
    urls.get(sourceId)!.then(u => { if (live) setUrl(u); }, () => { if (live) setUrl('error'); });
    return () => { live = false; };
  }, [sourceId]);
  return url;
}

/** An image's thumbnail (cover-cropped to its box). `src` (a local preview) is used before the source exists. */
export function ImageThumb({ sourceId, src, className }: { sourceId?: string | null; src?: string; className?: string }) {
  const fetched = useSourceImage(src ? null : sourceId);
  const url = src ?? (fetched && fetched !== 'error' ? fetched : null);
  return (
    <span className={cx('image-thumb', className, !url && 'is-empty')} aria-hidden="true">
      {url && <img src={url} alt="" draggable={false} />}
    </span>
  );
}

export interface ViewedImage { sourceId: string; title: string; filename: string; size: number }

/** The full image in a dialog: its title, file name and size; Open in Sources goes to the source in the Library. */
export function ImageViewer({ image, onClose }: { image: ViewedImage; onClose: () => void }) {
  const url = useSourceImage(image.sourceId);
  return (
    <Dialog title={image.title} size="lg" className="image-viewer" onClose={onClose} footer={<>
      <span className="hint">{image.filename} · {fileSize(image.size)}</span>
      <Button onClick={() => { onClose(); openSource(image.sourceId); }}>Open in Sources</Button>
      <Button variant="primary" onClick={onClose}>Close</Button>
    </>}>
      <div className="image-viewer-frame">
        {url === 'error' ? <p className="error-text">The image could not be loaded.</p>
          : url ? <img src={url} alt={image.title} /> : <span className="spinner" aria-label="Loading the image" />}
      </div>
    </Dialog>
  );
}
