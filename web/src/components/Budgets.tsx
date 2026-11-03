// Owner budgets (docs/ORCHESTRATOR.md §3.6): explicit limits on Work, explicit sums of what the providers reported.
//   ProjectBudgetPanel  Build settings › Budget: the project's daily and total limits (output tokens and dollars, each with
//                       "No limit"), Reset total, what was spent today and in total, and why Work is paused.
//   GlobalBudgets       Settings › Budgets: the daily limits for all projects, the stop-at percentages for Work and for
//                       discussions, and every project's status.
// Refetched on budget.updated (store.ts onSideEvent). Dollars are only what OpenRouter reports; Claude and ChatGPT plans
// report tokens and plan percentages, never dollars, and dollars are never estimated from tokens.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { attempt, onSideEvent, openProjectBudget, openSettings, toast, useStore } from '../store.ts';
import type { BudgetsView, BudgetSpend, PeriodLimit, ProjectBudgetView } from '../types.ts';
import { draftOf, fmtAmount, limitPatch, limitText, pauseText, reachedText, readLimit, readPercent, spendOfLimit, spendText, type LimitDraft } from '../budgetModel.ts';
import { Banner, Button, Card, ProjectMark, SectionHeader, Segmented, SettingRow, Status, confirmAction } from '../ui/index.ts';
import { timeLabel } from '../lib.ts';

const DOLLARS_NOTE = 'Dollars count only the cost OpenRouter reports (its reviewers). Claude and ChatGPT plans report tokens, never dollars, so their use never counts toward a dollar limit.';

/** Refetches with `load` now and on every budget.updated. */
function useBudget<T>(load: () => Promise<T>, deps: unknown[]): [T | null, () => void] {
  const [v, setV] = useState<T | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(() => { load().then(setV).catch(() => {}); }, deps);
  useEffect(() => { reload(); return onSideEvent(e => { if (e.type === 'budget.updated') reload(); }); }, [reload]);
  return [v, reload];
}

/** "No limit" or an amount: a two-way switch and, for an amount, its field. */
function LimitField({ label, unit, draft, onChange, error }: {
  label: string; unit: 'output_tokens' | 'cost_usd'; draft: LimitDraft; onChange: (d: LimitDraft) => void; error?: string;
}) {
  return (
    <span className="budget-limit">
      <Segmented label={`${label}: limit`} value={draft.on ? 'on' : 'off'} onChange={v => onChange({ ...draft, on: v === 'on' })}
        options={[{ value: 'off', label: 'No limit' }, { value: 'on', label: 'Limit' }]} />
      {draft.on && (
        <span className="budget-amount">
          {unit === 'cost_usd' && <span aria-hidden="true">$</span>}
          <input className="control num" inputMode={unit === 'cost_usd' ? 'decimal' : 'numeric'} aria-label={label} aria-invalid={!!error || undefined}
            value={draft.text} onChange={e => onChange({ ...draft, text: e.target.value })} placeholder={unit === 'cost_usd' ? '5.00' : '200,000'}
            onBlur={() => { const r = readLimit(unit, draft); if ('value' in r && r.value !== null) onChange({ ...draft, text: limitText(unit, r.value) }); }} />
          {unit === 'output_tokens' && <span className="hint">tokens</span>}
        </span>
      )}
    </span>
  );
}

type Drafts = { outputTokens: LimitDraft; costUsd: LimitDraft };
const draftsOf = (l: PeriodLimit): Drafts => ({ outputTokens: draftOf(l.outputTokens, 'output_tokens'), costUsd: draftOf(l.costUsd, 'cost_usd') });

