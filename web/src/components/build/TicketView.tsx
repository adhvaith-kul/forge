// Build › Tickets › one ticket, modelled on a pull request: a header (title 20/28, state, 1 / n ↑↓ — Linear's — ⋯, ✕),
// and the roadmap breadcrumb (GitHub's PR header; the facts are in Summary › Details), the decision bar (Conductor's
// status bar; the merge is GitHub's merge box, one line per check) while the ticket needs the owner, then the pull
// request's tabs with counts (GitHub's): Summary · Changes n · Reviews n · Agents n · Log.
// Everything is an explicit record: the ticket, GET /tickets/:id (outputs, checks, reviews, QA runs, log), the merge
// candidates, the agents, the Inbox items about this ticket (buildModel.ticketNeeds) and GET /tickets/:id/reviewers.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../api.ts';
import { attempt, loadInbox, loadReview, openSpecLink, openStage, openTicket, refreshTickets, selectRoadmapItem, selectWorkNode, toast, useStore } from '../../store.ts';
import type { AgentNode, Attempt, CtoQuestion, InboxItem, MergeCard, OutputTimelineEntry, QaRunView, RequiredReviewer, ReviewerKind, Ticket, TicketDetail, TicketLogEntry } from '../../types.ts';
import { timeLabel } from '../../lib.ts';
import { Markdown } from '../Markdown.tsx';
import { REVIEWER_PROVIDER, reviewerLabel } from '../Merge.tsx';
import { ModelName } from '../ModelName.tsx';
import { QuestionCard } from './Cto.tsx';
import { AgentReply } from './AgentReply.tsx';
import { CodeDiff } from './CodeDiff.tsx';
import { CommitHash, CopyText, SHORT_SHA } from '../CommitHash.tsx';
import {
  Button, EmptyState, Icon, IconButton, LinkButton, Menu, MenuItem, MetaLine, SectionHeader, StateGlyph, Status, Tabs, Tag, confirmAction, cx, type StatusKind,
} from '../../ui/index.ts';
import { MAX_ATTEMPTS, MAX_OUTPUTS, PAUSE_LABEL, PHASE_LABEL, elapsed, fmtDuration, fmtTokens, isTerminal, useNow } from './shared.tsx';
import { agentName, agentTask, shownState } from '../../teamModel.ts';
import { mergeBox, mergeBoxTitle, ticketAgents, ticketNeeds } from '../../buildModel.ts';
import { openRunPanel, putStatus, useRun } from '../../runStore.ts';
import { RUN_STATE_LABEL, isActive, ticketTarget } from '../../runModel.ts';

type TvTab = 'summary' | 'changes' | 'reviews' | 'agents' | 'log';
const NO_MERGES: MergeCard[] = [];
const NO_NODES: AgentNode[] = [];
const NO_IDS: string[] = [];
const NO_ITEMS: InboxItem[] = [];
const STAGE_LABEL: Record<string, string> = { define: 'Define', design: 'Design', plan: 'Plan', build: 'Build', done: 'Done', dropped: 'Dropped' };
const CHECK_WORD: Record<string, string> = { passed: 'passed', failed: 'failed', running: 'running', not_configured: 'no check commands configured', cancelled: 'not run' };
const VERDICT_WORD: Record<string, string> = { approve: 'approved', request_changes: 'requested changes', failed: 'review failed', pending: 'reviewing' };
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, SHORT_SHA) : '');

/** The ticket's state as one status word (explicit phase and pause). */
function phaseStatus(t: Ticket, needsYou: boolean): { kind: StatusKind; label: string } {
  const p = t.state.phase;
  const label = `${PHASE_LABEL[p]}${t.state.paused ? ` · ${PAUSE_LABEL[t.state.paused.reason]}` : ''}`;
  if (p === 'merged') return { kind: 'approved', label };
  if (p === 'cancelled') return { kind: 'neutral', label };
  if (needsYou) return { kind: 'review', label };
  if (t.state.paused || p === 'open') return { kind: 'neutral', label };
  return { kind: 'progress', label };
}

/**
 * "Run this ticket": the product from this ticket's current output (target ticket:<id>, docs/ARCHITECTURE.md §9a), so the
 * owner can try the change before approving its merge. Starts it and opens the Run panel on it; while it runs, the button
 * shows its state and opens the panel. With no run configuration, it opens the panel's Set up.
 */
function RunTicketButton({ ticketId }: { ticketId: string }) {
  const pid = useStore(s => s.activeProjectId);
  const target = ticketTarget(ticketId);
  const run = useRun(s => s.view?.targets.find(x => x.target === target));
  const configured = useRun(s => !!s.view?.config);
  const [busy, setBusy] = useState(false);
  if (!pid) return null;
  if (run && isActive(run.state)) {
    return <Button size="sm" onClick={() => openRunPanel(target)} data-tip="This ticket's run · open the Run panel">
      <span className="run-ctl-live" aria-hidden="true" />{RUN_STATE_LABEL[run.state]}</Button>;
  }
  const go = async () => {
    openRunPanel(target);
    if (!configured) return;
    setBusy(true);
    const r = await attempt(() => api.runStart(pid, target));
    setBusy(false);
    if (r) putStatus(r.run);
  };
  return <Button size="sm" loading={busy} onClick={() => void go()}
    data-tip="Run the product from this ticket's change, on your computer, to try it before approving the merge"><Icon name="play" size={12} /> Run this ticket</Button>;
}

