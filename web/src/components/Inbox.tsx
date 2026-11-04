// The Inbox (docs/DESIGN.md → Inbox): everything waiting for the owner, from one server list of explicit item kinds
// (server/http/api-inbox.ts). The page groups it by stage; InboxList is the reusable list, so a stage can embed its own
// part (e.g. <InboxList stage="build" /> for Build's "Needs you"). Every row (two lines, 56px): kind (icon + label),
// title over where (Stage › object) · age · detail, one inline action and Open; J / K / Enter / A on the page. One
// vocabulary: "Needs you" for sections, "n to you" for counts, verbs on buttons.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import {
  approveVersion, attempt, confirmChapter, confirmChapterWithUndo, goToStage, loadInbox, loadWork, markInbox, openDocVersion, openInbox, openKnowledgeItem, openSettings, openStage, openTicket, selectBuildTab,
  openBuildSettings, openDesignApproval, selectWorkNode, setDesignView, setInboxScope, setState, switchProject, toast, useStore, type InboxFilter, type InboxScope,
} from '../store.ts';
import type { CtoQuestion, InboxItem, InboxKind, InboxStage, RunConfigProposal } from '../types.ts';
import { fmtAmount } from '../budgetModel.ts';
import { DecisionCard } from './DecisionCard.tsx';
import { RunConfigSummary } from './Run.tsx';
import { STAGE_NAME, STAGES } from '../routes.ts';
import { Button, Dialog, EmptyState, Field, Icon, IconButton, Menu, MenuGroup, MenuItem, MenuSeparator, PageHeader, ProjectMark, Segmented, cx } from '../ui/index.ts';
import { timeLabel } from '../lib.ts';
import { pickedUntil, snoozeOptions } from '../snooze.ts';
import { hasOpenLayer } from '../ui/overlay/layers.ts';
import { inboxCommand, inboxStep } from '../inboxKeys.ts';
import { KbCard } from './Knowledge.tsx';
import { QuestionCard, asQuestion } from './build/Cto.tsx';
import { MergeDialog } from './build/shared.tsx';
import { InlineMarkdown } from './Markdown.tsx';

/** What each kind is called on its row (fixed). */
export const KIND_LABEL: Record<InboxItem['kind'], string> = {
  chapter_title: 'Chapter title', document_version: 'Document', design_version: 'Design', knowledge: 'Knowledge', decision: 'Decision',
  cto_question: 'CTO question', worker_input: 'Input needed', merge: 'Merge', ticket_escalated: 'Escalation', agent_failed: 'Failed', account: 'Account',
  budget: 'Budget',
};

/** "Stage › document › section" for a row, from the item's explicit segments, one separator; project-wide items say "Project". */
const whereLabel = (i: InboxItem) => [i.stage ? STAGE_NAME[i.stage] : 'Project', ...i.where].join(' › ');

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
  /** The Inbox page's keys: J / K move, Enter opens, A runs the inline action (inboxKeys.ts). Off where a stage embeds it. */
  keys?: boolean;
  /** Every project's items (the Inbox page's All projects scope); default the active project's. */
  scope?: InboxScope;
  /** The snoozed items (one list, soonest return first) instead of what waits now. */
  snoozed?: boolean;
}

/** A row's key: its project and its item id (the same item id can exist in two projects, e.g. account:chatgpt). */
const rowKey = (i: InboxItem) => `${i.projectId ?? ''}/${i.id}`;

