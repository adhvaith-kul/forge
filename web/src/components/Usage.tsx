// Usage dashboard (app-wide) and the header usage meter.
// Everything shown comes from the server: plan limits are provider-reported (read from the owner's Claude Code and Codex
// logins, and the OpenRouter key); consumption is measured by the app from recorded runs. Nothing is projected or estimated.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { closeUsage, openUsage, refreshUsageNow, setUsageDays, useStore } from '../store.ts';
import type { LimitWindow, LimitsSnapshot, OpenRouterUsage, ProjectUsage, ProviderId, ProviderProjectUsage, RecentRun, UsageCell, UsageField, UsageSums, UsageView } from '../types.ts';
import { LIMIT_RESET_LABEL, usd } from '../lib.ts';
import { Button, EmptyState, Icon, IconButton, Segmented, Status, cx } from '../ui/index.ts';

// ---------------------------------------------------------------------------------------------- formatting

const nf = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const tokens = (v: number) => (v >= 10_000 ? compact.format(v) : nf.format(v));

/** "2 h 14 m" / "3 d 4 h" / "45 s" between now and an ISO time. */
function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} m`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
function clock(iso: string): string {
  const d = new Date(iso);
  const day = d.toLocaleDateString('en-US', { weekday: 'short' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(' AM', ' am').replace(' PM', ' pm');
  return `${day} ${time}`;
}
/** Request time: "Today 3:06 pm" for today, otherwise "Oct 27, 1:36 pm" (unambiguous across weeks). */
function when(iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' AM', ' am').replace(' PM', ' pm');
  if (d.toDateString() === new Date().toDateString()) return `Today ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}