/** One period's two limits (tokens, dollars) as setting rows, with an inline error for the field that is wrong. */
function LimitRows({ period, drafts, setDrafts, error, spent }: {
  period: string; drafts: Drafts; setDrafts: (d: Drafts) => void; error: { field: keyof PeriodLimit; error: string } | null; spent?: BudgetSpend | null;
}) {
  const s = spent ? spendText(spent) : null;
  return (
    <>
      <SettingRow label={`${period}: output tokens`} hint={error?.field === 'outputTokens' ? <span className="field-error">{error.error}</span> : s ? `Spent: ${s.tokens}` : undefined}>
        <LimitField label={`${period} output tokens`} unit="output_tokens" draft={drafts.outputTokens} error={error?.field === 'outputTokens' ? error.error : undefined}
          onChange={d => setDrafts({ ...drafts, outputTokens: d })} />
      </SettingRow>
      <SettingRow label={`${period}: dollars`} hint={error?.field === 'costUsd' ? <span className="field-error">{error.error}</span> : s ? `Spent: ${s.dollars}` : undefined}>
        <LimitField label={`${period} dollars`} unit="cost_usd" draft={drafts.costUsd} error={error?.field === 'costUsd' ? error.error : undefined}
          onChange={d => setDrafts({ ...drafts, costUsd: d })} />
      </SettingRow>
    </>
  );
}

/** Work's state from the budget's check and open pause (explicit fields). */
function BudgetStatus({ v }: { v: ProjectBudgetView }) {
  if (v.pause) return <Banner tone="warn">{pauseText(v.pause)} Since {timeLabel(v.pause.createdAt)}. Raise or remove the limit to resume now; a daily limit also resumes at midnight.</Banner>;
  if (!v.check.allowed) return <Banner tone="warn">{reachedText(v.check)} Raise or remove the limit to allow it.</Banner>;
  return <p className="hint"><Status kind="approved" dot>Within budget</Status> New Work starts while every limit is above what was spent.</p>;
}

/** Build settings › Budget (per project). */
export function ProjectBudgetPanel() {
  const pid = useStore(s => s.activeProjectId)!;
  const [v] = useBudget(() => api.projectBudget(pid), [pid]);
  if (!v) return <p className="hint">Loading…</p>;
  return <ProjectBudgetForm key={JSON.stringify(v.settings)} pid={pid} v={v} />;
}

