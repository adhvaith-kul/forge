// Build › Tickets: every ticket with its progress, and one ticket's details (CTO instructions, attempts, merge, log).
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.ts';
import { attempt, loadWork, openTicket, selectWorkNode, toast, useStore } from '../../store.ts';
import type { AgentNode, Ticket, TicketDetail } from '../../types.ts';
import { timeLabel } from '../../lib.ts';
import { scrollMotion } from '../../theme.ts';
import { Markdown } from '../Markdown.tsx';
import { MergeCardView } from '../Merge.tsx';
import { Button, Card, LinkButton, MetaLine, RowButton, Twisty, confirmAction, cx } from '../../ui/index.ts';
import { NO_MERGES, PHASE_LABEL, TicketProgress } from './shared.tsx';

/** Build › Tickets (the open ticket is in the store, so Needs you and other tabs can open one). */
export function TicketsTab() {
  const tickets = useStore(s => s.work?.tickets) ?? [];
  const nodes = useStore(s => s.work?.agents?.nodes) ?? [];
  const open = useStore(s => s.workTicket);
  return <TicketList tickets={tickets} nodes={nodes} open={open} onOpen={openTicket} />;
}

function TicketList({ tickets, nodes, open, onOpen }: { tickets: Ticket[]; nodes: AgentNode[]; open: string | null; onOpen: (id: string | null) => void }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { if (open) ref.current?.querySelector(`[data-ticket="${open}"]`)?.scrollIntoView({ block: 'nearest', behavior: scrollMotion() }); }, [open]);
  return (
    <Card label="Tickets" ref={ref} title="Tickets" meta={`${tickets.filter(t => !['merged', 'cancelled'].includes(t.state.phase)).length} open · ${tickets.length} total`}>
      {tickets.length === 0 ? (
        <p className="hint">No tickets yet. The CTO cuts one per <strong>Ready</strong> leaf item on the roadmap.</p>
      ) : (
        <ul className="tk-list">
          {tickets.map(t => (
            <li key={t.id} data-ticket={t.id} className={cx('tk', open === t.id && 'is-open')}>
              <RowButton className="tk-row" expanded={open === t.id} onClick={() => onOpen(open === t.id ? null : t.id)}>
                <Twisty open={open === t.id} />
                <span className="tk-title">{t.title}</span>
                <MetaLine><TicketProgress t={t} /><span className="hint">{timeLabel(t.updatedAt)}</span></MetaLine>
              </RowButton>
              {open === t.id && <TicketDetailView id={t.id} updatedAt={t.updatedAt} nodes={nodes} />}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function TicketDetailView({ id, updatedAt, nodes }: { id: string; updatedAt: string; nodes: AgentNode[] }) {
  const [d, setD] = useState<TicketDetail | null>(null);
  const allMerges = useStore(s => s.work?.merges?.merges);
  const merges = useMemo(() => (allMerges ?? NO_MERGES).filter(m => m.ticketId === id), [allMerges, id]);
  useEffect(() => { void attempt(async () => setD(await api.ticket(id))); }, [id, updatedAt]);
  if (!d) return <p className="hint tk-detail">Loading…</p>;
  const t = d.ticket;
  const canCancel = t.state.phase !== 'merged' && t.state.phase !== 'cancelled';
  const cancel = async () => {
    if (!await confirmAction({
      title: `Cancel "${t.title}"?`,
      body: 'Cancelling closes this ticket so the CTO can cut a fresh ticket for the Ready roadmap step.',
      confirmLabel: 'Cancel ticket',
      danger: true,
    })) return;
    const r = await attempt(() => api.cancelTicket(t.id));
    if (r) { toast('Ticket cancelled — you can ask the CTO to start a fresh ticket', 'info'); void loadWork(); }
  };
  return (
    <div className="tk-detail">
      {t.escalation && (
        <div className="tk-escalation">
          <p><strong>Escalated:</strong> {t.escalation.reason}</p>
          <ul>{t.escalation.attempts.map(a => (
            <li key={a.number}>Attempt {a.number}: {a.outcome ?? 'no outcome'}{a.failureReason ? ` — ${a.failureReason}` : ''}{a.findings.length ? ` (${a.findings.length} findings)` : ''}
              {a.branch && <code> {a.branch}</code>}</li>
          ))}</ul>
          <div className="settings-actions start">
            <Button size="sm" variant="danger" onClick={() => void cancel()}>Cancel ticket</Button>
          </div>
        </div>
      )}
      {!t.escalation && canCancel && (
        <div className="settings-actions start">
          <Button size="sm" variant="danger" onClick={() => void cancel()}>Cancel ticket</Button>
        </div>
      )}
      <div className="rm-section">
        <h4>Instructions from the CTO</h4>
        {t.instructions ? <div className="tk-instructions"><Markdown text={t.instructions} /></div> : <p className="hint">None yet.</p>}
      </div>
      <div className="rm-section">
        <h4>Attempts</h4>
        {d.attempts.length === 0 ? <p className="hint">Not started.</p> : (
          <ul className="tk-attempts">
            {d.attempts.map(a => {
              const worker = a.workerNodeId ? nodes.find(n => n.id === a.workerNodeId) : undefined;
              return (
                <li key={a.id}>
                  <span className="subhead">Attempt {a.number}</span>{' '}
                  <span className={cx('tk-outcome', a.outcome && `is-${a.outcome}`)}>{a.outcome === 'approved' ? 'Approved' : a.outcome === 'failed' ? 'Failed' : 'In progress'}</span>
                  {a.branch && <code className="tk-branch">{a.branch}</code>}
                  {worker && <LinkButton size="sm" onClick={() => selectWorkNode(worker.id)}>Worker transcript</LinkButton>}
                  {a.failureReason && <p className="hint">{a.failureReason}</p>}
                  {a.findings.length > 0 && <ul className="tk-findings">{a.findings.map((f, i) => <li key={i}>{f}</li>)}</ul>}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {merges.length > 0 && (
        <div className="rm-section">
          <h4>Merge</h4>
          <MergeCardView m={merges[0]} compact />
          {merges.length > 1 && (
            <details className="cto-older"><summary>Earlier candidates ({merges.length - 1})</summary>
              {merges.slice(1).map(m => <MergeCardView key={m.id} m={m} compact />)}
            </details>
          )}
        </div>
      )}
      <details className="tk-log">
        <summary>Procedure log ({d.log.length})</summary>
        <ol>
          {d.log.map(l => (
            <li key={l.seq}><span className="rm-time">{timeLabel(l.at)}</span> <code>{l.event.type}</code> {PHASE_LABEL[l.before.phase]} → {PHASE_LABEL[l.after.phase]}</li>
          ))}
        </ol>
      </details>
    </div>
  );
}