/** The Inbox's rows (from the store, loaded with the project and refetched on the events that change them). */
export function InboxList({ stage, emptyText, className, exclude, keys, scope = 'project', snoozed }: InboxListProps) {
  const inbox = useStore(s => (scope === 'all' ? s.inboxAll : s.inbox));
  const [active, setActive] = useState<string | null>(null);
  const root = useRef<HTMLElement | null>(null);
  const setRoot = (el: HTMLElement | null) => { root.current = el; };
  const flat = !!stage || !!snoozed;
  const items = useMemo(() => {
    const all = inbox ? (snoozed ? inbox.snoozed : inbox.items) : [];
    return (stage ? all.filter(i => i.stage === stage) : all).filter(i => !exclude?.(i));
  }, [inbox, stage, exclude, snoozed]);
  const groups = useMemo(() => {
    const out: { key: string; label: string; items: InboxItem[] }[] = [];
    for (const i of items) {
      const key = i.stage ?? 'project';
      let g = out.find(x => x.key === key);
      if (!g) { g = { key, label: i.stage ? STAGE_NAME[i.stage] : 'Project', items: [] }; out.push(g); }
      g.items.push(i);
    }
    return out;
  }, [items]);
  // List order as shown (grouped), for J / K.
  const order = useMemo(() => (flat ? items : groups.flatMap(g => g.items)).map(rowKey), [flat, items, groups]);

  useEffect(() => {
    if (!keys) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || hasOpenLayer()) return;
      const cmd = inboxCommand(e, e.target instanceof Element ? e.target : null);
      if (!cmd || !order.length) return;
      const row = (id: string | null) => (id ? root.current?.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(id)}"]`) : null) ?? null;
      if (cmd === 'next' || cmd === 'prev') {
        e.preventDefault();
        const to = inboxStep(order, active, cmd === 'next' ? 1 : -1);
        setActive(to);
        const el = row(to);
        el?.focus({ preventScroll: true });
        el?.scrollIntoView({ block: 'nearest' });
        return;
      }
      const current = active && order.includes(active) ? active : null;
      if (!current) return;
      e.preventDefault();
      row(current)?.querySelector<HTMLElement>(cmd === 'open' ? '[data-inbox-open]' : '[data-inbox-act]')?.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keys, order, active]);

  if (!inbox) return <p className="hint">Loading…</p>;
  if (!items.length) {
    return snoozed ? <EmptyState inline title="Nothing snoozed">{emptyText ?? 'Items you snooze wait here until their time, then return to the Inbox.'}</EmptyState>
      : <EmptyState inline title="Nothing waits for you">{emptyText ?? 'Approvals, questions and decisions the agents need from you appear here.'}</EmptyState>;
  }
  const rowProps = (i: InboxItem) => ({ item: i, active: !!keys && active === rowKey(i), onActive: keys ? () => setActive(rowKey(i)) : undefined });
  if (flat) return <ul className={cx('inbox-list', className)} ref={setRoot}>{items.map(i => <InboxRow key={rowKey(i)} {...rowProps(i)} />)}</ul>;
  return (
    <div className={cx('inbox-groups', className)} ref={setRoot}>
      {groups.map(g => (
        <section key={g.key} aria-label={`${g.label}: ${g.items.length} to you`}>
          <h2 className="inbox-group-head">{g.label}<span className="nav-count">{g.items.length}</span></h2>
          <ul className="inbox-list">{g.items.map(i => <InboxRow key={rowKey(i)} {...rowProps(i)} />)}</ul>
        </section>
      ))}
    </div>
  );
}

/** Each kind's 16px Lucide icon, beside its label (fixed). */
export const KIND_ICON: Record<InboxItem['kind'], string> = {
  chapter_title: 'heading', document_version: 'doc', design_version: 'designer', knowledge: 'brief', decision: 'decision',
  cto_question: 'help', worker_input: 'reply', merge: 'merge', ticket_escalated: 'alert', agent_failed: 'failed', account: 'account',
  budget: 'budget',
};

/**
 * One item in two lines (56px): kind (icon + label) · title over where · age · detail · its one inline action and Open.
 * Decisions and CTO questions are answered in place; proposed knowledge opens in place (Approve, Edit, Reject).
 */
