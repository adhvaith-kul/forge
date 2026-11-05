// The Design stage (docs/DESIGN.md → Design): the Design chat with its output (ChatLayout: chat, split or full view). The
// output's views are Screens (default: the screens list, the board / one screen / Compare, and the Notes panel) ·
// Document (the design document, with its screens listed at the top). The output's one bar holds the views, the device
// and zoom, Notes n and the page's one strong action, "Approve design…" (a sheet that lists exactly what the approval
// covers): `Screens | Document · device · zoom · Notes n · [Approve design…] · ⤢ · ✕` (G8). Notes are a panel beside
// the screens (Figma's comments; decision 5), so the conversation is the same as Define's and Plan's (G10).
import { useCallback, useEffect, useRef, useState } from 'react';
import { clearMockupFocus, closeDesignApproval, openDesignApproval, readPref, selectDoc, setDesignView, useStore, writePref } from '../../store.ts';
import { STAGE_NAME, STAGE_NUMBER } from '../../routes.ts';
import { chatLayoutId, revealConversation } from '../../chatLayouts.ts';
import type { MockupsView } from '../../types.ts';
import type { Device } from '../../mockup.ts';
import { is } from '../../shortcuts.ts';
import { Button, ChatLayout, EmptyState, HeaderActivity, Icon, IconButton, LinkButton, OutputChip, PageHeader, Segmented, Select, Status, useChatView, useWidth } from '../../ui/index.ts';
import { ChapterActions, ChapterCrumb, RoomConversation, RoomParticipants, roomMenuItems, useRoomActivity } from '../RoomConversation.tsx';
import { chapterActionsFolded } from '../../layout.ts';
import { DocumentsTab } from '../Documents.tsx';
import type { ChatActions } from '../Chat.tsx';
import {
  BOARD_DEFAULT_SCALE, BOARD_SCALES, DEVICE_LABEL, DEVICES, STATE_TIP, STATE_WORD, approvalMeta, scaleLabel, stepScreen, stepVersion, type BoardScale, type Zoom,
} from '../../designStage.ts';
import { DEVICE_WIDTHS } from '../../mockup.ts';
import { designChip } from '../../outputChips.ts';
import { ScreensView, type ScreenFocus } from './Screens.tsx';
import { NotesPanel, type NotesHandle } from './Notes.tsx';
import { ApproveDesignSheet } from './ApproveDesign.tsx';
import { useDesignData, useDesignDocument, useSeen } from './designData.ts';

type DesignView = 'screens' | 'document';