/** The open ticket's place in the list (TicketsView's order): "2 / 7" and its neighbours for ↑ ↓ (Linear's stepper). */
export interface TicketNav { index: number; total: number; prev: string | null; next: string | null }

export function TicketView({ t, nav }: { t: Ticket; nav?: TicketNav | null }) {
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const allMerges = useStore(s => s.work?.merges?.merges) ?? NO_MERGES;
  const nodes = useStore(s => s.work?.agents?.nodes) ?? NO_NODES;
  const running = useStore(s => s.work?.agents?.running) ?? NO_IDS;
  const items = useStore(s => s.inbox?.items) ?? NO_ITEMS;
  const branchName = useStore(s => s.work?.merges?.base?.branch) ?? 'main';
  // Newest first (the server's order).
  const merges = useMemo(() => allMerges.filter(m => m.ticketId === t.id), [allMerges, t.id]);
  const needs = useMemo(() => ticketNeeds(t.id, items), [items, t.id]);
  const pending = merges.find(m => m.status === 'awaiting_owner');
  const merged = merges.find(m => m.status === 'merged');
  // The owner's merge decision is about the code: such a ticket opens on Changes; every other ticket on Summary.
  const [tab, setTab] = useState<TvTab>(pending ? 'changes' : 'summary');
  // Re-read the ticket's records whenever the ticket or its current output's verdicts change (ticket.updated).
  const stamp = `${t.updatedAt}|${t.latest?.checks}|${t.latest?.reviews.map(r => r.verdict).join()}|${t.latest?.mergeStatus}`;
  useEffect(() => {
    let live = true;
    api.ticket(t.id).then(d => { if (live) setDetail(d); }).catch(e => toast((e as Error).message));
    return () => { live = false; };
  }, [t.id, stamp]);
  const agents = useMemo(() => ticketAgents(t.id, nodes), [t.id, nodes]);
  const st = phaseStatus(t, needs.length > 0);
  const item = t.item;
  // Tab counts (GitHub's): the current output's changed files and reviews (explicit fields), the ticket's agents.
  const current = detail?.outputs?.filter(o => o.attempt === t.state.attempt && o.output === t.state.output).at(-1) ?? detail?.outputs?.at(-1);
  const files = current?.filesChanged ?? null;
  const reviews = t.latest?.reviews.length ?? 0;
  const revert = async () => {
    if (!merged) return;
    if (!(await confirmAction({ title: `Revert “${t.title}”?`, confirmLabel: 'Revert merge', danger: true,
      body: <p>A revert commit undoes <code>{short(merged.mergeCommit)}</code> on <code>{branchName}</code>. {revertEffect(t)}</p> }))) return;
    const r = await attempt(() => api.revertMerge(t.id));
    if (r) { toast('Reverted', 'info'); void refreshTickets().catch(() => {}); }
  };
  const resume = async () => {
    const r = await attempt(() => api.resumeTicket(t.id));
    if (r) { toast('Resumed', 'info'); void refreshTickets().catch(() => {}); void loadInbox().catch(() => {}); }
  };
  const hasMenu = !!merged || !!t.state.paused || !!item;
  const count = (n: number | null) => (n === null ? null : <span className="tab-meta">{n}</span>);
  return (
    <article className="tv" aria-label={`Ticket ${t.title}`}>
      <header className="tv-head">
        {/* Linear's issue header: title · state · 1 / n ↑ ↓ · ⋯, and ✕ (back to Needs you in Build). */}
        <div className="tv-title-row">
          <h2 className="tv-title" data-tip={t.title}>{t.title}</h2>
          <Status kind={st.kind} dot={st.kind !== 'progress'}>{st.label}</Status>
          <span className="spacer" />
          {(detail?.outputs?.length ?? 0) > 0 && t.state.phase !== 'cancelled' && <RunTicketButton ticketId={t.id} />}
          {nav && (
            <span className="tv-step" role="group" aria-label="Ticket in the list">
              <span className="num tv-step-pos">{nav.index + 1} / {nav.total}</span>
              <IconButton icon="chevron" className="tv-step-up" label="Previous ticket (K)" disabled={!nav.prev} onClick={() => nav.prev && openTicket(nav.prev, { replace: true })} />
              <IconButton icon="chevron" className="tv-step-down" label="Next ticket (J)" disabled={!nav.next} onClick={() => nav.next && openTicket(nav.next, { replace: true })} />
            </span>
          )}
          {hasMenu && (
            <Menu label="Ticket actions" placement="bottom-end" trigger={({ triggerProps }) => <IconButton label="Ticket actions" icon="more" {...triggerProps} />}>
              {() => <>
                {item && <MenuItem onSelect={() => { openStage('plan'); selectRoadmapItem(item.id); }}>Open in Plan</MenuItem>}
                {t.state.paused && <MenuItem onSelect={() => void resume()} description="End the pause; the ticket continues where it stopped">Resume ticket</MenuItem>}
                {merged && <MenuItem danger onSelect={() => void revert()} description={`A revert commit on ${branchName}; ${t.kind === 'docs' ? 'no roadmap step changes' : 'the item goes back to Ready'}`}>Revert merge…</MenuItem>}
              </>}
            </Menu>
          )}
          <IconButton icon="close" label="Close the ticket (Esc)" onClick={() => openTicket(null)} />
        </div>
        {/* GitHub's pull request header: the title and state, then where it comes from (the roadmap step). The ticket's
            facts (attempt, branch, documents, merge) are in Summary › Details. */}
        {item && (
          <nav className="tv-crumbs" aria-label="Roadmap step">
            <LinkButton size="sm" onClick={() => { openStage('plan'); selectRoadmapItem(item.id); }}>Roadmap › {item.title}</LinkButton>
          </nav>
        )}
      </header>
      <DecisionBar t={t} needs={needs} pending={pending} nodes={nodes} running={running} />
      <Tabs className="tv-tabs" label="Ticket" value={tab} onChange={setTab} items={[
        { id: 'summary', label: 'Summary' },
        { id: 'changes', label: <>Changes{count(files)}</> },
        { id: 'reviews', label: <>Reviews{count(reviews)}</> },
        { id: 'agents', label: <>Agents{count(agents.length)}</> },
        { id: 'log', label: 'Log' },
      ]} />
      <div className={cx('tv-body', tab === 'changes' && 'is-flush')}>
        {tab === 'summary' && <SummaryTab t={t} detail={detail} merged={merged} />}
        {tab === 'changes' && <CodeDiff ticketId={t.id} outputs={detail?.outputs ?? []} stamp={stamp} />}
        {tab === 'reviews' && <ReviewsTab t={t} detail={detail} stamp={stamp} />}
        {tab === 'agents' && <AgentsTab agents={agents} running={running} />}
        {tab === 'log' && <LogTab t={t} detail={detail} merges={merges} />}
      </div>
    </article>
  );
}