function InboxRow({ item, active, onActive }: { item: InboxItem; active: boolean; onActive?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [merge, setMerge] = useState<string | null>(null);
  const kb = useStore(s => (item.kind === 'knowledge' ? s.kb.find(k => k.id === item.itemId) : undefined));
  // All projects: the item's project, and whether it is another project than the open one.
  const project = useStore(s => (item.projectId ? s.projects.find(p => p.id === item.projectId) : undefined));
  const other = useStore(s => !!item.projectId && item.projectId !== s.activeProjectId);
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    const ok = await attempt(fn);
    setBusy(false);
    if (ok !== undefined) { if (done) toast(done, 'info'); void loadInbox(); }
  };
  const toggle = () => setExpanded(v => !v);
  // Open goes where the item lives (openItem); proposed knowledge lives only here, so it opens in place. An item of another
  // project opens in its project.
  const inPlace = item.kind === 'knowledge';
  const open = inPlace ? toggle : other ? () => void openInProject(item) : () => openItem(item);
  /** The one inline action. Where the action is going there (Reply…, Show ticket, Open Accounts), it is also Open. */
  let action: { label: string; act: () => void; opens?: boolean } | null = null;
  switch (item.kind) {
    case 'chapter_title':
      if (item.state === 'proposed' && item.proposedTitle) action = { label: 'Confirm', act: () => void run(async () => (await confirmChapterWithUndo(item.discussionId)) || undefined) };
      break;
    case 'document_version':
      action = { label: `Approve v${item.number}`, act: () => void run(() => approveVersion(item.documentId, item.versionId, item.number)) };
      break;
    // A design is approved as a set (document version + screens) from its sheet, which lists what the approval covers.
    case 'design_version': action = { label: 'Review…', act: () => void openDesignApproval() }; break;
    case 'knowledge':
      action = { label: 'Approve', act: () => void run(() => api.updateKnowledge(item.itemId, { status: 'approved' }), 'Approved — included in future briefings') };
      break;
    case 'decision': case 'cto_question':
      action = { label: expanded ? 'Hide' : 'Answer…', act: toggle };
      break;
    case 'worker_input': action = { label: 'Reply…', act: open, opens: true }; break;
    case 'merge': action = { label: 'Review merge', act: () => { void loadWork().catch(() => {}); setMerge(item.ticketId); } }; break;
    case 'ticket_escalated': action = { label: 'Show ticket', act: open, opens: true }; break;
    case 'agent_failed': action = { label: 'Dismiss', act: () => void run(() => api.dismissAgent(item.nodeId)) }; break;
    case 'account': action = { label: 'Open Accounts', act: open, opens: true }; break;
    case 'budget': action = { label: 'Open budget', act: open, opens: true }; break;
  }
  // Another project's item: the actions that act by the item's own ids work here; the others open it in its project.
  if (other && action && !ACTS_IN_PLACE.has(item.kind)) action = { ...action, act: () => void openInProject(item) };
  const answers = item.kind === 'decision' || item.kind === 'cto_question';
  const detail = rowDetail(item);
  const when = age(item.createdAt);
  return (
    <li className={cx('inbox-row', expanded && 'is-expanded', active && 'is-active')} data-inbox-row={rowKey(item)}
      tabIndex={onActive ? (active ? 0 : -1) : undefined} aria-current={active || undefined} onFocus={onActive}>
      <div className="inbox-line">
        <span className="inbox-kind"><Icon name={KIND_ICON[item.kind]} /><span className="inbox-kind-label">{KIND_LABEL[item.kind]}</span></span>
        <div className="inbox-main">
          <span className="inbox-title"><InboxTitle item={item} /></span>
          <span className="inbox-meta">
            {project ? <span className="inbox-where"><ProjectMark p={project} /><span>{project.name} › {whereLabel(item)}</span></span> : <span>{whereLabel(item)}</span>}
            {item.snoozedUntil ? <span>until {timeLabel(item.snoozedUntil)}</span> : when && <span>{when}</span>}
            {detail && <span className="inbox-detail">{PROSE_DETAIL.has(item.kind) ? <InlineMarkdown text={detail} /> : detail}</span>}</span>
        </div>
        <div className="inbox-actions">
          {action && <Button size="sm" loading={busy} data-inbox-act="" data-inbox-open={action.opens ? '' : undefined}
            aria-expanded={answers ? expanded : undefined} onClick={action.act}>{action.label}</Button>}
          {!action?.opens && <Button size="sm" data-inbox-open="" aria-expanded={inPlace ? expanded : undefined} onClick={open}>{inPlace && expanded ? 'Hide' : 'Open'}</Button>}
          <RowMenu item={item} />
        </div>
      </div>
      {expanded && item.kind === 'decision' && <DecisionAnswer item={item} onDone={() => setExpanded(false)} />}
      {expanded && item.kind === 'cto_question' && (
        <div className="inbox-answer">
          <QuestionCard q={asQuestion(item)} onAnswered={() => { setExpanded(false); void loadInbox(); }} />
        </div>
      )}
      {expanded && item.kind === 'knowledge' && (
        <div className="inbox-answer">
          {kb ? <KbCard item={kb} review /> : (
            <div className="row inbox-answer-actions">
              <Button size="sm" disabled={busy} onClick={() => void run(() => api.updateKnowledge(item.itemId, { status: 'rejected' }), 'Rejected')}>Reject</Button>
            </div>
          )}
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
    case 'budget': return `${fmtAmount(i.unit, i.spent)} of ${fmtAmount(i.unit, i.limit)}`;
    default: return null;
  }
}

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
    // The project's own limit is in Build settings › Budget; a limit for all projects in Settings › Budgets.
    case 'budget': if (i.scope === 'global') openSettings('budgets'); else openBuildSettings('budget'); return;
  }
}

