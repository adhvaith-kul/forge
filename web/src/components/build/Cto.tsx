// Build › CTO: the CTO's conversation with the same anatomy as the other rooms (avatar, name, time, body; the room's
// scroll, reading width and composer), its status posts in the timeline, and its questions inline where it asked them
// (answered in place; open ones also pinned above the composer). Decisions and Notes sit in a 320px list panel on the
// right (Claude's right panel: 13px section labels, 32px rows that open in place).
// Its model, effort, repository and reset are in Build's ⋯ (BuildSettingsDialog). Explicit server fields only.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.ts';
import { attempt, loadReview, readPref, refreshCto, setState, useStore, writePref } from '../../store.ts';
import type { CtoDecision, CtoNote, CtoNoteLog, CtoQuestion, CtoView, Ticket } from '../../types.ts';
import { PALETTE, timeLabel } from '../../lib.ts';
import { StarterChips } from '../Starters.tsx';
import { Markdown } from '../Markdown.tsx';
import {
  Prose, Button, Checkbox, ClaudeStar, Chip, IconButton, ParticipantName, RadioGroup, RowButton, Segmented, SplitView, Tag, confirmAction, cx,
} from '../../ui/index.ts';
import { is } from '../../shortcuts.ts';
import { NOTE_KEY, NOTE_MAX, clip, ctoState } from './shared.tsx';
import { toast } from '../../store.ts';

/** The CTO's colour slot (violet) in the room anatomy. */
const CTO_COLOR = PALETTE[2];
export const CTO_WS = 'build-cto';
type Side = 'decisions' | 'notes';

/** Build › CTO: the conversation (main), Decisions / Notes (right column). */
export function CtoView() {
  const work = useStore(s => s.work)!;
  const storeTab = useStore(s => s.ctoTab);
  const cto = work.cto!;
  const side: Side = storeTab === 'notes' ? 'notes' : 'decisions';
  const setSide = (s: Side) => setState({ ctoTab: s });
  const inForce = cto.decisions.filter(d => !d.supersededBy).length;
  return (
    <SplitView id={CTO_WS} kind="list" mainLabel="CTO conversation" panelLabel="Decisions and notes"
      panelHeader={<Segmented label="Decisions or notes" value={side} onChange={setSide}
        options={[{ value: 'decisions', label: <>Decisions <span className="tab-meta">{inForce}</span></> }, { value: 'notes', label: <>Notes <span className="tab-meta">{cto.notes.length}</span></> }]} />}
      main={<CtoConversation cto={cto} workMode={work.agents!.workMode} jumpToQuestions={storeTab === 'questions'} />}
      panel={<div className="bc-side">{side === 'decisions' ? <CtoDecisions decisions={cto.decisions} /> : <CtoNotes notes={cto.notes} />}</div>} />
  );
}

type Item =
  | { kind: 'msg'; id: string; at: string; role: 'owner' | 'cto' | 'app'; text: string }
  | { kind: 'post'; id: string; at: string; text: string }
  | { kind: 'question'; id: string; at: string; q: CtoQuestion };

/** The CTO's state in words, from explicit fields (ctoState), as the first line of the conversation. */
function CtoStateLine({ cto, workMode }: { cto: CtoView; workMode: boolean }) {
  const root = useStore(s => s.work?.agents?.nodes.filter(n => n.kind === 'cto' && n.parentId === null).at(-1));
  const st = ctoState(cto, workMode, root);
  return (
    <p className={cx('bc-state', `tone-${st.tone}`)} role="status">
      {st.tone === 'busy' && <><ClaudeStar /> </>}<strong>CTO</strong> · {st.label}
      {st.tone === 'blocked' && cto.blocked && <span className="hint"> — {cto.blocked.detail}</span>}
      {['idle', 'asleep', 'stopped', 'queued'].includes(st.tone) && <span className="hint"> — {st.detail}</span>}
      {cto.session.rotatePending && <span className="hint"> · next turn starts a fresh session ({cto.session.rotatePending})</span>}
    </p>
  );
}

