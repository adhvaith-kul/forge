// Build › Overview: Work mode, what needs the owner (the Inbox's Build items), a progress strip per active ticket, and the CTO's latest update.
import { selectBuildTab, selectWorkNode, useStore } from '../../store.ts';
import type { Ticket } from '../../types.ts';
import { timeLabel } from '../../lib.ts';
import { Markdown } from '../Markdown.tsx';
import { InboxList } from '../Inbox.tsx';
import { Banner, Button, Card, LinkButton, PhasePipeline, SectionHeader } from '../../ui/index.ts';
import { PIPELINE_STEPS, pipelineOf, ticketKey } from '../../teamModel.ts';
import { PAUSE_LABEL, WorkModeSwitch, toggleWorkMode } from './shared.tsx';

export function OverviewTab() {
  const work = useStore(s => s.work)!;
  const agents = work.agents!;
  const tickets = work.tickets ?? [];
  const cto = work.cto!;
  const buildCount = useStore(st => st.inbox?.counts.build ?? 0);
  const lastPost = [...cto.statusPosts].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
  return (
    <div className="build-overview">
      <WorkModeSwitch on={agents.workMode} running={agents.running.length} />
      {!agents.workMode && (
        <Banner tone="info" actions={<Button size="sm" variant="primary" onClick={() => void toggleWorkMode(true, 0)}>Turn on Work mode</Button>}>
          Work mode is off: the CTO does not run and no agents start. Your roadmap, tickets and past transcripts stay readable.
        </Banner>
      )}
      {/* Needs you: the Inbox's Build items (one definition everywhere; server/http/api-inbox.ts). */}
      {buildCount > 0 && (
        <section className="needs-you" aria-label="Needs you">
          <SectionHeader as="h2" title="Needs you" count={buildCount} />
          <InboxList stage="build" />
        </section>
      )}
      <Pipeline tickets={tickets} />
      <Card title="Latest from the CTO" label="Latest from the CTO" actions={<LinkButton size="sm" onClick={() => selectBuildTab('cto')}>Open the CTO</LinkButton>}>
        {lastPost
          ? <div className="build-post"><span className="hint">{timeLabel(lastPost.createdAt)}</span><Markdown text={lastPost.text} /></div>
          : <p className="hint">No status updates yet. The CTO posts one when a ticket starts, finishes, merges, fails or needs you.</p>}
      </Card>
    </div>
  );
}

/** One line per ticket still in play: working › checks › review › merge, with the current step marked. */
function Pipeline({ tickets }: { tickets: Ticket[] }) {
  const active = tickets.filter(t => !['merged', 'cancelled'].includes(t.state.phase));
  return (
    <Card title="Tickets in progress" count={active.length} label="Tickets in progress"
      actions={<LinkButton size="sm" onClick={() => selectBuildTab('tickets')}>All tickets</LinkButton>}>
      {active.length === 0 ? <p className="hint">Nothing in progress. The CTO creates tickets from <strong>Ready</strong> roadmap items.</p> : (
        <ul className="pipe-list">
          {active.map(t => {
            return (
              <li key={t.id} className="pipe-row">
                <LinkButton size="sm" className="pipe-title" onClick={() => selectWorkNode(ticketKey(t.id))}>{t.title}</LinkButton>
                <span className="pipe-steps"><PhasePipeline words steps={pipelineOf(t.state.phase)} labels={PIPELINE_STEPS} /></span>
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