function resetText(resetsAt: string | null, now: number): string {
  if (!resetsAt) return 'reset time not reported';
  const ms = Date.parse(resetsAt) - now;
  return ms > 0 ? `resets in ${span(ms)} · ${clock(resetsAt)}` : `reset time reached · ${clock(resetsAt)}`;
}
/** Ticks every `ms` so relative times stay current. */
function useNow(ms = 10_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

// ---------------------------------------------------------------------------------------------- header meter

/** Explicit thresholds for the header meter: neutral below 70 %, draft colour 70–89 %, danger from 90 %. */
export const METER_WARN = 70;
export const METER_DANGER = 90;

interface MeterEntry { provider: 'claude' | 'chatgpt'; short: string; window: LimitWindow }

/** Short window names for the meter (from the window key / reported duration; no guessing from labels). */
function shortWindow(provider: 'claude' | 'chatgpt', w: LimitWindow): string {
  if (provider === 'claude') {
    if (w.key === 'session') return '5 h';
    if (w.key === 'weekly_all') return 'week';
    if (w.key.startsWith('weekly_scoped:')) return `week · ${w.key.slice('weekly_scoped:'.length)}`;
    return w.label;
  }
  if (w.windowMinutes === 300) return '5 h';
  if (w.windowMinutes === 10080) return 'week';
  return w.label;
}
function meterEntries(usage: UsageView | null): MeterEntry[] {
  const out: MeterEntry[] = [];
  for (const provider of ['claude', 'chatgpt'] as const) {
    for (const w of usage?.limits[provider]?.windows ?? []) out.push({ provider, short: shortWindow(provider, w), window: w });
  }
  return out;
}
const meterTone = (pct: number) => (pct >= METER_DANGER ? 'danger' : pct >= METER_WARN ? 'warn' : 'ok');
const PROVIDER_SHORT = { claude: 'Claude', chatgpt: 'ChatGPT' } as const;

/** Compact indicator: the single highest used percentage across the Claude and ChatGPT windows (ties: first listed). */
export function UsageMeter() {
  const usage = useStore(s => s.usage);
  const entries = meterEntries(usage);
  if (!entries.length) return null;
  const top = entries.reduce((a, b) => (b.window.usedPercent > a.window.usedPercent ? b : a));
  const tip = entries.map(e => `${PROVIDER_SHORT[e.provider]} ${e.short}: ${e.window.usedPercent}%`).join('\n');
  const pct = top.window.usedPercent;
  return (
    <button type="button" className={cx('usage-meter', `tone-${meterTone(pct)}`)} onClick={openUsage} data-tip={tip}
      aria-label={`Usage: ${PROVIDER_SHORT[top.provider]} ${top.short} at ${pct} percent. Open the usage dashboard.`}>
      <span className="meter-track" aria-hidden="true"><span className="meter-fill" style={{ width: `${Math.min(100, pct)}%` }} /></span>
      <span className="meter-text">{PROVIDER_SHORT[top.provider]} {top.short} · <strong>{pct}%</strong></span>
    </button>
  );
}

// ---------------------------------------------------------------------------------------------- dashboard

export function UsageDashboard() {
  const usage = useStore(s => s.usage);
  const days = useStore(s => s.usageDays);
  const loadedAt = useStore(s => s.usageLoadedAt);
  const now = useNow(5_000);
  const [busy, setBusy] = useState<string | null>(null);
  const refresh = async (provider?: 'claude' | 'chatgpt' | 'openrouter') => {
    setBusy(provider ?? 'all');
    try { await refreshUsageNow(provider); } finally { setBusy(null); }
  };

  return (
    <main className="chat usage-main" aria-label="Usage">
      <header className="chat-head">
        <IconButton label="Back" icon="arrowLeft" onClick={closeUsage} />
        <div className="chat-title"><span className="group-title">Usage</span><span className="usage-sub">all projects</span></div>
        <div className="head-right">
          <UsageMeter />
          <Button size="sm" onClick={() => void refresh()} loading={busy === 'all'}><Icon name="retry" size={14} /> Refresh all</Button>
        </div>
      </header>
      <div className="usage-scroll">
        {!usage ? (
          <EmptyState>{loadedAt ? 'Usage could not be loaded.' : 'Loading usage…'}</EmptyState>
        ) : (
          <div className="usage-inner">
            <section className="usage-section" aria-labelledby="limits-h">
              <h2 id="limits-h" className="usage-h">Plan limits</h2>
              <div className="usage-cards">
                <LimitsCard provider="claude" title="Claude" snap={usage.limits.claude} now={now}
                  busy={busy === 'claude'} onRefresh={() => void refresh('claude')} />
                <LimitsCard provider="chatgpt" title="ChatGPT" snap={usage.limits.chatgpt} now={now}
                  busy={busy === 'chatgpt'} onRefresh={() => void refresh('chatgpt')} />
                <OpenRouterCard snap={usage.limits.openrouter} now={now} busy={busy === 'openrouter'} onRefresh={() => void refresh('openrouter')} />
              </div>
              <p className="usage-foot">Plan limits are account-wide, not split by project.</p>
            </section>
            <Consumption usage={usage} days={days} />
          </div>
        )}
      </div>
    </main>
  );
}

/** ChatGPT's raw `planType` (Codex account/rateLimits/read) → display name; a value not in the table is shown as reported. */
const CHATGPT_PLANS: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
/** Claude's `plan` is already the display name the server derived from Claude Code's explicit tier fields (e.g. "Max 20x"). */
const planName = (provider: 'claude' | 'chatgpt', raw?: string | null) => (!raw ? null : provider === 'chatgpt' ? CHATGPT_PLANS[raw.trim().toLowerCase()] ?? raw : raw);

/** The one card frame every plan card uses: title row, updated + refresh row, body, footer at the bottom. */
function Card({ title, plan, fetchedAt, now, busy, onRefresh, foot, children }: {
  title: string; plan?: string | null; fetchedAt?: string; now: number; busy: boolean; onRefresh: () => void; foot?: ReactNode; children: ReactNode;
}) {
  return (
    <article className="ucard" aria-label={`${title} usage`}>
      <header className="ucard-head">
        <div className="ucard-title"><h3>{title}</h3>{plan && <span className="ucard-plan">{plan} plan</span>}</div>
        <div className="ucard-meta">
          <span title={fetchedAt ? new Date(fetchedAt).toLocaleString() : undefined}>{fetchedAt ? `updated ${span(now - Date.parse(fetchedAt))} ago` : 'not read yet'}</span>
          <IconButton label={`Refresh ${title}`} icon="retry" size="sm" onClick={onRefresh} disabled={busy} />
        </div>
      </header>
      <div className="ucard-body">{children}</div>
      {foot && <footer className="ucard-foot">{foot}</footer>}
    </article>
  );
}

/** Not connected, failed or empty: one message and one action, the same in every card. */
function CardEmpty({ text, error, action }: { text: ReactNode; error?: boolean; action: ReactNode }) {
  return (
    <div className="ucard-empty">
      <p className={error ? 'ucard-error' : undefined} role={error ? 'status' : undefined}>{text}</p>
      {action}
    </div>
  );
}

function LimitsCard({ provider, title, snap, now, busy, onRefresh }: {
  provider: 'claude' | 'chatgpt'; title: string; snap?: LimitsSnapshot; now: number; busy: boolean; onRefresh: () => void;
}) {
  const extra = snap?.extra as Record<string, unknown> | null | undefined;
  const retry = <Button size="sm" onClick={onRefresh} loading={busy}>Try again</Button>;
  const foot = snap && !snap.error
    ? provider === 'claude' ? (extra && 'is_enabled' in extra ? <p>Paid extra usage: <strong>{extra.is_enabled ? 'on' : 'off'}</strong></p> : null)
      : extra ? <ChatGptExtra extra={extra} /> : null
    : null;
  return (
    <Card title={title} plan={planName(provider, snap?.plan)} fetchedAt={snap?.fetchedAt} now={now} busy={busy} onRefresh={onRefresh} foot={foot}>
      {!snap ? <CardEmpty text="Not available." action={retry} />
        : snap.error ? <CardEmpty text={snap.error} error action={retry} />
        : snap.windows.length === 0 ? <CardEmpty text="No limit windows were reported." action={retry} />
        : <ul className="limit-list">{snap.windows.map(w => <LimitBar key={w.key} w={w} now={now} />)}</ul>}
    </Card>
  );
}

function LimitBar({ w, now }: { w: LimitWindow; now: number }) {
  // Colour changes only when the provider reports a non-normal severity.
  const flagged = !!w.severity && w.severity !== 'normal';
  return (
    <li className={cx('limit', flagged && 'is-flagged')}>
      <div className="limit-row">
        <span className="limit-label">{w.label}</span>
        <span className="limit-pct">{w.usedPercent}%</span>
      </div>
      <div className="limit-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.usedPercent} aria-label={`${w.label}: ${w.usedPercent}% used`}>
        <span className="limit-fill" style={{ width: `${Math.min(100, Math.max(0, w.usedPercent))}%` }} />
      </div>
      <div className="limit-sub">
        <span>{resetText(w.resetsAt, now)}</span>
        {flagged && <Status kind="review" dot>{w.severity}</Status>}
      </div>
    </li>
  );
}

function ChatGptExtra({ extra }: { extra: Record<string, unknown> }) {
  const credits = extra.credits as { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null;
  const reached = extra.limitReached as string | null;
  const allowed = extra.ordinaryUsageAllowed as boolean | null;
  if (!credits && !reached && allowed !== false) return null;
  return (
    <>
      {reached && <p><Status kind="error" dot>Limit reached</Status> <span className="hint">{reached.replace(/_/g, ' ')}</span></p>}
      {allowed === false && <p><Status kind="error" dot>Included usage is not available right now</Status></p>}
      {credits && (
        <p>Credits: <strong>{credits.unlimited ? 'unlimited' : credits.hasCredits ? (credits.balance ? `balance ${credits.balance}` : 'available') : 'none'}</strong></p>
      )}
    </>
  );
}

/** Settings › Accounts (where API keys are managed). A full navigation; the app routes it. */
const ACCOUNTS_PATH = '/settings/accounts';

function OpenRouterCard({ snap, now, busy, onRefresh }: { snap?: OpenRouterUsage; now: number; busy: boolean; onRefresh: () => void }) {
  const k = snap?.key;
  const toAccounts = (label: string) => <a className="btn btn-secondary btn-sm" href={ACCOUNTS_PATH}>{label}</a>;
  const foot = k ? (snap?.credits
    ? <p>Account credits: <strong>{usd(snap.credits.totalCredits)}</strong> purchased · <strong>{usd(snap.credits.totalUsage)}</strong> used</p>
    : <p>Add a management key in <a href={ACCOUNTS_PATH}>Settings › Accounts</a> to see your credit balance.</p>) : null;
  return (
    <Card title="OpenRouter" plan={null} fetchedAt={snap?.fetchedAt} now={now} busy={busy} onRefresh={onRefresh} foot={foot}>
      {!snap ? <CardEmpty text="Not available." action={<Button size="sm" onClick={onRefresh} loading={busy}>Try again</Button>} />
        : !snap.configured ? <CardEmpty text="Not connected. Add an API key to use OpenRouter models and see your key's spending." action={toAccounts('Add an API key')} />
        : snap.error && !k ? <CardEmpty text={snap.error} error action={<Button size="sm" onClick={onRefresh} loading={busy}>Try again</Button>} />
        : k ? (
          <>
            {k.limit != null ? (
              <div className="limit">
                <div className="limit-row"><span className="limit-label">Key limit{k.limitReset ? ` ${LIMIT_RESET_LABEL[k.limitReset] ?? `(${k.limitReset})`}` : ''}</span>
                  <span className="limit-pct">{usd(k.limitRemaining)} left of {usd(k.limit)}</span></div>
                <div className="limit-track" aria-hidden="true">
                  <span className="limit-fill" style={{ width: `${k.limit > 0 && k.limitRemaining != null ? Math.min(100, Math.max(0, ((k.limit - k.limitRemaining) / k.limit) * 100)) : 0}%` }} />
                </div>
              </div>
            ) : <p className="hint">This key has no spending limit set on OpenRouter.</p>}
            <dl className="ukv">
              <dt>Today</dt><dd>{usd(k.usageDaily)}</dd>
              <dt>This week</dt><dd>{usd(k.usageWeekly)}</dd>
              <dt>This month</dt><dd>{usd(k.usageMonthly)}</dd>
              <dt>Key total</dt><dd>{usd(k.usage)}</dd>
            </dl>
            {snap.error && <p className="ucard-error" role="status">{snap.error}</p>}
          </>
        ) : <CardEmpty text="No key details were reported." action={<Button size="sm" onClick={onRefresh} loading={busy}>Try again</Button>} />}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------- consumption (measured)

/** Fixed series order and colour slots (colour follows the provider, never its rank). */
const SERIES: ProviderId[] = ['claude-cli', 'chatgpt', 'openrouter', 'fake'];
/** Provider names on this page: the same everywhere (cards, meter, tables, charts). */
const LABEL: Record<string, string> = { 'claude-cli': 'Claude', chatgpt: 'ChatGPT', openrouter: 'OpenRouter', fake: 'Fake (testing)' };
const providerLabel = (p: string) => LABEL[p] ?? p;
const seriesVar = (p: ProviderId) => `var(--series-${SERIES.indexOf(p) + 1})`;

function Consumption({ usage, days }: { usage: UsageView; days: 7 | 30 }) {
  const c = usage.consumption;
  const providers = SERIES.filter(p => c.byProvider.some(r => r.provider === p));
  return (
    <section aria-labelledby="cons-h" className="usage-section consumption">
      <div className="usage-h-row">
        <h2 id="cons-h" className="usage-h">Consumption</h2>
        <Segmented label="Range" value={String(days) as '7' | '30'} onChange={v => setUsageDays(Number(v) as 7 | 30)}
          options={[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }]} />
      </div>
      {c.byProvider.length === 0 ? (
        <p className="hint">No model requests in the last {days} days.</p>
      ) : (
        <>
          <DayCharts rows={c.byDay} since={c.since} days={days} providers={providers} />
          <UsageTable title="By provider and model" rows={c.byModel}
            first={[{ head: 'Provider', cell: r => <span className="series-name"><i style={{ background: seriesVar(r.provider) }} />{providerLabel(r.provider)}</span> },
              { head: 'Model', cell: r => <code>{r.model}</code> }]} />
          <ProjectUsageSection blocks={c.projects} />
          <RecentTable rows={c.recent} />
        </>
      )}
    </section>
  );
}

/** Column rule shared by every usage table: a field is a column only when some row reported it; the rest are named below. */
const ALL_FIELDS = ['input', 'cached', 'output', 'reasoning', 'costUsd'] as const;
const FIELD_HEAD: Record<UsageField, string> = { input: 'Input', cached: 'Cached input', output: 'Output', reasoning: 'Reasoning', costUsd: 'Cost' };
const FIELD_TIP: Partial<Record<UsageField, string>> = { input: 'Including cached input', reasoning: 'Part of output' };
function columns(rows: UsageSums[]) {
  const shown = ALL_FIELDS.filter(f => rows.some(r => r[f] !== null));
  const hidden = (['cached', 'reasoning'] as const).filter(f => !shown.includes(f));
  const partial = rows.some(r => shown.some(f => r[f] !== null && r.missing[f] > 0));
  return { shown, hidden, partial };
}
function TableNotes({ hidden, partial, who }: { hidden: UsageField[]; partial: boolean; who: string }) {
  if (!hidden.length && !partial) return null;
  const names = hidden.map(f => FIELD_LABEL[f]).join(' and ');
  return (
    <p className="usage-foot">
      {hidden.length > 0 && <>{names.charAt(0).toUpperCase() + names.slice(1)}: not reported by {who} in this period. </>}
      {partial && <>* Some requests did not report this field; the {who === 'any provider' ? 'sums cover' : 'sums and shares cover'} the requests that did.</>}
    </p>
  );
}

type Col<R> = { head: string; cell: (r: R) => ReactNode };
function UsageTable<R extends UsageSums>({ title, rows, first }: { title: string; rows: R[]; first: Col<R>[] }) {
  const { shown, hidden, partial } = columns(rows);
  return (
    <section className="usection" aria-label={title}>
      <h3 className="usection-title">{title}</h3>
      <div className="utable-wrap">
        <table className="utable">
          <thead><tr>{first.map(c => <th key={c.head} scope="col">{c.head}</th>)}<th scope="col" className="num">Requests</th>
            {shown.map(f => <th key={f} scope="col" className="num" title={FIELD_TIP[f]}>{FIELD_HEAD[f]}</th>)}</tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>{first.map(c => <td key={c.head}>{c.cell(r)}</td>)}
                <td className="num">{nf.format(r.runs)}</td>
                {shown.map(f => <td key={f} className="num"><Count sums={r} field={f} /></td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      <TableNotes hidden={hidden} partial={partial} who="any provider" />
    </section>
  );
}

const ROLE_LABEL: Record<string, string> = { cto: 'CTO', worker: 'Worker', reviewer: 'Reviewer' };
const FIELD_LABEL: Record<UsageField, string> = { input: 'input', cached: 'cached input', output: 'output', reasoning: 'reasoning', costUsd: 'cost' };

/** One reported value, or "not reported". Never shows 0 for a missing report. */
function Value({ v, cost }: { v: number | null; cost?: boolean }) {
  if (v === null) return <span className="not-reported">not reported</span>;
  return <span title={cost ? undefined : nf.format(v)}>{cost ? usd(v) : tokens(v)}</span>;
}

/** A summed field; marks a sum that some requests did not report into. */
function Count({ sums, field }: { sums: UsageSums; field: UsageField }) {
  const v = sums[field];
  const missing = sums.missing[field];
  return (
    <>
      <Value v={v} cost={field === 'costUsd'} />
      {v !== null && missing > 0 && <sup className="partial" title={`${missing} of ${sums.runs} requests did not report ${FIELD_LABEL[field]}; the sum covers the others.`}>*</sup>}
    </>
  );
}

/** "83.2%" — an exact ratio, rounded only for display (the tooltip has the counts). */
function pct(share: number) {
  if (share === 1) return '100%';
  if (share > 0 && share < 0.001) return '<0.1%';
  return `${(share * 100).toFixed(1)}%`;
}

function ShareCell({ cell, field, whole, of }: { cell: UsageCell | null; field: UsageField; whole: UsageSums; of: string }) {
  if (!cell) return <td className="num"><span className="hint">—</span></td>;
  const v = cell[field], share = cell.share[field], w = whole[field];
  const fmt = (x: number) => (field === 'costUsd' ? usd(x) : nf.format(x));
  return (
    <td className="num">
      <Count sums={cell} field={field} />
      {share !== null && v !== null && w !== null && (
        <span className="share" title={`${fmt(v)} of ${fmt(w)} ${of} ${FIELD_LABEL[field]}${field === 'costUsd' ? '' : ' tokens'}`}>{pct(share)}</span>
      )}
    </td>
  );
}

/** Per provider: projects with Discussions / Work, each count with its share of the same provider's count of that type. */
function ProjectUsageSection({ blocks }: { blocks: ProviderProjectUsage[] }) {
  const ordered = SERIES.flatMap(p => blocks.filter(b => b.provider === p));
  return (
    <section className="usection proj-usage" aria-label="By project">
      <h3 className="usection-title">By project</h3>
      {ordered.map(b => <ProviderProjects key={b.provider} block={b} />)}
    </section>
  );
}

function ProviderProjects({ block }: { block: ProviderProjectUsage }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const t = block.totals;
  const label = providerLabel(block.provider);
  // Same column rule as every usage table: only fields this provider reported in the window.
  const { shown: fields, hidden, partial } = columns([t]);
  const toggle = (id: string) => setOpen(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const sub = (name: string, c: UsageCell | null, whole: UsageSums, of: string, cls: string, key: string) => (
    <tr key={key} className={cls}>
      <td>{name}</td><td className="num">{c ? nf.format(c.runs) : <span className="hint">—</span>}</td>
      {fields.map(f => <ShareCell key={f} cell={c} field={f} whole={whole} of={of} />)}
    </tr>
  );
  return (
    <div className="proj-block">
      <h4 className="proj-block-title"><span className="series-name"><i style={{ background: seriesVar(block.provider) }} />{label}</span></h4>
      <div className="utable-wrap">
      <table className="utable">
        <thead><tr><th scope="col">Project</th><th scope="col" className="num">Requests</th>
          {fields.map(f => <th key={f} scope="col" className="num" title={FIELD_TIP[f]}>{FIELD_HEAD[f]}</th>)}</tr></thead>
        <tbody>
          {block.projects.map((p: ProjectUsage) => {
            const isOpen = open.has(p.projectId);
            return [
              <tr key={p.projectId} className="proj-row">
                <td>
                  <button type="button" className="proj-toggle" aria-expanded={isOpen} onClick={() => toggle(p.projectId)}
                    aria-label={`${isOpen ? 'Hide' : 'Show'} models for ${p.project}`}>{isOpen ? '▾' : '▸'}</button>
                  <strong>{p.project}</strong>
                </td>
                <td className="num">{nf.format(p.all.runs)}</td>
                {fields.map(f => <ShareCell key={f} cell={p.all} field={f} whole={t} of={`${label}`} />)}
              </tr>,
              sub('Discussions', p.discussion, t, label, 'proj-sub', `${p.projectId}:d`),
              sub('Work', p.work, t, label, 'proj-sub', `${p.projectId}:w`),
              ...(isOpen ? [
                <tr key={`${p.projectId}:mh`} className="proj-model-head"><td colSpan={2 + fields.length}>By model · share of each model's total across projects</td></tr>,
                ...p.models.map(m => sub(m.model, m.all, m.totals, m.model, 'proj-model', `${p.projectId}:m:${m.model}`)),
              ] : []),
            ];
          })}
        </tbody>
      </table>
      </div>
      <TableNotes hidden={hidden} partial={partial} who={label} />
    </div>
  );
}

function RecentTable({ rows }: { rows: RecentRun[] }) {
  // Same column rule as the other tables (cost included only when a row reported it).
  const { shown, hidden, partial } = columns(rows.map(r => ({ ...r, runs: 1, missing: { input: 0, cached: 0, output: 0, reasoning: 0, costUsd: 0 } })));
  return (
    <section className="usection" aria-label="Recent requests">
      <h3 className="usection-title">Recent requests</h3>
      <div className="utable-wrap">
      <table className="utable">
        <thead><tr><th scope="col">Time</th><th scope="col">Project</th><th scope="col">Participant</th><th scope="col">Model</th>
          <th scope="col">Effort</th>{shown.map(f => <th key={f} scope="col" className="num" title={FIELD_TIP[f]}>{FIELD_HEAD[f]}</th>)}
          <th scope="col">Status</th></tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id}>
              <td title={new Date(r.createdAt).toLocaleString()}>{when(r.createdAt)}</td>
              <td>{r.project}</td>
              <td>{r.source === 'work' ? <>{ROLE_LABEL[r.participant ?? ''] ?? 'Work'}<span className="hint"> · Work</span></> : r.participant ?? '—'}{r.automatic ? <span className="hint"> · auto</span> : null}</td>
              <td><span className="series-name"><i style={{ background: seriesVar(r.provider) }} /><code>{r.model}</code></span></td>
              <td>{r.effort ?? '—'}</td>
              {shown.map(f => <td key={f} className="num"><Value v={r[f]} cost={f === 'costUsd'} /></td>)}
              <td>{r.status === 'done' ? 'done' : <Status kind={r.status === 'failed' ? 'error' : 'neutral'}>{r.status}</Status>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <TableNotes hidden={hidden} partial={partial} who="any provider" />
    </section>
  );
}

const CHART_FIELDS = ['input', 'cached', 'output', 'reasoning'] as const;
type ChartField = (typeof CHART_FIELDS)[number];
type DayRow = UsageView['consumption']['byDay'][number];

/**
 * Tokens per day: one chart per provider (small multiples), one token type at a time, each with its own axis.
 * Nothing is stacked or added across providers or token types.
 */
function DayCharts({ rows, since, days, providers }: { rows: DayRow[]; since: string; days: number; providers: ProviderId[] }) {
  // Types any provider reported in the window; each provider's chart says when it did not report the chosen one.
  const reported = (p: ProviderId, f: ChartField) => rows.some(r => r.provider === p && r[f] !== null);
  const types = CHART_FIELDS.filter(f => providers.some(p => reported(p, f)));
  const [field, setField] = useState<ChartField>('input');
  const [showTable, setShowTable] = useState(false);
  const active = types.includes(field) ? field : types[0] ?? 'input';
  // Explicit day range: every calendar day from the server's `since` (UTC days, as stored) to today.
  const dayList = useMemo(() => {
    const out: string[] = [];
    const start = new Date(since.slice(0, 10) + 'T00:00:00Z');
    for (let i = 1; i <= days; i++) out.push(new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10));
    return out;
  }, [since, days]);
  const value = (p: ProviderId, day: string, f: ChartField) => { const r = rows.find(x => x.day === day && x.provider === p); return r ? r[f] : null; };
  return (
    <section className="usection day-charts" aria-label="Tokens per day">
      <div className="chart-top">
        <h3 className="usection-title">Tokens per day</h3>
        <Segmented label="Token type" value={active} onChange={v => setField(v as ChartField)}
          options={types.map(f => ({ value: f, label: FIELD_HEAD[f] }))} />
        <Button variant="link" size="sm" onClick={() => setShowTable(v => !v)}>{showTable ? 'Hide table' : 'Show as table'}</Button>
      </div>
      {showTable ? (
        <div className="chart-grid">
          {providers.map(p => {
            const cols = CHART_FIELDS.filter(f => reported(p, f));
            return (
              <div key={p} className="chart-cell">
                <h4 className="proj-block-title"><span className="series-name"><i style={{ background: seriesVar(p) }} />{providerLabel(p)}</span></h4>
                <div className="utable-wrap">
                  <table className="utable compact">
                    <thead><tr><th scope="col">Day</th>{cols.map(f => <th key={f} scope="col" className="num" title={FIELD_TIP[f]}>{FIELD_HEAD[f]}</th>)}</tr></thead>
                    <tbody>{dayList.map(d => <tr key={d}><td>{longDay(d)}</td>{cols.map(f => { const v = value(p, d, f); return <td key={f} className="num">{v === null ? <span className="hint">—</span> : nf.format(v)}</td>; })}</tr>)}</tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="chart-grid">
          {providers.map(p => (
            <div key={p} className="chart-cell">
              <h4 className="proj-block-title"><span className="series-name"><i style={{ background: seriesVar(p) }} />{providerLabel(p)}</span></h4>
              {reported(p, active)
                ? <ProviderDayChart provider={p} field={active} days={days} dayList={dayList} value={d => value(p, d, active)} />
                : <p className="chart-empty">{FIELD_LABEL[active].charAt(0).toUpperCase() + FIELD_LABEL[active].slice(1)}: not reported by {providerLabel(p)} in this period.</p>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** One provider, one token type, its own y-axis. A day with no request (or no report) has no bar. */
function ProviderDayChart({ provider, field, days, dayList, value }: {
  provider: ProviderId; field: ChartField; days: number; dayList: string[]; value: (day: string) => number | null;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(320);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const vals = dayList.map(d => value(d));
  const nice = niceMax(Math.max(1, ...vals.map(v => v ?? 0)));
  const H = 140, padL = 44, padB = 22, padT = 8;
  const plotW = Math.max(60, width - padL - 4);
  const step = plotW / dayList.length;
  const barW = Math.max(3, Math.min(24, step * 0.62));
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / nice);
  const ticks = [0, nice / 2, nice];
  const labelEvery = days <= 7 ? 1 : days <= 14 ? 2 : 7;
  const name = `${providerLabel(provider)} ${FIELD_LABEL[field]} tokens per day`;
  return (
    <div className="chart-wrap" ref={wrap} onMouseLeave={() => setHover(null)}>
      <svg width={width} height={H} role="img" aria-label={`${name}, last ${days} days`}>
        {ticks.map(t => (
          <g key={t}>
            <line x1={padL} x2={width - 4} y1={y(t)} y2={y(t)} className="grid" />
            <text x={padL - 6} y={y(t) + 4} textAnchor="end" className="axis">{t === 0 ? '0' : compact.format(t)}</text>
          </g>
        ))}
        {dayList.map((d, i) => {
          const v = vals[i];
          const cx0 = padL + step * i + (step - barW) / 2;
          const h = v ? Math.max(1, y(0) - y(v)) : 0;
          return (
            <g key={d}>
              {v ? <path d={roundedTop(cx0, y(0) - h, barW, h, Math.min(4, h / 2, barW / 2))} fill={seriesVar(provider)} /> : null}
              {i % labelEvery === 0 && <text x={cx0 + barW / 2} y={H - 6} textAnchor="middle" className="axis">{shortDay(d, days)}</text>}
              <rect x={padL + step * i} y={padT} width={step} height={H - padT - padB} fill="transparent" onMouseEnter={() => setHover(i)} tabIndex={-1} />
              {hover === i && <line x1={cx0 + barW / 2} x2={cx0 + barW / 2} y1={padT} y2={H - padB} className="crosshair" />}
            </g>
          );
        })}
      </svg>
      {hover != null && (
        <div className="chart-tip" role="status" style={{ left: (() => {
          const centre = padL + step * hover + step / 2, tipW = 190;
          return centre + barW / 2 + 8 + tipW <= width ? centre + barW / 2 + 8 : Math.max(0, centre - barW / 2 - 8 - tipW);
        })() }}>
          <strong>{longDay(dayList[hover])}</strong>
          <span><i style={{ background: seriesVar(provider) }} />{FIELD_HEAD[field]} <b>{vals[hover] === null ? '—' : nf.format(vals[hover]!)}</b></span>
        </div>
      )}
    </div>
  );
}

function roundedTop(x: number, y: number, w: number, h: number, r: number) {
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
/** Axis maximum rounded up to 1, 2 or 5 × 10^n. */
function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map(m => m * p).find(m => m >= v) ?? v;
}
const shortDay = (d: string, days: number) => {
  const dt = new Date(d + 'T00:00:00Z');
  return days <= 7 ? dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) : dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};
const longDay = (d: string) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
