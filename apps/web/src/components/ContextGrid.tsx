import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  Archive,
  BookOpen,
  Cpu,
  GitBranch,
  Info,
  MessageSquare,
  Pin,
  PinOff,
  RefreshCw,
  Scissors,
  Search,
  Shield,
  Sparkles,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { prunableItems, type ContextCategory, type ContextSnapshot, type HandoffPreview } from '#shared';
import { api } from '../api.ts';
import { fillColor } from '../shell/contextFill.ts';
import { FamilyIcon, PROVIDER_FAMILY } from './BrandIcons.tsx';
import { Badge, Button, Field, Input, Notice, cn, focusRing } from './ui/index.ts';

export const CATEGORY_META: Record<ContextCategory, { label: string; color: string; Icon: LucideIcon }> = {
  system: { label: 'System & Rules', color: 'var(--info)', Icon: Shield },
  blueprint: { label: 'Blueprint & Memory', color: 'var(--approved)', Icon: BookOpen },
  task: { label: 'Active Task', color: 'var(--cyan)', Icon: GitBranch },
  conversation: { label: 'Conversation', color: 'var(--merged)', Icon: MessageSquare },
  tools: { label: 'Tools & File Reads', color: 'var(--draft)', Icon: Wrench },
  free: { label: 'Free Headroom', color: 'var(--ink-3)', Icon: Sparkles },
};

/** A cell of the window the agent reported in use beyond what the ledger recorded: the CLI's own context. */
const AGENT_CELL = { label: "CLI's own context (tools, history, its prompt)", color: 'var(--ink-2)', Icon: Cpu } as const;
type Cell = ContextCategory | 'agent';
const cellMeta = (cell: Cell) => (cell === 'agent' ? AGENT_CELL : CATEGORY_META[cell]);

function tint(color: string, pct: number): string {
  return `color-mix(in oklab, ${color} ${pct}%, transparent)`;
}

export function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/**
 * Vault Inspector drawer: reads vaulted raw tool output straight from the ContextVault
 * (`POST /api/projects/:id/vault/query`) by search term or line range, so nothing
 * has to re-enter the model's context window just to be looked at.
 */
