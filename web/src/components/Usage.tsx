// Usage dashboard (app-wide) and the header usage meter.
// Everything shown comes from the server: plan limits are provider-reported (read from the owner's Claude Code and Codex
// logins, and the OpenRouter key); consumption is measured by the app from recorded runs. Nothing is projected or estimated.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { closeUsage, openUsage, refreshUsageNow, setUsageDays, useStore } from '../store.ts';
import type { LimitWindow, LimitsSnapshot, OpenRouterUsage, ProviderId, RecentRun, UsageSums, UsageView } from '../types.ts';
import { LIMIT_RESET_LABEL, providerLabel, usd } from '../lib.ts';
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

export function UsageDashboard({ onProviders }: { onProviders: () => void }) {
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
            <section aria-labelledby="limits-h">
              <h2 id="limits-h" className="usage-h">Plan limits <span className="usage-h-note">reported by each provider</span></h2>
              <div className="usage-cards">
                <LimitsCard provider="claude-cli" title="Claude" from="from Claude Code" snap={usage.limits.claude} now={now}
                  busy={busy === 'claude'} onRefresh={() => void refresh('claude')} />
                <LimitsCard provider="chatgpt" title="ChatGPT" from="from your Codex login" snap={usage.limits.chatgpt} now={now}
                  busy={busy === 'chatgpt'} onRefresh={() => void refresh('chatgpt')} />
                <OpenRouterCard snap={usage.limits.openrouter} now={now} busy={busy === 'openrouter'}
                  onRefresh={() => void refresh('openrouter')} onProviders={onProviders} />
              </div>
            </section>
            <Consumption usage={usage} days={days} />
          </div>
        )}
      </div>
    </main>
  );
}

function CardHead({ title, from, note, fetchedAt, now, busy, onRefresh, extra }: {
  title: string; from: string; note?: string; fetchedAt?: string; now: number; busy: boolean; onRefresh: () => void; extra?: ReactNode;
}) {
  return (
    <header className="ucard-head">
      <div className="ucard-title"><h3>{title}</h3>{extra}</div>
      <div className="ucard-meta">
        <span>{from}</span>
        {fetchedAt && <span title={new Date(fetchedAt).toLocaleString()}>updated {span(now - Date.parse(fetchedAt))} ago</span>}
        <IconButton label={`Refresh ${title}`} icon="retry" size="sm" onClick={onRefresh} disabled={busy} />
      </div>
      {note && <p className="ucard-note">{note}</p>}
    </header>
  );
}

