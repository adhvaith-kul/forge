// Build: the implementation stage of the assembly line (docs/ORCHESTRATOR.md §3–4). The CTO and its team, split into
// sub-tabs so each has room: Overview (Work mode, Needs you, tickets in progress), Team (org chart + transcripts),
// Tickets, Merges and the CTO. Settings (reviews and merging, the CTO) sit behind the gear.
import { useState } from 'react';
import { selectBuildTab, useStore, type BuildTab } from '../store.ts';
import { Card, EmptyState, IconButton, Tabs } from '../ui/index.ts';
import { MergeCardView, MergeFeed } from './Merge.tsx';
import { OverviewTab } from './build/Overview.tsx';
import { TeamTab } from './build/Team.tsx';
import { TicketsTab } from './build/Tickets.tsx';
import { CtoTabView } from './build/Cto.tsx';
import { BuildSettingsDialog } from './build/Settings.tsx';
import { NO_MERGES } from './build/shared.tsx';

export function BuildView() {
  const project = useStore(s => s.projects.find(p => p.id === s.activeProjectId));
  const work = useStore(s => s.work);
  const tab = useStore(s => s.buildTab);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const ready = !!work?.agents && !!work.cto;
  const openQuestions = work?.cto?.questions.filter(q => q.status === 'open').length ?? 0;
  const waitingMerges = (work?.merges?.merges ?? NO_MERGES).filter(m => m.status === 'awaiting_owner').length;
  const openTickets = (work?.tickets ?? []).filter(t => !['merged', 'cancelled'].includes(t.state.phase)).length;
  return (
    <main className="chat work-main build-main" aria-label="Build">
      <header className="chat-head">
        <div className="chat-title">
          <span className="group-title">Build</span>
          {project && <span className="usage-sub">{project.name}</span>}
        </div>
        <span className="spacer" />
        <IconButton label="Build settings: reviews and merging, the CTO" icon="settings" onClick={() => setSettingsOpen(true)} />
      </header>
      <Tabs className="build-tabs" label="Build" value={tab} onChange={(t: BuildTab) => selectBuildTab(t)} items={[
        { id: 'overview', label: 'Overview' },
        { id: 'team', label: 'Team' },
        { id: 'tickets', label: 'Tickets', count: openTickets },
        { id: 'merges', label: 'Merges', count: waitingMerges },
        { id: 'cto', label: 'CTO', count: openQuestions },
      ]} />
      {settingsOpen && <BuildSettingsDialog onClose={() => setSettingsOpen(false)} />}
      <div className="work-scroll">
        <div className={`work-inner build-${tab}-wrap`}>
          {!ready ? <p className="hint work-loading">Loading…</p>
            : tab === 'overview' ? <OverviewTab />
              : tab === 'team' ? <TeamTab />
                : tab === 'tickets' ? <TicketsTab />
                  : tab === 'merges' ? <MergesTab />
                    : <CtoTabView />}
        </div>
      </div>
    </main>
  );
}

/** Build › Merges: what waits for a merge decision, then the merge feed (merged, reverted, not merged). */
function MergesTab() {
  const all = useStore(s => s.work?.merges?.merges) ?? NO_MERGES;
  const pending = all.filter(m => ['awaiting_owner', 'ready_to_merge', 'merging'].includes(m.status));
  return (
    <div className="build-merges">
      <Card title="Waiting to merge" count={pending.length} label="Waiting to merge">
        {pending.length === 0
          ? <EmptyState inline title="Nothing waiting">Approved changes that need your merge decision appear here and in Review.</EmptyState>
          : pending.map(m => <MergeCardView key={m.id} m={m} />)}
      </Card>
      <MergeFeed />
    </div>
  );
}