/**
 * All projects: the kinds whose inline action works on another project's row without opening it, because it acts by the
 * item's own ids (approve a version or knowledge, confirm a title, answer a question, dismiss a failure). The others
 * (a design's approval sheet, a merge, a ticket, a setting) open the item in its project.
 */
const ACTS_IN_PLACE = new Set<InboxKind>(['chapter_title', 'document_version', 'knowledge', 'decision', 'cto_question', 'agent_failed']);

/** Open another project's item: switch to its project, then go where the item lives (a design's approval sheet). */
async function openInProject(i: InboxItem) {
  if (i.projectId) await attempt(() => switchProject(i.projectId!));
  if (i.kind === 'design_version') void openDesignApproval(); else openItem(i);
}

/**
 * A row's ⋯ (Linear's Inbox): Snooze until a fixed time (Later today, Tomorrow, Next week) or a picked day; Unsnooze a
 * snoozed item; Dismiss where the server's per-kind table allows it (never approvals, merges or questions an agent
 * waits on). A failed agent keeps its own Dismiss as the row's action.
 */
function RowMenu({ item }: { item: InboxItem }) {
  const pid = useStore(s => item.projectId ?? s.activeProjectId);
  const [picking, setPicking] = useState(false);
  if (!pid) return null;
  const mark = (m: Parameters<typeof markInbox>[2], done: string) => void attempt(async () => { await markInbox(pid, item.id, m); toast(done, 'info'); return true; });
  const snooze = (until: Date) => mark({ snooze: until.toISOString() }, `Snoozed until ${timeLabel(until.toISOString())}`);
  return (
    <>
      <Menu label="Item actions" placement="bottom-end" trigger={({ triggerProps }) => <IconButton {...triggerProps} icon="more" size="sm" label="Item actions" />}>
        {() => <>
          <MenuGroup label="Snooze until">
            {snoozeOptions().map(o => <MenuItem key={o.choice} secondary={o.hint} onSelect={() => snooze(o.until)}>{o.label}</MenuItem>)}
            <MenuItem onSelect={() => setPicking(true)}>Pick a date…</MenuItem>
          </MenuGroup>
          {item.snoozedUntil && <MenuItem onSelect={() => mark('unsnooze', 'Back in the Inbox')}>Unsnooze</MenuItem>}
          {item.dismissable && item.kind !== 'agent_failed' && <>
            <MenuSeparator />
            <MenuItem onSelect={() => mark('dismiss', 'Dismissed')}>Dismiss</MenuItem>
          </>}
        </>}
      </Menu>
      {picking && <SnoozeDateDialog onClose={() => setPicking(false)} onSnooze={until => { setPicking(false); snooze(until); }} />}
    </>
  );
}

