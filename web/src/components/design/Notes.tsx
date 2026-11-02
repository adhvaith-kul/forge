// Notes on screens: the Notes panel beside the screens in Design's output (Figma's comments; decision 5). A note
// belongs to one screen version at one device width; notes stay drafts (on the server) until the owner presses "Send
// to Designer", which posts them as one owner message to the Designer with the screen references attached
// (server/core/mockupNotes.ts). Nothing is sent by itself. Send is a secondary button: the page's one strong action is
// Approve design… in the output's bar.
import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import { attempt, openMessage, toast } from '../../store.ts';
import type { MockupScreen } from '../../types.ts';
import type { Device } from '../../mockup.ts';
import { timeLabel } from '../../lib.ts';
import { Button, EmptyState, IconButton, LinkButton } from '../../ui/index.ts';
import { DEVICE_LABEL } from '../../designStage.ts';
import { is, keysOf } from '../../shortcuts.ts';
import { designApi, type MockupNote } from './designData.ts';

export interface NotesHandle { focus: () => void }

export const NotesPanel = forwardRef<NotesHandle, {
  documentId: string;
  screens: MockupScreen[];
  notes: MockupNote[];
  /** The screen open in the focused view (notes are written on it), or null on the board. */
  target: { screen: MockupScreen; version: number; device: Device } | null;
  onChanged: () => void;
  onSent: () => void;
  onOpenScreen: (screen: string, version: number) => void;
}>(function NotesPanel({ documentId, screens, notes, target, onChanged, onSent, onOpenScreen }, ref) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }), []);
  const titles = new Map(screens.map(s => [s.screen, s.title]));
  const drafts = notes.filter(n => n.status === 'draft');
  const sent = notes.filter(n => n.status === 'sent' && (!target || n.screen === target.screen.screen)).slice(-8).reverse();

  const add = async () => {
    if (!target || !text.trim()) return;
    setBusy(true);
    const ok = await attempt(() => designApi.addNote(documentId, { screen: target.screen.screen, version: target.version, device: target.device, text }));
    setBusy(false);
    if (ok) { setText(''); onChanged(); }
  };
  const send = async () => {
    setBusy(true);
    const res = await attempt(() => designApi.sendNotes(documentId, drafts.map(n => n.id)));
    setBusy(false);
    if (res) { toast(`Sent ${drafts.length === 1 ? 'your note' : `${drafts.length} notes`} to the Designer`, 'info'); onChanged(); onSent(); }
  };
  const saveEdit = async () => {
    if (!editing) return;
    const ok = await attempt(() => designApi.editNote(editing.id, editing.text));
    if (ok) { setEditing(null); onChanged(); }
  };
  const remove = async (id: string) => { if (await attempt(() => designApi.deleteNote(id))) onChanged(); };
  const ref_ = (n: MockupNote) => `${titles.get(n.screen) ?? n.screen} v${n.version} · ${DEVICE_LABEL[n.device]}`;

  return (
    <div className="design-notes">
      <div className="design-notes-body">
        {target ? (
          <form className="design-note-form" onSubmit={e => { e.preventDefault(); void add(); }}>
            <label className="design-note-label" htmlFor="design-note-input">
              Note on <strong>{target.screen.title} v{target.version}</strong> · {DEVICE_LABEL[target.device]}
            </label>
            <textarea id="design-note-input" ref={input} className="control design-note-input" value={text} rows={3} maxLength={2000}
              placeholder="What should change on this screen?"
              onChange={e => setText(e.target.value)}
              onKeyDown={e => { if (is('design.saveNote', e)) { e.preventDefault(); void add(); } }} />
            <div className="design-note-actions">
              <span className="hint">Notes stay here until you send them. {keysOf('design.saveNote')} adds.</span>
              <Button size="sm" type="submit" disabled={!text.trim()} loading={busy && !!text.trim()}>Add note</Button>
            </div>
          </form>
        ) : (
          <p className="hint design-notes-hint">Open a screen to write notes on it. Each note keeps the screen, version and device width it was written on.</p>
        )}

        <section className="design-notes-section" aria-label="Notes not sent yet">
          <h3 className="design-col-head"><span>Not sent yet</span><span className="design-col-head-count">{drafts.length}</span></h3>
          {drafts.length === 0 ? <p className="design-col-empty">No notes waiting.</p> : (
            <ul className="design-note-list">
              {drafts.map(n => (
                <li key={n.id} className="design-note">
                  <LinkButton size="sm" className="design-note-ref" onClick={() => onOpenScreen(n.screen, n.version)}>{ref_(n)}</LinkButton>
                  {editing?.id === n.id ? (
                    <form className="design-note-form" onSubmit={e => { e.preventDefault(); void saveEdit(); }}>
                      <textarea className="control design-note-input" autoFocus rows={3} value={editing.text} aria-label="Edit note"
                        onChange={e => setEditing({ id: n.id, text: e.target.value })}
                        onKeyDown={e => {
                          if (is('composer.cancel', e)) { e.stopPropagation(); setEditing(null); }
                          if (is('design.saveNote', e)) { e.preventDefault(); void saveEdit(); }
                        }} />
                      <div className="design-note-actions">
                        <span className="spacer" />
                        <Button size="sm" onClick={() => setEditing(null)}>Cancel</Button>
                        <Button size="sm" type="submit" disabled={!editing.text.trim()}>Save</Button>
                      </div>
                    </form>
                  ) : (
                    <div className="design-note-row">
                      <p className="design-note-text">{n.text}</p>
                      <IconButton size="sm" icon="edit" label="Edit note" onClick={() => setEditing({ id: n.id, text: n.text })} />
                      <IconButton size="sm" icon="close" label="Delete note" onClick={() => void remove(n.id)} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {sent.length > 0 && (
          <section className="design-notes-section" aria-label="Sent notes">
            <h3 className="design-col-head"><span>Sent{target ? ` on ${target.screen.title}` : ''}</span><span className="design-col-head-count">{sent.length}</span></h3>
            <ul className="design-note-list is-sent">
              {sent.map(n => (
                <li key={n.id} className="design-note">
                  <span className="design-note-ref-text">{ref_(n)} · sent {n.sentAt ? timeLabel(n.sentAt) : ''}</span>
                  <div className="design-note-row">
                    <p className="design-note-text">{n.text}</p>
                    {n.messageId && <LinkButton size="sm" onClick={() => { onSent(); requestAnimationFrame(() => void openMessage(n.messageId!)); }}>Message</LinkButton>}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!target && !drafts.length && !sent.length && <EmptyState inline icon="edit" title="No notes yet" />}
      </div>
      <div className="design-notes-foot">
        <Button size="sm" disabled={!drafts.length} loading={busy && !text.trim()} onClick={() => void send()}
          data-tip={drafts.length ? 'One message to the Designer with each note\'s screen, version and device' : 'Add notes first'}>
          {drafts.length > 1 ? `Send ${drafts.length} notes to Designer` : 'Send to Designer'}
        </Button>
      </div>
    </div>
  );
});