function VaultInspector({
  projectId,
  sessionId,
  handle,
  label,
  onClose,
}: {
  projectId: string;
  /** Whose context this is: a side chat's output is only there for its own sessions. */
  sessionId: string;
  handle: string;
  label: string;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [startLine, setStartLine] = useState('');
  const [endLine, setEndLine] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function run(input: { query?: string; startLine?: number; endLine?: number }) {
    setLoading(true);
    setError(null);
    try {
      const res = await api.queryVault(projectId, { handle, sessionId, ...input });
      setResult(res.result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  // Open on the first lines so the drawer is never empty.
  useEffect(() => {
    void run({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handle]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function parseLine(raw: string): number | undefined | null {
    if (raw.trim() === '') return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const start = parseLine(startLine);
    const end = parseLine(endLine);
    if (start === null || end === null) {
      setError('Line numbers must be whole numbers of 1 or more.');
      return;
    }
    if (start !== undefined && end !== undefined && end < start) {
      setError('End line must be on or after the start line.');
      return;
    }
    const term = query.trim();
    if (term) {
      void run({ query: term });
    } else {
      void run({ startLine: start, endLine: end });
    }
  }

  return (
    <aside
      role="dialog"
      aria-label={`Vault inspector for ${handle}`}
      className="absolute inset-y-0 right-0 z-30 flex w-[480px] max-w-full flex-col border-l border-[var(--line-strong)] bg-[var(--surface-elevated)] shadow-[var(--shadow-pop)]"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--line)] px-4">
        <div className="flex min-w-0 items-center gap-2 text-[13px]">
          <Archive className="size-3.5 shrink-0 text-[var(--draft)]" />
          <span className="font-medium">Vault Inspector</span>
          <span className="truncate font-mono text-xs text-[var(--ink-3)]">{handle}</span>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close vault inspector">
          <X />
        </Button>
      </div>
      <div className="border-b border-[var(--line)] px-4 py-3">
        <div className="mb-3 truncate text-xs text-[var(--ink-3)]">{label} · raw output stays out of the model window</div>
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <Field label="Search term" className="min-w-[150px] flex-1">
            <Input mono value={query} onChange={(e) => setQuery(e.target.value)} placeholder="error, FAIL, TypeError" />
          </Field>
          <Field label="From" className="w-16">
            <Input mono value={startLine} onChange={(e) => setStartLine(e.target.value)} inputMode="numeric" placeholder="1" disabled={query.trim() !== ''} />
          </Field>
          <Field label="To" className="w-16">
            <Input mono value={endLine} onChange={(e) => setEndLine(e.target.value)} inputMode="numeric" placeholder="80" disabled={query.trim() !== ''} />
          </Field>
          <Button type="submit" variant="primary" disabled={loading}>
            <Search />
            {query.trim() ? 'Search' : 'Read'}
          </Button>
        </form>
        {error && (
          <Notice tone="danger" role="alert" className="mt-3">
            <span>{error}</span>
          </Notice>
        )}
      </div>
      <pre
        aria-busy={loading}
        className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words bg-[var(--canvas)] px-4 py-3 font-mono text-[11.5px] leading-[1.6] text-[var(--ink-2)]"
      >
        {loading && result === null ? 'Reading vault…' : (result ?? '')}
      </pre>
    </aside>
  );
}

/**
 * Claude-Code-style /context workspace for one session: a 10×10 fill grid with category legend,
 * pin/prune controls (API · Full Control), Prune Stale, deterministic "Compile, Don't Compact" handoff,
 * and the Vault Inspector drawer.
 */
export function ContextGrid({
  snapshot,
  onChange,
  renderHeader,
}: {
  snapshot: ContextSnapshot;
  onChange: (next: ContextSnapshot) => void;
  /** Renders the header that holds this grid's actions (Prune Stale, Fresh Handoff): the view header, or the panel's bar. */
  renderHeader: (actions: ReactNode) => ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [handoffPreview, setHandoffPreview] = useState<HandoffPreview | null>(null);
  const [inspectedItemId, setInspectedItemId] = useState<string | null>(null);
  const inspectedItem = snapshot.items.find((i) => i.id === inspectedItemId && i.vaultHandle) ?? null;
  const family = PROVIDER_FAMILY[snapshot.provider];

  const reported = snapshot.usageSource === 'reported';
  // 100 cells (10×10), each 1% of the model window: the ledger's categories, then (when the agent reported its use) the
  // rest of what it reported, which is its own context.
  // When reported, the CLI's figure is the fill: the ledger's categories never show more of it than that.
  const windowTokens = Math.max(1, snapshot.modelWindow);
  const usedCells = reported ? Math.max(0, Math.min(100, Math.round(snapshot.fillRatio * 100))) : 100;
  const cells: Cell[] = [];
  for (const cat of snapshot.categories) {
    if (cat.category === 'free') continue;
    const count = cat.tokens > 0 ? Math.max(1, Math.round((cat.tokens / windowTokens) * 100)) : 0;
    for (let i = 0; i < count && cells.length < usedCells; i++) cells.push(cat.category);
  }
  const agentCells = reported ? Math.max(0, usedCells - cells.length) : 0;
  for (let i = 0; i < agentCells; i++) cells.push('agent');
  while (cells.length < 100) cells.push('free');
  // The tokens of the CLI's own context: what it reported in use beyond what the ledger recorded.
  const ledgerTokens = snapshot.categories.reduce((sum, c) => (c.category === 'free' ? sum : sum + c.tokens), 0);
  const agentTokens = Math.max(0, snapshot.usedTokens - ledgerTokens);
  const thresholdCell = Math.round(snapshot.handoffThreshold * 100);

  async function guarded(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const handlePin = (itemId: string, pinned: boolean) =>
    guarded(async () => {
      const res = await api.pinContextItem(snapshot.sessionId, itemId, pinned);
      onChange(res.snapshot);
    });

  const handlePruneItem = (itemId: string) =>
    guarded(async () => {
      const res = await api.pruneContextItem(snapshot.sessionId, itemId);
      onChange(res.snapshot);
      setStatus({ ok: true, text: `Pruned item · freed ${fmtTokens(res.tokensSaved)} tokens` });
    });

  const handleEpochPrune = () =>
    guarded(async () => {
      const res = await api.runEpochPrune(snapshot.sessionId);
      onChange(res.snapshot);
      setStatus({
        ok: true,
        text:
          res.prunedItemIds.length > 0
            ? `Pruned stale context · freed ${fmtTokens(res.tokensSaved)} tokens across ${res.prunedItemIds.length} stale item(s)`
            : 'Context is already clean — no superseded reads or stale tool outputs to prune.',
      });
    });

  const handlePreviewHandoff = () =>
    guarded(async () => {
      const res = await api.previewHandoff(snapshot.sessionId);
      setHandoffPreview(res.preview);
    });

  const handleRotate = () =>
    guarded(async () => {
      const res = await api.rotateHandoff(snapshot.sessionId);
      setHandoffPreview(null);
      onChange(res.snapshot);
      setStatus({ ok: true, text: `Fresh handoff → Epoch ${res.preview.toEpoch} · saved ${fmtTokens(res.preview.tokensSaved)} tokens` });
    });

  const pct = snapshot.fillRatio * 100;
  const cli = snapshot.tier === 'managed_cli';
  const prunable = snapshot.canSurgicalPrune && prunableItems(snapshot.items).length > 0;
  const pruneNoteId = `prune-note-${snapshot.sessionId}`;

  return (
    <div className="@container relative flex h-full min-h-0 flex-col">
      {renderHeader(
        <>
          {snapshot.canSurgicalPrune && (
            <Button
              size="sm"
              disabled={busy || !prunable}
              aria-describedby={prunable ? undefined : pruneNoteId}
              title={prunable ? 'Fold superseded file reads and stale tool outputs into vault pointers' : undefined}
              onClick={() => void handleEpochPrune()}
            >
              <Scissors />
              Prune Stale
            </Button>
          )}
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void handlePreviewHandoff()} title="Compile a fresh handoff brief from SQLite">
            <RefreshCw />
            Fresh Handoff
          </Button>
        </>,
      )}

      <div data-panel-scroll className="min-h-0 flex-1 overflow-y-auto">
        {/* Session summary */}
        <section className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3 border-b border-[var(--line)] px-6 py-5">
          <div>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-[28px] font-semibold leading-none tabular-nums" style={{ color: fillColor(snapshot) }}>
                {pct.toFixed(1)}%
              </span>
              <span className="font-mono text-xs text-[var(--ink-3)]">
                {fmtTokens(snapshot.usedTokens)} / {fmtTokens(snapshot.modelWindow)} tokens
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--ink-2)]">
              <FamilyIcon family={family} className="size-3.5" />
              <span className="font-mono">{snapshot.model}</span>
              <span className="text-[var(--ink-3)]">·</span>
              <Badge mono tone={snapshot.tier === 'owned' ? 'cyan' : 'neutral'}>
                {snapshot.tier === 'owned' ? 'API · Full Control' : 'CLI · Handoff Control'}
              </Badge>
              <Badge mono>
                Epoch {snapshot.epoch} · {snapshot.handoffCount} handoff{snapshot.handoffCount === 1 ? '' : 's'}
              </Badge>
              <Badge
                mono
                tone={reported ? 'cyan' : 'neutral'}
                title={
                  reported
                    ? `The CLI reported its context use and window after its last turn${snapshot.reportedAt ? ` (${new Date(snapshot.reportedAt).toLocaleString()})` : ''}.`
                    : 'No usage was reported: the figures are estimated from the items Assembly Line recorded.'
                }
              >
                {reported ? 'Reported by CLI' : 'Estimated from ledger'}
              </Badge>
            </div>
          </div>
          <div className="w-full max-w-[280px] text-[11px] text-[var(--ink-3)]">
            <div className="relative h-1.5 overflow-hidden rounded-full bg-[var(--sel-bg)]">
              <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, pct)}%`, background: fillColor(snapshot) }} />
              <div className="absolute inset-y-0 w-px bg-[var(--ink-2)]" style={{ left: `${thresholdCell}%` }} />
            </div>
            <div className="mt-1.5 flex justify-between font-mono">
              <span>0%</span>
              <span>auto-handoff at {thresholdCell}%</span>
            </div>
          </div>
        </section>

        {snapshot.canSurgicalPrune && !prunable && (
          <p id={pruneNoteId} className="border-b border-[var(--line)] px-6 py-2 text-[11px] text-[var(--ink-3)]">
            Prune Stale is off: no superseded file reads or stale tool outputs to fold yet.
          </p>
        )}

        {(cli || reported) && (
          <div className="border-b border-[var(--line)] px-6 py-3">
            <Notice>
              <Info className="mt-px" />
              {reported ? (
                <span>
                  The fill and the window are what the CLI reported after its last turn: {fmtTokens(snapshot.usedTokens)} of{' '}
                  {fmtTokens(snapshot.modelWindow)} tokens. They set when the next handoff happens. The categories are Assembly Line&apos;s
                  estimate (about 3.8 characters per token) of the items it recorded
                  {snapshot.ledgerTokens !== undefined ? `, ${fmtTokens(snapshot.ledgerTokens)} tokens` : ''}; the rest is the CLI&apos;s own
                  context.{cli ? ' Surgical pruning is not available for CLI sessions: Fresh Handoff starts a new epoch from a compiled brief.' : ''}
                </span>
              ) : (
                <span>
                  This is an estimate (about 3.8 characters per token) of the items Assembly Line has recorded for this session, such as its system
                  policy, briefs and replies, against the model&apos;s known window. The CLI did not report its own context use. Surgical pruning is
                  not available for CLI sessions: Fresh Handoff starts a new epoch from a compiled brief.
                </span>
              )}
            </Notice>
          </div>
        )}

        {status && (
          <div className="border-b border-[var(--line)] px-6 py-3">
            <Notice
              tone={status.ok ? 'neutral' : 'danger'}
              role={status.ok ? 'status' : 'alert'}
              action={
                <Button variant="ghost" size="sm" className="-my-1 h-6" onClick={() => setStatus(null)}>
                  Dismiss
                </Button>
              }
            >
              <span>{status.text}</span>
            </Notice>
          </div>
        )}

        {/* Compiled handoff preview */}
        {handoffPreview && (
          <section className="border-b border-[var(--line)] px-6 py-5">
            <div className="overflow-hidden rounded-lg border border-[var(--line-strong)]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--surface)] px-4 py-2.5">
                <div className="text-[13px] font-medium">
                  Fresh handoff · Epoch {handoffPreview.fromEpoch} → {handoffPreview.toEpoch}
                </div>
                <div className="font-mono text-xs text-[var(--approved)]">
                  ~{fmtTokens(handoffPreview.estimatedTokens)} tokens · saves {fmtTokens(handoffPreview.tokensSaved)}
                </div>
              </div>
              <p className="px-4 pt-3 text-xs leading-relaxed text-[var(--ink-2)]">
                Compile, don’t compact: a deterministic brief built straight from SQLite (Blueprint + Memory + Active Plan +{' '}
                {handoffPreview.pinnedItemCount} pinned items + {handoffPreview.vaultHandleCount} vault handles). No lossy LLM summary.
              </p>
              <pre className="mx-4 my-3 max-h-56 overflow-auto rounded-md bg-[var(--canvas)] p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--ink-2)]">
                {handoffPreview.compiledBrief}
              </pre>
              <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] px-4 py-2.5">
                <Button size="sm" variant="ghost" onClick={() => setHandoffPreview(null)}>
                  Cancel
                </Button>
                <Button size="sm" variant="positive" disabled={busy} onClick={() => void handleRotate()}>
                  Rotate Session Now
                </Button>
              </div>
            </div>
          </section>
        )}

        {/* 10×10 grid + legend */}
        <section className="grid grid-cols-1 items-start gap-x-10 gap-y-6 border-b border-[var(--line)] px-6 py-6 @2xl:grid-cols-[260px_minmax(0,1fr)]">
          <div>
            <div className="grid grid-cols-10 gap-[3px]" role="img" aria-label={`Context window ${pct.toFixed(0)}% full`}>
              {cells.map((cat, idx) => {
                const meta = cellMeta(cat);
                const isThreshold = idx === thresholdCell - 1;
                return (
                  <div
                    key={idx}
                    title={`${idx + 1}% · ${meta.label}${isThreshold ? ' · auto-handoff threshold' : ''}`}
                    className="flex aspect-square items-center justify-center rounded-[3px]"
                    style={{
                      background: cat === 'free' ? 'var(--surface-hover)' : tint(meta.color, 24),
                      boxShadow: isThreshold
                        ? 'inset 0 0 0 1.5px var(--draft)'
                        : cat === 'free'
                          ? 'inset 0 0 0 1px var(--line)'
                          : `inset 0 0 0 1px ${tint(meta.color, 45)}`,
                    }}
                  >
                    {cat !== 'free' && <meta.Icon className="size-2.5" style={{ color: meta.color }} aria-hidden />}
                  </div>
                );
              })}
            </div>
          </div>

          <ul className="divide-y divide-[var(--line)] border-y border-[var(--line)] text-xs">
            {snapshot.categories.map((stat) => {
              const meta = CATEGORY_META[stat.category];
              return (
                <li key={stat.category} className="grid grid-cols-[16px_minmax(0,1fr)_64px_44px] items-center gap-x-2.5 py-2">
                  <meta.Icon className="size-3.5" style={{ color: meta.color }} aria-hidden />
                  <span className="truncate text-[var(--ink)]">
                    {meta.label}
                    {stat.category !== 'free' && stat.itemCount > 0 && (
                      <span className="ml-1.5 text-[var(--ink-3)]">{stat.itemCount}</span>
                    )}
                  </span>
                  <span className="text-right font-mono tabular-nums text-[var(--ink-2)]">{fmtTokens(stat.tokens)}</span>
                  <span className="text-right font-mono tabular-nums text-[var(--ink-3)]">{stat.percentage}%</span>
                </li>
              );
            })}
            {agentCells > 0 && (
              <li className="grid grid-cols-[16px_minmax(0,1fr)_64px_44px] items-center gap-x-2.5 py-2">
                <AGENT_CELL.Icon className="size-3.5" style={{ color: AGENT_CELL.color }} aria-hidden />
                <span className="truncate text-[var(--ink)]">{AGENT_CELL.label}</span>
                <span className="text-right font-mono tabular-nums text-[var(--ink-2)]">{fmtTokens(agentTokens)}</span>
                <span className="text-right font-mono tabular-nums text-[var(--ink-3)]">
                  {Number(((agentTokens / windowTokens) * 100).toFixed(2))}%
                </span>
              </li>
            )}
          </ul>
        </section>

        {/* Window items */}
        <section className="px-6 py-5">
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">
            <span>Window items</span>
            <span className="font-mono font-normal normal-case">{snapshot.items.length}</span>
          </div>
          <ul className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
            {snapshot.items.map((item) => {
              const meta = CATEGORY_META[item.category];
              const inspecting = inspectedItemId === item.id;
              return (
                <li key={item.id} className="group flex items-center justify-between gap-3 py-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <meta.Icon className="size-3.5 shrink-0" style={{ color: meta.color }} aria-label={meta.label} />
                    <div className="min-w-0">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className={cn('truncate', item.pruned ? 'text-[var(--ink-3)] line-through' : 'font-medium text-[var(--ink)]')}>
                          {item.label}
                        </span>
                        {item.vaultHandle && (
                          <button
                            type="button"
                            title="Inspect vaulted raw output"
                            aria-pressed={inspecting}
                            onClick={() => setInspectedItemId((cur) => (cur === item.id ? null : item.id))}
                            className={cn(
                              'inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 font-mono text-[10.5px] transition-colors',
                              focusRing,
                              inspecting
                                ? 'bg-[var(--draft)] text-[var(--canvas)]'
                                : 'bg-[var(--draft-bg)] text-[var(--draft)] hover:bg-[color-mix(in_oklab,var(--draft-bg),var(--draft)_18%)]',
                            )}
                          >
                            <Archive className="size-2.5" />
                            {item.vaultHandle}
                          </button>
                        )}
                        {item.pinned && (
                          <Badge tone="info">
                            <Pin />
                            Pinned
                          </Badge>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-[var(--ink-3)]">{item.preview}</div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <span className="w-12 text-right font-mono text-[11px] tabular-nums text-[var(--ink-2)]">{fmtTokens(item.tokens)}</span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      title={item.pinned ? 'Unpin' : 'Pin across handoffs'}
                      aria-label={item.pinned ? 'Unpin' : 'Pin across handoffs'}
                      onClick={() => void handlePin(item.id, !item.pinned)}
                    >
                      {item.pinned ? <PinOff /> : <Pin />}
                    </Button>
                    {snapshot.canSurgicalPrune && !item.pruned && !item.pinned ? (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={busy}
                        title="Prune to vault pointer"
                        aria-label="Prune to vault pointer"
                        onClick={() => void handlePruneItem(item.id)}
                      >
                        <Scissors />
                      </Button>
                    ) : (
                      snapshot.canSurgicalPrune && <span aria-hidden className="w-7" />
                    )}
                  </div>
                </li>
              );
            })}
            {snapshot.items.length === 0 && (
              <li className="py-6 text-center text-xs text-[var(--ink-3)]">No context recorded in this epoch yet.</li>
            )}
          </ul>
        </section>
      </div>

      {inspectedItem?.vaultHandle && (
        <VaultInspector
          key={inspectedItem.vaultHandle}
          projectId={snapshot.projectId}
          sessionId={snapshot.sessionId}
          handle={inspectedItem.vaultHandle}
          label={inspectedItem.label}
          onClose={() => setInspectedItemId(null)}
        />
      )}
    </div>
  );
}
