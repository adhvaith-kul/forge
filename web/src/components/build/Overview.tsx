// Build › Overview: Work mode, what needs the owner, a progress strip per active ticket, and the CTO's latest update.
import { Fragment, useState, type ReactNode } from 'react';
import { api } from '../../api.ts';
import { attempt, openTicket, selectBuildTab, selectWorkNode, setState, useStore } from '../../store.ts';
import type { AgentNode, CtoView, Ticket, TicketPhase } from '../../types.ts';
import { timeLabel } from '../../lib.ts';
import { Markdown } from '../Markdown.tsx';
import { Banner, Button, Card, LinkButton, SectionHeader, cx } from '../../ui/index.ts';
import { MergeDialog, NO_MERGES, PAUSE_LABEL, WorkModeSwitch, nodeLabel, toggleWorkMode } from './shared.tsx';

export function OverviewTab() {
  const work = useStore(s => s.work)!;
  const [mergeOpen, setMergeOpen] = useState<string | null>(null);
  const agents = work.agents!;
  const tickets = work.tickets ?? [];
  const cto = work.cto!;
  const lastPost = [...cto.statusPosts].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
  return (
    <div className="build-overview">
      {mergeOpen && <MergeDialog ticketId={mergeOpen} onClose={() => setMergeOpen(null)} />}
      <WorkModeSwitch on={agents.workMode} running={agents.running.length} />
      {!agents.workMode && (
        <Banner tone="info" actions={<Button size="sm" variant="primary" onClick={() => void toggleWorkMode(true, 0)}>Turn on Work mode</Button>}>
          Work mode is off: the CTO does not run and no agents start. Your roadmap, tickets and past transcripts stay readable.
        </Banner>
      )}
      <NeedsYou nodes={agents.nodes} tickets={tickets} cto={cto}
        onQuestions={() => { setState({ ctoTab: 'questions' }); selectBuildTab('cto'); }}
        onTicket={id => openTicket(id)} onMerge={id => setMergeOpen(id)} />
      <Pipeline tickets={tickets} />
      <Card title="Latest from the CTO" label="Latest from the CTO" actions={<LinkButton size="sm" onClick={() => selectBuildTab('cto')}>Open the CTO</LinkButton>}>
        {lastPost
          ? <div className="build-post"><span className="hint">{timeLabel(lastPost.createdAt)}</span><Markdown text={lastPost.text} /></div>
          : <p className="hint">No status updates yet. The CTO posts one when a ticket starts, finishes, merges, fails or needs you.</p>}
      </Card>
    </div>
  );
}

/** The four steps a ticket goes through, and which one each explicit ticket phase is at (fixed table). */
const PIPE = ['working', 'checks', 'review', 'merge'] as const;
const PIPE_STEP: Record<TicketPhase, (typeof PIPE)[number] | null> = {
  open: null, working: 'working', cto_revision: 'working', checking: 'checks', reviewing: 'review', awaiting_merge: 'merge',
  merged: null, escalated: null, cancelled: null,
};
const PIPE_LABEL: Record<(typeof PIPE)[number], string> = { working: 'working', checks: 'checks', review: 'review', merge: 'merge' };

