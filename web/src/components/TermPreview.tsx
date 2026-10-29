// Terminal-aesthetic proposal only (docs/DESIGN-TERMINAL.md): static mock panels for the two upcoming
// features, shown as extra pane tabs when a ?theme= preview is active. Mock data; no API calls.
// Glyphs are decorative (aria-hidden); the structure is real lists so screen readers read it as text.

type RmStatus = 'done' | 'active' | 'review' | 'ready' | 'specified' | 'planned' | 'dropped';
interface RmItem { title: string; status: RmStatus; next?: boolean; children?: RmItem[] }
interface RmPhase { title: string; done: number; total: number; target?: string; state: 'done' | 'active' | 'planned'; items: RmItem[] }

const GLYPH: Record<RmStatus, string> = { done: '✓', active: '◐', review: '◑', ready: '▸', specified: '○', planned: '·', dropped: '✗' };
const LABEL: Record<RmStatus, string> = { done: 'Done', active: 'In progress', review: 'In review', ready: 'Ready', specified: 'Specified', planned: 'Planned', dropped: 'Dropped' };

const PHASES: RmPhase[] = [
  { title: 'Phase 1 · Foundations', done: 4, total: 4, state: 'done', items: [
    { title: 'Auth & roles', status: 'done' }, { title: 'Question bank', status: 'done' },
    { title: 'Course structure', status: 'done' }, { title: 'Import from CSV', status: 'done' }] },
  { title: 'Phase 2 · Assessment engine', done: 3, total: 8, state: 'active', items: [
    { title: 'Question versioning', status: 'active', children: [
      { title: 'Immutable question versions', status: 'done' },
      { title: 'Rubric versioning', status: 'active', next: true },
      { title: 'Backfill rubric_version_id', status: 'ready' }] },
    { title: 'Scoring API', status: 'specified', children: [
      { title: 'Score at submission', status: 'done' }, { title: 'Re-score batch job', status: 'specified' }] },
    { title: 'Attempt history view', status: 'review' },
    { title: 'Partial credit (multi-select)', status: 'planned' },
    { title: 'Proctoring lockdown', status: 'dropped' }] },
  { title: 'Phase 3 · Analytics', done: 0, total: 3, target: 'Q2 2027', state: 'planned', items: [
    { title: 'Teacher dashboard', status: 'planned' }, { title: 'Cohort comparison', status: 'planned' },
    { title: 'Export to LMS', status: 'planned' }] },
];

function RmRow({ item }: { item: RmItem }) {
  return (
    <li>
      <div className={`rm-row ${item.status}${item.next ? ' next' : ''}`}>
        <span className="rm-glyph" aria-hidden="true">{GLYPH[item.status]}</span>
        <span className="rm-title">{item.title}</span>
        <span className="rm-status">{item.next ? '← next  ' : ''}{LABEL[item.status]}</span>
      </div>
      {item.children && <ul>{item.children.map(c => <RmRow key={c.title} item={c} />)}</ul>}
    </li>
  );
}

export function RoadmapMock() {
  return (
    <div className="docs-body term-mock">
      <span className="term-mock-flag">preview — mock data</span>
      <p className="rm-next"><b>Next up:</b> Rubric versioning → Backfill rubric_version_id → Attempt history view (review)</p>
      <ul className="rm-tree" aria-label="Roadmap">
        {PHASES.map(ph => (
          <li key={ph.title} className="rm-phase">
            <span className="rm-node" aria-hidden="true">{ph.state === 'done' ? '●' : ph.state === 'active' ? '◐' : '○'}</span>
            <div className={`rm-row${ph.state === 'done' ? ' done' : ''}`}>
              <span className="rm-title rm-phase-title">{ph.title}</span>
              <span className="rm-meta">{ph.target ? `target ${ph.target} · ` : ''}{ph.done}/{ph.total} done</span>
            </div>
            <ul>{ph.items.map(i => <RmRow key={i.title} item={i} />)}</ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface OrgAgent { name: string; model: string; effort: string; where: 'local' | 'cloud'; state: 'run' | 'done' | 'wait'; task: string; time: string; tokens: string; children?: OrgAgent[] }

const ORG: OrgAgent = {
  name: 'CTO', model: 'claude-opus-5-5', effort: 'high', where: 'local', state: 'run', task: 'Coordinating Phase 2 · reviewing ticket AL-41', time: '2h 14m', tokens: '182.4k',
  children: [
    { name: 'worker · AL-41 rubric versioning', model: 'claude-opus-5-5', effort: 'high', where: 'local', state: 'run', task: 'Editing src/scoring/rubric.ts', time: '23m 05s', tokens: '61.2k',
      children: [
        { name: 'subagent · test writer', model: 'claude-sonnet-5-5', effort: 'medium', where: 'local', state: 'run', task: 'Writing rubric_version tests', time: '4m 12s', tokens: '9.8k' },
        { name: 'subagent · explorer', model: 'claude-haiku-5-5', effort: 'low', where: 'local', state: 'done', task: 'Mapped scoring call sites', time: '1m 03s', tokens: '3.1k' }] },
    { name: 'worker · AL-43 backfill job', model: 'claude-sonnet-5-5', effort: 'medium', where: 'cloud', state: 'run', task: 'Running migration dry-run', time: '11m 40s', tokens: '27.5k' },
    { name: 'reviewer · AL-39 attempt history', model: 'gpt-6.1-sol', effort: 'high', where: 'local', state: 'wait', task: 'Waiting for your merge approval', time: '6m 58s', tokens: '14.0k' }],
};

function OrgNode({ a }: { a: OrgAgent }) {
  return (
    <li>
      <div className="org-node">
        <div className="org-line">
          <span className={`org-state ${a.state}`} aria-label={a.state === 'run' ? 'running' : a.state === 'done' ? 'finished' : 'waiting'} />
          <span className="org-name">{a.name}</span>
          <span>{a.model}</span><span className="org-where">{a.effort}</span>
          <span className="org-where" aria-label={a.where === 'cloud' ? 'runs in the cloud' : 'runs locally'}>{a.where === 'cloud' ? '☁ cloud' : '⌂ local'}</span>
        </div>
        <div className="org-line org-task">{a.task}</div>
        <div className="org-stats"><span>⏱ {a.time}</span><span>Σ {a.tokens} tokens</span><span>transcript ›</span></div>
      </div>
      {a.children && <ul>{a.children.map(c => <OrgNode key={c.name} a={c} />)}</ul>}
    </li>
  );
}

export function OrgChartMock() {
  return (
    <div className="docs-body term-mock">
      <span className="term-mock-flag">preview — mock data</span>
      <p className="org-summary"><span><b>5</b> agents</span><span><b>4</b> running</span><span><b>298k</b> tokens today</span><span>5-hour limit <b>41%</b></span></p>
      <ul className="org-tree" aria-label="Agent hierarchy"><OrgNode a={ORG} /></ul>
    </div>
  );
}