/** Snooze until a picked day, at 9:00 AM (snooze.ts MORNING_HOUR). */
function SnoozeDateDialog({ onClose, onSnooze }: { onClose: () => void; onSnooze: (until: Date) => void }) {
  const [day, setDay] = useState('');
  const until = pickedUntil(day);
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const min = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
  return (
    <Dialog size="sm" title="Snooze until" onClose={onClose}
      footer={<><Button size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" variant="primary" disabled={!until} onClick={() => until && onSnooze(until)}>Snooze</Button></>}>
      {/* A form, so Enter in the field snoozes (the browser's submit). */}
      <form onSubmit={e => { e.preventDefault(); if (until) onSnooze(until); }}>
        <Field label="Day" hint={until ? `Returns ${timeLabel(until.toISOString())}` : 'It returns to the Inbox at 9:00 AM on that day.'}>
          <input data-autofocus type="date" min={min} value={day} onChange={e => setDay(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}

/**
 * Answer an agent's decision request on the shared decision card: pick one option (the recommended one is marked and
 * chosen to start with), add a note, send; or Dismiss. A run-configuration proposal is shown readably above the options.
 */
function DecisionAnswer({ item, onDone }: { item: Extract<InboxItem, { kind: 'decision' }>; onDone: () => void }) {
  const people = useStore(s => s.people);
  const [busy, setBusy] = useState(false);
  const asker = people[item.participantId];
  const name = asker?.name ?? 'An agent';
  const send = async (option: number | undefined, note: string) => {
    if (option === undefined) return false;
    const ok = await attempt(() => api.answerDecision(item.requestId, option, note || undefined));
    if (!ok) return false;
    toast(`Answer sent to ${name}; recorded as a decision`, 'info'); onDone(); void loadInbox();
    return true;
  };
  const dismiss = async () => {
    setBusy(true);
    const ok = await attempt(() => api.dismissDecision(item.requestId));
    setBusy(false);
    if (ok) { onDone(); void loadInbox(); }
  };
  return (
    <div className="inbox-answer">
      <DecisionCard asker={{ name, color: asker?.color }} askedAt={item.createdAt}
        context={`your answer goes to ${name} in the ${item.stage ? `${STAGE_NAME[item.stage]} ` : ''}chat and is recorded as a decision`}
        question={item.title} initial={item.recommended} requireOption answerLabel="Send answer"
        attachment={item.runProposal ? <RunConfigSummary config={item.runProposal.config} /> : undefined}
        options={item.options.map((o, i) => ({ label: o.label, description: o.consequence || undefined, recommended: item.recommended === i }))}
        secondary={<Button size="sm" disabled={busy} onClick={() => void dismiss()} data-tip="Remove it from the Inbox without answering">Dismiss</Button>}
        onAnswer={send} />
    </div>
  );
}

const FILTERS: InboxFilter[] = ['all', ...STAGES, 'snoozed'];
const SCOPES: { value: InboxScope; label: string }[] = [{ value: 'project', label: 'This project' }, { value: 'all', label: 'All projects' }];

/**
 * The Inbox page (/p/<id>/inbox, ⌥0): all items grouped by stage, one stage's, or the snoozed ones; for this project or
 * every project (the scope switch, remembered). All projects' rows start their "where" with the project.
 */
export function InboxPage() {
  const filter = useStore(s => s.inboxFilter);
  const scope = useStore(s => s.inboxScope);
  const view = useStore(s => (scope === 'all' ? s.inboxAll : s.inbox));
  const counts = view?.counts;
  // The All projects list loads when the page opens in that scope (the switch loads it when changed).
  useEffect(() => { if (scope === 'all') void loadInbox().catch(() => {}); }, [scope]);
  return (
    <main className="chat page-main" aria-label="Inbox">
      <PageHeader title="Inbox" meta={counts ? `${counts.total} to you` : undefined}
        views={{
          label: 'Inbox filter', value: filter, onChange: v => openInbox(v),
          options: FILTERS.map(f => ({ value: f, label: f === 'all' ? 'All' : f === 'snoozed' ? 'Snoozed'
            : <>{STAGE_NAME[f]}{counts?.[f] ? <span className="seg-count">{counts[f]}</span> : null}</> })),
        }}
        actions={<Segmented label="Inbox scope" value={scope} onChange={setInboxScope} options={SCOPES} />} />
      <div className="page-scroll">
        <div className="page inbox-page">
          {filter === 'all' ? <InboxList keys scope={scope} />
            : filter === 'snoozed' ? <InboxList keys scope={scope} snoozed />
            : <InboxList keys scope={scope} stage={filter} emptyText={`Nothing in ${STAGE_NAME[filter]} waits for you.`} />}
        </div>
      </div>
    </main>
  );
}