function CtoConversation({ cto, workMode, jumpToQuestions }: { cto: CtoView; workMode: boolean; jumpToQuestions: boolean }) {
  const pid = useStore(s => s.activeProjectId)!;
  const tickets = useStore(s => s.work?.tickets ?? undefined);
  const [text, setText] = useState(() => readPref<string>(`ctoDraft.${pid}`, ''));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const items: Item[] = useMemo(() => [
    ...cto.messages.map(m => ({ kind: 'msg' as const, id: m.id, at: m.createdAt, role: m.role, text: m.text })),
    ...cto.statusPosts.map(p => ({ kind: 'post' as const, id: p.id, at: p.createdAt, text: p.text })),
    ...cto.questions.map(q => ({ kind: 'question' as const, id: q.id, at: q.createdAt, q })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)), [cto.messages, cto.statusPosts, cto.questions]);
  const open = cto.questions.filter(q => q.status === 'open');
  useLayoutEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [items.length, cto.session.busy]);
  useEffect(() => { writePref(`ctoDraft.${pid}`, text); }, [text, pid]);
  const jump = () => {
    const el = open[0] && document.getElementById(`cq-${open[0].id}`);
    el?.scrollIntoView({ block: 'center' });
    el?.querySelector<HTMLElement>('input, textarea')?.focus();
  };
  // Opened from the Inbox's "CTO question" (ctoTab 'questions'): go to the first open question once.
  useEffect(() => { if (jumpToQuestions) { requestAnimationFrame(jump); setState({ ctoTab: 'decisions' }); } }, [jumpToQuestions]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true); setError(null);
    try { await api.ctoSend(pid, t); setText(''); void refreshCto(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div className="room-conv">
      <div className="chat-area">
      <div className="chat-scroll" ref={scroller}>
        {/* The rooms' column (docs/DESIGN.md → Alignment): messages and the sticky message box share one box. */}
        <div className="conv-col">
        <div className="chat-inner">
          <CtoStateLine cto={cto} workMode={workMode} />
          {items.length === 0 && <>
            <p className="hint bc-empty">Ask the CTO what is being built, what is blocked, or to plan the next tickets. It can read the roadmap, tickets, agent transcripts and the repository, but can't change code.</p>
            {workMode && <StarterChips stage="build" onPick={t => { setText(t); requestAnimationFrame(() => input.current?.focus()); }} />}
          </>}
          {items.map(i => i.kind === 'question'
            ? <div key={i.id} id={`cq-${i.id}`} className="bc-question"><QuestionCard q={i.q} tickets={tickets} /></div>
            : i.kind === 'msg' && i.role === 'app' ? <div key={i.id} className="notice" role="status">{i.text}</div>
              : <CtoMessage key={i.id} item={i} />)}
          {cto.session.busy && <p className="bc-working"><ClaudeStar /> CTO is working{cto.pendingEvents ? ` · ${cto.pendingEvents} more queued` : ''}</p>}
        </div>
        <div className="conv-foot">
      <div className="composer">
        {open.length > 0 && (
          <div className="composer-bar bc-open">
            <span>{open.length} open question{open.length === 1 ? '' : 's'} from the CTO</span>
            <span className="spacer" />
            <Chip onClick={jump}>Answer</Chip>
          </div>
        )}
        {error && <div className="composer-bar is-error" role="alert"><span className="clip">Not sent: {error}</span>
          <IconButton label="Dismiss" icon="close" size="sm" onClick={() => setError(null)} /></div>}
        {workMode ? (<>
          <div className="composer-box">
            <div className="input-wrap">
              <textarea ref={input} value={text} rows={1} aria-label="Message the CTO" placeholder="Message the CTO…" onChange={e => setText(e.target.value)}
                onKeyDown={e => { if (is('cto.send', { ...e, isComposing: e.nativeEvent.isComposing })) { e.preventDefault(); void send(); } }} />
            </div>
            <IconButton label="Send" icon="send" className="send-btn" disabled={!text.trim() || busy} onClick={() => void send()} />
          </div>
          <div className="composer-tools">
            <span className="to-chip fixed"><span className="to-label">To</span><span className="to-name">CTO</span></span>
          </div>
        </>) : (
          <p className="hint bc-off">The CTO answers messages when Work mode is on (the switch in Build's header).</p>
        )}
      </div>
        </div>
        </div>
      </div>
      </div>
    </div>
  );
}

/** One message or status post in the room anatomy (docs/DESIGN.md → Message anatomy). */
function CtoMessage({ item }: { item: Extract<Item, { kind: 'msg' | 'post' }> }) {
  const owner = item.kind === 'msg' && item.role === 'owner';
  const name = owner ? 'You' : 'CTO';
  return (
    <article className={cx('msg', owner && 'msg-owner', item.kind === 'post' && 'bc-post')} aria-label={`${name}${item.kind === 'post' ? ', status update' : ''}`}>
      <header className="msg-head">
        {owner ? <span className="msg-name msg-you">You</span> : <ParticipantName className="msg-name" color={CTO_COLOR}>CTO</ParticipantName>}
        {item.kind === 'post' && <span className="msg-role">status update</span>}
        <span className="msg-time" data-tip={new Date(item.at).toLocaleString()}>{timeLabel(item.at)}</span>
      </header>
      <Prose className={cx('msg-body', owner && 'is-owner')}>{owner ? <span className="pre-wrap">{item.text}</span> : <Markdown text={item.text} />}</Prose>
    </article>
  );
}

/** A CTO question with its answer options. Shared by the Questions tab and the Review inbox. */
export function QuestionCard({ q, tickets, onAnswered }: { q: CtoQuestion; tickets?: Ticket[]; onAnswered?: () => void }) {
  const [option, setOption] = useState<string>(q.options.length ? '' : 'none');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const answered = q.status === 'answered';
  const submit = async () => {
    const o = option === '' || option === 'none' ? undefined : Number(option);
    if (o === undefined && !note.trim()) return;
    setBusy(true);
    const r = await attempt(() => api.answerQuestion(q.id, { option: o, text: note.trim() || undefined }));
    setBusy(false);
    if (r) { toast('Answer sent to the CTO', 'info'); void refreshCto(); void loadReview().catch(() => {}); onAnswered?.(); }
  };
  // Ticket titles when the Work data is loaded; otherwise just how many tickets wait on the answer.
  const titles = q.blocksTickets.map(id => tickets?.find(t => t.id === id)?.title);
  const blocked = titles.every(Boolean) ? titles as string[] : q.blocksTickets.length ? [`${q.blocksTickets.length} ticket${q.blocksTickets.length === 1 ? '' : 's'}`] : [];
  return (
    <article className={cx('kb-item cto-q', answered && 'is-answered')}>
      <header><span className="cto-q-who">CTO asks</span><span className="hint">{timeLabel(q.createdAt)}</span>
        {blocked.length > 0 && <span className="hint">blocks {blocked.join(', ')}</span>}</header>
      <div className="cto-q-text"><Markdown text={q.text} /></div>
      {answered ? (
        <p className="cto-q-answer"><Tag>Your answer</Tag>{' '}
          {q.answerOption !== null ? <strong>{q.options[q.answerOption]}</strong> : null}{q.answerOption !== null && q.answerText ? ' — ' : ''}{q.answerText}
          {q.answeredAt && <span className="hint"> · {timeLabel(q.answeredAt)}</span>}</p>
      ) : (
        <div className="cto-q-form">
          {q.options.length > 0 && (
            <RadioGroup label="Your answer" value={option} onChange={setOption}
              options={q.options.map((o, i) => ({ value: String(i), label: o }))} />
          )}
          <textarea className="control" rows={2} value={note} onChange={e => setNote(e.target.value)}
            placeholder={q.options.length ? 'Add a note (optional)' : 'Your answer'} aria-label={q.options.length ? 'Note for the CTO' : 'Your answer'} />
          <div className="row"><span className="spacer" />
            <Button variant="primary" size="sm" loading={busy} disabled={(option === '' || option === 'none') && !note.trim()} onClick={() => void submit()}>Answer</Button>
          </div>
        </div>
      )}
    </article>
  );
}


function DecisionForm({ initial, supersedes, onDone }: { initial?: CtoDecision; supersedes?: string; onDone: () => void }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [text, setText] = useState(initial?.text ?? '');
  const [rationale, setRationale] = useState(initial?.rationale ?? '');
  const [pinned, setPinned] = useState(initial?.pinned ?? false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!text.trim()) return;
    setBusy(true);
    const r = await attempt(() => api.ctoDecide(pid, { text: text.trim(), rationale: rationale.trim(), pinned, supersedes }));
    setBusy(false);
    if (r) { toast(supersedes ? 'Decision revised' : 'Decision recorded', 'info'); void refreshCto(); onDone(); }
  };
  return (
    <div className="rm-edit cto-form">
      <label className="rm-field">Decision<textarea className="control" data-autofocus rows={2} value={text} onChange={e => setText(e.target.value)} /></label>
      <label className="rm-field">Rationale<textarea className="control" rows={2} value={rationale} onChange={e => setRationale(e.target.value)} /></label>
      <Checkbox label="Pin it" description="Pinned decisions are always in the CTO's opening brief." checked={pinned} onChange={e => setPinned(e.target.checked)} />
      {supersedes && <p className="hint">Saving records a new decision by you that replaces this one; the original stays in the log.</p>}
      <div className="row"><span className="spacer" /><Button size="sm" onClick={onDone}>Cancel</Button>
        <Button size="sm" variant="primary" loading={busy} disabled={!text.trim()} onClick={() => void save()}>{supersedes ? 'Save revision' : 'Record decision'}</Button></div>
    </div>
  );
}

