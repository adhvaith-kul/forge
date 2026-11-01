// The Design stage (docs/DESIGN.md → Design): a review workspace on the shell's building blocks. The output pane's views
// are Screens (default: the screens column, the board / one screen / Compare) · Document (the design document, with its
// screens listed at the top); the conversation is the other pane (either can be the centre: Swap, ⌘\). The page's one
// primary action is "Approve design…", a sheet that lists exactly what the approval covers. The conversation pane has a
// second tab, Notes: the owner's notes on screens, sent to the Designer with an explicit button.
import { useCallback, useEffect, useRef, useState } from 'react';
import { clearMockupFocus, closeDesignApproval, openDesignApproval, readPref, selectDoc, setDesignView, useStore, writePref } from '../../store.ts';
import { STAGE_NAME, STAGE_NUMBER } from '../../routes.ts';
import { WORKSPACES } from '../../workspaces.ts';
import type { MockupsView } from '../../types.ts';
import type { Device } from '../../mockup.ts';
import { is } from '../../shortcuts.ts';
import { Button, EmptyState, HeaderActivity, LinkButton, PageHeader, Segmented, StageWorkspace, Status, useWorkspaceColumn, type PageHeaderViews } from '../../ui/index.ts';
import { ChapterMenu, RoomConversation, RoomParticipants, roomMenuItems, useRoomActivity } from '../RoomConversation.tsx';
import { DocumentsTab } from '../Documents.tsx';
import type { ChatActions } from '../Chat.tsx';
import { BOARD_DEFAULT_SCALE, BOARD_SCALES, DEVICES, STATE_TIP, STATE_WORD, approvalMeta, stepScreen, stepVersion, type BoardScale, type Zoom } from '../../designStage.ts';
import { ScreensView, type ScreenFocus } from './Screens.tsx';
import { NotesPanel, type NotesHandle } from './Notes.tsx';
import { ApproveDesignSheet } from './ApproveDesign.tsx';
import { useDesignData, useDesignDocument, useSeen } from './designData.ts';

type DesignView = 'screens' | 'document';
const WS = WORKSPACES.design;

