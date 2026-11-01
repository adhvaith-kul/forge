// Build › CTO: the CTO's state, chat (with its status posts), questions, decisions and notes. Its model, effort, repository
// and reset live behind the Build gear (BuildSettingsDialog). Explicit server fields only.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../../api.ts';
import { attempt, loadReview, readPref, refreshCto, setState, useStore, writePref } from '../../store.ts';
import type { AgentNode, CtoDecision, CtoNote, CtoNoteLog, CtoQuestion, CtoView, Ticket } from '../../types.ts';
import { timeLabel } from '../../lib.ts';
import { StarterChips } from '../Starters.tsx';
import { Markdown } from '../Markdown.tsx';
import { Prose, Button, Card, Checkbox, ClaudeStar, IconButton, ParticipantName, RadioGroup, Tabs, Tag, confirmAction, cx } from '../../ui/index.ts';
import { is } from '../../shortcuts.ts';
import { NOTE_KEY, NOTE_MAX, clip, ctoState } from './shared.tsx';
import { toast } from '../../store.ts';

export type CtoTab = 'chat' | 'questions' | 'decisions' | 'notes';

/** Build › CTO. The sub-tab is kept in the store so Needs you can open Questions directly. */
export function CtoTabView() {
  const work = useStore(s => s.work)!;
  const tab = useStore(s => s.ctoTab);
  return (
    <div className="build-cto">
      <CtoPanel cto={work.cto!} workMode={work.agents!.workMode} tab={tab} onTab={t => setState({ ctoTab: t })} />
    </div>
  );
}

/** The CTO's chat, questions, decisions and notes — the Build › CTO tab and the Team chart's CTO pane. `extra` sits in the header. */
export function CtoPanel({ cto, workMode, tab, onTab, root, extra, className }: {
  cto: CtoView; workMode: boolean; tab: CtoTab; onTab: (t: CtoTab) => void; root?: AgentNode; extra?: ReactNode; className?: string;
}) {
  const open = cto.questions.filter(q => q.status === 'open').length;
  const st = ctoState(cto, workMode, root);
  return (
    <Card as="div" className={cx('cto', className)}>
      <header className="cto-head">
        <span className="avatar cto-avatar" aria-hidden="true">CTO</span>
        <div className="cto-title">
          <h2 className="section-h-title cto-name">CTO</h2>
          <span className={cx('cto-state', `tone-${st.tone}`)} role="status">
            {st.tone === 'busy' && <ClaudeStar />}{st.tone === 'busy' ? ' ' : ''}{st.label}
            {st.tone === 'blocked' && cto.blocked && <span className="cto-state-detail"> — {cto.blocked.detail}</span>}
            {['idle', 'asleep', 'stopped', 'queued'].includes(st.tone) && <span className="cto-state-detail"> — {st.detail}</span>}
          </span>
        </div>
        {extra}
      </header>
      {cto.session.rotatePending && <p className="hint cto-rotate">Next turn starts a fresh session ({cto.session.rotatePending}).</p>}
      <Tabs className="cto-tabs" label="CTO" value={tab} onChange={onTab} items={[
        { id: 'chat', label: 'Chat' }, { id: 'questions', label: 'Questions', count: open }, { id: 'decisions', label: 'Decisions' },
        { id: 'notes', label: 'Notes' },
      ]} />
      <div className="cto-body">
        {tab === 'chat' && <CtoChat cto={cto} workMode={workMode} />}
        {tab === 'questions' && <CtoQuestions cto={cto} />}
        {tab === 'decisions' && <CtoDecisions decisions={cto.decisions} />}
        {tab === 'notes' && <CtoNotes notes={cto.notes} />}
      </div>
    </Card>
  );
}

type ChatItem = { id: string; at: string; kind: 'owner' | 'cto' | 'app' | 'post'; text: string };