/** A side-panel section label (Claude's right panel: 13px, ink-2) with its count and an optional add button. */
function PanelLabel({ title, count, add }: { title: string; count?: number; add?: { label: string; onClick: () => void } }) {
  return (
    <div className="bc-label">
      <h3 className="bc-label-text">{title}{count != null && <span className="tab-meta">{count}</span>}</h3>
      {add && <IconButton icon="plus" size="sm" label={add.label} onClick={add.onClick} />}
    </div>
  );
}

function CtoDecisions({ decisions }: { decisions: CtoDecision[] }) {
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [revising, setRevising] = useState<string | null>(null);
  const [older, setOlder] = useState(false);
  const inForce = decisions.filter(d => !d.supersededBy).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt));
  const replaced = decisions.filter(d => d.supersededBy).reverse();
  const byId = new Map(decisions.map(d => [d.id, d]));
  const pin = (d: CtoDecision) => void attempt(async () => { await api.ctoPin(d.id, !d.pinned); void refreshCto(); });
  // One 32px row per decision (its text on one line); opening it shows the rationale, who decided, and Pin / Revise.
  const row = (d: CtoDecision, old = false) => {
    const shown = open === d.id;
    return (
      <li key={d.id} className={cx('bc-item', d.pinned && 'is-pinned', old && 'superseded', shown && 'is-open')}>
        <RowButton className="bc-row" expanded={shown} onClick={() => setOpen(shown ? null : d.id)}>
          {d.pinned && <span className="cto-pin" data-tip="Pinned: always in the CTO's opening brief" aria-label="pinned" />}
          <span className="bc-row-text cto-dec-text">{d.text}</span>
        </RowButton>
        {shown && (
          <div className="bc-more">
            {d.rationale && <p className="cto-dec-why">{d.rationale}</p>}
            <p className="meta-line">
              <span>{d.decidedBy === 'owner' ? 'Decided by you' : 'Decided by the CTO'}</span><span>{timeLabel(d.createdAt)}</span>
              {d.supersedes && byId.get(d.supersedes) && <span>replaces “{clip(byId.get(d.supersedes)!.text, 60)}”</span>}
              {old && d.supersededBy && byId.get(d.supersededBy) && <span>replaced by “{clip(byId.get(d.supersededBy)!.text, 60)}”</span>}
            </p>
            {!old && (revising === d.id ? <DecisionForm initial={d} supersedes={d.id} onDone={() => setRevising(null)} /> : (
              <div className="bc-actions">
                <Button size="sm" onClick={() => pin(d)}>{d.pinned ? 'Unpin' : 'Pin'}</Button>
                <Button size="sm" onClick={() => setRevising(d.id)}>Revise</Button>
              </div>
            ))}
          </div>
        )}
      </li>
    );
  };
  return (
    <div className="cto-section">
      <PanelLabel title="In force" count={inForce.length} add={adding ? undefined : { label: 'Record a decision', onClick: () => setAdding(true) }} />
      {adding && <div className="bc-form"><DecisionForm onDone={() => setAdding(false)} /></div>}
      {inForce.length === 0 && !adding && <p className="hint bc-hint">No decisions yet.</p>}
      {inForce.length > 0 && <ul className="bc-list">{inForce.map(d => row(d))}</ul>}
      <p className="hint bc-hint">The CTO can't change a decision you made.</p>
      {replaced.length > 0 && <>
        <div className="bc-label">
          <Button variant="more" size="sm" aria-expanded={older} onClick={() => setOlder(v => !v)}>Replaced <span className="tab-meta">{replaced.length}</span></Button>
        </div>
        {older && <ul className="bc-list">{replaced.map(d => row(d, true))}</ul>}
      </>}
    </div>
  );
}

