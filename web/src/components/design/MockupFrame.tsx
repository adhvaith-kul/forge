// One mockup version in a sandboxed iframe (web/src/mockup.ts): rendered at the device's real width and scaled as a
// whole, so a frame on the board, in the focused view and in Compare is the same page at a given scale. `lazy` frames
// load only while on screen (the board can hold dozens). Click-through (data-screen links) is accepted only from this
// frame and only for screens of the same design.
import { useEffect, useRef, useState } from 'react';
import { DEVICE_WIDTHS, MOCKUP_SANDBOX, parseNavigateMessage, type Device } from '../../mockup.ts';
import { cx } from '../../ui/index.ts';
import { frameUrl } from './designData.ts';

export function MockupFrame({ mockupId, title, device, scale, height, interactive = false, lazy = false, screens, onNavigate, className }: {
  mockupId: string; title: string; device: Device; scale: number;
  /** The page height shown, in CSS px at 100% (the frame scrolls inside beyond it). */
  height: number;
  interactive?: boolean; lazy?: boolean;
  /** Screens of this design (click-through targets). */
  screens?: readonly string[];
  onNavigate?: (screen: string) => void;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [visible, setVisible] = useState(!lazy);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!lazy) { setVisible(true); return; }
    const el = box.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const io = new IntersectionObserver(entries => setVisible(entries.some(e => e.isIntersecting)), { rootMargin: '240px' });
    io.observe(el);
    return () => io.disconnect();
  }, [lazy]);

  useEffect(() => {
    if (!visible) { setSrc(null); return; }
    let live = true;
    setFailed(false);
    frameUrl(mockupId).then(u => { if (live) setSrc(u); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [mockupId, visible]);

  useEffect(() => {
    if (!onNavigate || !interactive) return;
    const onMessage = (e: MessageEvent) => {
      const to = parseNavigateMessage(e, frame.current?.contentWindow ?? null, screens ?? []);
      if (to) onNavigate(to);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onNavigate, interactive, screens]);

  const w = DEVICE_WIDTHS[device];
  return (
    // ui-allow: style — the frame keeps the device's real width and is scaled as a whole (dynamic geometry).
    <div ref={box} className={cx('design-frame', !interactive && 'is-static', className)} style={{ width: Math.round(w * scale), height: Math.round(height * scale) }}>
      {failed ? <span className="design-frame-note">Couldn't load this screen.</span>
        : src && visible ? (
          // ui-allow: style — the same scale on the page itself.
          <iframe ref={frame} className="design-frame-page" title={title} style={{ width: w, height, transform: `scale(${scale})` }}
            sandbox={MOCKUP_SANDBOX} src={src} referrerPolicy="no-referrer" tabIndex={interactive ? 0 : -1} aria-hidden={interactive ? undefined : true} />
        ) : <span className="design-frame-note" aria-hidden="true" />}
    </div>
  );
}
