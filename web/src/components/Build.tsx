// Build: the implementation stage (docs/ORCHESTRATOR.md §3–4; docs/DESIGN.md → Build). One header for the stage — the view
// switch Tickets · Agents · CTO, the agents working, where merged work is ("main is n commits ahead · Copy pull command"),
// the Work mode switch, and ⋯ with Build settings — and one body per view:
//   Tickets  the ticket list (Needs you / Running / Queued / Done) and one ticket, modelled on a pull request
//   Agents   the team table (or chart) full width, a transcript in the right column
//   CTO      the CTO's conversation, Decisions and Notes in the right column
import { openBuildSettings, selectBuildTab, toast, useStore, type BuildTab } from '../store.ts';
import { Button, HeaderActivity, MenuItem, PageHeader, Switch } from '../ui/index.ts';
import { STAGE_NAME, STAGE_NUMBER } from '../routes.ts';
import { TicketsView } from './build/Tickets.tsx';
import { AgentsView } from './build/Team.tsx';
import { CtoView } from './build/Cto.tsx';
import { BuildSettingsDialog } from './build/Settings.tsx';
import { toggleWorkMode } from './build/shared.tsx';

export function BuildView() {
  const work = useStore(s => s.work);
  const tab = useStore(s => s.buildTab);
  const openTicket = useStore(s => (s.buildTab === 'tickets' && s.workTicket ? s.work?.tickets?.find(t => t.id === s.workTicket) : undefined));
  const needs = useStore(s => s.inbox?.counts.build ?? 0);
  const settings = useStore(s => s.buildSettings);
  const ready = !!work?.agents && !!work.cto;
  const running = work?.agents?.running.length ?? 0;
  const workMode = work?.agents?.workMode ?? false;
  const openQuestions = work?.cto?.questions.filter(q => q.status === 'open').length ?? 0;
  const count = (n: number, tip: string) => (n ? <span className="seg-count" data-tip={tip}>{n}</span> : null);
  return (
    <main className="chat page-main" aria-label="Build">
      <PageHeader n={STAGE_NUMBER.build} title={STAGE_NAME.build} className="build-head"
        object={openTicket?.title} objectTip={openTicket?.title}
        views={{ label: 'Build view', value: tab, onChange: (v: BuildTab) => selectBuildTab(v), options: [
          { value: 'tickets', label: <>Tickets{count(needs, `${needs} waiting for you in Build`)}</> },
          { value: 'agents', label: 'Agents' },
          { value: 'cto', label: <>CTO{count(openQuestions, `${openQuestions} open question${openQuestions === 1 ? '' : 's'}`)}</> },
        ] }}
        activity={<HeaderActivity count={running} label={running === 1 ? 'agent working' : 'agents working'} />}
        actions={ready ? <><PullStatus /><WorkModeControl on={workMode} running={running} /></> : undefined}
        menuLabel="Build actions" menu={() => <>
          <MenuItem onSelect={() => openBuildSettings('reviews')}>Build settings…</MenuItem>
          <MenuItem onSelect={() => openBuildSettings('budget')}>Budget…</MenuItem>
        </>} />
      {settings && <BuildSettingsDialog key={settings} initial={settings} onClose={() => openBuildSettings(null)} />}
      <div className={`build-body build-${tab}`}>
        {!ready ? <p className="hint work-loading">Loading…</p>
          : tab === 'tickets' ? <TicketsView />
            : tab === 'agents' ? <AgentsView />
              : <CtoView />}
      </div>
    </main>
  );
}

/** "main is n commits ahead of your checkout · Copy pull command" — only when merged work is not in the owner's repository yet. */
function PullStatus() {
  const base = useStore(s => s.work?.merges?.base ?? null);
  if (!base || base.aheadOfSynced <= 0) return null;
  const copy = () => void navigator.clipboard?.writeText(base.pullCommand).then(() => toast('Pull command copied', 'info'), () => toast('Could not copy', 'error'));
  return (
    <span className="bh-pull" data-tip={`Merges land on ${base.branch} in Assembly Line's copy of the repository; nothing is pushed. ${base.pullCommand}`}>
      <span className="bh-pull-text"><code>{base.branch}</code> is {base.aheadOfSynced} commit{base.aheadOfSynced === 1 ? '' : 's'} ahead</span>
      <Button size="sm" onClick={copy}>Copy pull command</Button>
    </span>
  );
}

/** Work mode, the stage's run switch, on every Build view: on = the CTO and its agents run; off = nothing runs. */
function WorkModeControl({ on, running }: { on: boolean; running: number }) {
  return (
    <span className="bh-work" data-tip={on ? 'Work mode on: the CTO creates tickets from Ready items and starts workers and reviewers. Turn off to stop everything.'
      : 'Work mode off: nothing runs. Roadmap, tickets and transcripts stay readable.'}>
      <Switch checked={on} onChange={e => void toggleWorkMode(e.target.checked, running)} label="Work mode" />
    </span>
  );
}