// ------------------------------------------------------------------ the decision bar

/**
 * One thing the ticket waits on from the owner, as one line of Conductor's status bar: ● kind · what · [details ▸] ·
 * actions. Details (reasons, the attempts) stay folded until asked for.
 */
function NeedLine({ tone = 'attention', kind, text, tip, fold, actions, children }: {
  tone?: 'attention' | 'error'; kind: string; text?: ReactNode; tip?: string;
  /** The fold toggle's label ("2 attempts"); the folded content is `children`. */
  fold?: string; actions?: ReactNode; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cx('tv-need', tone === 'error' && 'is-error')}>
      <div className="tv-need-line">
        <span className="tv-need-dot" aria-hidden="true" />
        <strong className="tv-need-kind">{kind}</strong>
        {text && <span className="tv-need-text" data-tip={tip}>{text}</span>}
        {fold && children && <Button variant="more" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>{fold}</Button>}
        <span className="spacer" />
        {actions && <span className="tv-need-actions">{actions}</span>}
      </div>
      {open && children && <div className="tv-need-more">{children}</div>}
    </div>
  );
}

/**
 * What the ticket waits on from the owner, one line per Inbox item about it. The CTO's question and a worker's request
 * for input stay separate lines: nothing in the data links the two (a question records the tickets it blocks, not the
 * worker request it answers), so they are never merged by guessing.
 */
function DecisionBar({ t, needs, pending, nodes, running }: { t: Ticket; needs: InboxItem[]; pending: MergeCard | undefined; nodes: AgentNode[]; running: string[] }) {
  const questions = useStore(s => s.work?.cto?.questions);
  const tickets = useStore(s => s.work?.tickets);
  const lines: ReactNode[] = [];
  if (pending) lines.push(<MergeDecision key="merge" m={pending} />);
  for (const i of needs) {
    if (i.kind === 'cto_question') {
      const q: CtoQuestion = questions?.find(x => x.id === i.questionId) ?? { id: i.questionId, projectId: '', text: i.title, options: i.options, blocksTickets: i.blocksTickets,
        status: 'open', answerOption: null, answerText: null, turnId: null, createdAt: i.createdAt, answeredAt: null };
      lines.push(<QuestionNeed key={i.id} q={q} tickets={tickets ?? undefined} />);
    } else if (i.kind === 'worker_input') {
      const n = nodes.find(x => x.id === i.nodeId);
      lines.push(<ReplyNeed key={i.id} who={n ? agentName(n) : 'An agent'} waitingFor={i.waitingFor} node={n} running={running} />);
    } else if (i.kind === 'ticket_escalated') {
      const escalated = t.state.phase === 'escalated';
      const attempts = t.escalation?.attempts ?? [];
      lines.push(
        <NeedLine key={i.id} kind={escalated ? 'Escalated to you' : 'Paused'} text={i.reason ?? undefined} tip={i.reason ?? undefined}
          fold={attempts.length ? `${attempts.length} attempt${attempts.length === 1 ? '' : 's'}` : undefined}
          actions={!needs.some(x => x.kind === 'cto_question') && t.state.paused
            ? <Button size="sm" data-tip="Answer in the CTO chat, or resume the ticket" onClick={() => void attempt(async () => { await api.resumeTicket(t.id); void refreshTickets(); void loadInbox(); })}>Resume ticket</Button>
            : undefined}>
          {attempts.length > 0 && (
            <ul className="tv-attempt-list">{attempts.map(a => (
              <li key={a.number}>Attempt {a.number}: {a.outcome ?? 'no outcome'}{a.failureReason ? ` — ${a.failureReason}` : ''}{a.findings.length ? ` · ${a.findings.length} unresolved finding${a.findings.length === 1 ? '' : 's'}` : ''}</li>
            ))}</ul>
          )}
        </NeedLine>,
      );
    } else if (i.kind === 'agent_failed') {
      const n = nodes.find(x => x.id === i.nodeId);
      const text = `${n ? agentName(n) : 'An agent'} failed${i.error ? `: ${i.error}` : ''}`;
      lines.push(
        <NeedLine key={i.id} tone="error" kind="Failed" text={text} tip={text} actions={<>
          {n && <Button size="sm" onClick={() => selectWorkNode(n.id)}>Transcript</Button>}
          <Button size="sm" onClick={() => void attempt(async () => { await api.dismissAgent(i.nodeId); void loadInbox(); })}>Dismiss</Button>
        </>} />,
      );
    }
  }
  if (!lines.length) return null;
  return <section className="tv-decide" aria-label="Needs you">{lines}</section>;
}

