// Design: the stage between Define (requirements and specs) and Plan (the roadmap). The UI/UX designer (Claude) works in
// design discussions (group chats with stage 'design'); its living design document carries HTML/CSS mockups, previewed
// here in a sandboxed iframe (web/src/mockup.ts) that cannot reach the network or the app. The owner approves a design
// version together with the mockups current at that moment. Every number shown comes from an explicit server field.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadRoadmap, openStage, selectGroup, toast, useStore } from '../store.ts';
import type { DocDetail, DocumentSummary, Group, Mockup, MockupsView, RoadmapNode } from '../types.ts';
import { groupsInStage } from '../routes.ts';
import { DEVICE_WIDTHS, MOCKUP_SANDBOX, parseNavigateMessage, type Device } from '../mockup.ts';
import { Button, Card, EmptyState, LinkButton, RowButton, SectionHeader, Segmented, Select, Status, Tag, cx } from '../ui/index.ts';
import { timeLabel } from '../lib.ts';

const NO_GROUPS: Group[] = [];
/** Preview height of a mockup page, in CSS px at 100%. */
const MOCKUP_HEIGHT = 720;

export function DesignView({ onNewDesign }: { onNewDesign: () => void }) {
  const projectId = useStore(s => s.activeProjectId);
  const project = useStore(s => s.projects.find(p => p.id === s.activeProjectId));
  return (
    <main className="chat work-main design-main" aria-label="Design">
      <header className="chat-head">
        <div className="chat-title">
          <span className="group-title">Design</span>
          {project && <span className="usage-sub">{project.name}</span>}
        </div>
        <span className="spacer" />
        <Button size="sm" onClick={onNewDesign}>New design discussion</Button>
      </header>
      <div className="work-scroll">
        <div className="work-inner">
          {projectId && <DesignStage projectId={projectId} onNewDesign={onNewDesign} />}
        </div>
      </div>
    </main>
  );
}