function ProjectBudgetForm({ pid, v }: { pid: string; v: ProjectBudgetView }) {
  const [daily, setDaily] = useState(() => draftsOf(v.settings.daily));
  const [total, setTotal] = useState(() => draftsOf(v.settings.total));
  const [error, setError] = useState<{ period: 'daily' | 'total'; field: keyof PeriodLimit; error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const d = limitPatch(v.settings.daily, daily);
  const t = limitPatch(v.settings.total, total);
  const dirty = ('patch' in d && Object.keys(d.patch).length > 0) || ('patch' in t && Object.keys(t.patch).length > 0) || 'error' in d || 'error' in t;
  const save = async () => {
    if ('error' in d) { setError({ period: 'daily', ...d }); return; }
    if ('error' in t) { setError({ period: 'total', ...t }); return; }
    setError(null);
    const patch = { ...(Object.keys(d.patch).length ? { daily: d.patch } : {}), ...(Object.keys(t.patch).length ? { total: t.patch } : {}) };
    setBusy(true);
    const r = await attempt(() => api.updateProjectBudget(pid, patch));
    setBusy(false);
    if (r) toast('Budget saved', 'info');
  };
  const reset = async () => {
    if (!(await confirmAction({ title: 'Reset the total?', confirmLabel: 'Reset total',
      body: 'The total starts again from now: what was spent before no longer counts toward the total limits. The limits stay as they are.' }))) return;
    const r = await attempt(() => api.updateProjectBudget(pid, { total: { reset: true } }));
    if (r) toast('Total reset', 'info');
  };
  const hasTotal = v.settings.total.outputTokens !== null || v.settings.total.costUsd !== null;
  return (
    <div className="budget-panel">
      <BudgetStatus v={v} />
      <p className="hint">Limits on this project's Work (the CTO, workers, reviewers and specialists), from the usage each provider reported. Checked before every new start; an agent already running finishes its turn. Discussions are not counted.</p>
      <div className="settings-rows">
        <h3 className="subhead">Today</h3>
        <LimitRows period="Daily" drafts={daily} setDrafts={setDaily} spent={v.spend.daily}
          error={error?.period === 'daily' ? error : null} />
        <h3 className="subhead">Total</h3>
        <LimitRows period="Total" drafts={total} setDrafts={setTotal} spent={v.spend.total}
          error={error?.period === 'total' ? error : null} />
        <SettingRow label="Total counted since" hint={hasTotal ? 'Set when a total limit was first set; only Reset restarts it.' : 'Starts when you set a total limit.'}>
          <span className="budget-since">
            <span>{v.settings.total.since ? timeLabel(v.settings.total.since) : '—'}</span>
            {hasTotal && <Button size="sm" onClick={() => void reset()}>Reset total…</Button>}
          </span>
        </SettingRow>
      </div>
      <p className="hint">{DOLLARS_NOTE}</p>
      <div className="row"><span className="spacer" />
        <Button size="sm" variant="primary" disabled={!dirty} loading={busy} onClick={() => void save()}>Save budget</Button></div>
    </div>
  );
}

/** Settings › Budgets (all projects). */
export function GlobalBudgets() {
  const [v] = useBudget(() => api.budgets(), []);
  if (!v) return <p className="hint">Loading…</p>;
  return <GlobalBudgetsForm key={JSON.stringify(v.settings)} v={v} />;
}

function GlobalBudgetsForm({ v }: { v: BudgetsView }) {
  const [daily, setDaily] = useState(() => draftsOf(v.settings.daily));
  const [work, setWork] = useState(String(v.settings.workStopAtPercent));
  const [discussOn, setDiscussOn] = useState(v.settings.discussionStopAtPercent !== null);
  const [discuss, setDiscuss] = useState(String(v.settings.discussionStopAtPercent ?? 90));
  const [error, setError] = useState<{ field: keyof PeriodLimit; error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const d = limitPatch(v.settings.daily, daily);
  const workN = readPercent(work);
  const discussN = discussOn ? readPercent(discuss) : null;
  const discussBad = discussOn && discussN === null;
  const dirty = 'error' in d || Object.keys(d.patch).length > 0 || workN !== v.settings.workStopAtPercent || (discussOn ? discussN : null) !== v.settings.discussionStopAtPercent;
  const save = async () => {
    if ('error' in d) { setError(d); return; }
    setError(null);
    if (workN === null || discussBad) return;
    setBusy(true);
    const r = await attempt(() => api.updateGlobalBudget({
      ...(Object.keys(d.patch).length ? { daily: d.patch } : {}),
      ...(workN !== v.settings.workStopAtPercent ? { workStopAtPercent: workN } : {}),
      ...(discussN !== v.settings.discussionStopAtPercent ? { discussionStopAtPercent: discussN } : {}),
    }));
    setBusy(false);
    if (r) toast('Budgets saved', 'info');
  };
  const stopped = v.projects.filter(p => p.pause || !p.check.allowed);
  return (
    <>
      <Card title="Daily Work limits for all projects">
        <p className="hint">Summed over every project's Work today (the computer's local day). Each project can also have its own limits, in its Build settings › Budget.</p>
        <LimitRows period="Daily" drafts={daily} setDrafts={setDaily} spent={v.spend.globalDaily} error={error} />
        <p className="hint">{DOLLARS_NOTE}</p>
      </Card>
      <Card title="Plan limits">
        <SettingRow label="Stop new Work at" hint={workN === null ? <span className="field-error">A whole percentage from 1 to 100.</span>
          : 'No new Work starts while any Claude or ChatGPT plan window is at or above this percentage. 100 = only at the plan\'s own limit.'}>
          <span className="budget-amount"><input className="control num" inputMode="numeric" aria-label="Stop new Work at (percent)" aria-invalid={workN === null || undefined}
            value={work} onChange={e => setWork(e.target.value)} /><span className="hint">%</span></span>
        </SettingRow>
        <SettingRow label="Stop discussion replies at" hint={discussBad ? <span className="field-error">A whole percentage from 1 to 100.</span>
          : 'Off: replies stop only at the plan\'s own limit. On: no reply starts while a plan window is at or above this percentage.'}>
          <span className="budget-limit">
            <Segmented label="Stop discussion replies" value={discussOn ? 'on' : 'off'} onChange={x => setDiscussOn(x === 'on')}
              options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'At' }]} />
            {discussOn && <span className="budget-amount"><input className="control num" inputMode="numeric" aria-label="Stop discussion replies at (percent)"
              aria-invalid={discussBad || undefined} value={discuss} onChange={e => setDiscuss(e.target.value)} /><span className="hint">%</span></span>}
          </span>
        </SettingRow>
      </Card>
      {/* One Save for both cards above (the daily limits and the plan limits are one PATCH /budgets). */}
      <div className="settings-actions">
        <Button size="sm" variant="primary" disabled={!dirty || workN === null || discussBad} loading={busy} onClick={() => void save()}>Save budgets</Button>
      </div>
      <Card title="Projects">
        {stopped.length === 0 && <p className="hint"><Status kind="approved" dot>No project's Work is stopped by a budget</Status></p>}
        <div className="settings-rows">
          {v.projects.map(p => (
            <SettingRow key={p.projectId} label={<span className="proj-label"><ProjectMark p={p} size={14} />{p.name}</span>}
              hint={p.pause ? pauseText(p.pause) : !p.check.allowed ? reachedText(p.check) : `Today: ${spendText(p.spend.daily).tokens}`}>
              {p.pause ? <Status kind="review" dot>Paused</Status> : !p.check.allowed ? <Status kind="review" dot>Limit reached</Status> : <Status kind="neutral">Within budget</Status>}
            </SettingRow>
          ))}
        </div>
        <p className="hint">A project's own limits are in its Build settings › Budget{v.spend.globalDaily.outputTokens ? ` · all projects today: ${fmtAmount('output_tokens', v.spend.globalDaily.outputTokens)}` : ''}.</p>
      </Card>
    </>
  );
}