export function DesignRoom(actions: ChatActions) {
  const view = useStore(s => s.designView);
  const doc = useDesignDocument();
  const room = useStore(s => s.rooms?.find(r => r.stage === 'design'));
  const chapter = useStore(s => s.discussionView?.discussion);
  const chapterN = room?.chapters.find(c => c.id === chapter?.id)?.n;
  const approveOpen = useStore(s => s.designApproveOpen);
  // The sheet belongs to this page: leaving it closes the sheet.
  useEffect(() => () => closeDesignApproval(), []);
  const focusRequest = useStore(s => s.mockupFocus);
  const data = useDesignData(doc?.id ?? null);
  const { seen, markSeen } = useSeen(doc?.id ?? null, data.view);
  const activity = useRoomActivity();
  const col = useWorkspaceColumn(WS.id, { width: WS.width, centre: WS.centre });
  const [columnTab, setColumnTab] = useState<'chat' | 'notes'>('chat');
  const notesRef = useRef<NotesHandle>(null);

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

  const openNotes = useCallback(() => {
    col.setOpen(true);
    setColumnTab('notes');
    requestAnimationFrame(() => notesRef.current?.focus());
  }, [col]);

  const screens = data.view?.screens ?? [];
  const pending = !!doc && (doc.headNumber !== doc.approvedNumber || screens.some(s => s.state !== 'approved'));
  const focused = focus ? screens.find(s => s.screen === focus.screen) ?? null : null;
  useDesignKeys({ active: view === 'screens' && !approveOpen, view: data.view, focus, setFocus, setDevice, setZoom, zoom, openNotes });

  const views: PageHeaderViews<DesignView> = {
    label: 'Design view', value: view, onChange: setDesignView,
    options: [{ value: 'screens', label: 'Screens' }, { value: 'document', label: 'Document' }],
  };
  const conversationVisible = (col.shown || col.centre === 'column') && columnTab === 'chat';
  const header = (
    <PageHeader n={STAGE_NUMBER.design} title={STAGE_NAME.design} titleTip={`${room?.name ?? 'Design'} chat`}
      object={doc?.title} objectTip={doc ? 'The design document of this chat' : undefined}
      meta={doc && data.view ? approvalMeta({ approvedNumber: doc.approvedNumber, headNumber: doc.headNumber, screens }) : undefined}
      views={views as PageHeaderViews<string>}
      activity={<HeaderActivity count={activity.count} label={activity.count === 1 ? 'reply' : 'replies'} onStop={conversationVisible ? undefined : activity.stop} />}
      actions={<><RoomParticipants onSettings={actions.onSettings} /><ChapterMenu /></>}
      primary={doc ? (
        <Button variant="positive" size="sm" disabled={!pending} onClick={() => void openDesignApproval()}
          data-tip={pending ? 'Review what the approval covers, then approve' : 'Nothing new to approve'}>Approve design…</Button>
      ) : undefined}
      menuLabel="Chat actions"
      menu={() => roomMenuItems({ onBriefing: actions.onBriefing, onSettings: () => actions.onSettings() })} />
  );

  const drafts = data.notes.filter(n => n.status === 'draft').length;
  // Chat | Notes sit inside the pane (not in the side pane's bar), so they stay whether the pane is the centre or the side.
  const column = (
    <>
      <div className="design-column-tabs">
        <Segmented label="Chat or notes" value={columnTab} onChange={setColumnTab}
          options={[{ value: 'chat', label: chapterN ? `Chat · Chapter ${chapterN}` : 'Chat' }, { value: 'notes', label: drafts ? <>Notes<span className="seg-count">{drafts}</span></> : 'Notes' }]} />
      </div>
      <div className="design-column-pane" hidden={columnTab !== 'chat'}><RoomConversation variant="column" onProviders={actions.onProviders} /></div>
      {columnTab === 'notes' && doc && data.view && (
        <NotesPanel ref={notesRef} documentId={doc.id} screens={screens} notes={data.notes}
          target={view === 'screens' && focused ? { screen: focused, version: focus?.version ?? focused.version, device } : null}
          onChanged={() => void data.reload()} onSent={() => setColumnTab('chat')}
          onOpenScreen={(screen, version) => { setDesignView('screens'); const s = screens.find(x => x.screen === screen); setFocus({ screen, version: s && s.version === version ? null : version, compare: false }); }} />
      )}
      {columnTab === 'notes' && !doc && <EmptyState inline title="No design yet">Notes are written on the Designer's screens.</EmptyState>}
    </>
  );

  return (
    <main className="chat page-main design-page" aria-label="Design">
      {header}
      <StageWorkspace id={WS.id} swappable defaultCentre={WS.centre} defaultWidth={WS.width}
            mainLabel={view === 'screens' ? 'Screens' : 'Design document'} columnLabel="Chat"
            mainHeader={<span className="ws-column-name">{view === 'screens' ? 'Screens' : 'Design document'}</span>}
            columnHeader={<span className="ws-column-name">Chat and notes</span>} column={column}
            main={!doc ? <NoDesign /> : !data.view ? <p className="hint design-loading">{data.error ?? 'Loading…'}</p>
              : view === 'screens'
                ? <ScreensView documentId={doc.id} view={data.view} items={data.items} seen={seen} focus={focus} setFocus={setFocus}
                    device={device} setDevice={setDevice} zoom={zoom} setZoom={setZoom} boardScale={boardScale} setBoardScale={setBoardScale}
                    onAddNote={openNotes} markSeen={markSeen} />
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
    <div className="ws-doc">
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
      <DocumentsTab showApprove={false} />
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
      else if (focus && is('design.board', e) && !(t && t.closest('.ws-column'))) setFocus(focus.compare ? { ...focus, compare: false } : null);
      else handled = false;
      if (handled) e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [o.active]);
}
