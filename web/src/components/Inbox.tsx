// The Inbox (docs/DESIGN.md → Inbox): everything waiting for the owner, from one server list of explicit item kinds
// (server/http/api-inbox.ts). The page groups it by stage; InboxList is the reusable list, so a stage can embed its own
// part (e.g. <InboxList stage="build" /> for Build's "Needs you"). Every row: kind, title, where (Stage › object), age,
// one inline primary action and Open. One vocabulary: "Needs you" for sections, "n to you" for counts, verbs on buttons.
import { useState } from 'react';
import { api } from '../api.ts';
import {
  attempt, confirmChapter, goToStage, loadInbox, loadWork, openDocVersion, openInbox, openKnowledgeItem, openSettings, openStage, openTicket, selectBuildTab,
  openDesignApproval, selectWorkNode, setDesignView, setState, toast, useStore, type InboxFilter,
} from '../store.ts';
import type { CtoQuestion, InboxItem, InboxStage } from '../types.ts';
import { STAGE_NAME, STAGES } from '../routes.ts';
import { Button, EmptyState, Field, PageHeader, RadioGroup, Tag, cx } from '../ui/index.ts';
import { QuestionCard } from './build/Cto.tsx';
import { MergeDialog } from './build/shared.tsx';
import { InlineMarkdown } from './Markdown.tsx';

/** What each kind is called on its row (fixed). */
export const KIND_LABEL: Record<InboxItem['kind'], string> = {
  chapter_title: 'Chapter title', document_version: 'Document', design_version: 'Design', knowledge: 'Knowledge', decision: 'Decision',
  cto_question: 'CTO question', worker_input: 'Input needed', merge: 'Merge', ticket_escalated: 'Escalation', agent_failed: 'Failed', account: 'Account',
};

/** "Stage › where" for a row; project-wide items say "Project". */
const whereLabel = (i: InboxItem) => `${i.stage ? STAGE_NAME[i.stage] : 'Project'} › ${i.where}`;

/** How long it has waited, in whole units (explicit thresholds). */
export function age(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!t) return '';
  const m = Math.max(0, Math.floor((now - t) / 60_000));
  if (m < 1) return 'now';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

export interface InboxListProps {
  /** Only this stage's items (no stage headers); omit for all, grouped by stage with project-wide items last. */
  stage?: InboxStage;
  /** Shown when nothing waits. */
  emptyText?: string;
  className?: string;
  /** Items the page already shows in its own place (e.g. Define's approval bar shows the open document's version). */
  exclude?: (item: InboxItem) => boolean;
}

/** The Inbox's rows (from the store, loaded with the project and refetched on the events that change them). */
export function InboxList({ stage, emptyText, className, exclude }: InboxListProps) {
  const inbox = useStore(s => s.inbox);
  if (!inbox) return <p className="hint">Loading…</p>;
  const items = (stage ? inbox.items.filter(i => i.stage === stage) : inbox.items).filter(i => !exclude?.(i));
  if (!items.length) return <EmptyState inline title="Nothing waits for you">{emptyText ?? 'Approvals, questions and decisions the agents need from you appear here.'}</EmptyState>;
  if (stage) return <ul className={cx('inbox-list', className)}>{items.map(i => <InboxRow key={i.id} item={i} />)}</ul>;
  const groups: { key: string; label: string; items: InboxItem[] }[] = [];
  for (const i of items) {
    const key = i.stage ?? 'project';
    let g = groups.find(x => x.key === key);
    if (!g) { g = { key, label: i.stage ? STAGE_NAME[i.stage] : 'Project', items: [] }; groups.push(g); }
    g.items.push(i);
  }
  return (
    <div className={cx('inbox-groups', className)}>
      {groups.map(g => (
        <section key={g.key} aria-label={`${g.label}: ${g.items.length} to you`}>
          <h2 className="inbox-group-head">{g.label}<span className="nav-count">{g.items.length}</span></h2>
          <ul className="inbox-list">{g.items.map(i => <InboxRow key={i.id} item={i} />)}</ul>
        </section>
      ))}
    </div>
  );
}

