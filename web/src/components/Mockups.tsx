// The right pane's Mockups tab (design discussions only: explicit group.stage === 'design'). It shows the mockups of the
// discussion's design document — the UI/UX designer's self-contained HTML screens — in a sandboxed iframe
// (web/src/mockup.ts) that cannot reach the network or the app: screen list, device widths, versions, what the
// approved version covers, and Approve. The pane header's expand control widens the pane for a larger preview. A reply's mockup chip opens a given screen and version here (store.mockupFocus).
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { attempt, clearMockupFocus, toast, useStore } from '../store.ts';
import type { DocDetail, Mockup, MockupsView } from '../types.ts';
import { DEVICE_WIDTHS, MOCKUP_SANDBOX, parseNavigateMessage, type Device } from '../mockup.ts';
import { Button, EmptyState, RowButton, SectionHeader, Segmented, Select, Tag, cx } from '../ui/index.ts';

/** Preview height of a mockup page, in CSS px at 100%. */
const MOCKUP_HEIGHT = 720;

/** The design document of the open discussion (one living document per discussion; kind 'design' in design discussions). */
function useDesignDocumentId(): string | null {
  const discussionId = useStore(s => s.selectedDiscussionId);
  const fromView = useStore(s => (s.discussionView?.document?.kind === 'design' ? s.discussionView.document.id : null));
  const fromDocs = useStore(s => s.docs.find(d => d.kind === 'design' && d.discussionId === discussionId)?.id ?? null);
  return fromView ?? fromDocs;
}

export function MockupsTab() {
  const documentId = useDesignDocumentId();
  const focus = useStore(s => s.mockupFocus);
  // A chip may name another design document of the project; it opens that one.
  const shown = focus?.documentId ?? documentId;
  if (!shown) {
    return (
      <div className="docs-body mockups-body">
        <EmptyState icon="doc" title="No design document yet">
          The designer creates this discussion's design document, then adds one self-contained HTML mockup per screen.
        </EmptyState>
      </div>
    );
  }
  return <div className="docs-body mockups-body"><MockupPreview key={shown} documentId={shown} /></div>;
}