function DesignStage({ projectId, onNewDesign }: { projectId: string; onNewDesign: () => void }) {
  const tick = useStore(s => s.designTick);
  const roadmap = useStore(s => s.roadmap);
  const allGroups = useStore(s => s.groupsByProject[projectId] ?? NO_GROUPS);
  const groups = useMemo(() => groupsInStage(allGroups, 'design'), [allGroups]);
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => { void loadRoadmap().catch(() => {}); }, [projectId]);
  useEffect(() => {
    void attempt(async () => {
      const all = (await api.documents(projectId)).documents.filter(d => d.kind === 'design');
      setDocs(all);
      setSelected(cur => (cur && all.some(d => d.id === cur) ? cur : all[0]?.id ?? null));
    });
  }, [projectId, tick]);
  const leaves = useMemo(() => {
    const out: RoadmapNode[] = [];
    const walk = (ns: RoadmapNode[]) => { for (const n of ns) { if (!n.children.length && n.hasUi) out.push(n); walk(n.children); } };
    walk(roadmap?.tree ?? []);
    // Fixed order: needing design, designed, then the rest (later stages).
    const rank = (n: RoadmapNode) => (n.status === 'specified' ? 0 : n.status === 'designed' ? 1 : 2);
    return out.sort((a, b) => rank(a) - rank(b));
  }, [roadmap]);
  return (
    <>
      <Card title="Items with a user interface" count={leaves.length} label="Items with a user interface"
        actions={<LinkButton size="sm" onClick={() => openStage('plan')}>Open Plan</LinkButton>}>
        {leaves.length === 0 ? (
          <EmptyState inline icon="doc" title="No UI items yet">
            Mark roadmap items that have a user interface (“Has a user interface” in Plan). They pass through Design before Ready.
          </EmptyState>
        ) : (
          <ul className="design-items">
            {leaves.map(n => (
              <li key={n.id} className="design-item">
                <Tag tone={n.status === 'specified' ? 'warn' : undefined}>{n.status === 'specified' ? 'needs design' : n.status.replace('_', ' ')}</Tag>
                <span className="design-item-title">{n.title}</span>
                {n.links.some(l => l.type === 'design') && <span className="hint">design linked</span>}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Design discussions" count={groups.length} label="Design discussions"
        actions={<Button size="sm" onClick={onNewDesign}>New design discussion</Button>}>
        {groups.length === 0 ? (
          <EmptyState inline icon="chat" title="No design discussions yet">
            Start one: the UI/UX designer turns the approved spec into flows, screens and mockups. You can invite the product manager and tech lead.
          </EmptyState>
        ) : (
          <ul className="design-groups">
            {groups.map(g => (
              <li key={g.id}>
                <RowButton className="design-group" onClick={() => void attempt(() => selectGroup(g.id))}>
                  <span className="group-hash">#</span><span className="group-name">{g.name}</span>
                  <span className="hint">{timeLabel(g.lastActivityAt)}</span>
                </RowButton>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Design documents" count={docs?.length ?? null} label="Design documents">
        {!docs ? <p className="hint">Loading…</p> : docs.length === 0 ? (
          <EmptyState inline icon="doc" title="No design documents yet">The designer creates one per design discussion.</EmptyState>
        ) : (
          <>
            <ul className="design-docs" role="tablist" aria-label="Design documents">
              {docs.map(d => (
                <li key={d.id}>
                  <RowButton className="design-doc" current={d.id === selected} role="tab" aria-selected={d.id === selected} onClick={() => setSelected(d.id)}>
                    <span className="design-doc-title">{d.title}</span>
                    <Status kind={d.approvedVersionId && d.approvedVersionId === d.headVersionId ? 'approved' : d.approvedVersionId ? 'review' : 'draft'} dot>
                      {d.approvedVersionId ? (d.approvedVersionId === d.headVersionId ? 'approved' : 'changed since approved') : 'never approved'}
                    </Status>
                  </RowButton>
                </li>
              ))}
            </ul>
            {selected && <MockupPreview key={selected} documentId={selected} tick={tick} />}
          </>
        )}
      </Card>
    </>
  );
}

/** One design document's mockups: screen list, device widths, versions, approval coverage, and Approve. */
function MockupPreview({ documentId, tick }: { documentId: string; tick: number }) {
  const [view, setView] = useState<MockupsView | null>(null);
  const [doc, setDoc] = useState<DocDetail | null>(null);
  const [screen, setScreen] = useState<string | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [device, setDevice] = useState<Device>('desktop');
  const [page, setPage] = useState<Mockup | null>(null);
  const [busy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  // The page renders at the device's real width and is scaled down to fit the panel (never up), so nothing hides off-screen.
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
  const current = view?.screens.find(s => s.screen === screen) ?? null;
  // A different screen shows its newest version until the owner picks an older one.
  useEffect(() => { setVersion(null); }, [screen]);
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
      if (to) setScreen(to);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [view]);

  if (!view || !doc) return <p className="hint">Loading…</p>;
  const headApproved = doc.approved?.id === doc.head.id;
  const approve = async () => {
    setBusy(true);
    await attempt(async () => { await api.approveVersion(documentId, doc.head.id); toast(`Approved “${doc.document.title}” v${doc.head.number} with its current mockups`, 'info'); });
    setBusy(false);
  };
  return (
    <section className="mockup-preview" aria-label={`Mockups of ${doc.document.title}`}>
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
                <RowButton className="mockup-screen" current={s.screen === screen} role="tab" aria-selected={s.screen === screen} onClick={() => setScreen(s.screen)}>
                  <span className="mockup-screen-title">{s.title}</span>
                  <span className="hint">v{s.version}</span>
                  {s.changedSinceApproved && <Tag tone="warn" tip={s.approvedVersion ? `Approved: v${s.approvedVersion}` : 'Not in any approval yet'}>changed</Tag>}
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
                // ui-allow: style — the frame keeps the device's real width and is scaled to the panel (dynamic geometry).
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