export function DesignRoom(actions: ChatActions) {
  const view = useStore(s => s.designView);
  const doc = useDesignDocument();
  const room = useStore(s => s.rooms?.find(r => r.stage === 'design'));
  const approveOpen = useStore(s => s.designApproveOpen);
  // The sheet belongs to this page: leaving it closes the sheet.
  useEffect(() => () => closeDesignApproval(), []);
  const focusRequest = useStore(s => s.mockupFocus);
  const data = useDesignData(doc?.id ?? null);
  const { seen, markSeen } = useSeen(doc?.id ?? null, data.view);
  const activity = useRoomActivity();
  const pid = useStore(s => s.activeProjectId);
  const layoutId = chatLayoutId(pid, 'design');
  const layout = useChatView(layoutId, !!doc);
  const [headRef, headW] = useWidth();
  const notesRef = useRef<NotesHandle>(null);
  // The Notes panel and the screens list are open or closed by the owner's choice (remembered in this browser).
  const [notesOpen, setNotesOpenState] = useState(() => readPref<boolean>('design.notes', false));
  const setNotesOpen = useCallback((v: boolean) => { writePref('design.notes', v); setNotesOpenState(v); }, []);
  const [listOpen, setListOpenState] = useState(() => readPref<boolean>('design.list', true));
  const setListOpen = (v: boolean) => { writePref('design.list', v); setListOpenState(v); };

  // What the Screens view shows (the board, one screen, or Compare), and the owner's remembered choices.
  const [focus, setFocus] = useState<ScreenFocus | null>(null);
  const [device, setDeviceState] = useState<Device>(() => readPref<Device>('design.device', 'mobile'));
  const [zoom, setZoomState] = useState<Zoom>(() => readPref<Zoom>('design.zoom', 'fit'));
  const [boardScale, setBoardScaleState] = useState<BoardScale>(() => readBoardScale(readPref<Device>('design.device', 'mobile')));
  const setDevice = useCallback((d: Device) => { writePref('design.device', d); setDeviceState(d); setBoardScaleState(readBoardScale(d)); }, []);
  const setZoom = useCallback((z: Zoom) => { writePref('design.zoom', z); setZoomState(z); }, []);
  const setBoardScale = useCallback((s: BoardScale) => { writePref(`design.boardScale.${device}`, s); setBoardScaleState(s); }, [device]);

  // A chip, Activity row, palette entry or the Inbox asked for one screen and version (store.openMockup).
  useEffect(() => {
    if (!focusRequest || !data.view) return;
    if (focusRequest.documentId === data.view.documentId) {
      const s = data.view.screens.find(x => x.screen === focusRequest.screen);
      if (s) setFocus({ screen: s.screen, version: focusRequest.version === s.version ? null : focusRequest.version, compare: false });
    }
    clearMockupFocus();
  }, [focusRequest, data.view]);

  // N, "Add note", the approval sheet: the Notes panel beside the screens, its box focused.
  const openNotes = useCallback(() => {
    setDesignView('screens');
    setNotesOpen(true);
    requestAnimationFrame(() => requestAnimationFrame(() => notesRef.current?.focus()));
  }, [setNotesOpen]);

  const screens = data.view?.screens ?? [];
  const pending = !!doc && (doc.headNumber !== doc.approvedNumber || screens.some(s => s.state !== 'approved'));
  const focused = focus ? screens.find(s => s.screen === focus.screen) ?? null : null;
  useDesignKeys({ active: view === 'screens' && !approveOpen, view: data.view, focus, setFocus, setDevice, setZoom, zoom, openNotes });

  const conversationVisible = layout.shown !== 'output';
  const chip = designChip(doc, screens);
  const folded = chapterActionsFolded(headW);
  const header = (
    <PageHeader headRef={headRef} n={STAGE_NUMBER.design} title={STAGE_NAME.design} titleTip={`${room?.name ?? 'Design'} chat`}
      object={<ChapterCrumb />}
      meta={layout.view !== 'chat' && doc && data.view ? approvalMeta({ approvedNumber: doc.approvedNumber, headNumber: doc.headNumber, screens }) : undefined}
      activity={<HeaderActivity count={activity.count} label={activity.count === 1 ? 'reply' : 'replies'} onStop={conversationVisible ? undefined : activity.stop} />}
      actions={<><OutputChip id={layoutId} hasOutput={!!doc} {...chip} /><RoomParticipants onSettings={actions.onSettings} />{!folded && <ChapterActions />}</>}
      menuLabel="Chat actions"
      menu={() => roomMenuItems({ onBriefing: actions.onBriefing, onSettings: () => actions.onSettings(), chapterActions: folded })} />
  );

  const drafts = data.notes.filter(n => n.status === 'draft').length;
  const notesShown = notesOpen && view === 'screens' && !!doc && !!data.view;
  const setScreen = (screen: string, version: number | null) => {
    setDesignView('screens');
    const s = screens.find(x => x.screen === screen);
    setFocus({ screen, version: s && s.version === version ? null : version, compare: false });
  };
  // The output's one bar: the views; then the design document's own line in the Document view (its title, state, Edit
  // and ⋯, from DocumentsTab through OutputBar); then (right) device · zoom · Notes n on the screens, and the stage's one
  // strong action, Approve design….
  const bar = (
    <>
      {view === 'screens' && doc && data.view && <IconButton size="sm" icon="sidebar" className="design-list-toggle" pressed={listOpen}
        label={listOpen ? 'Hide the screens list' : 'Show the screens list'} onClick={() => setListOpen(!listOpen)} />}
      <span className="cl-tabs">
        <Segmented label="Design view" value={view} onChange={setDesignView}
          options={[{ value: 'screens' as DesignView, label: 'Screens' }, { value: 'document' as DesignView, label: 'Document' }]} />
      </span>
    </>
  );
  const barEnd = (
    <>
      {view === 'screens' && <span className="spacer" />}
      {view === 'screens' && doc && <>
        <span className="design-devices">
          <Segmented label="Device width" value={device} onChange={setDevice}
            options={DEVICES.map(d => ({ value: d, label: <span className="design-device" data-tip={`${DEVICE_LABEL[d]} · ${DEVICE_WIDTHS[d]} px wide · ${DEVICES.indexOf(d) + 1}`}><Icon name={d} label={DEVICE_LABEL[d]} /></span> }))} />
        </span>
        {focused && !focus?.compare
          ? <Select size="sm" label="Zoom" value={zoom} onChange={setZoom}
              options={[{ value: 'fit' as Zoom, label: 'Fit', secondary: 'F' }, { value: 'actual' as Zoom, label: '100%', secondary: 'F' }]} />
          : !focused && <Select size="sm" label="Board zoom" value={String(boardScale)} onChange={v => setBoardScale(Number(v) as BoardScale)}
              options={BOARD_SCALES.map(s => ({ value: String(s), label: scaleLabel(s) }))} />}
      </>}
      {doc && view === 'screens' && <Button size="sm" pressed={notesShown} className="design-notes-btn" onClick={() => (notesShown ? setNotesOpen(false) : openNotes())}
        aria-label={`Notes${drafts ? `, ${drafts} not sent` : ''}`} data-tip={notesShown ? 'Hide the notes' : 'Notes on screens, sent to the Designer when you choose · N'}>
        <Icon name="note" size={14} /><span className="design-notes-word">Notes</span>{drafts > 0 && <span className="seg-count">{drafts}</span>}</Button>}
      {/* Under a 680px output the label folds to "Approve…" (design.css) so a document's name keeps its 20ch; the full
          label stays in its accessible name and tooltip. */}
      {doc && <Button variant="positive" size="sm" disabled={!pending} onClick={() => void openDesignApproval()} aria-label="Approve design…"
        data-tip={`Approve design… · ${pending ? 'Review what the approval covers, then approve' : 'Nothing new to approve'}`}>
        <span className="design-approve-full">Approve design…</span><span className="design-approve-short" aria-hidden="true">Approve…</span></Button>}
    </>
  );
  const notes = notesShown && doc && data.view ? (
    <NotesPanel ref={notesRef} documentId={doc.id} screens={screens} notes={data.notes}
      target={focused ? { screen: focused, version: focus?.version ?? focused.version, device } : null}
      onChanged={() => void data.reload()} onSent={() => revealConversation(pid, 'design')} onOpenScreen={setScreen} />
  ) : null;

  return (
    <main className="chat page-main design-page" aria-label="Design">
      {header}
      <ChatLayout id={layoutId} hasOutput={!!doc} prose={view === 'document'} outputLabel={view === 'screens' ? 'Screens' : 'Design document'} outputBar={bar} outputActions={barEnd}
            conversation={<RoomConversation onProviders={actions.onProviders} />}
            output={!doc ? <NoDesign /> : !data.view ? <p className="hint design-loading">{data.error ?? 'Loading…'}</p>
              : view === 'screens'
                ? <ScreensView documentId={doc.id} view={data.view} items={data.items} seen={seen} focus={focus} setFocus={setFocus}
                    onAddNote={openNotes} markSeen={markSeen} device={device} zoom={zoom} boardScale={boardScale} list={listOpen} notes={notes} />
                : <DesignDocument documentId={doc.id} view={data.view} onOpenScreen={screen => { setDesignView('screens'); setFocus({ screen, version: null, compare: false }); }} />} />
      {approveOpen && doc && (
        <ApproveDesignSheet documentId={doc.id}
          onCompare={screen => { setDesignView('screens'); setFocus({ screen, version: null, compare: true }); }}
          onOpenDocument={() => setDesignView('document')}
          onOpenNotes={() => { setDesignView('screens'); openNotes(); }} />
      )}
      {approveOpen && !doc && <CloseSheet />}
    </main>
  );
}