/** One item: kind · title · where · age, the primary action and Open; decisions and CTO questions answer in place. */
function InboxRow({ item }: { item: InboxItem }) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [merge, setMerge] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    const ok = await attempt(fn);
    setBusy(false);
    if (ok !== undefined) { if (done) toast(done, 'info'); void loadInbox(); }
  };
  const open = () => openItem(item);
  let primary: { label: string; act: () => void } | null = null;
  let secondary: { label: string; act: () => void } | null = null;
  switch (item.kind) {
    case 'chapter_title':
      if (item.state === 'proposed' && item.proposedTitle) primary = { label: 'Confirm', act: () => void run(async () => (await confirmChapter(item.discussionId, {})) || undefined) };
      break;
    case 'document_version':
      primary = { label: `Approve v${item.number}`, act: () => void run(() => api.approveVersion(item.documentId, item.versionId), `Approved v${item.number}`) };
      break;
    // A design is approved as a set (document version + screens) from its sheet, which lists what the approval covers.
    case 'design_version': primary = { label: 'Review…', act: () => void openDesignApproval() }; break;
    case 'knowledge':
      primary = { label: 'Approve', act: () => void run(() => api.updateKnowledge(item.itemId, { status: 'approved' }), 'Approved — included in future briefings') };
      secondary = { label: 'Reject', act: () => void run(() => api.updateKnowledge(item.itemId, { status: 'rejected' }), 'Rejected') };
      break;
    case 'decision': case 'cto_question':
      primary = { label: expanded ? 'Hide' : 'Answer…', act: () => setExpanded(v => !v) };
      break;
    case 'worker_input': primary = { label: 'Reply…', act: open }; break;
    case 'merge': primary = { label: 'Review merge', act: () => { void loadWork().catch(() => {}); setMerge(item.ticketId); } }; break;
    case 'ticket_escalated': primary = { label: 'Show ticket', act: open }; break;
    case 'agent_failed': primary = { label: 'Dismiss', act: () => void run(() => api.dismissAgent(item.nodeId)) }; break;
    case 'account': primary = { label: 'Open Accounts', act: open }; break;
  }
  const detail = rowDetail(item);
  return (
    <li className={cx('inbox-row', expanded && 'is-expanded')}>
      <div className="inbox-line">
        <span className="inbox-kind">{KIND_LABEL[item.kind]}</span>
        <div className="inbox-main">
          <span className="inbox-title"><InboxTitle item={item} /></span>
          <span className="inbox-meta"><span>{whereLabel(item)}</span>{age(item.createdAt) && <span>{age(item.createdAt)}</span>}
            {detail && <span>{PROSE_DETAIL.has(item.kind) ? <InlineMarkdown text={detail} /> : detail}</span>}</span>
        </div>
        <div className="inbox-actions">
          {secondary && <Button size="sm" disabled={busy} onClick={secondary.act}>{secondary.label}</Button>}
          {primary && <Button size="sm" variant={item.kind === 'decision' || item.kind === 'cto_question' ? 'secondary' : 'primary'} loading={busy}
            aria-expanded={item.kind === 'decision' || item.kind === 'cto_question' ? expanded : undefined} onClick={primary.act}>{primary.label}</Button>}
          {item.kind !== 'account' && item.kind !== 'worker_input' && item.kind !== 'ticket_escalated' && <Button size="sm" onClick={open}>Open</Button>}
        </div>
      </div>
      {expanded && item.kind === 'decision' && <DecisionAnswer item={item} onDone={() => setExpanded(false)} />}
      {expanded && item.kind === 'cto_question' && (
        <div className="inbox-answer">
          <QuestionCard q={asQuestion(item)} onAnswered={() => { setExpanded(false); void loadInbox(); }} />
        </div>
      )}
      {merge && <MergeDialog ticketId={merge} onClose={() => setMerge(null)} />}
    </li>
  );
}

/** A second fact on the row, from explicit fields only. */
/** Kinds whose title is an agent's own words (Markdown): the CTO's question and an agent's decision request. */
const PROSE_TITLE = new Set<InboxItem['kind']>(['cto_question', 'decision']);
/** Kinds whose detail line is an agent's own words: what a worker is waiting for. */
const PROSE_DETAIL = new Set<InboxItem['kind']>(['worker_input']);

/** An item's title as text: inline Markdown where the title is an agent's own words, plain text otherwise. */
export function InboxTitle({ item }: { item: InboxItem }) {
  return PROSE_TITLE.has(item.kind) ? <InlineMarkdown text={item.title} /> : <>{item.title}</>;
}

function rowDetail(i: InboxItem): string | null {
  switch (i.kind) {
    case 'document_version': return i.approvedNumber ? `v${i.approvedNumber} is approved` : 'never approved';
    case 'design_version': return i.approvedNumber ? `v${i.approvedNumber} is approved` : 'never approved';
    case 'chapter_title': return i.state === 'closing' ? 'the lead is proposing a title' : 'proposed title';
    case 'knowledge': return i.kbKind;
    case 'decision': return `${i.options.length} options`;
    case 'worker_input': return i.waitingFor;
    case 'merge': return i.reasons[0] ?? null;
    case 'ticket_escalated': return i.reason;
    case 'agent_failed': return i.error;
    case 'account': return i.detail;
    default: return null;
  }
}