function NoteEditor({ note, onDone }: { note?: CtoNote; onDone: () => void }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [key, setKey] = useState(note?.key ?? '');
  const [body, setBody] = useState(note?.body ?? '');
  const [busy, setBusy] = useState(false);
  const keyOk = NOTE_KEY.test(key);
  const save = async () => {
    if (!keyOk || !body.trim()) return;
    setBusy(true);
    const r = await attempt(() => api.ctoWriteNote(pid, key, body));
    setBusy(false);
    if (r) { toast('Note saved', 'info'); void refreshCto(); onDone(); }
  };
  return (
    <div className="rm-edit cto-form">
      {!note && (
        <label className="rm-field">Key<input className="control" data-autofocus value={key} onChange={e => setKey(e.target.value)} placeholder="e.g. conventions" />
          {key && !keyOk && <span className="field-error">Letters, digits, dot, dash and underscore; up to 64 characters.</span>}</label>
      )}
      <label className="rm-field">Note
        <textarea className="control" rows={6} value={body} maxLength={NOTE_MAX} onChange={e => setBody(e.target.value)} data-autofocus={note ? true : undefined} />
        <span className={cx('field-hint num', body.length >= NOTE_MAX && 'is-limit')}>{body.length}/{NOTE_MAX}</span>
      </label>
      <div className="row"><span className="spacer" /><Button size="sm" onClick={onDone}>Cancel</Button>
        <Button size="sm" variant="primary" loading={busy} disabled={!keyOk || !body.trim()} onClick={() => void save()}>Save note</Button></div>
    </div>
  );
}

