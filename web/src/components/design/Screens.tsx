// The Design stage's Screens view (docs/DESIGN.md → Design): the screens column (each screen's approval state, then the
// roadmap items that need design or are designed), and the main surface — a board of every screen at one shared scale,
// a focused screen (Fit or 100%, versions, click-through), or Compare (two versions side by side, default the approved
// one and the current one).
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { openRoadmapItem, readPref, setDesignView, useStore, writePref } from '../../store.ts';
import type { MockupScreen, MockupsView } from '../../types.ts';
import { DEVICE_WIDTHS, type Device } from '../../mockup.ts';
import { timeLabel } from '../../lib.ts';
import { Button, EmptyState, IconButton, LinkButton, RowButton, Segmented, Select, Status, cx, type StatusKind } from '../../ui/index.ts';
import {
  BOARD_SCALES, DEVICE_HEIGHTS, DEVICE_LABEL, DEVICES, STATE_TIP, STATE_WORD, frameScale, scaleLabel, stepVersion, unseen,
  type BoardScale, type SeenMap, type Zoom,
} from '../../designStage.ts';
import { MockupFrame } from './MockupFrame.tsx';
import { useVersionInfo, type DesignItems } from './designData.ts';

/** What the Screens view shows: the board (no screen), one screen (a version, or the current one), or Compare. */
export interface ScreenFocus { screen: string; version: number | null; compare: boolean }

export interface ScreensProps {
  documentId: string;
  view: MockupsView;
  items: DesignItems | null;
  seen: SeenMap | null;
  focus: ScreenFocus | null;
  setFocus: (f: ScreenFocus | null) => void;
  device: Device;
  setDevice: (d: Device) => void;
  zoom: Zoom;
  setZoom: (z: Zoom) => void;
  boardScale: BoardScale;
  setBoardScale: (s: BoardScale) => void;
  onAddNote: () => void;
  markSeen: (screen: string, version: number) => void;
}

const STATE_KIND: Record<MockupScreen['state'], StatusKind> = { approved: 'approved', changed: 'review', new: 'draft' };