/** One line per ticket still in play: working › checks › review › merge, with the current step marked. */
function Pipeline({ tickets }: { tickets: Ticket[] }) {
  const active = tickets.filter(t => !['merged', 'cancelled'].includes(t.state.phase));
  return (
    <Card title="Tickets in progress" count={active.length} label="Tickets in progress"
      actions={<LinkButton size="sm" onClick={() => selectBuildTab('tickets')}>All tickets</LinkButton>}>
      {active.length === 0 ? <p className="hint">Nothing in progress. The CTO cuts tickets from <strong>Ready</strong> roadmap items.</p> : (
        <ul className="pipe-list">
          {active.map(t => {
            const at = PIPE_STEP[t.state.phase];
            const atIdx = at ? PIPE.indexOf(at) : -1;
            return (
              <li key={t.id} className="pipe-row">
                <LinkButton size="sm" className="pipe-title" onClick={() => openTicket(t.id)}>{t.title}</LinkButton>
                <span className="pipe-steps" aria-label={at ? `At ${PIPE_LABEL[at]}` : t.state.phase}>
                  {PIPE.map((p, i) => (
                    <Fragment key={p}>
                      {i > 0 && <span className="pipe-sep" aria-hidden="true"> › </span>}
                      <span className={cx('pipe-step', i < atIdx && 'is-done', i === atIdx && 'is-now')}>{PIPE_LABEL[p]}</span>
                    </Fragment>
                  ))}
                </span>
                <span className="pipe-flag">
                  {t.state.phase === 'open' && 'not started'}
                  {t.state.phase === 'escalated' && <span className="is-attention">escalated to you</span>}
                  {t.state.paused && <span className="is-attention">{PAUSE_LABEL[t.state.paused.reason]}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function NeedsYou({ nodes, tickets, cto, onQuestions, onTicket, onMerge }: {
  nodes: AgentNode[]; tickets: Ticket[]; cto: CtoView; onQuestions: () => void; onTicket: (id: string) => void; onMerge: (ticketId: string) => void;
}) {
  const pid = useStore(s => s.activeProjectId)!;
  const allMerges = useStore(s => s.work?.merges?.merges);
  const merges = allMerges ?? NO_MERGES;
  const roots = nodes.filter(n => n.parentId === null);
  const ticketTitle = (id: string | null) => (id ? tickets.find(t => t.id === id)?.title : undefined);
  const items: { key: string; tone: 'review' | 'error' | 'approved'; text: ReactNode; action: ReactNode }[] = [];
  const open = cto.questions.filter(q => q.status === 'open');
  if (open.length) {
    items.push({ key: 'q', tone: 'review', text: <>The CTO asked {open.length === 1 ? 'a question' : `${open.length} questions`}: <span className="needs-quote"><Markdown text={open[0].text} /></span></>,
      action: <Button size="sm" onClick={onQuestions}>Answer</Button> });
  }
  for (const n of nodes.filter(x => x.state === 'waiting_input')) {
    items.push({ key: `w-${n.id}`, tone: 'review',
      text: <>{nodeLabel(n)}{ticketTitle(n.ticketId) ? <> on <strong>{ticketTitle(n.ticketId)}</strong></> : ''} is waiting for input{n.waitingFor ? `: ${n.waitingFor}` : ''}</>,
      action: <Button size="sm" onClick={() => selectWorkNode(n.id)}>Open</Button> });
  }
  for (const t of tickets.filter(x => x.state.phase === 'escalated' || x.state.paused?.reason === 'waiting_for_owner')) {
    items.push({ key: `e-${t.id}`, tone: 'review',
      text: <><strong>{t.title}</strong> {t.state.phase === 'escalated' ? `was escalated to you${t.escalation ? `: ${t.escalation.reason}` : ''}` : 'is waiting for you'}</>,
      action: <Button size="sm" onClick={() => onTicket(t.id)}>Show ticket</Button> });
  }
  // Approved changes waiting for the owner's merge decision (eligible ones are the CTO's to merge under the policy).
  for (const m of merges.filter(x => x.status === 'awaiting_owner')) {
    items.push({ key: `m-${m.id}`, tone: 'approved',
      text: <><strong>{m.ticketTitle}</strong> was approved by its reviewers and waits for your merge decision{m.reasons.length ? <span className="needs-quote"> — {m.reasons[0]}{m.reasons.length > 1 ? ` (+${m.reasons.length - 1})` : ''}</span> : null}</>,
      action: <Button size="sm" onClick={() => onMerge(m.ticketId)}>Review merge</Button> });
  }
  for (const n of roots.filter(x => x.state === 'failed' && !x.dismissedAt)) {
    items.push({ key: `f-${n.id}`, tone: 'error',
      text: <>{nodeLabel(n)}{ticketTitle(n.ticketId) ? <> on <strong>{ticketTitle(n.ticketId)}</strong></> : ''} failed{n.error ? `: ${n.error}` : ''}</>,
      action: <span className="row needs-actions">
        <Button size="sm" onClick={() => selectWorkNode(n.id)}>Open</Button>
        <Button size="sm" onClick={() => void attempt(() => api.dismissAgent(n.id))}>Dismiss</Button>
      </span> });
  }
  if (!items.length) return null;
  return (
    <section className="needs-you" aria-label="Needs you">
      <SectionHeader as="h2" title="Needs you" count={items.length} />
      <ul>
        {items.map(i => (
          <li key={i.key} className={`needs-item tone-${i.tone}`}>
            <span className="needs-text">{i.text}</span>
            {i.action}
          </li>
        ))}
      </ul>
    </section>
  );
}