function LimitsCard({ provider, title, from, snap, now, busy, onRefresh }: {
  provider: ProviderId; title: string; from: string; snap?: LimitsSnapshot; now: number; busy: boolean; onRefresh: () => void;
}) {
  const extra = snap?.extra as Record<string, unknown> | null | undefined;
  return (
    <article className="ucard" aria-label={`${title} plan limits`}>
      <CardHead title={title} from={from} fetchedAt={snap?.fetchedAt}
        note={provider === 'chatgpt' ? 'From your Codex login. OpenAI states Sign in with ChatGPT apps draw on this same plan usage.' : undefined} now={now} busy={busy} onRefresh={onRefresh}
        extra={snap?.plan ? <span className="ucard-plan">{snap.plan.charAt(0).toUpperCase() + snap.plan.slice(1)} plan</span> : undefined} />
      {!snap && <p className="hint">Not available{provider === 'chatgpt' ? ' — limits are read through your local Codex login.' : '.'}</p>}
      {snap?.error && <p className="ucard-error" role="status">{snap.error}</p>}
      {snap && !snap.error && snap.windows.length === 0 && <p className="hint">No limit windows were reported.</p>}
      {snap && snap.windows.length > 0 && (
        <ul className="limit-list">
          {snap.windows.map(w => <LimitBar key={w.key} w={w} now={now} />)}
        </ul>
      )}
      {provider === 'claude-cli' && extra && 'is_enabled' in extra && (
        <p className="ucard-foot">Paid extra usage: <strong>{extra.is_enabled ? 'on' : 'off'}</strong></p>
      )}
      {provider === 'chatgpt' && extra && <ChatGptExtra extra={extra} />}
    </article>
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
  return (
    <div className="ucard-foot">
      {reached && <p><Status kind="error" dot>Limit reached</Status> <span className="hint">{reached.replace(/_/g, ' ')}</span></p>}
      {allowed === false && <p><Status kind="error" dot>Included usage is not available right now</Status></p>}
      {credits && (
        <p>Credits: <strong>{credits.unlimited ? 'unlimited' : credits.hasCredits ? (credits.balance ? `balance ${credits.balance}` : 'available') : 'none'}</strong></p>
      )}
    </div>
  );
}

function OpenRouterCard({ snap, now, busy, onRefresh, onProviders }: {
  snap?: OpenRouterUsage; now: number; busy: boolean; onRefresh: () => void; onProviders: () => void;
}) {
  const k = snap?.key;
  return (
    <article className="ucard" aria-label="OpenRouter usage">
      <CardHead title="OpenRouter" from="from OpenRouter" fetchedAt={snap?.fetchedAt} now={now} busy={busy} onRefresh={onRefresh}
        extra={k?.label ? <span className="ucard-plan">{k.label}</span> : undefined} />
      {!snap && <p className="hint">Not available.</p>}
      {snap && !snap.configured && (
        <div className="ucard-empty">
          <p className="hint">Optional. Add an API key to use OpenRouter models and see your key's spending here.</p>
          <Button size="sm" onClick={onProviders}>Add an API key</Button>
        </div>
      )}
      {snap?.error && <p className="ucard-error" role="status">{snap.error}</p>}
      {k && (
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
          {snap?.credits ? (
            <p className="ucard-foot">Account credits: <strong>{usd(snap.credits.totalCredits)}</strong> purchased · <strong>{usd(snap.credits.totalUsage)}</strong> used</p>
          ) : (
            <p className="ucard-foot hint">Add a management key in Providers to see your total credit balance.</p>
          )}
        </>
      )}
    </article>
  );
}

// ---------------------------------------------------------------------------------------------- consumption (measured)

/** Fixed series order and colour slots (colour follows the provider, never its rank). */
const SERIES: ProviderId[] = ['claude-cli', 'chatgpt', 'openrouter', 'fake'];
const seriesVar = (p: ProviderId) => `var(--series-${SERIES.indexOf(p) + 1})`;
const total = (r: Pick<UsageSums, 'input' | 'output'>) => (r.input ?? 0) + (r.output ?? 0);

function Consumption({ usage, days }: { usage: UsageView; days: 7 | 30 }) {
  const c = usage.consumption;
  const providers = SERIES.filter(p => c.byProvider.some(r => r.provider === p));
  const hasCost = c.byProvider.some(r => r.costUsd != null);
  return (
    <section aria-labelledby="cons-h" className="consumption">
      <div className="usage-h-row">
        <h2 id="cons-h" className="usage-h">Consumption <span className="usage-h-note">measured by the app · token counts reported with each reply</span></h2>
        <Segmented label="Range" value={String(days) as '7' | '30'} onChange={v => setUsageDays(Number(v) as 7 | 30)}
          options={[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }]} />
      </div>
      {c.byProvider.length === 0 ? (
        <p className="hint">No model requests in the last {days} days.</p>
      ) : (
        <>
          <DayChart rows={c.byDay} since={c.since} days={days} providers={providers} />
          <div className="usage-tables">
            <UsageTable title="By provider and model" rows={c.byModel} hasCost={hasCost}
              first={[{ head: 'Provider', cell: r => <span className="series-name"><i style={{ background: seriesVar(r.provider) }} />{providerLabel(r.provider)}</span> },
                { head: 'Model', cell: r => <code>{r.model}</code> }]} />
            <UsageTable title="By project" rows={c.byProject} hasCost={hasCost}
              first={[{ head: 'Project', cell: r => r.project }, { head: 'Provider', cell: r => providerLabel(r.provider) }]} />
          </div>
          <RecentTable rows={c.recent} />
        </>
      )}
    </section>
  );
}