export function ScreensView(p: ScreensProps) {
  // The screens list can be hidden to give a frame the full width (remembered in this browser).
  const [list, setListState] = useState(() => readPref<boolean>('design.list', true));
  const setList = (v: boolean) => { writePref('design.list', v); setListState(v); };
  const toggle = <IconButton size="sm" icon="pane" pressed={list} label={list ? 'Hide the screens list' : 'Show the screens list'} onClick={() => setList(!list)} />;
  return (
    <div className={cx('design-screens', !list && 'is-list-hidden')}>
      {list && <ScreenColumn {...p} />}
      <div className="design-stage">
        {!p.view.screens.length
          ? <EmptyState icon="doc" title="No screens yet">The Designer adds a clickable mockup for each screen of the design. Ask for one in the chat.</EmptyState>
          : p.focus ? <Focused key={p.focus.screen} {...p} focus={p.focus} listToggle={toggle} /> : <Board {...p} listToggle={toggle} />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ screens column

function ScreenColumn({ view, items, seen, focus, setFocus, documentId }: ScreensProps) {
  const needs = items?.needsDesign ?? [];
  const designed = items?.designed ?? [];
  return (
    <nav className="design-col" aria-label="Screens and roadmap items">
      <ColumnSection title="Screens" count={view.screens.length}>
        <ul className="design-col-list">
          <li>
            <RowButton className="design-col-row is-board" current={!focus} onClick={() => setFocus(null)}>
              <span className="design-col-title">All screens</span>
            </RowButton>
          </li>
          {view.screens.map(s => (
            <li key={s.screen}>
              <RowButton className="design-col-row" current={focus?.screen === s.screen} onClick={() => setFocus({ screen: s.screen, version: null, compare: false })}
                aria-label={`${s.title}, v${s.version}, ${STATE_WORD[s.state].toLowerCase()}${unseen(seen, s) ? ', new since you looked' : ''}`}>
                <span className={cx('design-state-dot', `is-${s.state}`)} aria-hidden="true" />
                <span className="design-col-title">{s.title}</span>
                {unseen(seen, s) && <span className="design-unseen" aria-hidden="true" data-tip="New since you last opened it" />}
                <span className="design-col-meta" data-tip={STATE_TIP(s)}>
                  {s.state === 'changed' ? `v${s.approvedVersion} → v${s.version}` : `v${s.version}`}
                </span>
                {s.draftNotes > 0 && <span className="design-col-count" data-tip={`${s.draftNotes} note${s.draftNotes === 1 ? '' : 's'} not sent yet`}>{s.draftNotes}</span>}
              </RowButton>
            </li>
          ))}
        </ul>
      </ColumnSection>
      <ColumnSection title="Needs design" count={needs.length} tip="Roadmap steps with a UI that are specified and not designed yet">
        {needs.length ? (
          <ul className="design-col-list">
            {needs.map(i => (
              <li key={i.id}>
                <RowButton className="design-col-row is-item" onClick={() => openRoadmapItem(i.id)} data-tip="Open on the roadmap">
                  <span className="design-col-title">{i.title}</span>
                  <span className="design-col-meta">{i.designDocuments.includes(documentId) ? 'linked' : 'no design link'}</span>
                </RowButton>
              </li>
            ))}
          </ul>
        ) : <p className="design-col-empty">Nothing waiting for design.</p>}
      </ColumnSection>
      <ColumnSection title="Designed" count={designed.length}>
        {designed.length ? (
          <ul className="design-col-list">
            {designed.map(i => (
              <li key={i.id}>
                <RowButton className="design-col-row is-item" onClick={() => openRoadmapItem(i.id)} data-tip="Open on the roadmap">
                  <span className="design-col-title">{i.title}</span>
                </RowButton>
              </li>
            ))}
          </ul>
        ) : <p className="design-col-empty">No designed items yet.</p>}
      </ColumnSection>
      <div className="design-col-foot">
        <LinkButton size="sm" onClick={() => setDesignView('document')}>Open the design document</LinkButton>
      </div>
    </nav>
  );
}

function ColumnSection({ title, count, tip, children }: { title: string; count: number; tip?: string; children: ReactNode }) {
  return (
    <section className="design-col-section" aria-label={title}>
      <h3 className="design-col-head" data-tip={tip}><span>{title}</span><span className="design-col-head-count">{count}</span></h3>
      {children}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------ toolbar pieces

function DeviceSwitch({ device, setDevice }: { device: Device; setDevice: (d: Device) => void }) {
  return <Segmented label="Device width" value={device} onChange={setDevice}
    options={DEVICES.map(d => ({ value: d, label: <span data-tip={`${DEVICE_WIDTHS[d]} px wide · ${DEVICES.indexOf(d) + 1}`}>{DEVICE_LABEL[d]}</span> }))} />;
}

/** The size of the area a frame may fill (measured: the frames scale to it). */
function useBox<T extends HTMLElement>() {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [el]);
  return { ref: setEl, ...size };
}

// ------------------------------------------------------------------------------------------------ board

function Board({ view, device, setDevice, boardScale, setBoardScale, setFocus, seen, listToggle }: ScreensProps & { listToggle: ReactNode }) {
  const names = new Map(view.screens.map(s => [s.screen, s.title]));
  return (
    <div className="design-main">
      <div className="design-toolbar" role="toolbar" aria-label="Board">
        {listToggle}
        <span className="design-toolbar-title">All screens <span className="design-toolbar-meta">{view.screens.length}</span></span>
        <span className="spacer" />
        <DeviceSwitch device={device} setDevice={setDevice} />
        <Select size="sm" label="Board zoom" value={String(boardScale)} onChange={v => setBoardScale(Number(v) as BoardScale)}
          options={BOARD_SCALES.map(s => ({ value: String(s), label: scaleLabel(s) }))} />
      </div>
      <div className="design-board" aria-label={`Screens at ${scaleLabel(boardScale)}, ${DEVICE_LABEL[device]} width`}>
        <ul className="design-board-grid">
          {view.screens.map(s => (
            // ui-allow: style — a tile is as wide as its frame at the board's scale (dynamic geometry).
            <li key={s.screen} className="design-tile" style={{ width: Math.round(DEVICE_WIDTHS[device] * boardScale) + 2 }}>
              <div className="design-tile-head">
                <span className={cx('design-state-dot', `is-${s.state}`)} aria-hidden="true" />
                <span className="design-tile-title">{s.title}</span>
                {unseen(seen, s) && <span className="design-unseen" aria-hidden="true" />}
                <span className="design-tile-meta">{s.state === 'changed' ? `v${s.approvedVersion} → v${s.version}` : `v${s.version}`}</span>
                <Status kind={STATE_KIND[s.state]} tip={STATE_TIP(s)}>{STATE_WORD[s.state]}</Status>
              </div>
              <MockupFrame mockupId={s.id} title={`${s.title} v${s.version}`} device={device} scale={boardScale} height={DEVICE_HEIGHTS[device]} lazy />
              <div className="design-tile-foot">
                {s.links.length ? <span className="design-tile-links">→ {s.links.map(l => names.get(l) ?? l).join(', ')}</span> : <span className="design-tile-links">No links</span>}
                {s.draftNotes > 0 && <span className="design-col-count" data-tip="Notes not sent yet">{s.draftNotes}</span>}
              </div>
              <RowButton className="design-tile-open" aria-label={`Open ${s.title} v${s.version}`} onClick={() => setFocus({ screen: s.screen, version: null, compare: false })} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ one screen

function Focused({ documentId, view, focus, setFocus, device, setDevice, zoom, setZoom, onAddNote, markSeen, listToggle }: ScreensProps & { focus: ScreenFocus; listToggle: ReactNode }) {
  const s = view.screens.find(x => x.screen === focus.screen);
  const people = useStore(st => st.groupView?.participants);
  const shown = focus.version ?? s?.version ?? null;
  const info = useVersionInfo(documentId, s?.screen ?? null, shown);
  const box = useBox<HTMLDivElement>();
  useEffect(() => { if (s && shown === s.version) markSeen(s.screen, s.version); }, [s, shown, markSeen]);
  if (!s || shown === null) return <EmptyState title="This screen no longer exists">Choose a screen on the left.</EmptyState>;
  const names = new Map(view.screens.map(x => [x.screen, x.title]));
  const prev = stepVersion(s.versions, shown, -1);
  const next = stepVersion(s.versions, shown, 1);
  const setVersion = (v: number) => setFocus({ ...focus, version: v === s.version ? null : v });
  const canCompare = s.versions.length > 1;
  // The page of the version shown: the current one is in the list; an older one comes with its info.
  const mockupId = shown === s.version ? s.id : info?.version === shown ? info.id : null;
  const author = info ? (info.authorKind === 'owner' ? 'You' : people?.find(p => p.id === info.participantId)?.name ?? 'Designer') : null;
  // Padding inside the viewport (the frame's frame) is one gutter on each side.
  const pad = 32;
  const scale = frameScale(zoom, box.w - pad, device);
  const height = Math.max(200, (box.h - pad) / scale);
  return (
    <div className="design-main">
      <div className="design-toolbar" role="toolbar" aria-label={`${s.title} toolbar`}>
        {listToggle}
        <LinkButton look="row" size="sm" onClick={() => setFocus(null)} data-tip="Back to all screens · Esc">All screens</LinkButton>
        <span className="design-crumb" aria-hidden="true">›</span>
        <span className="design-toolbar-title">{s.title}</span>
        <span className="design-version">
          <IconButton size="sm" icon="chevron" className="design-prev" label="Previous version" tip="Previous version · [" disabled={prev === null} onClick={() => prev !== null && setVersion(prev)} />
          <Select size="sm" label="Version" value={String(shown)} onChange={v => setVersion(Number(v))}
            options={[...s.versions].sort((a, b) => b - a).map(n => ({ value: String(n), label: `v${n}`,
              secondary: n === s.version && n === s.approvedVersion ? 'current · approved' : n === s.version ? 'current' : n === s.approvedVersion ? 'approved' : undefined }))} />
          <IconButton size="sm" icon="chevron" label="Next version" tip="Next version · ]" disabled={next === null} onClick={() => next !== null && setVersion(next)} />
        </span>
        <Status kind={shown === s.version ? STATE_KIND[s.state] : 'neutral'} tip={STATE_TIP(s)}>
          {shown !== s.version ? (shown === s.approvedVersion ? 'Approved version' : 'Older version') : STATE_WORD[s.state]}
        </Status>
        <span className="spacer" />
        <Button size="sm" pressed={focus.compare} disabled={!canCompare} onClick={() => setFocus({ ...focus, compare: !focus.compare })}
          data-tip={canCompare ? 'Two versions side by side · C' : 'This screen has one version'}>Compare</Button>
        <Button size="sm" onClick={onAddNote} data-tip="Write a note on this screen · N">Add note</Button>
      </div>
      <div className="design-toolbar is-sub" role="toolbar" aria-label="View">
        <DeviceSwitch device={device} setDevice={setDevice} />
        {!focus.compare && <Segmented label="Zoom" value={zoom} onChange={setZoom}
          options={[{ value: 'fit', label: <span data-tip="Fit the width · F">Fit</span> }, { value: 'actual', label: <span data-tip="Real size · F">100%</span> }]} />}
        {!focus.compare && <span className="design-toolbar-meta">{scaleLabel(scale)} of {DEVICE_WIDTHS[device]} px</span>}
      </div>
      {!focus.compare && <p className="design-info">
        <span>v{shown}{author && ` · ${author}`}{info && ` · ${timeLabel(info.createdAt)}`}</span>
        {info?.summary && <span className="design-info-summary">{info.summary}</span>}
        {s.links.length > 0 && (
          <span className="design-info-links">Links to{' '}
            {s.links.map((l, i) => (
              <span key={l}>{i > 0 && ', '}{names.has(l)
                ? <LinkButton size="sm" onClick={() => setFocus({ screen: l, version: null, compare: false })}>{names.get(l)}</LinkButton>
                : <span className="design-mono">{l}</span>}</span>
            ))}
          </span>
        )}
      </p>}
      {focus.compare
        ? <Compare documentId={documentId} s={s} device={device} right={shown} />
        : (
          <div ref={box.ref} className={cx('design-viewport', zoom === 'actual' && 'is-actual')}>
            {box.w > 0 && mockupId && (
              <MockupFrame key={`${s.screen}:${shown}`} mockupId={mockupId} title={`${s.title} v${shown}, ${DEVICE_LABEL[device]}`}
                device={device} scale={scale} height={height} interactive screens={view.screens.map(x => x.screen)}
                onNavigate={to => setFocus({ screen: to, version: null, compare: false })} className="is-focused" />
            )}
          </div>
        )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ compare

function Compare({ documentId, s, device, right: initialRight }: { documentId: string; s: MockupScreen; device: Device; right: number }) {
  const sorted = [...s.versions].sort((a, b) => a - b);
  const defaultLeft = s.approvedVersion !== null && s.approvedVersion !== initialRight ? s.approvedVersion : stepVersion(sorted, initialRight, -1) ?? sorted[0];
  const [left, setLeft] = useState(defaultLeft);
  const [right, setRight] = useState(initialRight);
  const box = useBox<HTMLDivElement>();
  const gap = 24;
  const pad = 32;
  const scale = Math.min(1, Math.max(0.1, (box.w - pad - gap) / 2 / DEVICE_WIDTHS[device]));
  const height = Math.max(200, (box.h - pad - 56) / scale);
  return (
    <div ref={box.ref} className="design-compare" aria-label={`Compare versions of ${s.title}`}>
      {box.w > 0 && [{ v: left, set: setLeft, side: 'Left' }, { v: right, set: setRight, side: 'Right' }].map(x => (
        <ComparePane key={x.side} documentId={documentId} s={s} version={x.v} setVersion={x.set} side={x.side} device={device} scale={scale} height={height} />
      ))}
    </div>
  );
}

function ComparePane({ documentId, s, version, setVersion, side, device, scale, height }: {
  documentId: string; s: MockupScreen; version: number; setVersion: (v: number) => void; side: string; device: Device; scale: number; height: number;
}) {
  const info = useVersionInfo(documentId, s.screen, version);
  const label = (n: number) => `v${n}${n === s.approvedVersion ? ' · approved' : ''}${n === s.version ? ' · current' : ''}`;
  return (
    <div className="design-compare-pane">
      <div className="design-compare-head">
        <Select size="sm" label={`${side} version`} value={String(version)} onChange={v => setVersion(Number(v))}
          options={[...s.versions].sort((a, b) => b - a).map(n => ({ value: String(n), label: label(n) }))} />
        <span className="design-compare-summary" data-tip={info?.summary || undefined}>{info?.summary || (info ? 'No summary' : '')}</span>
      </div>
      {(version === s.version || info?.version === version) && (
        <MockupFrame key={`${version}`} mockupId={version === s.version ? s.id : info!.id} title={`${s.title} ${label(version)}`} device={device} scale={scale} height={height} interactive />
      )}
    </div>
  );
}
