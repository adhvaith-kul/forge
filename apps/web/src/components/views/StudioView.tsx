import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ArrowDown, ArrowRight, Check, ChevronRight, CircleAlert, Lock, Plus, Sparkles } from 'lucide-react';
import type {
  InboxItem,
  Initiative,
  InitiativePhase,
  InitiativePlanPatch,
  InitiativeStatus,
  ModelFamily,
  Project,
  ProviderKind,
  StudioMessage,
} from '#shared';
import { api } from '../../api.ts';
import { liveStore, useLive, useServerEvents } from '../../live.ts';
import { PROVIDER_FAMILY, formatActor } from '../BrandIcons.tsx';
import { MessageBox } from '../chat/MessageBox.tsx';
import { AgentMessage, LiveTurnRow, UnsentMessage, UserMessage } from '../chat/Timeline.tsx';
import { useFollow } from '../chat/useFollow.ts';
import { Modal, ModalFooter } from '../Modal.tsx';
import { PanelLayout, PanelToggle, SidePanel } from '../panel/SidePanel.tsx';
import { planSurface, scopeSurface, sessionSurface, specSurface } from '../../panel/panelState.ts';
import type { ArchitecturePatch, PanelHandle, PanelHost } from '../../panel/types.ts';
import { isWide } from '../../panel/useWide.ts';
import { announceReply, type Announcements } from '../../shell/announcements.ts';
import { putBounded } from '../../shell/bounded.ts';
import { callSeqs } from '../../shell/callSeqs.ts';
import { getComposerDraft, setComposerDraft, subscribeComposerDrafts, type ComposerTarget } from '../../shell/composerDrafts.ts';
import { outgoing } from '../../shell/outgoing.ts';
import { createPlanEdits, withPlanEdits } from '../../shell/planEdits.ts';
import { ReplyFailed, createStudioRequests, type OutgoingMessage } from '../../shell/studioRequests.ts';
import { mergeMessages } from '../../shell/thread.ts';
import { verificationDrafts } from '../../shell/verificationDrafts.ts';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  Notice,
  Switch,
  Textarea,
  Tooltip,
  cn,
  focusRing,
  type Tone,
} from '../ui/index.ts';
import { ErrorNotice, Md, useGuarded } from './common.tsx';
import type { AskTarget } from './StudioPlan.tsx';

/** One of each for the whole app, so plan edits and calls in flight outlive this view. */
const planEdits = createPlanEdits(async (id, patch) => (await api.patchInitiative(id, patch)).initiative);
const requests = createStudioRequests();
liveStore.onEvent(requests.onEvent);
liveStore.onEvent((event) => {
  if (event.type === 'studio.message') outgoing.noteStored(event.message);
  else if (event.type === 'studio.turn' && event.state === 'start' && event.turn.kind === 'structured') callSeqs.watch(event.initiativeId);
});

/** By initiative: the phase Studio showed last, and the one a change made here has already opened the panel for. */
const MAX_PHASES = 200;
const shownPhase = new Map<string, InitiativePhase>();
const ownPhase = new Map<string, InitiativePhase>();

export const INITIATIVE_STATUS: Record<InitiativeStatus, { label: string; tone: Tone }> = {
  framing: { label: 'Framing', tone: 'neutral' },
  challenged: { label: 'Challenged', tone: 'draft' },
  approved: { label: 'Approved', tone: 'approved' },
  in_build: { label: 'In build', tone: 'info' },
  shipped: { label: 'Shipped', tone: 'merged' },
};

const PHASES: InitiativePhase[] = ['scope', 'architecture', 'design', 'build'];

export const PHASE_LABEL: Record<InitiativePhase, string> = { scope: 'Scope', architecture: 'Architecture', design: 'UI/UX', build: 'Build' };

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