type Col<R> = { head: string; cell: (r: R) => ReactNode };
function UsageTable<R extends UsageSums>({ title, rows, first, hasCost }: { title: string; rows: R[]; first: Col<R>[]; hasCost: boolean }) {
  return (
    <div className="utable-wrap">
      <h3 className="utable-title">{title}</h3>
      <table className="utable">
        <thead><tr>{first.map(c => <th key={c.head} scope="col">{c.head}</th>)}
          <th scope="col" className="num">Requests</th><th scope="col" className="num">Input</th><th scope="col" className="num">Output</th>
          <th scope="col" className="num">Cached</th>{hasCost && <th scope="col" className="num">Cost</th>}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{first.map(c => <td key={c.head}>{c.cell(r)}</td>)}
              <td className="num">{nf.format(r.runs)}</td><td className="num" title={nf.format(r.input)}>{tokens(r.input)}</td>
              <td className="num" title={nf.format(r.output)}>{tokens(r.output)}</td><td className="num" title={nf.format(r.cached)}>{tokens(r.cached)}</td>
              {hasCost && <td className="num">{r.costUsd != null ? usd(r.costUsd) : '—'}</td>}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecentTable({ rows }: { rows: RecentRun[] }) {
  return (
    <div className="utable-wrap">
      <h3 className="utable-title">Recent requests</h3>
      <table className="utable">
        <thead><tr><th scope="col">Time</th><th scope="col">Project</th><th scope="col">Participant</th><th scope="col">Model</th>
          <th scope="col">Effort</th><th scope="col" className="num">In</th><th scope="col" className="num">Out</th><th scope="col" className="num">Cost</th>
          <th scope="col">Status</th></tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id}>
              <td title={new Date(r.createdAt).toLocaleString()}>{when(r.createdAt)}</td>
              <td>{r.project}</td>
              <td>{r.participant ?? '—'}{r.automatic ? <span className="hint"> · auto</span> : null}</td>
              <td><span className="series-name"><i style={{ background: seriesVar(r.provider) }} /><code>{r.model}</code></span></td>
              <td>{r.effort ?? '—'}</td>
              <td className="num" title={nf.format(r.input)}>{tokens(r.input)}</td>
              <td className="num" title={nf.format(r.output)}>{tokens(r.output)}</td>
              <td className="num">{r.costUsd != null ? usd(r.costUsd) : '—'}</td>
              <td>{r.status === 'done' ? 'done' : <Status kind={r.status === 'failed' ? 'error' : 'neutral'}>{r.status}</Status>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Daily tokens (input + output), stacked by provider. One axis, fixed series order, legend + hover; the tables are the table view. */
function DayChart({ rows, since, days, providers }: { rows: UsageView['consumption']['byDay']; since: string; days: number; providers: ProviderId[] }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  // Explicit day range: every calendar day from the server's `since` (UTC days, as stored) to today.
  const dayList = useMemo(() => {
    const out: string[] = [];
    const start = new Date(since.slice(0, 10) + 'T00:00:00Z');
    for (let i = 1; i <= days; i++) out.push(new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10));
    return out;
  }, [since, days]);
  const val = (day: string, p: ProviderId) => { const r = rows.find(x => x.day === day && x.provider === p); return r ? total(r) : 0; };
  const max = Math.max(1, ...dayList.map(d => providers.reduce((n, p) => n + val(d, p), 0)));
  const nice = niceMax(max);
  const H = 168, padL = 48, padB = 22, padT = 8;
  const plotW = Math.max(100, width - padL - 4);
  const step = plotW / dayList.length;
  const barW = Math.max(4, Math.min(28, step * 0.62));
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / nice);
  const ticks = [0, nice / 2, nice];
  const labelEvery = days <= 7 ? 1 : 5;
  return (
    <div className="day-chart">
      <div className="chart-top">
        <h3 className="utable-title">Tokens per day</h3>
        <ul className="legend" aria-label="Series">
          {providers.map(p => <li key={p}><i style={{ background: seriesVar(p) }} />{providerLabel(p)}</li>)}
        </ul>
        <Button variant="link" size="sm" onClick={() => setShowTable(v => !v)}>{showTable ? 'Hide table' : 'Show as table'}</Button>
      </div>
      <div className="chart-wrap" ref={wrap} onMouseLeave={() => setHover(null)}>
        <svg width={width} height={H} role="img" aria-label={`Tokens per day for the last ${days} days, by provider`}>
          {ticks.map(t => (
            <g key={t}>
              <line x1={padL} x2={width - 4} y1={y(t)} y2={y(t)} className="grid" />
              <text x={padL - 6} y={y(t) + 4} textAnchor="end" className="axis">{t === 0 ? '0' : compact.format(t)}</text>
            </g>
          ))}
          {dayList.map((d, i) => {
            const cx0 = padL + step * i + (step - barW) / 2;
            let acc = 0;
            const present = providers.filter(p => val(d, p) > 0);
            return (
              <g key={d}>
                {present.map((p, j) => {
                  const v = val(d, p);
                  const top = y(acc + v), bottom = y(acc);
                  acc += v;
                  const isTop = j === present.length - 1;
                  // 2px surface gap between stacked segments; rounded data-end only on the top segment.
                  const h = Math.max(1, bottom - top - (j > 0 ? 2 : 0));
                  return isTop
                    ? <path key={p} d={roundedTop(cx0, top, barW, h, Math.min(4, h / 2, barW / 2))} fill={seriesVar(p)} />
                    : <rect key={p} x={cx0} y={top} width={barW} height={h} fill={seriesVar(p)} />;
                })}
                {i % labelEvery === 0 && <text x={cx0 + barW / 2} y={H - 6} textAnchor="middle" className="axis">{shortDay(d, days)}</text>}
                {/* Hit target wider than the mark. */}
                <rect x={padL + step * i} y={padT} width={step} height={H - padT - padB} fill="transparent"
                  onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={-1} />
                {hover === i && <line x1={cx0 + barW / 2} x2={cx0 + barW / 2} y1={padT} y2={H - padB} className="crosshair" />}
              </g>
            );
          })}
        </svg>
        {hover != null && (
          <div className="chart-tip" role="status" style={{ left: (() => {
            // Beside the hovered bar, never over it: right of the bar, or left of it when there is no room.
            const centre = padL + step * hover + step / 2, tipW = 190;
            return centre + barW / 2 + 8 + tipW <= width ? centre + barW / 2 + 8 : Math.max(0, centre - barW / 2 - 8 - tipW);
          })() }}>
            <strong>{longDay(dayList[hover])}</strong>
            {providers.map(p => <span key={p}><i style={{ background: seriesVar(p) }} />{providerLabel(p)} <b>{nf.format(val(dayList[hover], p))}</b></span>)}
          </div>
        )}
      </div>
      {showTable && (
        <table className="utable compact">
          <thead><tr><th scope="col">Day</th>{providers.map(p => <th key={p} scope="col" className="num">{providerLabel(p)}</th>)}</tr></thead>
          <tbody>{dayList.map(d => <tr key={d}><td>{longDay(d)}</td>{providers.map(p => <td key={p} className="num">{nf.format(val(d, p))}</td>)}</tr>)}</tbody>
        </table>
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