function CtoChat({ cto, workMode }: { cto: CtoView; workMode: boolean }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [text, setText] = useState(() => readPref<string>(`ctoDraft.${pid}`, ''));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const items: ChatItem[] = useMemo(() => [
    ...cto.messages.map(m => ({ id: m.id, at: m.createdAt, kind: m.role, text: m.text })),
    ...cto.statusPosts.map(p => ({ id: p.id, at: p.createdAt, kind: 'post' as const, text: p.text })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)), [cto.messages, cto.statusPosts]);
  useLayoutEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [items.length, cto.session.busy]);
  useEffect(() => { writePref(`ctoDraft.${pid}`, text); }, [text, pid]);
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true); setError(null);
    try { await api.ctoSend(pid, t); setText(''); void refreshCto(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div className="cto-chat">
      <div className="cto-scroll" ref={scroller}>
        {items.length === 0 && <>
          <p className="hint cto-empty">Ask the CTO what is being built, what is blocked, or to plan the next tickets. It can read the roadmap, tickets, agent transcripts and the repository, but can't change code.</p>
          {workMode && <StarterChips stage="build" onPick={t => { setText(t); requestAnimationFrame(() => input.current?.focus()); }} />}
        </>}
        {items.map(i => i.kind === 'app' ? <p key={i.id} className="notice">{i.text}</p> : (
          <article key={i.id} className={cx('cto-msg', `is-${i.kind}`)}>
            <header className="msg-head">
              <span className="msg-name">{i.kind === 'owner' ? 'You' : i.kind === 'post' ? 'CTO · status' : 'CTO'}</span>
              <span className="msg-time" data-tip={new Date(i.at).toLocaleString()}>{timeLabel(i.at)}</span>
            </header>
            <Prose className="bubble">{i.kind === 'owner' ? <span className="pre-wrap">{i.text}</span> : <Markdown text={i.text} />}</Prose>
          </article>
        ))}
        {cto.session.busy && <p className="cto-thinking"><ClaudeStar /> CTO is working{cto.pendingEvents ? ` · ${cto.pendingEvents} more queued` : ''}</p>}
      </div>
      {error && <div className="composer-bar is-error" role="alert"><span>{error}</span>
        <IconButton label="Dismiss" icon="close" size="sm" onClick={() => setError(null)} /></div>}
      {workMode ? (
        <div className="input-wrap cto-input">
          <textarea ref={input} value={text} rows={2} aria-label="Message the CTO" placeholder="Message the CTO…" onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (is('cto.send', { ...e, isComposing: e.nativeEvent.isComposing })) { e.preventDefault(); void send(); } }} />
          <IconButton label="Send" icon="send" className="send-btn" disabled={!text.trim() || busy} onClick={() => void send()} />
        </div>
      ) : (
        <p className="hint cto-off">The CTO answers messages when Work mode is on.</p>
      )}
    </div>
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