/** The CTO's question: one line; Answer… unfolds the shared question card (its options and note), the Inbox's verb. */
function QuestionNeed({ q, tickets }: { q: CtoQuestion; tickets: Ticket[] | undefined }) {
  const [open, setOpen] = useState(false);
  const first = q.text.split('\n')[0];
  return (
    <div className="tv-need">
      <div className="tv-need-line">
        <span className="tv-need-dot" aria-hidden="true" />
        <strong className="tv-need-kind">The CTO asks</strong>
        <span className="tv-need-text" data-tip={q.text}>{first}</span>
        <span className="spacer" />
        <span className="tv-need-actions"><Button size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Hide' : 'Answer…'}</Button></span>
      </div>
      {open && <div className="tv-need-more"><QuestionCard q={q} tickets={tickets} onAnswered={() => void loadInbox().catch(() => {})} /></div>}
    </div>
  );
}

/** A worker waiting for input: one line; Reply… unfolds the reply box (the Inbox's verb). */
function ReplyNeed({ who, waitingFor, node, running }: { who: string; waitingFor: string | null; node: AgentNode | undefined; running: string[] }) {
  const [open, setOpen] = useState(false);
  const text = `${who} is waiting for your input${waitingFor ? `: ${waitingFor}` : ''}`;
  return (
    <div className="tv-need">
      <div className="tv-need-line">
        <span className="tv-need-dot" aria-hidden="true" />
        <strong className="tv-need-kind">Input needed</strong>
        <span className="tv-need-text" data-tip={text}>{text}</span>
        <span className="spacer" />
        <span className="tv-need-actions">
          {node && <Button size="sm" onClick={() => selectWorkNode(node.id)}>Transcript</Button>}
          {node && <Button size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Hide' : 'Reply…'}</Button>}
        </span>
      </div>
      {open && node && <div className="tv-need-more"><AgentReply node={node} running={running} /></div>}
    </div>
  );
}

/**
 * The merge decision, GitHub's merge box in Conductor's bar: one 44px line — ● the state · attempt · commit · size ·
 * Send back · the merge button — then one line per check, review and reason (mergeBox: ✓ passed, ● waiting or for your
 * approval, ✗ failed). While a required reviewer or the checks have not run, the state says what it waits for and merging
 * is the secondary "Merge without waiting…" ("Merge anyway…" when something failed) (your approval still overrides every reason shown, the same policy); when only
 * your approval is needed it is the green "Approve and merge". Send back opens the note it needs.
 */
function MergeDecision({ m }: { m: MergeCard }) {
  const base = useStore(s => s.work?.merges?.base ?? null);
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const box = mergeBox(m);
  const ready = box.state === 'ready';
  const done = () => { void refreshTickets().catch(() => {}); void loadReview().catch(() => {}); void loadInbox().catch(() => {}); };
  const open = box.lines.filter(l => l.state !== 'passed');
  const passed = box.lines.filter(l => l.state === 'passed');
  const [showPassed, setShowPassed] = useState(false);
  const approve = async () => {
    const ok = await confirmAction({
      title: ready ? `Merge “${m.ticketTitle}”?` : box.state === 'waiting' ? `Merge without ${box.waitingFor.length ? box.waitingFor.join(' and ') : 'the checks'}?` : `Merge “${m.ticketTitle}” anyway?`,
      confirmLabel: ready ? 'Approve and merge' : 'Merge anyway', danger: !ready,
      body: <>
        <p>Commit <code>{short(m.commitSha)}</code> is merged into <code>{base?.branch ?? 'the base branch'}</code> in Assembly Line's copy of the repository (not pushed).
          Assembly Line checks it again first; if anything changed, it comes back to you.</p>
        {open.length > 0 && <><p>Your approval covers:</p><ul>{open.map(l => <li key={l.text}>{l.text}</li>)}</ul></>}
      </>,
    });
    if (!ok) return;
    setBusy(true);
    const r = await attempt(() => api.decideMerge(m.ticketId, { decision: 'approve', commitSha: m.commitSha }));
    setBusy(false);
    if (r) { toast('Approved · merging', 'info'); done(); }
  };
  // Send back is chosen with the bar's button; the note row is its confirmation (it says what the worker gets).
  const sendBack = async () => {
    if (!note.trim()) return;
    setBusy(true);
    const r = await attempt(() => api.decideMerge(m.ticketId, { decision: 'reject', commitSha: m.commitSha, note: note.trim() }));
    setBusy(false);
    if (r) { toast('Sent back to the worker', 'info'); setNote(''); setSending(false); done(); }
  };
  return (
    <div className={cx('tv-need', 'is-merge', box.state === 'blocked' && 'is-error')}>
      <div className="tv-need-line">
        <span className="tv-need-dot" aria-hidden="true" />
        <strong className="tv-need-kind">{mergeBoxTitle(box)}</strong>
        <MetaLine tone="meta" className="tv-need-text">
          <span className="num">attempt {m.attempt} · output {m.output}</span><CommitHash sha={m.commitSha} />{m.diffStat && <span className="num">{m.diffStat}</span>}
        </MetaLine>
        <span className="spacer" />
        <span className="tv-need-actions">
          <Button size="sm" pressed={sending} aria-expanded={sending} disabled={busy} onClick={() => setSending(v => !v)}>Send back</Button>
          {ready
            ? <Button size="sm" variant="positive" loading={busy && !sending} disabled={busy} onClick={() => void approve()}>Approve and merge</Button>
            : <Button size="sm" loading={busy && !sending} disabled={busy} onClick={() => void approve()}
              data-tip="Your approval overrides what is not done; you are asked to confirm">{box.state === 'waiting' ? 'Merge without waiting…' : 'Merge anyway…'}</Button>}
        </span>
      </div>
      {box.lines.length > 0 && (
        <ul className="tv-checks" aria-label="Checks, reviews and reasons">
          {/* GitHub's merge box: passed lines fold into one "✓ n passed" row; waiting and failed lines always show. */}
          {passed.length > 0 && (
            <li className="is-passed">
              <StateGlyph state="done" label="Passed" />
              <LinkButton look="inline" muted className="tv-checks-toggle" aria-expanded={showPassed} onClick={() => setShowPassed(v => !v)}>
                {passed.length} passed<Icon name={showPassed ? 'chevronDown' : 'chevron'} size={12} />
              </LinkButton>
            </li>
          )}
          {box.lines.filter(l => showPassed || l.state !== 'passed').map(l => (
            <li key={l.text} className={`is-${l.state}`}>
              <StateGlyph state={l.state === 'passed' ? 'done' : l.state === 'failed' ? 'failed' : 'attention'}
                label={l.state === 'passed' ? 'Passed' : l.state === 'failed' ? 'Failed' : l.state === 'waiting' ? 'Waiting' : 'Needs your approval'} />
              <span>{l.text}</span>
            </li>
          ))}
        </ul>
      )}
      {sending && (
        <form className="tv-need-more tv-sendback" onSubmit={e => { e.preventDefault(); void sendBack(); }}>
          <textarea className="control" rows={2} value={note} onChange={e => setNote(e.target.value)} maxLength={4000} autoFocus
            aria-label="Note to the worker" placeholder="What should the worker change?" />
          <div className="row">
            <span className="hint">The worker gets your note as findings for its next output; it counts as an output in the attempt.</span>
            <span className="spacer" />
            <Button size="sm" onClick={() => { setSending(false); setNote(''); }}>Cancel</Button>
            <Button size="sm" variant="danger" type="submit" loading={busy} disabled={busy || !note.trim()}
              data-tip={note.trim() ? undefined : 'Write what the worker should change first'}>Send back to the worker</Button>
          </div>
        </form>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ Summary

function SummaryTab({ t, detail, merged }: { t: Ticket; detail: TicketDetail | null; merged: MergeCard | undefined }) {
  const item = t.item;
  const qa = detail?.qaRuns?.at(-1);
  const report = detail?.outputs?.filter(o => o.report).at(-1);
  return (
    <div className="tv-summary">
      <TicketDetails t={t} detail={detail} merged={merged} />
      {item && item.acceptance.length > 0 ? <Acceptance criteria={item.acceptance} qa={qa} />
        : <section aria-label="Acceptance criteria"><SectionHeader title="Acceptance" /><p className="hint">The roadmap item has no acceptance criteria.</p></section>}
      <section aria-label="Instructions from the CTO">
        <SectionHeader title="Instructions from the CTO" />
        {t.instructions ? <div className="tv-prose"><Markdown text={t.instructions} /></div> : <p className="hint">None yet. The CTO writes them when it starts a worker.</p>}
      </section>
      <section aria-label="Worker's report">
        <SectionHeader title="Worker's report" meta={report ? `attempt ${report.attempt} · output ${report.output}` : undefined} />
        {!detail ? <p className="hint">Loading…</p> : !report?.report ? <p className="hint">No report yet. The worker reports when it finishes an output.</p> : (
          <div className="tv-report">
            {report.report.summary && <p><Tag>Written by the worker</Tag> {report.report.summary}</p>}
            {(report.report.tests_run?.length ?? 0) > 0 && (
              <><span className="subhead">Tests it ran</span>
                <ul className="tv-list">{report.report.tests_run!.map((x, i) => <li key={i}><code>{x.command}</code> — {x.result}</li>)}</ul></>
            )}
            {(report.report.known_gaps?.length ?? 0) > 0 && (
              <><span className="subhead">Known gaps</span><ul className="tv-list">{report.report.known_gaps!.map((g, i) => <li key={i}>{g}</li>)}</ul></>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * The ticket's facts, labelled (GitHub's pull request sidebar): what kind it is, its documents, attempt and output, the
 * attempt's branch and the ticket id (click to copy, like a commit hash), and the merge. Each row shows only when its
 * explicit field is set.
 */
function TicketDetails({ t, detail, merged }: { t: Ticket; detail: TicketDetail | null; merged: MergeCard | undefined }) {
  const item = t.item;
  const branch = detail?.attempts.find(a => a.number === t.state.attempt)?.branch;
  const open = (link: { ref: string; section?: string | null }) => void openSpecLink(link.ref, link.section ?? undefined);
  return (
    <section aria-label="Details">
      <SectionHeader title="Details" />
      <dl className="kv tv-facts">
        <dt>Kind</dt><dd>{t.kind === 'docs' ? 'Documentation' : 'Roadmap step'}{item ? ` · ${STAGE_LABEL[item.stage] ?? item.stage}` : ''}</dd>
        {(item?.specLink || item?.designLink) && <><dt>Documents</dt><dd className="tv-facts-links">
          {item.specLink && <LinkButton size="sm" onClick={() => open(item.specLink!)}>
            Spec{item.specLink.section ? ` § ${item.specLink.section}` : ''}{item.specLink.version ? ` v${item.specLink.version}` : ''}</LinkButton>}
          {item.designLink && <LinkButton size="sm" onClick={() => open(item.designLink!)}>Design{item.designLink.version ? ` v${item.designLink.version}` : ''}</LinkButton>}
        </dd></>}
        {t.state.attempt > 0 && <><dt>Attempt</dt><dd className="num">{t.state.attempt} of {MAX_ATTEMPTS} · output {Math.max(1, t.state.output)} of {MAX_OUTPUTS}</dd></>}
        {branch && <><dt>Branch</dt><dd><CopyText value={branch} what="Branch name" /></dd></>}
        <dt>Ticket ID</dt><dd><CopyText value={t.id} what="Ticket ID" /></dd>
        {merged?.mergeCommit && <><dt>Merged</dt><dd>by {merged.mergedBy === 'cto' ? 'the CTO' : 'you'} as <CommitHash sha={merged.mergeCommit} /></dd></>}
        {!merged && t.latest?.mergeStatus === 'ready_to_merge' && <><dt>Merge</dt><dd>Ready; the CTO can merge it</dd></>}
      </dl>
    </section>
  );
}

/** Each acceptance criterion with the QA tests that check it (the QA report's explicit 1-based criterion numbers). */
function Acceptance({ criteria, qa }: { criteria: string[]; qa: QaRunView | undefined }) {
  const tests = (i: number) => qa?.report?.tests.filter(x => x.criterion === i + 1) ?? [];
  const not = (i: number) => qa?.report?.notCovered.find(x => x.index === i + 1);
  const already = (i: number) => qa?.report?.alreadySatisfied?.find(x => x.index === i + 1);
  const covered = qa?.report ? criteria.filter((_, i) => tests(i).length).length : null;
  return (
    <section aria-label="Acceptance criteria">
      <SectionHeader title="Acceptance" meta={covered != null ? `${covered}/${criteria.length} covered by QA tests` : qa ? `QA ${qa.status}` : 'no QA run'} />
      <ol className="tp-criteria">
        {criteria.map((c, i) => {
          const ts = tests(i); const n = not(i); const a = already(i);
          return (
            <li key={i} className="tp-criterion">
              <StateGlyph state={ts.length ? 'done' : n ? 'failed' : 'idle'} />
              <span>{c}</span>
              <span className="hint tp-criterion-tests">
                {ts.length ? ts.map(x => x.file).filter((f, k, all) => all.indexOf(f) === k).join(', ') : n ? `not covered: ${n.reason}` : a ? `already met: ${a.reason}` : ''}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// ------------------------------------------------------------------ Reviews

function ReviewsTab({ t, detail, stamp }: { t: Ticket; detail: TicketDetail | null; stamp: string }) {
  const [required, setRequired] = useState<RequiredReviewer[] | null>(null);
  useEffect(() => {
    let live = true;
    api.ticketReviewers(t.id).then(r => { if (live) setRequired(r.reviewers); }, () => { if (live) setRequired([]); });
    return () => { live = false; };
  }, [t.id, stamp]);
  const out = detail?.outputs?.filter(o => o.attempt === t.state.attempt && o.output === t.state.output).at(-1) ?? detail?.outputs?.at(-1);
  if (!detail || !required) return <p className="hint">Loading…</p>;
  // One row per required reviewer (matched by its explicit key: the rule role, else the reviewer kind), then any other review.
  const keyOf = (r: { reviewer: string; role: string | null }) => r.role ?? r.reviewer;
  const reviews = out?.reviews ?? [];
  const rows = [
    ...required.map(q => ({ key: q.key, label: reviewerLabel({ reviewer: q.kind, role: q.role }), provider: REVIEWER_PROVIDER[q.kind], model: q.model, review: reviews.filter(r => keyOf(r) === q.key).at(-1) })),
    ...reviews.filter(r => !required.some(q => q.key === keyOf(r))).map(r => ({ key: `x:${r.id}`, label: reviewerLabel(r), provider: REVIEWER_PROVIDER[r.reviewer as ReviewerKind] ?? '', model: r.model, review: r })),
  ];
  return (
    <div className="tv-reviews">
      <section aria-label="Reviews">
        <SectionHeader title="Reviews" meta={out ? `attempt ${out.attempt} · output ${out.output}` : 'no output yet'} />
        {rows.length === 0 ? <p className="hint">No reviewers are selected for this project (Build settings).</p> : (
          <ul className="tv-review-list">
            {rows.map(r => {
              const v = r.review;
              const word = !v ? 'not run' : v.status === 'failed' || v.verdict === 'failed' ? 'review failed' : VERDICT_WORD[v.verdict ?? 'pending'] ?? v.status;
              const glyph = !v ? 'idle' : v.verdict === 'approve' ? 'done' : v.verdict === 'request_changes' || v.verdict === 'failed' || v.status === 'failed' ? 'failed' : 'running';
              return (
                <li key={r.key} className={cx('tv-review', !v && 'is-missing')}>
                  <div className="tv-review-line">
                    <StateGlyph state={glyph} />
                    <strong className="tv-review-who">{r.label}</strong>
                    <span className="hint"><ModelName provider={r.provider} id={r.model} /></span>
                    <span className={cx('tv-review-word', !v && 'is-attention')}>{word}</span>
                    {v?.flaggedForOwner && <Tag tone="warn" tip={v.flagReason ?? undefined}>flagged for you</Tag>}
                    {v && v.findings.length > 0 && <span className="hint">{v.findings.length} finding{v.findings.length === 1 ? '' : 's'}</span>}
                    <span className="spacer" />
                    {v?.nodeId && <LinkButton size="sm" onClick={() => selectWorkNode(v.nodeId)}>Transcript</LinkButton>}
                  </div>
                  {v?.error && <p className="is-error">{v.error}</p>}
                  {v && v.findings.length > 0 && (
                    <ul className="tp-findings">{v.findings.map((f, i) => (
                      <li key={i}><Tag tone={['blocker', 'critical', 'high', 'major'].includes(f.severity) ? 'warn' : undefined}>{f.severity}</Tag>
                        {(f.area || f.category) && <Tag>{f.area ?? f.category}</Tag>}{' '}<code>{f.file}{f.line ? `:${f.line}` : ''}</code> {f.summary}</li>
                    ))}</ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <section aria-label="Checks">
        <SectionHeader title="Checks" />
        {!out?.checks ? <p className="hint">Not run for this output.</p> : (
          <>
            <p className="tv-check"><StateGlyph state={out.checks.status === 'passed' ? 'done' : out.checks.status === 'failed' ? 'failed' : out.checks.status === 'running' ? 'running' : 'idle'} />
              <span>{CHECK_WORD[out.checks.status] ?? out.checks.status}</span></p>
            {out.checks.commands.length > 0 && <ul className="tv-list">{out.checks.commands.map((c, i) => <li key={i}><code>{c.command}</code> {c.timedOut ? 'timed out' : c.exitCode != null ? `exit ${c.exitCode}` : ''}</li>)}</ul>}
            {out.checks.tail && <details className="tv-more"><summary>Output</summary><pre className="tr-json">{out.checks.tail}</pre></details>}
          </>
        )}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ Agents

function AgentsTab({ agents, running }: { agents: AgentNode[]; running: string[] }) {
  const now = useNow(agents.some(n => !isTerminal(n.state)));
  if (!agents.length) return <EmptyState inline icon="org" title="No agents yet">The CTO starts a worker when it takes the ticket.</EmptyState>;
  return (
    <table className="table tv-agents">
      <thead><tr><th>Agent</th><th>Task</th><th>State</th><th className="num">Time</th><th className="num">Out</th><th /></tr></thead>
      <tbody>
        {agents.map(n => {
          const st = shownState(n);
          const age = elapsed(n, now);
          return (
            <tr key={n.id} className={cx(st.finished && 'is-muted')}>
              <td><StateGlyph state={st.key} claude={n.harness === 'claude_code'} /> {agentName(n)}</td>
              <td className="hint">{agentTask(n)}{n.ticketAttempt ? ` · attempt ${n.ticketAttempt}` : ''}</td>
              <td><span className={`tt-state st-${st.key}`}>{st.label}</span>{running.includes(n.id) && st.key !== 'running' ? <span className="hint"> · process open</span> : null}</td>
              <td className="num">{age === null ? '—' : fmtDuration(age)}</td>
              <td className="num">{fmtTokens(n.tokens.output)}</td>
              <td><LinkButton size="sm" onClick={() => selectWorkNode(n.id)}>Transcript</LinkButton></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// ------------------------------------------------------------------ Log

/**
 * What a revert does besides the revert commit, by ticket kind (explicit field): a step ticket's roadmap step goes back
 * to Ready; a docs ticket has no step of its own, so nothing on the roadmap changes.
 */
export const revertEffect = (t: Pick<Ticket, 'kind'>) => (t.kind === 'docs'
  ? 'This is a documentation ticket, so no roadmap step changes.'
  : 'Its roadmap step goes back to Ready.');

/** The procedure log as sentences (a fixed table per event type; never the raw type). */
const EVENT_TEXT: Record<string, (e: TicketLogEntry['event']) => string> = {
  start: () => 'Started',
  output_ready: () => 'Output ready',
  checks_passed: () => 'Checks passed',
  checks_failed: () => 'Checks failed',
  review_approved: () => 'Reviewers approved',
  review_changes: e => `Reviewers requested changes${Array.isArray(e.findings) ? ` (${e.findings.length})` : ''}`,
  worker_failed: e => `Worker failed${typeof e.reason === 'string' ? `: ${e.reason}` : ''}`,
  cto_revised: () => 'The CTO revised the instructions',
  escalate: e => `Escalated to you${typeof e.reason === 'string' ? `: ${e.reason}` : ''}`,
  pause: e => `Paused${typeof e.reason === 'string' && e.reason in PAUSE_LABEL ? ` (${PAUSE_LABEL[e.reason as keyof typeof PAUSE_LABEL].replace('paused: ', '')})` : ''}`,
  resume: () => 'Resumed',
  base_update: e => (e.reason === 'conflict'
    ? 'The base branch moved and the change conflicts; the worker resolves it (not counted toward its outputs)'
    : 'The base branch moved; the worker gets it merged in'),
  cto_rework: () => 'The CTO asked for changes before merging',
  owner_rejected: () => 'You sent the merge back',
  merged: e => `Merged by ${e.by === 'cto' ? 'the CTO' : 'you'}`,
  cancel: () => 'Cancelled',
};

function LogTab({ t, detail, merges }: { t: Ticket; detail: TicketDetail | null; merges: MergeCard[] }) {
  if (!detail) return <p className="hint">Loading…</p>;
  const other = merges.filter(m => !['awaiting_owner', 'merged'].includes(m.status));
  return (
    <div className="tv-log">
      <section aria-label="Attempts and outputs">
        <SectionHeader title="Attempts" count={detail.attempts.length || null} />
        <Timeline attempts={detail.attempts} outputs={detail.outputs ?? []} current={t.state.attempt} />
      </section>
      {other.length > 0 && (
        <section aria-label="Merge candidates that did not merge">
          <SectionHeader title="Not merged" />
          <ul className="tv-list">{other.map(m => (
            <li key={m.id}>attempt {m.attempt} · output {m.output} <CommitHash sha={m.commitSha} /> — {m.status.replace('_', ' ')}{m.outcome ? `: ${m.outcome}` : ''}{m.note ? ` · your note: “${m.note}”` : ''}</li>
          ))}</ul>
        </section>
      )}
      <section aria-label="Procedure log">
        <SectionHeader title="Procedure" count={detail.log.length || null} />
        <ol className="tv-events">
          {detail.log.map(l => (
            <li key={l.seq}><span className="rm-time">{timeLabel(l.at)}</span>
              <span>{(EVENT_TEXT[l.event.type] ?? (() => 'Updated'))(l.event)}
                {l.before.phase !== l.after.phase && <span className="hint"> · {PHASE_LABEL[l.before.phase]} → {PHASE_LABEL[l.after.phase]}</span>}</span></li>
          ))}
        </ol>
      </section>
    </div>
  );
}

/** Attempts › outputs, oldest first; earlier failed attempts collapsed with their reason. */
function Timeline({ attempts, outputs, current }: { attempts: Attempt[]; outputs: OutputTimelineEntry[]; current: number }) {
  if (!attempts.length && !outputs.length) return <p className="hint">No attempt has started yet.</p>;
  const nums = [...new Set([...attempts.map(a => a.number), ...outputs.map(o => o.attempt)])].sort((a, b) => a - b);
  return (
    <ol className="tp-attempts">
      {nums.map(n => {
        const a = attempts.find(x => x.number === n);
        const outs = outputs.filter(o => o.attempt === n);
        const failed = a?.outcome === 'failed';
        const body = outs.length ? outs.map(o => <OutputEntry key={`${o.attempt}:${o.output}`} o={o} />) : <li className="hint">No output yet.</li>;
        return (
          <li key={n} className={cx('tp-attempt', failed && 'is-failed')}>
            {failed && n < current ? (
              <details>
                <summary><StateGlyph state="failed" /> Attempt {n} · failed{a?.failureReason ? `: ${a.failureReason}` : ''}</summary>
                <ol className="tp-outputs">{body}</ol>
              </details>
            ) : (
              <>
                <p className="tp-attempt-head"><StateGlyph state={failed ? 'failed' : a?.outcome === 'approved' ? 'done' : 'running'} /> Attempt {n}
                  {a?.branch && <> <code className="hint">{a.branch}</code></>}{a?.createdAt ? <> <MetaLine tone="meta"><span>{timeLabel(a.createdAt)}</span></MetaLine></> : null}</p>
                <ol className="tp-outputs">{body}</ol>
              </>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function OutputEntry({ o }: { o: OutputTimelineEntry }) {
  return (
    <li>
      <p className="tp-output-head">
        Output {o.output}{(o.commit || o.diffStat || o.filesChanged != null) && <> <MetaLine tone="meta">
          <CommitHash sha={o.commit} />
          {o.diffStat ? <span className="num">{o.diffStat}</span> : o.filesChanged != null ? <span>{o.filesChanged} files</span> : null}
        </MetaLine></>}
        {o.reason === 'conflict' && <> · <span data-tip="The base branch moved and the change conflicted; this output only resolves that, so it does not count toward the 3 outputs">conflict rework, not counted</span></>}
        {o.workerNodeId && <> · <LinkButton size="sm" onClick={() => selectWorkNode(o.workerNodeId)}>worker transcript</LinkButton></>}
      </p>
      {o.checks && <p className="tp-check"><StateGlyph state={o.checks.status === 'passed' ? 'done' : o.checks.status === 'failed' ? 'failed' : 'idle'} /> checks {CHECK_WORD[o.checks.status] ?? o.checks.status}</p>}
      {o.reviews.map(r => (
        <p key={r.id} className="tp-review">
          <StateGlyph state={r.verdict === 'approve' ? 'done' : r.verdict === 'request_changes' || r.verdict === 'failed' ? 'failed' : 'running'} />
          <span className="tp-review-who">{reviewerLabel(r)}</span> <span className="hint"><ModelName provider={REVIEWER_PROVIDER[r.reviewer as ReviewerKind] ?? ''} id={r.model} /></span> · {VERDICT_WORD[r.verdict ?? 'pending']}
          {r.findings.length > 0 && <span className="hint"> · {r.findings.length} finding{r.findings.length === 1 ? '' : 's'}</span>}
        </p>
      ))}
    </li>
  );
}