const asQuestion = (i: Extract<InboxItem, { kind: 'cto_question' }>): CtoQuestion => ({
  id: i.questionId, projectId: '', text: i.title, options: i.options, blocksTickets: i.blocksTickets, status: 'open',
  answerOption: null, answerText: null, turnId: null, createdAt: i.createdAt, answeredAt: null,
});

/** Where Open goes for each kind (explicit). */
export function openItem(i: InboxItem) {
  switch (i.kind) {
    case 'chapter_title': case 'decision': if (i.stage) openStage(i.stage); return;
    case 'design_version': setDesignView(i.documentChanged ? 'document' : 'screens'); openStage('design'); return;
    case 'document_version':
      void (async () => { if (i.stage && i.stage !== 'build') await goToStage(i.stage); await openDocVersion(i.documentId, i.versionId); })();
      return;
    case 'knowledge': openKnowledgeItem(i.itemId); return;
    case 'cto_question': setState({ ctoTab: 'questions' }); selectBuildTab('cto'); return;
    // An agent of a ticket: the ticket (its decision bar holds the reply / the failure); otherwise the agent's transcript.
    case 'worker_input': case 'agent_failed': if (i.ticketId) openTicket(i.ticketId); else selectWorkNode(i.nodeId); return;
    case 'merge': case 'ticket_escalated': openTicket(i.ticketId); return;
    case 'account': openSettings('accounts'); return;
  }
}

/** Answer an agent's decision request: pick one option (the recommended one is marked), add a note, send. */
function DecisionAnswer({ item, onDone }: { item: Extract<InboxItem, { kind: 'decision' }>; onDone: () => void }) {
  const people = useStore(s => s.people);
  const [option, setOption] = useState<string>(item.recommended !== null ? String(item.recommended) : '');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (option === '') return;
    setBusy(true);
    const ok = await attempt(() => api.answerDecision(item.requestId, Number(option), note.trim() || undefined));
    setBusy(false);
    if (ok) { toast(`Answer sent to ${people[item.participantId]?.name ?? 'the agent'}; recorded as a decision`, 'info'); onDone(); void loadInbox(); }
  };
  const dismiss = async () => {
    setBusy(true);
    const ok = await attempt(() => api.dismissDecision(item.requestId));
    setBusy(false);
    if (ok) { onDone(); void loadInbox(); }
  };
  const asker = people[item.participantId]?.name ?? 'An agent';
  return (
    <form className="inbox-answer decision-answer" onSubmit={e => { e.preventDefault(); void send(); }}>
      <p className="hint">{asker} asks{item.section ? <> about <strong>{item.where}</strong></> : null}. Your answer goes to {asker} in the {item.stage ? STAGE_NAME[item.stage] : ''} chat and is recorded as a decision.</p>
      <RadioGroup label="Your choice" value={option} onChange={setOption} options={item.options.map((o, i) => ({
        value: String(i),
        label: <>{o.label}{item.recommended === i && <> <Tag tone="accent">Recommended</Tag></>}</>,
        description: o.consequence || undefined,
      }))} />
      <Field label="Note (optional)" hint="Sent with your choice.">
        <textarea rows={2} value={note} onChange={e => setNote(e.target.value)} maxLength={2000} />
      </Field>
      <div className="row inbox-answer-actions">
        <Button size="sm" disabled={busy} onClick={() => void dismiss()} data-tip="Remove it from the Inbox without answering">Dismiss</Button>
        <span className="spacer" />
        <Button size="sm" variant="primary" type="submit" loading={busy} disabled={option === ''}>Send answer</Button>
      </div>
    </form>
  );
}

const FILTERS: InboxFilter[] = ['all', ...STAGES];

/** The Inbox page (/p/<id>/inbox, ⌥0): all items grouped by stage, or one stage's. */
export function InboxPage() {
  const filter = useStore(s => s.inboxFilter);
  const counts = useStore(s => s.inbox?.counts);
  return (
    <main className="chat page-main" aria-label="Inbox">
      <PageHeader title="Inbox" meta={counts ? `${counts.total} to you` : undefined}
        views={{
          label: 'Inbox filter', value: filter, onChange: v => openInbox(v),
          options: FILTERS.map(f => ({ value: f, label: f === 'all' ? 'All' : <>{STAGE_NAME[f]}{counts?.[f] ? <span className="seg-count">{counts[f]}</span> : null}</> })),
        }} />
      <div className="page-scroll">
        <div className="page inbox-page">
          {filter === 'all' ? <InboxList /> : <InboxList stage={filter} emptyText={`Nothing in ${STAGE_NAME[filter]} waits for you.`} />}
        </div>
      </div>
    </main>
  );
}