/** A project's Work state from its budget's explicit fields: paused, a limit reached, or within budget. */
function ProjectBudgetStatus({ p }: { p: Pick<ProjectBudgetView, 'pause' | 'check'> }) {
  return p.pause ? <Status kind="review" dot>Paused</Status> : !p.check.allowed ? <Status kind="review" dot>Limit reached</Status>
    : <Status kind="approved" dot>Within budget</Status>;
}

/**
 * The Usage page's Budgets section: each project's Work budget today (spent of its daily limit, and its total when one is
 * set), its state, and Edit budget (that project's Build settings › Budget); then all projects' daily limits (Settings ›
 * Budgets). The same server view as Settings › Budgets (GET /budgets); nothing is computed here.
 */
export function UsageBudgets() {
  const [v] = useBudget(() => api.budgets(), []);
  if (!v) return null;
  const g = v.settings.daily;
  const gs = v.spend.globalDaily;
  return (
    <section className="usage-section" aria-labelledby="budgets-h">
      <SectionHeader as="h2" id="budgets-h" title="Work budgets" />
      <div className="settings-rows">
        {v.projects.map(p => (
          <SettingRow key={p.projectId} label={<span className="proj-label"><ProjectMark p={p} size={14} />{p.name}</span>}
            hint={p.pause ? pauseText(p.pause) : !p.check.allowed ? reachedText(p.check)
              : <>Today: {spendOfLimit('output_tokens', p.spend.daily.outputTokens, p.settings.daily.outputTokens)}
                {p.settings.daily.costUsd !== null && <> · {spendOfLimit('cost_usd', p.spend.daily.costUsd, p.settings.daily.costUsd)}</>}
                {p.spend.total && p.settings.total.outputTokens !== null && <> · total {spendOfLimit('output_tokens', p.spend.total.outputTokens, p.settings.total.outputTokens)}</>}
                {p.spend.total && p.settings.total.costUsd !== null && <> · total {spendOfLimit('cost_usd', p.spend.total.costUsd, p.settings.total.costUsd)}</>}</>}>
            <span className="usage-budget-end">
              <ProjectBudgetStatus p={p} />
              <Button size="sm" onClick={() => void openProjectBudget(p.projectId).catch(e => toast((e as Error).message, 'error'))}>Edit budget…</Button>
            </span>
          </SettingRow>
        ))}
        <SettingRow label="All projects" hint={<>Today: {spendOfLimit('output_tokens', gs.outputTokens, g.outputTokens)}
          {g.costUsd !== null && <> · {spendOfLimit('cost_usd', gs.costUsd, g.costUsd)}</>}</>}>
          <Button size="sm" onClick={() => openSettings('budgets')}>Edit limits…</Button>
        </SettingRow>
      </div>
      <p className="usage-foot">Budgets limit Work (the CTO, workers, reviewers and specialists); discussions are not counted.</p>
    </section>
  );
}