/** One design document's mockups: screen list, device widths, versions, approval coverage, and Approve. */
function MockupPreview({ documentId }: { documentId: string }) {
  const tick = useStore(s => s.designTick);
  const focus = useStore(s => s.mockupFocus);
  const wide = useStore(s => s.paneWide);
  const [view, setView] = useState<MockupsView | null>(null);
  const [doc, setDoc] = useState<DocDetail | null>(null);
  const [screen, setScreen] = useState<string | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [device, setDevice] = useState<Device>('mobile');
  const [page, setPage] = useState<Mockup | null>(null);
  const [busy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  // The page renders at the device's real width and is scaled down to fit the pane (never up), so nothing hides.
  const viewport = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState(0);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setAvail(el.clientWidth));
    ro.observe(el);
    setAvail(el.clientWidth);
    return () => ro.disconnect();
  }, [view?.screens.length]);
  const scale = avail > 0 ? Math.min(1, avail / DEVICE_WIDTHS[device]) : 1;

  useEffect(() => {
    void attempt(async () => {
      const [v, d] = await Promise.all([api.mockups(documentId), api.document(documentId)]);
      setView(v); setDoc(d);
      setScreen(cur => (cur && v.screens.some(s => s.screen === cur) ? cur : v.screens[0]?.screen ?? null));
    });
  }, [documentId, tick]);
  // A chip names one screen and version: show exactly that (only screens this document has).
  useEffect(() => {
    if (!focus || focus.documentId !== documentId || !view) return;
    if (view.screens.some(s => s.screen === focus.screen)) { setScreen(focus.screen); setVersion(focus.version); }
    clearMockupFocus();
  }, [focus, documentId, view]);
  const current = view?.screens.find(s => s.screen === screen) ?? null;
  const shown = version ?? current?.version ?? null;
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!screen || shown === null) { setPage(null); setSrc(null); return; }
    let live = true;
    void (async () => {
      const m = await api.mockup(documentId, screen, shown);
      const { url } = await api.mockupFrame(m.id);
      if (live) { setPage(m); setSrc(url); }
    })().catch(e => toast((e as Error).message));
    return () => { live = false; };
  }, [documentId, screen, shown]);
  // Click-through: only navigate messages from this iframe, only to screens of this document.
  useEffect(() => {
    const screens = view?.screens.map(s => s.screen) ?? [];
    const onMessage = (e: MessageEvent) => {
      const to = parseNavigateMessage(e, frame.current?.contentWindow ?? null, screens);
      if (to) { setScreen(to); setVersion(null); }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [view]);

  if (!view || !doc) return <p className="hint">Loading…</p>;
  const headApproved = doc.approved?.id === doc.head.id;
  const pick = (s: string) => { setScreen(s); setVersion(null); };
  const approve = async () => {
    setBusy(true);
    await attempt(async () => { await api.approveVersion(documentId, doc.head.id); toast(`Approved “${doc.document.title}” v${doc.head.number} with its current mockups`, 'info'); });
    setBusy(false);
  };
  return (
    <section className={cx('mockup-preview', wide && 'is-wide')} aria-label={`Mockups of ${doc.document.title}`}>
      <SectionHeader as="h3" title={doc.document.title}
        meta={`v${doc.head.number}${headApproved ? ' · approved' : doc.approved ? ` · v${doc.approved.number} approved` : ' · never approved'}`}
        actions={!headApproved && <Button size="sm" variant="primary" disabled={busy} onClick={() => void approve()}>Approve v{doc.head.number} with these mockups</Button>} />
      {view.approved && (
        <p className="hint mockup-coverage">
          The approval of v{view.approved.number} covers: {view.approved.mockups.length ? view.approved.mockups.map(m => `${m.screen} v${m.version}`).join(', ') : 'no mockups'}.
        </p>
      )}
      {view.screens.length === 0 ? (
        <EmptyState inline icon="doc" title="No mockups yet">The designer adds one self-contained HTML page per screen.</EmptyState>
      ) : (
        <div className="mockup-layout">
          <ul className="mockup-screens" role="tablist" aria-label="Screens">
            {view.screens.map(s => (
              <li key={s.screen}>
                <RowButton className="mockup-screen" current={s.screen === screen} role="tab" aria-selected={s.screen === screen} onClick={() => pick(s.screen)}>
                  <span className="mockup-screen-title">{s.title}</span>
                  <span className="hint">v{s.version}</span>
                  {s.changedSinceApproved && <Tag tone="info" tip={s.approvedVersion ? `Approved: v${s.approvedVersion}` : 'Not in any approval yet'}>changed</Tag>}
                </RowButton>
              </li>
            ))}
          </ul>
          <div className="mockup-stage">
            <div className="mockup-toolbar">
              <Segmented label="Device width" value={device} onChange={setDevice}
                options={(Object.keys(DEVICE_WIDTHS) as Device[]).map(d => ({ value: d, label: `${d} ${DEVICE_WIDTHS[d]}` }))} />
              {current && current.versions.length > 1 && (
                <Select label="Version" value={String(shown)} onChange={v => setVersion(Number(v))}
                  options={current.versions.map(n => ({ value: String(n), label: `v${n}${n === current.approvedVersion ? ' · approved' : ''}${n === current.version ? ' · current' : ''}` }))} />
              )}
            </div>
            <div ref={viewport} className={cx('mockup-viewport', `is-${device}`)}>
              {page && src && (
                // ui-allow: style — the frame keeps the device's real width and is scaled to the pane (dynamic geometry).
                <div className="mockup-scaler" style={{ width: DEVICE_WIDTHS[device] * scale, height: MOCKUP_HEIGHT * scale }}>
                  {/* ui-allow: style — the same scale on the page itself. */}
                  <iframe ref={frame} className="mockup-frame" title={`Mockup: ${page.title} v${page.version}`} style={{ width: DEVICE_WIDTHS[device], height: MOCKUP_HEIGHT, transform: `scale(${scale})` }}
                    sandbox={MOCKUP_SANDBOX} src={src} referrerPolicy="no-referrer" />
                </div>
              )}
            </div>
            {scale < 1 && <p className="hint">Shown at {Math.round(scale * 100)}% of {DEVICE_WIDTHS[device]}px.</p>}
            {page?.summary && <p className="hint">v{page.version}: {page.summary}</p>}
          </div>
        </div>
      )}
    </section>
  );
}