/** The model an author's turn runs on, when one is configured. */
function authorModel(project: Project, authorId: string): { family: ModelFamily; model: string } | null {
  const cfg = authorId === 'agent:second_opinion' ? secondOpinionCfg(project).cfg : roleCfg(project, authorId.replace(/^agent:/, ''));
  return cfg && { family: PROVIDER_FAMILY[cfg.provider], model: cfg.model };
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function StudioView({
  project,
  initiatives,
  inbox,
  onRefresh,
  onGoToPlan,
  selectedId,
  panel,
  onNewInitiative,
}: {
  project: Project;
  initiatives: Initiative[];
  /** Open Inbox items (a change signal for this initiative's decisions). */
  inbox: InboxItem[];
  onRefresh: () => void;
  onGoToPlan: () => void;
  /** Resolved selection (see `resolveSelection`). */
  selectedId: string | null;
  /** The selected initiative's side panel. */
  panel: PanelHost | null;
  onNewInitiative: () => void;
}) {
  // Each carries the initiative it belongs to; anything for another initiative is never shown or written to.
  const [thread, setThread] = useState<{ initiativeId: string; messages: StudioMessage[] } | null>(null);
  const [decided, setDecided] = useState<{ initiativeId: string; items: InboxItem[] } | null>(null);
  const [secondOpinion, setSecondOpinion] = useState(false);
  /** Bumped to move focus into the message box ("Ask why"). */
  const [focusComposer, setFocusComposer] = useState(0);

  const base = initiatives.find((i) => i.id === selectedId) ?? null;
  const edits = useSyncExternalStore(planEdits.subscribe, () => (base ? planEdits.get(base.id) : null));
  const selected = base && edits ? withPlanEdits(base, edits) : base;
  const inboxSignal = inbox.map((i) => i.id).join(',');
  const messages = thread !== null && thread.initiativeId === base?.id ? thread.messages : [];
  const decisions = decided !== null && decided.initiativeId === base?.id ? decided.items : [];
  /** This client's call for this initiative, and why its last one failed. */
  const { request, error: failure, unanswered } = useSyncExternalStore(requests.subscribe, () => requests.get(base?.id ?? ''));
  const turns = useLive((s) => s.turns).filter((t) => t.initiativeId === base?.id);
  const unsent = useSyncExternalStore(outgoing.subscribe, outgoing.get).filter((e) => e.initiativeId === base?.id);
  const boxEmpty = useSyncExternalStore(subscribeComposerDrafts, () => getComposerDraft(base?.id ?? '').text === '');
  const [said, setSaid] = useState<Announcements | null>(null);
  /** The plan is read-only while an agent writes it or its approval is on the way (the server refuses edits too). */
  const planBusy = request?.kind === 'approve' || request?.kind === 'structured' || turns.some((t) => t.kind === 'structured');
  const busy = request !== null || turns.length > 0;
  const { scrollRef, contentRef, following, scrollToBottom, hold } = useFollow(base?.id ?? null);
  /** The initiative on screen; null once this view is gone. */
  const currentId = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentId.current = base?.id ?? null;
    return () => {
      currentId.current = null;
    };
  });

  function appendMessages(initiativeId: string, added: StudioMessage[]) {
    for (const m of added) outgoing.noteStored(m);
    setThread((t) =>
      t?.initiativeId === initiativeId
        ? { ...t, messages: mergeMessages(t.messages, added) }
        : t,
    );
  }

  /** The thread on screen, for answers that arrive later. */
  const threadNow = useRef(thread);
  useLayoutEffect(() => {
    threadNow.current = thread;
  });
  const announce = useCallback((message: StudioMessage) => {
    if (message.initiativeId !== currentId.current) return;
    const actor = formatActor(message.authorId);
    setSaid((s) => announceReply(s, message, actor.kind === 'other' ? message.authorName : actor.label));
  }, []);
  useEffect(() => setSaid(null), [base?.id]);

  /** A call's messages. The ones the thread has already are not new (a retry also answers with earlier replies). */
  function receiveMessages(initiativeId: string, added: StudioMessage[]) {
    const known = threadNow.current?.initiativeId === initiativeId ? new Set(threadNow.current.messages.map((m) => m.id)) : null;
    if (known) for (const m of added) if (!known.has(m.id)) announce(m);
    appendMessages(initiativeId, added);
  }

  useEffect(() => {
    if (!base) return;
    const initiativeId = base.id;
    let live = true;
    api
      .getInitiative(initiativeId)
      .then((r) => {
        // Messages that arrived while this was loading stay.
        if (live) setThread((t) => ({ initiativeId, messages: t?.initiativeId === initiativeId ? mergeMessages(r.messages, t.messages) : r.messages }));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [base?.id, base?.updatedAt]);

  useServerEvents((event) => {
    if (event.type !== 'studio.message') return;
    announce(event.message);
    appendMessages(event.initiativeId, [event.message]);
  });

  // What the thread has is not outgoing any more.
  useEffect(() => {
    for (const m of messages) outgoing.noteStored(m);
  }, [thread, unsent.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!base) return;
    const initiativeId = base.id;
    let live = true;
    api
      .listInbox(project.id, true)
      .then((r) => {
        if (live) {
          setDecided({ initiativeId, items: r.items.filter((i) => i.entityType === 'initiative' && i.entityId === initiativeId) });
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [project.id, base?.id, base?.updatedAt, inboxSignal]);

  // The panel follows the phase (Scope while scoping, Spec from Architecture on), unless the user acted on the
  // panel since. Phase changes made here open it themselves (with the seq from before the change); this follows
  // the ones made elsewhere (another window, an agent).
  const handle = panel?.handle ?? null;
  const seen = useRef<{ key: string; phase: InitiativePhase; seq: number } | null>(null);
  useEffect(() => {
    if (!selected || !handle) return;
    const prev = seen.current;
    if (prev && prev.key === handle.subject.key && prev.phase !== selected.phase && ownPhase.get(selected.id) !== selected.phase) {
      // The result of a call made here may be seen before the call answers: what the user did since it started counts.
      handle.openProactive(planSurface(selected.id, selected.phase), callSeqs.get(selected.id) ?? prev.seq);
    }
    putBounded(shownPhase, selected.id, selected.phase, MAX_PHASES);
    if (ownPhase.get(selected.id) === selected.phase) ownPhase.delete(selected.id);
    seen.current = { key: handle.subject.key, phase: selected.phase, seq: handle.panel.userActionSeq };
  }, [handle?.subject.key, selected?.phase, handle?.panel.userActionSeq]); // eslint-disable-line react-hooks/exhaustive-deps

  /** A phase change made here: opens its plan tab in that initiative's panel, wherever the user is by now. */
  function followPhase(initiativeId: string, phase: InitiativePhase, panelThen: { handle: PanelHandle; seq: number } | null) {
    if (shownPhase.get(initiativeId) !== phase) putBounded(ownPhase, initiativeId, phase, MAX_PHASES);
    panelThen?.handle.openProactive(planSurface(initiativeId, phase), panelThen.seq);
  }

  useEffect(() => {
    setSecondOpinion(false);
  }, [base?.id]);

  /** Sends an outgoing message, or a stored one whose replies failed. Under its own id it is never stored twice. */
  function send(id: string, message: OutgoingMessage, stored = false) {
    const { text, targets, clientId } = message;
    void requests.run(id, { kind: 'chat', message, authorId: `agent:${targets[0]}`, stored }, async () => {
      const res = await api.sendStudioMessage(id, { text, targets: [...targets], clientId });
      receiveMessages(id, [res.userMessage, ...res.replies]);
      onRefresh();
      if (res.failed) throw new ReplyFailed(res.failed.error);
    });
  }

  /** One pipeline call (Scope / Architecture / Second Opinion): its turn shows who is working; then its messages. */
  function pipeline(authorId: string, call: (id: string) => Promise<{ initiative: Initiative; messages: StudioMessage[] }>) {
    if (!selected || request !== null) return;
    const { id, phase } = selected;
    const panelThen = handle && { handle, seq: handle.panel.userActionSeq };
    if (panelThen) callSeqs.start(id, panelThen.seq);
    void requests
      .run(id, { kind: 'structured', message: null, authorId }, async () => {
        // The model reads the saved plan, so edits still on their way come first. A failed one is explained above the composer.
        if (!(await planEdits.flush(id))) return callSeqs.over(id);
        const res = await call(id);
        receiveMessages(id, res.messages);
        planEdits.noteLatest(res.initiative);
        if (res.initiative.phase !== phase) followPhase(id, res.initiative.phase, panelThen);
        callSeqs.over(id);
        onRefresh();
      })
      .then((ok) => {
        // Without an answer the server may still be at it.
        if (!ok) callSeqs.watch(id);
      });
  }

  function editPlan(patch: InitiativePlanPatch) {
    if (selected) planEdits.add(selected.id, patch, onRefresh);
  }

  function patchDraft(patch: ArchitecturePatch) {
    if (selected?.architectureDraft) editPlan({ architectureDraft: patch });
  }

  function setPhase(phase: Exclude<InitiativePhase, 'build'>) {
    if (!selected || selected.phase === phase) return;
    followPhase(selected.id, phase, handle && { handle, seq: handle.panel.userActionSeq });
    editPlan({ phase });
  }

  function setHasUi(hasUi: boolean) {
    if (!selected) return;
    // Leaving UI/UX on: step back to Architecture so the phase stays valid.
    const phase = !hasUi && selected.phase === 'design' ? ('architecture' as const) : undefined;
    editPlan({ hasUi, ...(phase ? { phase } : {}) });
  }

  async function resolveDecision(id: string, optionId: string): Promise<boolean> {
    const initiativeId = selected?.id;
    try {
      const res = await api.resolveInbox(id, { chosenOption: optionId });
      setDecided((s) => s && { ...s, items: s.items.map((d) => (d.id === id ? res.item : d)) });
      onRefresh();
      return true;
    } catch (e) {
      if (initiativeId) requests.fail(initiativeId, (e as Error).message);
      return false;
    }
  }

  function askWhy(text: string, target: AskTarget) {
    if (!selected) return;
    setComposerDraft(selected.id, { text, targets: [target] });
    setFocusComposer((n) => n + 1);
    // Below xl the panel is a sheet over the composer.
    if (!isWide()) handle?.setOpen(false);
  }

  function approve() {
    if (!selected) return;
    const id = selected.id;
    // Text left unsaved while an agent wrote the plan: only its author can say whether it belongs in it.
    if (selected.architectureDraft && verificationDrafts.unsaved(id, selected.architectureDraft.verification) !== null) {
      handle?.open(specSurface(id));
      requests.fail(id, 'Verification has an unsaved edit. Save it, or press Esc in it to drop it, then approve.');
      return;
    }
    void requests.run(id, { kind: 'approve', message: null, authorId: null }, async () => {
      // Approval turns the saved plan into tasks: every edit must be saved first, or it stops here.
      if (!(await planEdits.flush(id))) return;
      await api.approveInitiative(id);
      onRefresh();
      // Only for someone still looking at this initiative.
      if (currentId.current === id) onGoToPlan();
    });
  }

  const threadLoaded = thread !== null && thread.initiativeId === base?.id;
  const storedIds = new Set(messages.map((m) => m.meta.clientId));
  const repliedTurns = new Set(messages.map((m) => m.meta.turnId));
  const sessionIds = new Set(panel?.data.sessions.map((s) => s.sessionId));
  const draft = selected?.architectureDraft ?? null;
  const enabledTasks = draft ? draft.proposedTasks.filter((t) => t.enabled).length : 0;
  const inBuild = selected?.phase === 'build';

  return (
    <PanelLayout
      panel={
        selected &&
        panel && (
          <SidePanel
            key={panel.handle.subject.key}
            host={panel}
            project={project}
            onRefresh={onRefresh}
            plan={{ initiative: selected, decisions, onPatchDraft: planBusy ? undefined : patchDraft, onResolveDecision: resolveDecision, onAskWhy: askWhy }}
          />
        )
      }
    >
      {/* Chat workspace */}
      <section aria-label="Studio thread" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selected ? (
          <>
            <ViewHeader
              breadcrumb={[project.name, selected.title]}
              status={<Badge tone={INITIATIVE_STATUS[selected.status].tone}>{INITIATIVE_STATUS[selected.status].label}</Badge>}
              actions={
                <>
                  {panel && <PanelToggle host={panel} />}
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
                </>
              }
            />

            <PhaseBar initiative={selected} busy={busy} onPhase={setPhase} onHasUi={setHasUi} />

            <div className="relative min-h-0 flex-1">
              <div ref={scrollRef} className="h-full overflow-y-auto px-5">
                <div ref={contentRef} className="mx-auto w-full max-w-[46rem] space-y-7 pb-8 pt-8">
                  <IntentHeader initiative={selected} />
                  {messages.map((m) =>
                    m.authorKind === 'human' ? (
                      <UserMessage key={m.id} text={m.text} message={m} />
                    ) : (
                      <AgentMessage
                        key={m.id}
                        message={m}
                        project={project}
                        canInspect={(sessionId) => handle !== null && sessionIds.has(sessionId)}
                        onInspect={(sessionId) => handle?.open(sessionSurface(sessionId))}
                        onOpenPlan={(tab) => handle?.open(tab === 'scope' ? scopeSurface(selected.id) : specSurface(selected.id))}
                        onFold={hold}
                      />
                    ),
                  )}
                  {unsent.map((e) =>
                    storedIds.has(e.clientId) ? null : request?.message?.clientId === e.clientId ? (
                      <UserMessage key={e.clientId} text={e.text} />
                    ) : (
                      // Whether it is stored shows once the thread is loaded.
                      threadLoaded && (
                        <UnsentMessage
                          key={e.clientId}
                          text={e.text}
                          retry={{
                            off: busy ? 'Wait for the current reply' : null,
                            run: () => {
                              send(selected.id, e);
                              setFocusComposer((n) => n + 1);
                            },
                          }}
                          edit={{
                            off: boxEmpty ? null : 'The message box has text',
                            run: () => {
                              if (!outgoing.edit(e.clientId)) return;
                              requests.dismissMessage(selected.id, e.clientId);
                              setFocusComposer((n) => n + 1);
                            },
                          }}
                          onDiscard={() => {
                            outgoing.discard(e.clientId);
                            requests.dismissMessage(selected.id, e.clientId);
                            setFocusComposer((n) => n + 1);
                          }}
                        />
                      )
                    ),
                  )}
                  {turns.filter((t) => !repliedTurns.has(t.turnId)).map((t) => (
                    <LiveTurnRow key={t.turnId} {...t} project={project} model={authorModel(project, t.authorId)} />
                  ))}
                  {/* Sent, but no turn announced yet (or the event stream is down). */}
                  {request !== null && request.kind !== 'approve' && request.authorId !== null && !request.turnSeen && turns.length === 0 && (
                    <LiveTurnRow
                      turnId={null}
                      authorId={request.authorId}
                      kind={request.kind}
                      startedAt={request.startedAt}
                      project={project}
                      model={authorModel(project, request.authorId)}
                    />
                  )}
                </div>
              </div>
              {!following && (
                <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
                  <Tooltip label="Scroll to bottom" side="top">
                    <Button
                      size="icon"
                      className="pointer-events-auto !rounded-full shadow-[var(--shadow-pop)] [&_svg]:size-4"
                      aria-label="Scroll to bottom"
                      onClick={scrollToBottom}
                    >
                      <ArrowDown />
                    </Button>
                  </Tooltip>
                </div>
              )}
            </div>

            <div aria-live="polite" className="sr-only">
              {said !== null && said.initiativeId === selected.id && said.items.map((item) => <p key={item.id}>{item.text}</p>)}
            </div>

            <div className="shrink-0 px-5 pb-4">
              <div className="mx-auto w-full max-w-[46rem]">
                {edits?.error != null && (
                  <Notice
                    tone="danger"
                    role="alert"
                    className="mb-2"
                    action={
                      <span className="flex gap-1">
                        <Button variant="ghost" size="sm" className="-my-1 h-6" onClick={() => planEdits.retry(selected.id)}>
                          Retry
                        </Button>
                        <Button variant="ghost" size="sm" className="-my-1 h-6" onClick={() => planEdits.discard(selected.id)}>
                          Discard
                        </Button>
                      </span>
                    }
                  >
                    <CircleAlert className="mt-px" />
                    <span>Plan edits not saved: {edits.error}</span>
                  </Notice>
                )}
                {failure !== null && unanswered !== null ? (
                  <Notice
                    tone="danger"
                    role="alert"
                    className="mb-2"
                    action={
                      <span className="flex gap-1">
                        <Button variant="ghost" size="sm" className="-my-1 h-6" disabled={busy} onClick={() => send(selected.id, unanswered, true)}>
                          Retry
                        </Button>
                        <Button variant="ghost" size="sm" className="-my-1 h-6" onClick={() => requests.dismiss(selected.id)}>
                          Dismiss
                        </Button>
                      </span>
                    }
                  >
                    <CircleAlert className="mt-px" />
                    <span>No reply: {failure}</span>
                  </Notice>
                ) : (
                  <ErrorNotice className="mb-2" message={failure} onDismiss={() => requests.dismiss(selected.id)} />
                )}
                {!inBuild && (
                  <PhaseActions
                    initiative={selected}
                    project={project}
                    busy={busy}
                    secondOpinion={secondOpinion}
                    onSecondOpinionChange={setSecondOpinion}
                    onDraftScope={() =>
                      pipeline('agent:pm', async (id) => {
                        const r = await api.draftScope(id);
                        return { initiative: r.initiative, messages: [r.message] };
                      })
                    }
                    onDraftArchitecture={() => {
                      const withSecond = secondOpinion;
                      pipeline('agent:architect', (id) => api.draftArchitecture(id, withSecond ? { secondOpinion: true } : undefined));
                    }}
                    onSecondOpinion={() =>
                      pipeline('agent:second_opinion', async (id) => {
                        const r = await api.runSecondOpinion(id);
                        return { initiative: r.initiative, messages: [r.message] };
                      })
                    }
                  />
                )}
                <MessageBox key={selected.id} initiativeId={selected.id} project={project} running={busy} onSend={send} focusSeq={focusComposer} />
              </div>
            </div>
          </>
        ) : (
          <>
            <ViewHeader breadcrumb={[project.name, 'Studio']} />
            <EmptyState
              className="flex-1"
              icon={<Sparkles />}
              title="Start an initiative"
              action={
                <Button variant="primary" onClick={onNewInitiative}>
                  <Plus /> New Initiative
                </Button>
              }
            >
              Describe an outcome. Scope it with your PM, draft the Architecture, then approve the tasks you want built.
            </EmptyState>
          </>
        )}
      </section>
    </PanelLayout>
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
    <div className="mb-2 flex flex-wrap items-center justify-end gap-1.5">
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
      <h1 className="text-[17px] font-semibold leading-snug tracking-tight">{initiative.title}</h1>
      <p className="mt-1.5 text-[14px] leading-[22px] text-[var(--ink-2)]">{initiative.intent}</p>
    </header>
  );
}

export function NewInitiativeModal({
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
