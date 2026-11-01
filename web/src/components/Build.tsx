// Build: the implementation stage of the assembly line (docs/ORCHESTRATOR.md §3–4). The CTO and its team, split into
// sub-tabs so each has room: Overview (Work mode, Needs you, tickets in progress), Team (org chart + transcripts),
// Tickets, Merges and the CTO. Settings (reviews and merging, the CTO) are in the header's ⋯ menu.
import { useState } from 'react';
import { selectBuildTab, useStore, type BuildTab } from '../store.ts';
import { Card, EmptyState, HeaderActivity, MenuItem, PageHeader, Tabs, cx } from '../ui/index.ts';
import { STAGE_NAME, STAGE_NUMBER } from '../routes.ts';
import { MergeCardView, MergeFeed } from './Merge.tsx';
import { OverviewTab } from './build/Overview.tsx';
import { TeamTab } from './build/Team.tsx';
import { TicketsTab } from './build/Tickets.tsx';
import { CtoTabView } from './build/Cto.tsx';
import { BuildSettingsDialog } from './build/Settings.tsx';
import { NO_MERGES } from './build/shared.tsx';

export function BuildView() {
  const work = useStore(s => s.work);
  const tab = useStore(s => s.buildTab);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const ready = !!work?.agents && !!work.cto;
  const running = work?.agents?.running.length ?? 0;
  const openQuestions = work?.cto?.questions.filter(q => q.status === 'open').length ?? 0;
  const waitingMerges = (work?.merges?.merges ?? NO_MERGES).filter(m => m.status === 'awaiting_owner').length;
  return (
    <main className="chat page-main work-main build-main" aria-label="Build">
      {/* The stage's settings (reviews and merging, the CTO) are in its ⋯ menu. */}
      <PageHeader n={STAGE_NUMBER.build} title={STAGE_NAME.build}
        activity={<HeaderActivity count={running} label={running === 1 ? 'agent working' : 'agents working'} />}
        menuLabel="Build actions" menu={() => <MenuItem onSelect={() => setSettingsOpen(true)}>Build settings…</MenuItem>} />
      {/* Counts only where something waits for you: merges to approve, questions to answer. */}
      <Tabs className="build-tabs" label="Build" value={tab} onChange={(t: BuildTab) => selectBuildTab(t)} items={[
        { id: 'overview', label: 'Overview' },
        { id: 'team', label: 'Team' },
        { id: 'tickets', label: 'Tickets' },
        { id: 'merges', label: 'Merges', count: waitingMerges },
        { id: 'cto', label: 'CTO', count: openQuestions },
      ]} />
      {settingsOpen && <BuildSettingsDialog onClose={() => setSettingsOpen(false)} />}
      <div className={cx('page-scroll', tab === 'cto' && 'is-fill')}>
        <div className={`page build-${tab}-wrap`}>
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