function CtoQuestions({ cto }: { cto: CtoView }) {
  const tickets = useStore(s => s.work?.tickets ?? []);
  const open = cto.questions.filter(q => q.status === 'open');
  const answered = cto.questions.filter(q => q.status === 'answered').reverse();
  return (
    <div className="cto-section">
      {open.length === 0 && <p className="hint">No open questions. When the CTO needs a decision from you it asks here and in the Review inbox.</p>}
      {open.map(q => <QuestionCard key={q.id} q={q} tickets={tickets} />)}
      {answered.length > 0 && (
        <details className="cto-older"><summary>Answered ({answered.length})</summary>
          {answered.map(q => <QuestionCard key={q.id} q={q} tickets={tickets} />)}
        </details>
      )}
    </div>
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

function CtoDecisions({ decisions }: { decisions: CtoDecision[] }) {
  const [adding, setAdding] = useState(false);
  const [revising, setRevising] = useState<string | null>(null);
  const inForce = decisions.filter(d => !d.supersededBy).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt));
  const replaced = decisions.filter(d => d.supersededBy).reverse();
  const byId = new Map(decisions.map(d => [d.id, d]));
  const pin = (d: CtoDecision) => void attempt(async () => { await api.ctoPin(d.id, !d.pinned); void refreshCto(); });
  const card = (d: CtoDecision, old = false) => (
    <article key={d.id} className={cx('kb-item cto-dec', d.pinned && 'is-pinned', old && 'superseded')}>
      <header>
        {d.pinned && <span className="cto-pin">pinned</span>}
        <span className="cto-dec-text">{d.text}</span>
      </header>
      {d.rationale && <p className="hint cto-dec-why">{d.rationale}</p>}
      <p className="meta-line">
        <span>{d.decidedBy === 'owner' ? 'Decided by you' : 'Decided by the CTO'}</span><span>{timeLabel(d.createdAt)}</span>
        {d.supersedes && byId.get(d.supersedes) && <span>replaces “{clip(byId.get(d.supersedes)!.text, 60)}”</span>}
        {old && d.supersededBy && byId.get(d.supersededBy) && <span>replaced by “{clip(byId.get(d.supersededBy)!.text, 60)}”</span>}
      </p>
      {!old && (revising === d.id ? <DecisionForm initial={d} supersedes={d.id} onDone={() => setRevising(null)} /> : (
        <div className="row-actions">
          <Button size="sm" onClick={() => pin(d)}>{d.pinned ? 'Unpin' : 'Pin'}</Button>
          <Button size="sm" onClick={() => setRevising(d.id)}>Revise</Button>
        </div>
      ))}
    </article>
  );
  return (
    <div className="cto-section">
      <div className="row"><span className="hint">The CTO can't change a decision you made.</span><span className="spacer" />
        {!adding && <Button size="sm" onClick={() => setAdding(true)}>Record a decision</Button>}</div>
      {adding && <DecisionForm onDone={() => setAdding(false)} />}
      {inForce.length === 0 && !adding && <p className="hint">No decisions yet.</p>}
      {inForce.map(d => card(d))}
      {replaced.length > 0 && <details className="cto-older"><summary>Replaced ({replaced.length})</summary>{replaced.map(d => card(d, true))}</details>}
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
  const [log, setLog] = useState<CtoNoteLog[] | null>(null);
  const showLog = async () => { if (log) { setLog(null); return; } const r = await attempt(() => api.ctoNotesLog(pid)); if (r) setLog(r.log); };
  const remove = async (n: CtoNote) => {
    if (!(await confirmAction({ title: `Delete the note “${n.key}”?`, confirmLabel: 'Delete note', danger: true, body: 'The change is kept in the notes history.' }))) return;
    const r = await attempt(() => api.ctoWriteNote(pid, n.key, ''));
    if (r) { toast('Note deleted', 'info'); void refreshCto(); }
  };
  return (
    <div className="cto-section">
      <div className="row"><span className="hint">The CTO's notes are in every fresh session's brief. Up to {NOTE_MAX} characters each.</span><span className="spacer" />
        {editing !== '' && <Button size="sm" onClick={() => setEditing('')}>Add a note</Button>}</div>
      {editing === '' && <NoteEditor onDone={() => setEditing(null)} />}
      {notes.length === 0 && editing !== '' && <p className="hint">No notes yet.</p>}
      {notes.map(n => (
        <article key={n.key} className="kb-item">
          <header><span className="cto-note-key">{n.key}</span><span className="spacer" /><span className="hint num">{n.body.length}/{NOTE_MAX}</span></header>
          {editing === n.key ? <NoteEditor note={n} onDone={() => setEditing(null)} /> : <>
            <div className="cto-note-body"><Markdown text={n.body} /></div>
            <p className="meta-line"><span>Updated by {n.updatedBy === 'owner' ? 'you' : 'the CTO'}</span><span>{timeLabel(n.updatedAt)}</span></p>
            <div className="row-actions"><Button size="sm" onClick={() => setEditing(n.key)}>Edit</Button>
              <Button variant="danger" size="sm" onClick={() => void remove(n)}>Delete</Button></div>
          </>}
        </article>
      ))}
      <Button variant="more" size="sm" aria-expanded={!!log} onClick={() => void showLog()}>{log ? 'Hide history' : 'Show history'}</Button>
      {log && (log.length === 0 ? <p className="hint">No changes yet.</p> : (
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
