import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, ArrowUp, ArrowUpRight, AtSign, Check, ChevronDown, ChevronRight, Lock, PanelRight, Plus, Sparkles } from 'lucide-react';
import {
  RailUpdateMetaSchema,
  type ArchitectureDraft,
  type BlueprintDoc,
  type InboxItem,
  type Initiative,
  type InitiativePhase,
  type InitiativePlanPatch,
  type InitiativeStatus,
  type MockupScreen,
  type Project,
  type ProviderKind,
  type StudioMessage,
  type TurnReceipt,
  type RailUpdateMeta,
} from '#shared';
import { api } from '../../api.ts';
import { ActorIcon, FamilyIcon, PROVIDER_FAMILY, actorFamily, familyOfProvider, formatActor } from '../BrandIcons.tsx';
import { Modal, ModalFooter } from '../Modal.tsx';
import {
  BackButton,
  Badge,
  Breadcrumb,
  Button,
  EmptyState,
  Field,
  Input,
  Switch,
  Textarea,
  Tooltip,
  cn,
  focusRing,
  type Tone,
} from '../ui/index.ts';
import { ErrorNotice, ListRow, Md, relativeTime, useGuarded, useNarrowDetail, useReveal, type Reveal } from './common.tsx';
import { StudioPlanRail, railTabFor, type AskTarget, type RailTab } from './StudioPlanRail.tsx';

type Target = 'pm' | 'architect' | 'designer';
const TARGETS: Target[] = ['pm', 'architect', 'designer'];

export const INITIATIVE_STATUS: Record<InitiativeStatus, { label: string; tone: Tone }> = {
  framing: { label: 'Framing', tone: 'neutral' },
  challenged: { label: 'Challenged', tone: 'draft' },
  approved: { label: 'Approved', tone: 'approved' },
  in_build: { label: 'In build', tone: 'info' },
  shipped: { label: 'Shipped', tone: 'merged' },
};

const PHASES: InitiativePhase[] = ['scope', 'architecture', 'design', 'build'];

const PHASE_LABEL: Record<InitiativePhase, string> = { scope: 'Scope', architecture: 'Architecture', design: 'UI/UX', build: 'Build' };

function wideScreen(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(min-width: 1280px)').matches;
}

/** Explicit reachability: each phase opens once the previous one produced its artifact; Build only via Approve. */
function phaseBlocker(ini: Initiative, phase: InitiativePhase): string | null {
  if (ini.phase === 'build') return 'Approved and in Build · the plan is locked';
  if (phase === ini.phase) return null;
  switch (phase) {
    case 'scope':
      return null;
    case 'architecture':
      return ini.scopeBrief || ini.architectureDraft ? null : 'Draft Scope first';
    case 'design':
      if (!ini.hasUi) return 'Turn on Has UI first';
      return ini.architectureDraft ? null : 'Draft Architecture first';
    case 'build':
      return 'Enter Build through Approve';
  }
}

// ---------------------------------------------------------------------------
// Model naming for pre-flight call transparency (mirrors the server's role resolution)
// ---------------------------------------------------------------------------

type RoleCfg = { provider: ProviderKind; model: string };

function roleCfg(project: Project, role: string): RoleCfg | null {
  return project.settings.roles?.[role] ?? null;
}

function describeCfg(cfg: RoleCfg | null): string {
  return cfg ? `${cfg.provider} · ${cfg.model}` : 'simulator (no model configured)';
}

/** The Second Opinion model: the first configured role outside the Architect's family, else the Architect itself. */
function secondOpinionCfg(project: Project): { cfg: RoleCfg | null; crossFamily: boolean } {
  const lead = roleCfg(project, 'architect');
  const leadFamily = lead ? PROVIDER_FAMILY[lead.provider] : 'fake';
  for (const key of ['architect', 'reviewer', 'pm', 'designer']) {
    const cfg = roleCfg(project, key);
    if (cfg && PROVIDER_FAMILY[cfg.provider] !== leadFamily) return { cfg, crossFamily: PROVIDER_FAMILY[cfg.provider] !== 'fake' };
  }
  return { cfg: lead, crossFamily: false };
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

function readReceipt(meta: Record<string, unknown>): TurnReceipt | null {
  const r = meta.receipt as Partial<TurnReceipt> | undefined;
  if (!r || typeof r !== 'object') return null;
  if (typeof r.model !== 'string' || typeof r.provider !== 'string' || typeof r.sessionId !== 'string') return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    provider: r.provider,
    model: r.model,
    tier: r.tier === 'owned' ? 'owned' : 'managed_cli',
    sessionId: r.sessionId,
    inputTokens: num(r.inputTokens),
    outputTokens: num(r.outputTokens),
    cacheReadTokens: num(r.cacheReadTokens),
    costUsd: num(r.costUsd),
    durationMs: num(r.durationMs),
    toolsUsed: Array.isArray(r.toolsUsed) ? r.toolsUsed.filter((t): t is string => typeof t === 'string') : [],
    ...(typeof r.note === 'string' && r.note ? { note: r.note } : {}),
  };
}

function fmtTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
}

function fmtCost(usd: number): string {
  return usd >= 0.01 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function StudioView({
  project,
  initiatives,
  inbox,
  docs,
  mockups,
  onRefresh,
  onGoToPlan,
  onOpenContextSession,
  onOpenBlueprint,
  listOpen = true,
  reveal,
}: {
  project: Project;
  initiatives: Initiative[];
  /** Open Inbox items (a change signal for this initiative's decisions). */
  inbox: InboxItem[];
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  onRefresh: () => void;
  onGoToPlan: () => void;
  /** Switches to the Context space with this agent session selected. */
  onOpenContextSession: (sessionId: string) => void;
  /** Switches to Blueprint with this doc selected. */
  onOpenBlueprint: (docId: string) => void;
  /** Whether the initiatives rail shows beside the thread at `lg`+ (⌘B). */
  listOpen?: boolean;
  /** Initiative to select (Command Palette). */
  reveal?: Reveal | null;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(initiatives[0]?.id ?? null);
  const [messages, setMessages] = useState<StudioMessage[]>([]);
  const [decisions, setDecisions] = useState<InboxItem[]>([]);
  const [railOpen, setRailOpen] = useState(wideScreen);
  const [railTab, setRailTab] = useState<RailTab>('scope');
  const [newOpen, setNewOpen] = useState(false);
  const [pending, setPending] = useState<{ text?: string; targets: Target[]; label: string } | null>(null);
  const [secondOpinion, setSecondOpinion] = useState(false);
  const [prefill, setPrefill] = useState<{ text: string; target: Target; seq: number } | null>(null);
  const [preview, setPreview] = useState<{ mockup: MockupScreen; url: string } | null>(null);
  /** Latest initiative from our own writes (optimistic or server echo), until the shell's list catches up. */
  const [fresh, setFresh] = useState<Initiative | null>(null);
  const { busy, error, setError, run } = useGuarded();
  const narrow = useNarrowDetail(listOpen);
  useReveal(reveal, (id) => {
    setSelectedId(id);
    narrow.open();
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const writeQueue = useRef<Promise<unknown>>(Promise.resolve());
  const editSeq = useRef(0);

  const base = initiatives.find((i) => i.id === selectedId) ?? initiatives[0] ?? null;
  const selected = base && fresh && fresh.id === base.id && fresh.updatedAt >= base.updatedAt ? fresh : base;
  const inboxSignal = inbox.map((i) => i.id).join(',');

  useEffect(() => {
    if (!base) {
      setMessages([]);
      return;
    }
    api.getInitiative(base.id).then((r) => setMessages(r.messages)).catch(() => {});
  }, [base?.id, base?.updatedAt]);

  useEffect(() => {
    if (!base) {
      setDecisions([]);
      return;
    }
    let live = true;
    api
      .listInbox(project.id, true)
      .then((r) => {
        if (live) setDecisions(r.items.filter((i) => i.entityType === 'initiative' && i.entityId === base.id));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [project.id, base?.id, base?.updatedAt, inboxSignal]);

  // The rail follows the phase: Scope while scoping, Spec from Architecture on.
  useEffect(() => {
    if (selected) setRailTab(railTabFor(selected.phase));
  }, [selected?.id, selected?.phase]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setFresh(null);
    setSecondOpinion(false);
  }, [base?.id]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending, selected?.id]);

  function send(text: string, targets: Target[]) {
    if (!selected) return;
    setPending({ text, targets, label: `${targets.map((t) => formatActor(`agent:${t}`).label).join(', ')} thinking…` });
    void run(async () => {
      try {
        const res = await api.sendStudioMessage(selected.id, text, targets);
        setMessages((m) => [...m, res.userMessage, ...res.replies]);
        onRefresh();
      } finally {
        setPending(null);
      }
    });
  }

  /** One pipeline call (Scope / Architecture / Second Opinion): show who is working, append its messages. */
  function pipeline(
    target: Target,
    label: string,
    call: (id: string) => Promise<{ initiative: Initiative; messages: StudioMessage[] }>,
  ) {
    if (!selected) return;
    const id = selected.id;
    setPending({ targets: [target], label });
    void run(async () => {
      try {
        const res = await call(id);
        setMessages((m) => [...m, ...res.messages.filter((x) => !m.some((y) => y.id === x.id))]);
        setFresh(res.initiative);
        onRefresh();
      } finally {
        setPending(null);
      }
    });
  }

  /** Serialized plan write: applies `optimistic` now, PATCHes in order, keeps only the newest echo. */
  function writePlan(patch: InitiativePlanPatch, optimistic: Initiative) {
    const id = optimistic.id;
    const seq = ++editSeq.current;
    setFresh(optimistic);
    writeQueue.current = writeQueue.current.then(async () => {
      try {
        const res = await api.patchInitiative(id, patch);
        if (seq === editSeq.current) setFresh(res.initiative);
      } catch (e) {
        setError((e as Error).message);
        if (seq === editSeq.current) setFresh(null);
      } finally {
        onRefresh();
      }
    });
  }

  function patchDraft(patch: Partial<Pick<ArchitectureDraft, 'verification' | 'proposedTasks' | 'simplicityCuts'>>) {
    if (!selected?.architectureDraft) return;
    writePlan(
      { architectureDraft: patch },
      {
        ...selected,
        architectureDraft: { ...selected.architectureDraft, ...patch },
        ...(patch.verification ? { verificationOracle: patch.verification } : {}),
      },
    );
  }

  function setPhase(phase: Exclude<InitiativePhase, 'build'>) {
    if (!selected || selected.phase === phase) return;
    writePlan({ phase }, { ...selected, phase });
  }

  function setHasUi(hasUi: boolean) {
    if (!selected) return;
    // Leaving UI/UX on: step back to Architecture so the phase stays valid.
    const phase = !hasUi && selected.phase === 'design' ? 'architecture' : undefined;
    writePlan({ hasUi, ...(phase ? { phase } : {}) }, { ...selected, hasUi, ...(phase ? { phase } : {}) });
  }

  async function resolveDecision(id: string, optionId: string): Promise<boolean> {
    try {
      const res = await api.resolveInbox(id, { chosenOption: optionId });
      setDecisions((ds) => ds.map((d) => (d.id === id ? res.item : d)));
      onRefresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  function askWhy(text: string, target: AskTarget) {
    setPrefill((p) => ({ text, target, seq: (p?.seq ?? 0) + 1 }));
    if (!wideScreen()) setRailOpen(false);
  }

  function approve() {
    if (!selected) return;
    const id = selected.id;
    void run(async () => {
      await api.approveInitiative(id);
      onRefresh();
      onGoToPlan();
    });
  }

  function previewMockup(m: MockupScreen) {
    void run(async () => {
      const res = await api.getMockupFrame(m.id);
      setPreview({ mockup: m, url: res.url });
    });
  }

  const initiativeDocIds = new Set(docs.filter((d) => d.initiativeId === selected?.id).map((d) => d.id));
  const initiativeMockups = mockups.filter((m) => initiativeDocIds.has(m.docId));
  const draft = selected?.architectureDraft ?? null;
  const enabledTasks = draft ? draft.proposedTasks.filter((t) => t.enabled).length : 0;
  const inBuild = selected?.phase === 'build';

  return (
    <div
      className={cn(
        'relative flex h-full min-h-0 flex-col lg:grid',
        listOpen
          ? railOpen
            ? 'lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[220px_minmax(0,1fr)_380px]'
            : 'lg:grid-cols-[220px_minmax(0,1fr)]'
          : railOpen
            ? 'lg:grid-cols-[minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_380px]'
            : 'lg:grid-cols-[minmax(0,1fr)]',
      )}
    >
      {/* Initiatives rail */}
      <aside
        aria-label="Initiatives"
        className={cn('min-h-0 flex-1 flex-col border-[var(--line)] bg-[var(--sidebar)] lg:border-r', narrow.masterClass)}
      >
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--line)] pl-4 pr-2">
          <span className="text-[13px] font-medium">Initiatives</span>
          <Button variant="ghost" size="icon-sm" onClick={() => setNewOpen(true)} aria-label="New initiative" title="New initiative">
            <Plus />
          </Button>
        </div>
        <div className="min-h-0 flex-1 space-y-px overflow-y-auto p-2">
          {initiatives.length === 0 && (
            <div className="px-2.5 py-6 text-center text-xs text-[var(--ink-3)]">No initiatives yet.</div>
          )}
          {initiatives.map((ini) => {
            return (
              <ListRow
                key={ini.id}
                active={selected?.id === ini.id}
                onClick={() => {
                  setSelectedId(ini.id);
                  narrow.open();
                }}
              >
                <div className="truncate text-[13px] font-medium">{ini.title}</div>
                <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--ink-3)]">
                  <span className={ini.phase === 'build' ? 'text-[var(--approved)]' : undefined}>{PHASE_LABEL[ini.phase]}</span>
                  <span>{relativeTime(ini.updatedAt)}</span>
                </div>
              </ListRow>
            );
          })}
        </div>
      </aside>

      {/* Chat workspace */}
      <section aria-label="Studio thread" className={cn('min-h-0 min-w-0 flex-1 flex-col', narrow.detailClass)}>
        {selected ? (
          <>
            <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--line)] px-4">
              <div className="flex min-w-0 items-center gap-2 text-[13px]">
                <BackButton onClick={narrow.back} label="Initiatives" />
                <Breadcrumb items={[project.name, selected.title]} />
                <span className="hidden shrink-0 sm:inline-flex">
                  <Badge tone={INITIATIVE_STATUS[selected.status].tone}>{INITIATIVE_STATUS[selected.status].label}</Badge>
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-pressed={railOpen}
                  aria-label={railOpen ? 'Hide plan rail' : 'Show plan rail'}
                  title={railOpen ? 'Hide plan rail' : 'Show plan rail'}
                  onClick={() => setRailOpen((v) => !v)}
                  className={cn(railOpen && 'bg-[var(--sel-bg)] text-[var(--ink)]')}
                >
                  <PanelRight />
                </Button>
                {inBuild ? (
                  <Button size="sm" onClick={onGoToPlan}>
                    Open Plan
                    <ArrowRight />
                  </Button>
                ) : draft ? (
                  <>
                    {enabledTasks === 0 && (
                      <span className="hidden text-[11.5px] text-[var(--ink-3)] md:inline">Enable a task to approve</span>
                    )}
                    <span title={enabledTasks === 0 ? 'Enable at least one proposed task in Spec' : undefined}>
                      <Button variant="primary" size="sm" disabled={busy || enabledTasks === 0} onClick={approve}>
                        <Check />
                        <span className="hidden sm:inline">Approve</span> {enabledTasks} {enabledTasks === 1 ? 'task' : 'tasks'}
                        <ArrowRight className="-mx-0.5" />
                        Build
                      </Button>
                    </span>
                  </>
                ) : null}
              </div>
            </div>

            <PhaseBar initiative={selected} busy={busy} onPhase={setPhase} onHasUi={setHasUi} />

            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-[740px] space-y-7 px-5 pb-8 pt-8">
                <IntentHeader initiative={selected} />
                {messages.map((m) => (
                  <MessageTurn
                    key={m.id}
                    message={m}
                    project={project}
                    onInspect={onOpenContextSession}
                    onOpenRail={(tab) => {
                      setRailTab(tab);
                      setRailOpen(true);
                    }}
                  />
                ))}
                {pending && (
                  <>
                    {pending.text && <UserBubble text={pending.text} />}
                    <ThinkingRow targets={pending.targets} label={pending.label} project={project} />
                  </>
                )}
              </div>
            </div>

            <div className="shrink-0 px-4 pb-4">
              <ErrorNotice className="mx-auto mb-2 w-full max-w-[740px]" message={error} onDismiss={() => setError(null)} />
              {!inBuild && (
                <PhaseActions
                  initiative={selected}
                  project={project}
                  busy={busy}
                  secondOpinion={secondOpinion}
                  onSecondOpinionChange={setSecondOpinion}
                  onDraftScope={() =>
                    pipeline('pm', 'PM drafting the Scope Brief…', async (id) => {
                      const r = await api.draftScope(id);
                      return { initiative: r.initiative, messages: [r.message] };
                    })
                  }
                  onDraftArchitecture={() => {
                    const withSecond = secondOpinion;
                    pipeline('architect', `Architect drafting the Architecture${withSecond ? ' + Second Opinion' : ''}…`, (id) =>
                      api.draftArchitecture(id, withSecond ? { secondOpinion: true } : undefined),
                    );
                  }}
                  onSecondOpinion={() =>
                    pipeline('architect', 'Running the Second Opinion…', async (id) => {
                      const r = await api.runSecondOpinion(id);
                      return { initiative: r.initiative, messages: [r.message] };
                    })
                  }
                />
              )}
              <Composer busy={busy} onSend={send} prefill={prefill} />
            </div>
          </>
        ) : (
          <EmptyState
            className="flex-1"
            icon={<Sparkles />}
            title="Start an initiative"
            action={
              <Button variant="primary" onClick={() => setNewOpen(true)}>
                <Plus /> New Initiative
              </Button>
            }
          >
            Describe an outcome. Scope it with your PM, draft the Architecture, then approve the tasks you want built.
          </EmptyState>
        )}
      </section>

      {/* Plan rail */}
      {selected && railOpen && (
        <aside
          aria-label="Plan"
          className="absolute inset-y-0 right-0 z-20 flex w-[380px] max-w-full min-h-0 flex-col border-l border-[var(--line)] bg-[var(--sidebar)] shadow-[var(--shadow-pop)] xl:static xl:z-auto xl:w-auto xl:shadow-none"
        >
          <StudioPlanRail
            initiative={selected}
            decisions={decisions}
            mockups={initiativeMockups}
            tab={railTab}
            onTabChange={setRailTab}
            onPatchDraft={patchDraft}
            onResolveDecision={resolveDecision}
            onAskWhy={askWhy}
            onPreviewMockup={previewMockup}
            onOpenBlueprint={onOpenBlueprint}
            onClose={() => setRailOpen(false)}
          />
        </aside>
      )}

      <NewInitiativeModal
        open={newOpen}
        projectId={project.id}
        onClose={() => setNewOpen(false)}
        onCreated={(id) => {
          setSelectedId(id);
          narrow.open();
          onRefresh();
        }}
      />

      <Modal open={preview !== null} onClose={() => setPreview(null)} title={preview?.mockup.title ?? 'Mockup'} description="Sandboxed preview" wide>
        {preview && (
          <>
            <iframe
              title="Mockup preview"
              src={preview.url}
              sandbox="allow-scripts"
              className="h-[52vh] w-full rounded-lg border border-[var(--line)] bg-[var(--canvas)]"
            />
            <ModalFooter start={`v${preview.mockup.version}${preview.mockup.approved ? ' · approved' : ''}`}>
              <Button
                onClick={() => {
                  const docId = preview.mockup.docId;
                  setPreview(null);
                  onOpenBlueprint(docId);
                }}
              >
                Open in Blueprint
                <ArrowRight />
              </Button>
            </ModalFooter>
          </>
        )}
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Phase stepper + Has UI
// ---------------------------------------------------------------------------

function PhaseBar({
  initiative,
  busy,
  onPhase,
  onHasUi,
}: {
  initiative: Initiative;
  busy: boolean;
  onPhase: (phase: Exclude<InitiativePhase, 'build'>) => void;
  onHasUi: (hasUi: boolean) => void;
}) {
  const visible = PHASES.filter((p) => p !== 'design' || initiative.hasUi).map((id) => ({ id, label: PHASE_LABEL[id] }));
  const currentIdx = visible.findIndex((p) => p.id === initiative.phase);
  const locked = initiative.phase === 'build';
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-[var(--line)] px-3 py-1.5">
      <ol aria-label="Phases" className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
        {visible.map((p, i) => {
          const current = p.id === initiative.phase;
          const done = currentIdx >= 0 && i < currentIdx;
          const blocker = phaseBlocker(initiative, p.id);
          const clickable = !current && !blocker && p.id !== 'build' && !busy;
          return (
            <li key={p.id} className="flex shrink-0 items-center">
              {i > 0 && <ChevronRight aria-hidden className="mx-0.5 size-3 text-[var(--ink-3)] opacity-60" />}
              <button
                type="button"
                aria-current={current ? 'step' : undefined}
                disabled={!clickable}
                title={current ? 'Current phase' : (blocker ?? `Go to ${p.label}`)}
                onClick={() => p.id !== 'build' && onPhase(p.id)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12.5px] transition-colors',
                  focusRing,
                  current
                    ? 'bg-[var(--sel-bg)] font-medium text-[var(--ink)]'
                    : clickable
                      ? 'text-[var(--ink-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]'
                      : 'cursor-default text-[var(--ink-3)]',
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'flex size-4 items-center justify-center rounded-full font-mono text-[10px] leading-none',
                    current
                      ? 'bg-[var(--ink)] text-[var(--canvas)]'
                      : done
                        ? 'bg-[var(--approved-bg)] text-[var(--approved)]'
                        : 'border border-[var(--line-strong)]',
                  )}
                >
                  {done ? <Check className="size-2.5" strokeWidth={3} /> : i + 1}
                </span>
                {p.label}
                {p.id === 'build' && !current && <Lock aria-hidden className="size-3 opacity-60" />}
              </button>
            </li>
          );
        })}
      </ol>
      <Switch
        checked={initiative.hasUi}
        onCheckedChange={onHasUi}
        disabled={locked || busy}
        label="Has UI"
        className="shrink-0 items-center py-1 [&_span]:pt-0"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Phase actions: every model call is named and counted before it runs
// ---------------------------------------------------------------------------

function CallButton({
  label,
  calls,
  hint,
  variant = 'secondary',
  disabled,
  onClick,
}: {
  label: string;
  calls: number;
  hint: string;
  variant?: 'primary' | 'secondary';
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip label={hint} side="top">
      <Button size="sm" variant={variant} disabled={disabled} onClick={onClick} aria-label={`${label}, ${calls} ${calls === 1 ? 'call' : 'calls'}: ${hint}`}>
        {label}
        <span className={cn('font-mono text-[11px] font-normal', variant === 'primary' ? 'opacity-70' : 'text-[var(--ink-3)]')}>
          · {calls} {calls === 1 ? 'call' : 'calls'}
        </span>
      </Button>
    </Tooltip>
  );
}

function PhaseActions({
  initiative,
  project,
  busy,
  secondOpinion,
  onSecondOpinionChange,
  onDraftScope,
  onDraftArchitecture,
  onSecondOpinion,
}: {
  initiative: Initiative;
  project: Project;
  busy: boolean;
  secondOpinion: boolean;
  onSecondOpinionChange: (v: boolean) => void;
  onDraftScope: () => void;
  onDraftArchitecture: () => void;
  onSecondOpinion: () => void;
}) {
  const pm = describeCfg(roleCfg(project, 'pm'));
  const architect = describeCfg(roleCfg(project, 'architect'));
  const so = secondOpinionCfg(project);
  const soHint = `${describeCfg(so.cfg)}${so.crossFamily ? ' · cross-family' : ' · same family, not an independent check'}`;
  const scoping = initiative.phase === 'scope';
  const showArchitecture = !scoping || initiative.scopeBrief !== null;
  const archCalls = secondOpinion ? 2 : 1;

  return (
    <div className="mx-auto mb-2 flex w-full max-w-[740px] flex-wrap items-center justify-end gap-1.5">
      {scoping && (
        <CallButton
          label={initiative.scopeBrief ? 'Redraft Scope' : 'Draft Scope'}
          calls={1}
          hint={`PM · ${pm}`}
          variant={initiative.scopeBrief ? 'secondary' : 'primary'}
          disabled={busy}
          onClick={onDraftScope}
        />
      )}
      {showArchitecture && (
        <>
          <label
            className={cn(
              'inline-flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 text-[12px] text-[var(--ink-2)] hover:bg-[var(--surface-hover)]',
              busy && 'pointer-events-none opacity-45',
            )}
            title={`Adds one audit call · ${soHint}`}
          >
            <input
              type="checkbox"
              checked={secondOpinion}
              disabled={busy}
              onChange={(e) => onSecondOpinionChange(e.target.checked)}
              className="size-3.5 accent-[var(--ink)]"
            />
            Second opinion <span className="font-mono text-[11px] text-[var(--ink-3)]">(+1 call)</span>
          </label>
          <CallButton
            label={initiative.architectureDraft ? 'Redraft Architecture' : 'Draft Architecture'}
            calls={archCalls}
            hint={`Architect · ${architect}${secondOpinion ? ` + Second Opinion · ${soHint}` : ''}`}
            variant={initiative.architectureDraft ? 'secondary' : 'primary'}
            disabled={busy}
            onClick={onDraftArchitecture}
          />
        </>
      )}
      {initiative.architectureDraft && !scoping && (
        <CallButton label="Second Opinion" calls={1} hint={soHint} disabled={busy} onClick={onSecondOpinion} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread
// ---------------------------------------------------------------------------

function IntentHeader({ initiative }: { initiative: Initiative }) {
  return (
    <header className="border-b border-[var(--line)] pb-6">
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">Intent</div>
      <h1 className="mt-1.5 text-[19px] font-semibold leading-snug tracking-tight">{initiative.title}</h1>
      <p className="mt-2 text-[14.5px] leading-[1.65] text-[var(--ink-2)]">{initiative.intent}</p>
    </header>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-2xl rounded-br-md border border-[var(--line)] bg-[var(--surface-elevated)] px-4 py-2.5 text-[14.5px] leading-[1.65]">
        <Md>{text}</Md>
      </div>
    </div>
  );
}

function MessageTurn({
  message: m,
  project,
  onInspect,
  onOpenRail,
}: {
  message: StudioMessage;
  project: Project;
  onInspect: (sessionId: string) => void;
  onOpenRail: (tab: RailTab) => void;
}) {
  if (m.authorKind === 'human') return <UserBubble text={m.text} />;
  const actor = formatActor(m.authorId);
  const family = familyOfProvider(m.provider) ?? actorFamily(actor, project.settings.roles);
  const name = actor.kind === 'other' ? m.authorName : actor.label;
  const receipt = readReceipt(m.meta);
  const railUpdate = readRailUpdate(m.meta);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-[13px]">
        <span className="flex size-6 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--surface)]">
          <ActorIcon actor={actor} family={family} className="size-3.5" />
        </span>
        <span className="font-semibold text-[var(--ink)]">{name}</span>
        {m.model && !receipt && <span className="truncate font-mono text-[11px] text-[var(--ink-3)]">{m.model}</span>}
      </div>
      <Md className="pl-8 text-[14.5px] leading-[1.65] text-[var(--ink)]">{m.text}</Md>
      {railUpdate && <RailUpdateChip update={railUpdate} onOpen={() => onOpenRail(railUpdate.tab)} />}
      {receipt && <ReceiptRow receipt={receipt} onInspect={onInspect} />}
    </div>
  );
}

/** `meta.railUpdate`, or null when absent or malformed (the message then renders as plain prose). */
function readRailUpdate(meta: Record<string, unknown>): RailUpdateMeta | null {
  const parsed = RailUpdateMetaSchema.safeParse(meta.railUpdate);
  return parsed.success ? parsed.data : null;
}

/** A structured phase call filled the plan rail; this chip jumps there (opening the rail if it is closed). */
function RailUpdateChip({ update, onOpen }: { update: RailUpdateMeta; onOpen: () => void }) {
  const where = update.tab === 'scope' ? 'Scope' : 'Spec';
  return (
    <div className="pl-8">
      <button
        type="button"
        onClick={onOpen}
        title={`Open ${where} in the plan rail`}
        className={cn(
          '-ml-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--line)] bg-[var(--surface)] px-2 py-1 text-[12px] text-[var(--ink-2)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
          focusRing,
        )}
      >
        <ArrowUpRight className="size-3 shrink-0 text-[var(--ink-3)]" aria-hidden />
        <span className="truncate">
          <span className="font-medium text-[var(--ink)]">{update.label}</span>
          {update.detail && <span className="text-[var(--ink-3)]"> · {update.detail}</span>}
        </span>
      </button>
    </div>
  );
}

/** One quiet line of usage under an agent turn; expands to tools, cost, context note and the session. */
function ReceiptRow({ receipt: r, onInspect }: { receipt: TurnReceipt; onInspect: (sessionId: string) => void }) {
  const [open, setOpen] = useState(false);
  const family = familyOfProvider(r.provider) ?? 'fake';
  const totalIn = r.inputTokens + r.cacheReadTokens;
  const cachedPct = totalIn > 0 ? Math.round((r.cacheReadTokens / totalIn) * 100) : 0;
  const tools = r.toolsUsed.length;
  const parts = [
    `${fmtTokens(totalIn)} in${cachedPct > 0 ? ` (${cachedPct}% cached)` : ''}`,
    `${fmtTokens(r.outputTokens)} out`,
    `${(r.durationMs / 1000).toFixed(1)}s`,
    `${tools} ${tools === 1 ? 'tool' : 'tools'}`,
  ];
  return (
    <div className="pl-8">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          '-ml-1 flex max-w-full items-center gap-1.5 rounded px-1 py-0.5 font-mono text-[11px] text-[var(--ink-3)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-2)]',
          focusRing,
        )}
      >
        <FamilyIcon family={family} className="size-3 shrink-0" />
        <span className="truncate">
          {r.model} · {parts.join(' · ')}
        </span>
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
      </button>
      {open && (
        <dl className="mt-1.5 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-l border-[var(--line)] py-1 pl-3 text-[11.5px]">
          <dt className="text-[var(--ink-3)]">Tools</dt>
          <dd className="flex min-w-0 flex-wrap gap-1">
            {tools === 0 ? (
              <span className="text-[var(--ink-3)]">None</span>
            ) : (
              r.toolsUsed.map((t) => (
                <Badge key={t} mono>
                  {t}
                </Badge>
              ))
            )}
          </dd>
          {r.costUsd > 0 && (
            <>
              <dt className="text-[var(--ink-3)]">Cost</dt>
              <dd className="font-mono text-[var(--ink-2)]">{fmtCost(r.costUsd)}</dd>
            </>
          )}
          <dt className="text-[var(--ink-3)]">Control</dt>
          <dd className="text-[var(--ink-2)]">{r.tier === 'owned' ? 'API · Full Control' : 'CLI · Handoff Control'}</dd>
          {r.note && (
            <>
              <dt className="text-[var(--ink-3)]">Context</dt>
              <dd className="italic leading-snug text-[var(--ink-2)]">{r.note}</dd>
            </>
          )}
          <dt className="text-[var(--ink-3)]">Session</dt>
          <dd className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-[var(--ink-3)]">{r.sessionId}</span>
            <button
              type="button"
              onClick={() => onInspect(r.sessionId)}
              className={cn('inline-flex shrink-0 items-center gap-1 rounded font-medium text-[var(--ink)] hover:underline', focusRing)}
            >
              Inspect in Context
              <ArrowRight className="size-3" />
            </button>
          </dd>
        </dl>
      )}
    </div>
  );
}

function ThinkingRow({ targets, label, project }: { targets: Target[]; label: string; project: Project }) {
  return (
    <div role="status" className="flex items-center gap-2 text-[13px] text-[var(--ink-3)]">
      <span className="flex -space-x-1">
        {targets.map((t) => {
          const actor = formatActor(`agent:${t}`);
          return (
            <span key={t} className="flex size-6 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--surface)]">
              <ActorIcon actor={actor} family={actorFamily(actor, project.settings.roles)} className="size-3.5" />
            </span>
          );
        })}
      </span>
      <span className="animate-pulse">{label}</span>
    </div>
  );
}

/** Floating multi-line composer: textarea, @mention chips, send. */
function Composer({
  busy,
  onSend,
  prefill,
}: {
  busy: boolean;
  onSend: (text: string, targets: Target[]) => void;
  /** Pushback question from the plan rail ("Ask why"). */
  prefill: { text: string; target: Target; seq: number } | null;
}) {
  const [draft, setDraft] = useState('');
  const [targets, setTargets] = useState<Target[]>(['pm', 'architect']);
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  useEffect(() => {
    if (!prefill) return;
    setDraft(prefill.text);
    setTargets([prefill.target]);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [prefill?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggle(role: Target) {
    setTargets((cur) => (cur.includes(role) ? (cur.length > 1 ? cur.filter((x) => x !== role) : cur) : [...cur, role]));
  }

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy || !draft.trim()) return;
    onSend(draft.trim(), targets);
    setDraft('');
  }

  return (
    <form
      onSubmit={submit}
      className="mx-auto w-full max-w-[740px] rounded-2xl border border-[var(--line-strong)] bg-[var(--surface-elevated)] shadow-[var(--shadow-pop)] transition-[border-color] focus-within:border-[color-mix(in_oklab,var(--line-strong),var(--ink-3)_45%)]"
    >
      <textarea
        ref={ref}
        rows={1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        placeholder="Ask anything… Probe intent, debate tradeoffs, or @mention a specialist"
        aria-label="Message"
        className="block max-h-[220px] min-h-[52px] w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-[14px] leading-relaxed text-[var(--ink)] placeholder:text-[var(--ink-3)] focus:outline-none"
      />
      <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5 pt-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {TARGETS.map((role) => {
            const on = targets.includes(role);
            return (
              <button
                key={role}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(role)}
                title={`${on ? 'Stop asking' : 'Ask'} ${formatActor(`agent:${role}`).label}`}
                className={cn(
                  'inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 font-mono text-[11.5px] transition-colors',
                  focusRing,
                  on
                    ? 'bg-[var(--sel-bg)] text-[var(--ink)]'
                    : 'text-[var(--ink-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-2)]',
                )}
              >
                <AtSign className="size-3" />
                {role}
              </button>
            );
          })}
        </div>
        <button
          type="submit"
          disabled={busy || !draft.trim()}
          aria-label="Send"
          className={cn(
            'flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--ink)] text-[var(--canvas)] transition-opacity disabled:opacity-30',
            focusRing,
          )}
        >
          <ArrowUp className="size-4" />
        </button>
      </div>
    </form>
  );
}

function NewInitiativeModal({
  open,
  projectId,
  onClose,
  onCreated,
}: {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [title, setTitle] = useState('');
  const [intent, setIntent] = useState('');
  const { busy, error, setError, run } = useGuarded();

  useEffect(() => {
    if (open) {
      setTitle('');
      setIntent('');
      setError(null);
    }
  }, [open, setError]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || !intent.trim()) return;
    void run(async () => {
      const res = await api.createInitiative(projectId, { title: title.trim(), intent: intent.trim() });
      onCreated(res.initiative.id);
      onClose();
    });
  }

  return (
    <Modal open={open} onClose={onClose} title="New initiative" description="Describe the outcome you want, not a solution.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Title">
          <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Funnel conversion breakdown" />
        </Field>
        <Field label="Intent">
          <Textarea
            rows={4}
            value={intent}
            onChange={(e) => setIntent(e.target.value)}
            placeholder="Who is this for, what changes for them, and how will we know it worked?"
          />
        </Field>
        <ErrorNotice message={error} />
        <ModalFooter>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !title.trim() || !intent.trim()}>
            {busy ? 'Starting…' : 'Start Initiative'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
