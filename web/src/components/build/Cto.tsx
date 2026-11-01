// Build › CTO: the CTO's conversation on the rooms' chat component (the same column, message box, role mark — Compass —
// and conversation map), its status posts in the timeline, and its questions inline where it asked them as the shared
// decision card (answered in place; a bar above the box points at open ones only while their card is off screen).
// Decisions and Notes sit in a 320px list panel on the right (Claude's right panel: 13px section labels, 32px rows that
// open in place).
// Its model, effort, repository and reset are in Build's ⋯ (BuildSettingsDialog). Explicit server fields only.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { api } from '../../api.ts';
import { attempt, loadInbox, loadReview, readPref, refreshCto, setState, useStore, writePref } from '../../store.ts';
import {
  BLOCK_RESOLUTIONS, type BlockResolution, type CtoDecision, type CtoNote, type CtoNoteLog, type CtoQuestion, type CtoView, type RunConfigProposal, type Ticket,
} from '../../types.ts';
import { RunConfigSummary } from '../Run.tsx';
import { CTO_PERSON, timeLabel } from '../../lib.ts';
import { StarterChips } from '../Starters.tsx';
import { Markdown } from '../Markdown.tsx';
import {
  Prose, Button, Checkbox, ClaudeStar, Icon, IconButton, ParticipantName, RoleMark, RowButton, Segmented, SplitView, confirmAction, cx,
} from '../../ui/index.ts';
import { DecisionCard } from '../DecisionCard.tsx';
import { MapRail, type RailGroup } from '../ConversationMap.tsx';
import { firstLine } from '../../conversationMap.ts';
import { chapterDate } from '../../chapters.ts';
import { scrollMotion } from '../../theme.ts';
import { is } from '../../shortcuts.ts';
import { NOTE_KEY, NOTE_MAX, clip, ctoState } from './shared.tsx';
import { toast } from '../../store.ts';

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
    // A superseded question (another answer about the same blocked item resolved it) leaves the conversation.
    ...cto.questions.filter(q => q.status !== 'superseded').map(q => ({ kind: 'question' as const, id: q.id, at: q.createdAt, q })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)), [cto.messages, cto.statusPosts, cto.questions]);
  const open = cto.questions.filter(q => q.status === 'open');
  // Open questions whose card is not on screen (measured against the scroll area): only those need the bar above the box.
  const offscreen = useOffscreen(scroller, open.map(q => `cq-${q.id}`));
  useLayoutEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [items.length, cto.session.busy]);
  useEffect(() => { writePref(`ctoDraft.${pid}`, text); }, [text, pid]);
  const jump = (id = open[0]?.id) => {
    const el = id && document.getElementById(`cq-${id}`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: scrollMotion() });
    el.querySelector<HTMLElement>('input, textarea')?.focus({ preventScroll: true });
  };
  // Opened from the Inbox's "CTO question" (ctoTab 'questions'): go to the first open question once.
  useEffect(() => { if (jumpToQuestions) { requestAnimationFrame(() => jump()); setState({ ctoTab: 'decisions' }); } }, [jumpToQuestions]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true); setError(null);
    try { await api.ctoSend(pid, t); setText(''); void refreshCto(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  // The map: one thread (the CTO's conversation has no chapters), one tick per message you sent.
  const groups = useMemo<RailGroup[]>(() => {
    const turns = cto.messages.filter(m => m.role === 'owner').map((m, i) => ({ id: m.id, seq: i + 1, createdAt: m.createdAt, firstLine: firstLine(m.text) }));
    const day = chapterDate(turns[0]?.createdAt ?? new Date().toISOString());
    return [{ id: 'cto', name: 'Start of the CTO conversation', tip: 'Start of the conversation', context: `CTO · ${day}`, day, turns,
      open: () => scroller.current?.scrollTo({ top: 0, behavior: scrollMotion() }) }];
  }, [cto.messages]);
  const owned = groups[0].turns.length;
  const waiting = open.filter(q => offscreen.has(`cq-${q.id}`));
  return (
    <div className="room-conv">
      <div className="chat-area">
      <div className="chat-scroll" ref={scroller}>
        {/* The rooms' column (docs/DESIGN.md → Alignment): messages and the sticky message box share one box. */}
        <div className="conv-col">
        <div className="chat-inner">
          <CtoStateLine cto={cto} workMode={workMode} />
          {items.length === 0 && (
            <p className="hint bc-empty">Ask the CTO what is being built, what is blocked, or to plan the next tickets. It can read the roadmap, tickets, agent transcripts and the repository, but can't change code.</p>
          )}
          {items.map(i => i.kind === 'question'
            ? <QuestionCard key={i.id} id={`cq-${i.id}`} q={i.q} tickets={tickets} />
            : i.kind === 'msg' && i.role === 'app' ? <div key={i.id} className="notice" role="status">{i.text}</div>
              : <CtoMessage key={i.id} item={i} />)}
          {cto.session.busy && <p className="bc-working"><ClaudeStar /> CTO is working{cto.pendingEvents ? ` · ${cto.pendingEvents} more queued` : ''}</p>}
        </div>
        <div className="conv-foot">
      <div className="composer">
        {/* Only while an open question's card is off screen; with the card in view, the card is the place to answer. */}
        {waiting.length > 0 && (
          <div className="composer-bar bc-open" role="status">
            <span>{waiting.length} open question{waiting.length === 1 ? '' : 's'} from the CTO</span>
            <Button size="sm" onClick={() => jump(waiting[0].id)}>Answer</Button>
          </div>
        )}
        {error && <div className="composer-bar is-error" role="alert"><span>Not sent: {error}</span>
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
            <span className="to-chip fixed"><span className="to-label">To</span><span className="to-name"><RoleMark p={CTO_PERSON} size={18} />CTO</span></span>
          </div>
          {/* An empty conversation: the starters as chips under the box (as in the rooms). */}
          {items.length === 0 && <StarterChips stage="build" onPick={t => { setText(t); requestAnimationFrame(() => input.current?.focus()); }} />}
        </>) : (
          <p className="hint bc-off">The CTO answers messages when Work mode is on (the switch in Build's header).</p>
        )}
      </div>
        </div>
        </div>
      </div>
      {/* One tick per message you sent (ConversationMap.tsx MapRail); hidden below two. */}
      {owned >= 2 && <MapRail scroller={scroller} groups={groups} onJump={() => {}} />}
      </div>
    </div>
  );
}

/**
 * The ids among `ids` whose element is not (even partly) inside the scroll area's viewport, kept current on scroll and
 * resize. Measured with getBoundingClientRect; an id with no element counts as off screen.
 */
function useOffscreen(scroller: RefObject<HTMLDivElement | null>, ids: string[]): Set<string> {
  const key = ids.join(' ');
  const [off, setOff] = useState('');
  useEffect(() => {
    const sc = scroller.current;
    if (!sc || !key) { setOff(''); return; }
    let frame = 0;
    const measure = () => {
      const box = sc.getBoundingClientRect();
      const next = key.split(' ').filter(id => {
        const r = document.getElementById(id)?.getBoundingClientRect();
        return !r || r.bottom <= box.top || r.top >= box.bottom;
      }).join(' ');
      setOff(prev => (prev === next ? prev : next));
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); };
    schedule();
    sc.addEventListener('scroll', schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(sc);
    if (sc.firstElementChild) ro.observe(sc.firstElementChild);
    return () => { cancelAnimationFrame(frame); sc.removeEventListener('scroll', schedule); ro.disconnect(); };
  }, [scroller, key]);
  return useMemo(() => new Set(off.split(' ').filter(Boolean)), [off]);
}

/** One message or status post in the room anatomy (docs/DESIGN.md → Message anatomy): the CTO's role mark (Compass), its name. */
function CtoMessage({ item }: { item: Extract<Item, { kind: 'msg' | 'post' }> }) {
  const owner = item.kind === 'msg' && item.role === 'owner';
  const name = owner ? 'You' : 'CTO';
  return (
    <article id={`m-${item.id}`} className={cx('msg', owner && 'msg-owner', item.kind === 'post' && 'bc-post')} aria-label={`${name}${item.kind === 'post' ? ', status update' : ''}`}>
      <header className="msg-head">
        {!owner && <RoleMark p={CTO_PERSON} />}
        {owner ? <span className="msg-name msg-you">You</span> : <ParticipantName className="msg-name" color={CTO_PERSON.color}>CTO</ParticipantName>}
        {!owner && <span className="msg-role">{item.kind === 'post' ? 'status update' : CTO_PERSON.roleTitle}</span>}
        <span className="msg-time" data-tip={new Date(item.at).toLocaleString()}>{timeLabel(item.at)}</span>
      </header>
      <Prose className={cx('msg-body', owner && 'is-owner')}>{owner ? <span className="pre-wrap">{item.text}</span> : <Markdown text={item.text} />}</Prose>
    </article>
  );
}

/**
 * A CTO question as the shared decision card (DecisionCard.tsx): in the CTO's conversation, a ticket and the Inbox.
 * Its options are radios; a note goes with the choice, or is the answer when there are no options. A question about a
 * blocked roadmap item (`block`, docs/ORCHESTRATOR.md §2.2a) has the four resolutions, each saying what it needs: Clarify
 * needs your text; Relax needs the new acceptance criteria — an editable list prefilled with the item's current ones.
 * A run-configuration proposal (`runProposal`) is shown readably above the options.
 */
export function QuestionCard({ q, tickets, onAnswered, id }: {
  q: CtoQuestion & { runProposal?: RunConfigProposal }; tickets?: Ticket[]; onAnswered?: () => void; id?: string;
}) {
  // Ticket titles when the Work data is loaded; otherwise just how many tickets wait on the answer.
  const titles = q.blocksTickets.map(t => tickets?.find(x => x.id === t)?.title);
  const blocked = titles.every(Boolean) ? titles as string[] : q.blocksTickets.length ? [`${q.blocksTickets.length} ticket${q.blocksTickets.length === 1 ? '' : 's'}`] : [];
  const block = q.status === 'open' ? q.block : undefined;
  const [criteria, setCriteria] = useState<string[]>(() => (block?.acceptance.length ? block.acceptance : ['']));
  const resolution = (option: number | undefined): BlockResolution | undefined => (block && option !== undefined ? BLOCK_RESOLUTIONS[option] : undefined);
  const answer = async (option: number | undefined, note: string) => {
    const relax = resolution(option) === 'relax';
    const r = await attempt(() => api.answerQuestion(q.id, { option, text: note || undefined, ...(relax ? { acceptance: cleanCriteria(criteria) } : {}) }));
    // A refused answer (e.g. superseded by an answer about the same item) refreshes the lists, so a closed question leaves.
    if (!r) { void refreshCto(); void loadInbox().catch(() => {}); return false; }
    toast('Answer sent to the CTO', 'info'); void refreshCto(); void loadReview().catch(() => {}); onAnswered?.();
    return true;
  };
  const room = block?.target ? TARGET_ROOM[block.target] : 'the room that owns its document';
  return (
    <DecisionCard id={id} asker={CTO_PERSON} askedAt={q.createdAt}
      context={[block && `about ${block.itemTitle}`, blocked.length > 0 && `blocks ${blocked.join(', ')}`].filter(Boolean).join(' · ') || undefined}
      question={q.text}
      attachment={q.runProposal ? <RunConfigSummary config={q.runProposal.config} /> : undefined}
      options={q.options.map((o, i) => ({ label: o, description: block && BLOCK_RESOLUTIONS[i] ? BLOCK_NEEDS[BLOCK_RESOLUTIONS[i]](room) : undefined }))}
      requireOption={!!block}
      needs={(option, note) => {
        const r = resolution(option);
        if (r === 'clarify' && !note) return 'Write your clarification below.';
        if (r === 'relax' && !cleanCriteria(criteria).length) return 'Keep at least one acceptance criterion.';
        return null;
      }}
      notePlaceholder={option => (resolution(option) === 'clarify' ? 'Your clarification (required)' : undefined)}
      extra={option => (resolution(option) === 'relax'
        ? <AcceptanceEditor value={criteria} onChange={setCriteria} original={block?.acceptance ?? []} /> : null)}
      answered={q.status === 'answered' ? { option: q.answerOption !== null ? q.options[q.answerOption] : null, text: q.answerText, at: q.answeredAt } : null}
      onAnswer={answer} />
  );
}

const TARGET_ROOM: Record<'spec' | 'design' | 'tech', string> = { spec: 'the Product room', design: 'the Design room', tech: 'the Engineering room' };
/** What each resolution needs and does (server/core/roadmap.ts BLOCK_TRANSITIONS.resolve), in words. */
const BLOCK_NEEDS: Record<BlockResolution, (room: string) => string> = {
  clarify: room => `Needs your clarification (text). It goes to ${room} to update the document; the item goes back to Specified and its ticket is cancelled.`,
  relax: () => 'Needs the new acceptance criteria (edit the list). Work already done is kept: an approved output stays mergeable, rework in progress goes on, and a finished output is checked and reviewed again against them. With no output yet, the ticket is cancelled and the item is Ready.',
  change_approach: () => 'Nothing more. The CTO tries another way; an escalated ticket is cancelled, a running one goes on.',
  drop: () => 'Nothing more. The item is dropped and its ticket cancelled.',
};
const cleanCriteria = (xs: string[]) => xs.map(x => x.trim()).filter(Boolean);

/** The item's acceptance criteria as an editable list: edit, add and remove rows (Relax sends the whole list). */
export function AcceptanceEditor({ value, onChange, original }: { value: string[]; onChange: (v: string[]) => void; original: string[] }) {
  const changed = cleanCriteria(value).join('\u0000') !== cleanCriteria(original).join('\u0000');
  return (
    <fieldset className="acc-edit">
      <legend className="field-label">New acceptance criteria</legend>
      <ol className="acc-list">
        {value.map((c, i) => (
          <li key={i} className="acc-row">
            <span className="acc-n num" aria-hidden="true">{i + 1}.</span>
            <textarea className="control" rows={1} value={c} aria-label={`Criterion ${i + 1}`}
              onChange={e => onChange(value.map((x, j) => (j === i ? e.target.value : x)))} />
            <IconButton size="sm" icon="close" label={`Remove criterion ${i + 1}`} disabled={value.length === 1}
              onClick={() => onChange(value.filter((_, j) => j !== i))} />
          </li>
        ))}
      </ol>
      <div className="acc-tools">
        <Button size="sm" onClick={() => onChange([...value, ''])}><Icon name="plus" size={12} /> Add criterion</Button>
        {changed && <Button size="sm" onClick={() => onChange(original.length ? original : [''])}>Restore the current list</Button>}
        <span className="hint">The list replaces the item's criteria.</span>
      </div>
    </fieldset>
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