function CtoNotes({ notes }: { notes: CtoNote[] }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [editing, setEditing] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [log, setLog] = useState<CtoNoteLog[] | null>(null);
  const showLog = async () => { if (log) { setLog(null); return; } const r = await attempt(() => api.ctoNotesLog(pid)); if (r) setLog(r.log); };
  const remove = async (n: CtoNote) => {
    if (!(await confirmAction({ title: `Delete the note “${n.key}”?`, confirmLabel: 'Delete note', danger: true, body: 'The change is kept in the notes history.' }))) return;
    const r = await attempt(() => api.ctoWriteNote(pid, n.key, ''));
    if (r) { toast('Note deleted', 'info'); void refreshCto(); }
  };
  return (
    <div className="cto-section">
      <PanelLabel title="Notes" count={notes.length} add={editing === '' ? undefined : { label: 'Add a note', onClick: () => setEditing('') }} />
      {editing === '' && <div className="bc-form"><NoteEditor onDone={() => setEditing(null)} /></div>}
      {notes.length === 0 && editing !== '' && <p className="hint bc-hint">No notes yet.</p>}
      {notes.length > 0 && (
        <ul className="bc-list">
          {notes.map(n => {
            // One 32px row per note (its key and size); opening it shows the note, who changed it last, and Edit / Delete.
            const shown = open === n.key || editing === n.key;
            return (
              <li key={n.key} className={cx('bc-item', shown && 'is-open')}>
                <RowButton className="bc-row" expanded={shown} onClick={() => { setOpen(shown ? null : n.key); if (shown) setEditing(null); }}>
                  <span className="bc-row-text cto-note-key">{n.key}</span>
                  <span className="hint num">{n.body.length}/{NOTE_MAX}</span>
                </RowButton>
                {shown && (
                  <div className="bc-more">
                    {editing === n.key ? <NoteEditor note={n} onDone={() => setEditing(null)} /> : <>
                      <div className="cto-note-body"><Markdown text={n.body} /></div>
                      <p className="meta-line"><span>Updated by {n.updatedBy === 'owner' ? 'you' : 'the CTO'}</span><span>{timeLabel(n.updatedAt)}</span></p>
                      <div className="bc-actions"><Button size="sm" onClick={() => setEditing(n.key)}>Edit</Button>
                        <Button variant="danger" size="sm" onClick={() => void remove(n)}>Delete</Button></div>
                    </>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="hint bc-hint">The CTO's notes are in every fresh session's brief. Up to {NOTE_MAX} characters each.</p>
      <div className="bc-label">
        <Button variant="more" size="sm" aria-expanded={!!log} onClick={() => void showLog()}>History</Button>
      </div>
      {log && (log.length === 0 ? <p className="hint bc-hint">No changes yet.</p> : (
        <ol className="rm-history cto-log">
          {[...log].reverse().map(l => (
            <li key={l.seq} className="rm-event">
              <span className="rm-event-text"><ParticipantName>{l.actor === 'owner' ? 'You' : 'CTO'}</ParticipantName>{' '}
                <span className="rm-event-what">{l.before === null ? 'created' : l.after === null ? 'deleted' : 'edited'} “{l.key}”</span></span>
              <span className="rm-time">{timeLabel(l.at)}</span>
            </li>
          ))}
        </ol>
      ))}
    </div>
  );
}