const readBoardScale = (d: Device): BoardScale => {
  const v = readPref<number>(`design.boardScale.${d}`, BOARD_DEFAULT_SCALE[d]);
  return (BOARD_SCALES as readonly number[]).includes(v) ? v as BoardScale : BOARD_DEFAULT_SCALE[d];
};

/** The sheet was asked for but this room has no design document: nothing to approve. */
function CloseSheet() { useEffect(() => { closeDesignApproval(); }, []); return null; }

function NoDesign() {
  return (
    <EmptyState icon="doc" title="No design document yet" className="design-empty">
      The Designer creates it here when work begins, with a clickable mockup for each screen. Ask the Designer in the chat to start from the approved spec.
    </EmptyState>
  );
}

/** Design's Document view: the screens of this design (each opens in Screens), then the design document. */
function DesignDocument({ documentId, view, onOpenScreen }: { documentId: string; view: MockupsView; onOpenScreen: (screen: string) => void }) {
  const selected = useStore(s => s.selectedDocId);
  const docs = useStore(s => s.docs);
  // The room's design document is the one shown here (the owner can still pick another with the title's picker).
  const shown = useRef(false);
  useEffect(() => {
    if (shown.current || !docs.some(d => d.id === documentId)) return;
    shown.current = true;
    if (selected !== documentId) void selectDoc(documentId);
  }, [docs, documentId, selected]);
  const names = new Map(view.screens.map(s => [s.screen, s.title]));
  return (
    <div className="doc-scroll">
      {view.screens.length > 0 && (
        <section className="design-doc-screens" aria-label="Screens in this design">
          <h3 className="design-col-head"><span>Screens</span><span className="design-col-head-count">{view.screens.length}</span></h3>
          <table className="design-doc-table">
            <thead><tr><th scope="col">Screen</th><th scope="col">Version</th><th scope="col">State</th><th scope="col">Links to</th></tr></thead>
            <tbody>
              {view.screens.map(s => (
                <tr key={s.screen}>
                  <th scope="row"><LinkButton look="row" size="sm" onClick={() => onOpenScreen(s.screen)}>{s.title}</LinkButton></th>
                  <td className="design-mono">{s.state === 'changed' ? `v${s.approvedVersion} → v${s.version}` : `v${s.version}`}</td>
                  <td><Status kind={s.state === 'approved' ? 'approved' : s.state === 'changed' ? 'review' : 'draft'} tip={STATE_TIP(s)}>{STATE_WORD[s.state]}</Status></td>
                  <td className="design-doc-links">{s.links.map(l => names.get(l) ?? l).join(', ') || '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <DocumentsTab showApprove={false} stage="design" />
    </div>
  );
}

/**
 * Design's single-key shortcuts (shortcuts.ts, group Views): J/K screens, [ ] versions, 1–3 device, F fit/100%, C compare,
 * N note, Esc back to the board. Never while typing in a field, with a dialog or menu open, or with modifiers.
 */
function useDesignKeys(o: {
  active: boolean; view: MockupsView | null; focus: ScreenFocus | null; setFocus: (f: ScreenFocus | null) => void;
  setDevice: (d: Device) => void; setZoom: (z: Zoom) => void; zoom: Zoom; openNotes: () => void;
}) {
  const ref = useRef(o);
  ref.current = o;
  useEffect(() => {
    if (!o.active) return;
    const onKey = (e: KeyboardEvent) => {
      const { view, focus, setFocus, setDevice, setZoom, zoom, openNotes } = ref.current;
      if (!view || e.defaultPrevented || e.isComposing) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t && (t.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]'))) return;
      if (document.querySelector('.dialog-backdrop')) return;
      const s = focus ? view.screens.find(x => x.screen === focus.screen) : undefined;
      const go = (screen: string | null) => { if (screen) setFocus({ screen, version: null, compare: focus?.compare ?? false }); };
      let handled = true;
      if (is('design.next', e)) go(stepScreen(view.screens, focus?.screen ?? null, 1));
      else if (is('design.prev', e)) go(stepScreen(view.screens, focus?.screen ?? null, -1));
      else if (is('design.device', e)) setDevice(DEVICES[Number(e.code.slice(5)) - 1]);
      else if (s && focus && (is('design.olderVersion', e) || is('design.newerVersion', e))) {
        const v = stepVersion(s.versions, focus.version ?? s.version, is('design.olderVersion', e) ? -1 : 1);
        if (v !== null) setFocus({ ...focus, version: v === s.version ? null : v });
      }
      else if (s && is('design.zoom', e)) setZoom(zoom === 'fit' ? 'actual' : 'fit');
      else if (s && focus && is('design.compare', e) && s.versions.length > 1) setFocus({ ...focus, compare: !focus.compare });
      else if (s && is('design.note', e)) openNotes();
      else if (focus && is('design.board', e) && !(t && t.closest('.cl-chat'))) setFocus(focus.compare ? { ...focus, compare: false } : null);
      else handled = false;
      if (handled) e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [o.active]);
}
