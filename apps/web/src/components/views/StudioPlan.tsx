import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  FlaskConical,
  Frame,
  ListChecks,
  MessageCircleQuestion,
  Plus,
  Scissors,
  TriangleAlert,
  X,
} from 'lucide-react';
import type {
  ArchitectureDraft,
  InboxItem,
  Initiative,
  MockupScreen,
  ProposedTask,
  SimplicityCut,
  TaskTrack,
} from '#shared';
import { addTask, freeTaskId, removeTask, setCutApplied, setTaskEnabled, setVerification, type DraftEdit } from '../../shell/planEdits.ts';
import { verificationDrafts } from '../../shell/verificationDrafts.ts';
import { Badge, Button, EmptyState, Input, Select, cn, focusRing, type Tone } from '../ui/index.ts';
import { relativeTime } from './common.tsx';

export type AskTarget = 'pm' | 'architect';

const TRACK_TONE: Record<TaskTrack, Tone> = { quick: 'neutral', feature: 'info', full: 'merged' };
const TRACKS: TaskTrack[] = ['quick', 'feature', 'full'];

/** Studio's plan content (Scope and Spec), shown in the side panel. */
export interface PlanContentProps {
  initiative: Initiative;
  /** Inbox decisions raised for this initiative (Scope also shows resolved ones). */
  decisions: InboxItem[];
  /** Mockups whose Blueprint doc belongs to this initiative. */
  mockups: MockupScreen[];
  /**
   * Saves an edit of the Architecture draft; the host shows it at once.
   * Absent = read-only: proposed tasks, cuts and Verification cannot be edited.
   */
  onEditDraft?: (edit: DraftEdit) => void;
  /** Where the plan is edited (Studio): text that is not saved yet shows here, also while the plan is read-only. */
  editsHere?: boolean;
  onResolveDecision: (id: string, optionId: string) => Promise<boolean>;
  /** Prefills the Studio composer with a pushback question for one specialist (Studio only). */
  onAskWhy?: (text: string, target: AskTarget) => void;
  onOpenMockup: (mockup: MockupScreen) => void;
  onOpenDoc: (docId: string) => void;
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

function Section({
  title,
  icon,
  aside,
  children,
}: {
  title: string;
  icon?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-b border-[var(--line)] px-4 py-4">
      <div className="mb-2.5 flex min-h-5 items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)] [&_svg]:size-3.5">
          {icon}
          {title}
        </h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="leading-relaxed text-[var(--ink-3)]">{children}</p>;
}

function Bullet({ children, aside, dot = 'var(--ink-3)' }: { children: ReactNode; aside?: ReactNode; dot?: string }) {
  return (
    <li className="flex items-start gap-2 leading-snug text-[var(--ink-2)]">
      <span aria-hidden className="mt-[6px] size-1 shrink-0 rounded-full" style={{ background: dot }} />
      <span className="min-w-0 flex-1">{children}</span>
      {aside}
    </li>
  );
}

function Bullets({ items, empty, dot }: { items: string[]; empty: string; dot?: string }) {
  if (items.length === 0) return <Empty>{empty}</Empty>;
  return (
    <ul className="space-y-1.5">
      {items.map((t, i) => (
        <Bullet key={i} dot={dot}>
          {t}
        </Bullet>
      ))}
    </ul>
  );
}

/** Small text action used inside plan rows (Ask why, Restore / Apply). */
function RowAction({
  children,
  onClick,
  disabled,
  title,
  'aria-label': ariaLabel,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  'aria-label'?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-[var(--ink-3)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:pointer-events-none disabled:opacity-45 [&_svg]:size-3',
        focusRing,
      )}
    >
      {children}
    </button>
  );
}

function AskWhy({ onClick, subject }: { onClick: () => void; subject: string }) {
  return (
    <RowAction onClick={onClick} title="Prefill the composer with a pushback question" aria-label={`Ask why: ${subject}`}>
      <MessageCircleQuestion />
      Ask why
    </RowAction>
  );
}

/** An Inbox decision answered in place: pick an option, then Decide. Resolved ones show the choice. */
function DecisionCard({
  item,
  onResolve,
  showTitle = true,
}: {
  item: InboxItem;
  onResolve: (id: string, optionId: string) => Promise<boolean>;
  showTitle?: boolean;
}) {
  const [chosen, setChosen] = useState<string | null>(item.options.find((o) => o.recommended)?.id ?? null);
  const [busy, setBusy] = useState(false);

  if (item.status !== 'open') {
    const picked = item.options.find((o) => o.id === item.chosenOption);
    return (
      <div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-[var(--ink-3)]">
        {item.status === 'resolved' ? (
          <>
            <Badge tone="approved">Decided</Badge>
            <span className="min-w-0 truncate text-[var(--ink-2)]">{picked?.label ?? item.chosenOption ?? 'No option'}</span>
          </>
        ) : (
          <Badge>Superseded</Badge>
        )}
      </div>
    );
  }

  return (
    <div className="mt-2 space-y-2">
      {showTitle && <div className="font-medium leading-snug text-[var(--ink)]">{item.title}</div>}
      <div role="radiogroup" aria-label={item.title} className="overflow-hidden rounded-md border border-[var(--line)]">
        {item.options.map((opt, i) => {
          const active = chosen === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={busy}
              onClick={() => setChosen(opt.id)}
              className={cn(
                'grid w-full grid-cols-[14px_minmax(0,1fr)] gap-x-2 px-2.5 py-2 text-left transition-colors duration-100',
                i > 0 && 'border-t border-[var(--line)]',
                focusRing,
                active ? 'bg-[var(--sel-bg)]' : 'hover:bg-[var(--surface-hover)]',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'mt-px flex size-3.5 items-center justify-center rounded-full border',
                  active ? 'border-[var(--ink)]' : 'border-[var(--line-strong)]',
                )}
              >
                {active && <span className="size-1.5 rounded-full bg-[var(--ink)]" />}
              </span>
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-[var(--ink)]">{opt.label}</span>
                  {opt.recommended && <Badge tone="approved">Recommended</Badge>}
                </span>
                {opt.consequence && <span className="mt-0.5 block leading-snug text-[var(--ink-3)]">{opt.consequence}</span>}
              </span>
            </button>
          );
        })}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-[var(--ink-3)]">Recorded to the Decision Log</span>
        <Button
          size="sm"
          variant="primary"
          disabled={!chosen || busy}
          onClick={() => {
            if (!chosen) return;
            setBusy(true);
            void onResolve(item.id, chosen).finally(() => setBusy(false));
          }}
        >
          {busy ? 'Deciding…' : 'Decide'}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scope tab: the six ideation bases
// ---------------------------------------------------------------------------

/** Scope: the six ideation bases of the Scope Brief. */
export function ScopeContent({ initiative, decisions, onResolveDecision, onAskWhy }: PlanContentProps) {
  const brief = initiative.scopeBrief;
  if (!brief) {
    return (
      <EmptyState icon={<ListChecks />} title="No Scope Brief yet">
        Discuss the intent in the thread, then run <span className="font-medium text-[var(--ink-2)]">Draft Scope</span>. One PM call
        covers directions, flaws, OSS, priorities, assumptions and open questions.
      </EmptyState>
    );
  }
  const byId = new Map(decisions.map((d) => [d.id, d]));
  return (
    <div>
      <section className="border-b border-[var(--line)] px-4 py-4">
        <p className="text-[13px] leading-relaxed text-[var(--ink)]">{brief.summary}</p>
        <div className="mt-2 font-mono text-[10.5px] text-[var(--ink-3)]">
          {brief.model} · {relativeTime(brief.createdAt)}
        </div>
      </section>

      <Section title="Directions">
        <Bullets items={brief.directions} empty="No higher-leverage alternatives found." dot="var(--info)" />
      </Section>

      <Section title="Flaws & Blind Spots">
        {brief.flaws.length === 0 ? (
          <Empty>None flagged.</Empty>
        ) : (
          <ul className="space-y-1">
            {brief.flaws.map((f, i) => (
              <Bullet
                key={i}
                dot="var(--draft)"
                aside={
                  onAskWhy && <AskWhy subject={f} onClick={() => onAskWhy(`Why is this a flaw: "${f}"? Here's where I disagree: `, 'pm')} />
                }
              >
                <span className="block pt-[3px]">{f}</span>
              </Bullet>
            ))}
          </ul>
        )}
      </Section>

      <Section title="OSS / Build-vs-Buy">
        {brief.ossTools.length === 0 ? (
          <Empty>Nothing worth adopting; build in-house.</Empty>
        ) : (
          <ul className="space-y-2">
            {brief.ossTools.map((t, i) => (
              <li key={i} className="leading-snug">
                <span className="font-mono text-[11.5px] font-medium text-[var(--ink)]">{t.name}</span>
                <span className="text-[var(--ink-2)]"> · {t.why}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Priorities">
        <div className="space-y-3">
          <div>
            <div className="mb-1.5 flex items-center gap-1.5">
              <Badge tone="approved" mono>
                v1
              </Badge>
              <span className="font-mono text-[10.5px] text-[var(--ink-3)]">{brief.priorities.v1.length}</span>
            </div>
            <Bullets items={brief.priorities.v1} empty="Nothing in v1." dot="var(--approved)" />
          </div>
          <div>
            <div className="mb-1.5 flex items-center gap-1.5">
              <Badge mono>Deferred</Badge>
              <span className="font-mono text-[10.5px] text-[var(--ink-3)]">{brief.priorities.defer.length}</span>
            </div>
            <Bullets items={brief.priorities.defer} empty="Nothing deferred." />
          </div>
        </div>
      </Section>

      <Section title="Assumptions">
        <Bullets items={brief.assumptions} empty="None stated." />
      </Section>

      <Section title="Open Questions">
        {brief.openQuestions.length === 0 ? (
          <Empty>No open questions.</Empty>
        ) : (
          <ol className="space-y-4">
            {brief.openQuestions.map((q) => {
              const item = q.decisionId ? byId.get(q.decisionId) : undefined;
              return (
                <li key={q.id}>
                  <div className="font-medium leading-snug text-[var(--ink)]">{q.question}</div>
                  {q.why && <p className="mt-0.5 leading-snug text-[var(--ink-3)]">{q.why}</p>}
                  {item ? (
                    <DecisionCard item={item} onResolve={onResolveDecision} showTitle={false} />
                  ) : (
                    onAskWhy && (
                      <div className="mt-1.5">
                        <RowAction onClick={() => onAskWhy(`On "${q.question}": `, 'pm')} title="Answer in the thread">
                          <MessageCircleQuestion />
                          Answer in thread
                        </RowAction>
                      </div>
                    )
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Spec tab: every control persists via PATCH and recomposes the Living Spec
// ---------------------------------------------------------------------------

/** Spec: every control persists via PATCH and recomposes the Living Spec; read-only without `onEditDraft`. */
export function SpecContent({
  initiative,
  decisions,
  mockups,
  onEditDraft,
  editsHere = false,
  onResolveDecision,
  onAskWhy,
  onOpenMockup,
  onOpenDoc,
}: PlanContentProps) {
  const draft = initiative.architectureDraft;
  const inBuild = initiative.phase === 'build';
  const locked = inBuild || !onEditDraft;
  const edit = onEditDraft ?? (() => {});
  const openDecisions = decisions.filter((d) => d.status === 'open' && d.kind === 'decision');

  return (
    <div>
      {!draft ? (
        <EmptyState icon={<ListChecks />} title="No Architecture draft yet">
          Lock the Scope Brief, then run <span className="font-medium text-[var(--ink-2)]">Draft Architecture</span>. One Architect call
          proposes modules, Verification and simplicity cuts.
        </EmptyState>
      ) : (
        <>
          {inBuild && (
            <div className="border-b border-[var(--line)] px-4 py-2.5 text-[11.5px] text-[var(--ink-3)]">
              Approved and in Build · the plan is locked.
            </div>
          )}
          <ArchitectureCheck draft={draft} />
          {editsHere && !inBuild ? (
            <VerificationField
              key={initiative.id}
              initiativeId={initiative.id}
              value={draft.verification}
              locked={locked}
              onSave={(verification) => edit(setVerification(verification))}
            />
          ) : (
            <VerificationSection>
              <VerificationText value={draft.verification} />
            </VerificationSection>
          )}
          <ProposedTasks tasks={draft.proposedTasks} locked={locked} onEdit={edit} />
          <SimplicityCuts
            cuts={draft.simplicityCuts}
            locked={locked}
            onEdit={edit}
            onAskWhy={onAskWhy}
          />
        </>
      )}

      {openDecisions.length > 0 && (
        <Section title="Open Decisions" aside={<span className="font-mono text-[10.5px] text-[var(--ink-3)]">{openDecisions.length}</span>}>
          <div className="space-y-5">
            {openDecisions.map((d) => (
              <DecisionCard key={d.id} item={d} onResolve={onResolveDecision} />
            ))}
          </div>
        </Section>
      )}

      {initiative.phase === 'design' && (
        <Section title="Mockups" icon={<Frame />}>
          {mockups.length === 0 ? (
            <Empty>No screens yet. Ask @designer in the thread to draft sandboxed mockups.</Empty>
          ) : (
            <ul className="-mx-1.5 space-y-px">
              {mockups.map((m) => (
                <li key={m.id} className="flex items-center gap-2 rounded-md px-1.5 py-1.5 hover:bg-[var(--surface-hover)]">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--ink)]">{m.title}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--ink-3)]">
                      v{m.version}
                      {m.approved && <span className="text-[var(--approved)]">· approved</span>}
                    </div>
                  </div>
                  <RowAction onClick={() => onOpenMockup(m)} aria-label={`Preview ${m.title}`}>
                    <Eye />
                    Preview
                  </RowAction>
                  <RowAction onClick={() => onOpenDoc(m.docId)} aria-label={`Open the document of ${m.title}`} title="Open document">
                    <FileText />
                  </RowAction>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
    </div>
  );
}

function ArchitectureCheck({ draft }: { draft: ArchitectureDraft }) {
  const [open, setOpen] = useState(false);
  const decoupled = draft.couplingStatus === 'decoupled';
  const so = draft.secondOpinion;
  return (
    <Section title="Architecture Check">
      <p className="leading-snug">
        <span className={cn('font-semibold', decoupled ? 'text-[var(--approved)]' : 'text-[var(--draft)]')}>
          {decoupled ? 'Decoupled ✓' : 'Coupled ⚠'}
        </span>
        <span className="text-[var(--ink-2)]"> · {draft.couplingSummary}</span>
      </p>
      {so ? (
        <div className="mt-3">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className={cn(
              '-mx-1 flex w-[calc(100%+0.5rem)] items-center gap-1.5 rounded-md px-1 py-1 text-left text-[var(--ink-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] [&_svg]:size-3.5',
              focusRing,
            )}
          >
            {open ? <ChevronDown className="shrink-0" /> : <ChevronRight className="shrink-0" />}
            <span className="font-medium">Second opinion</span>
            <span className={so.couplingStatus === 'decoupled' ? 'text-[var(--approved)]' : 'text-[var(--draft)]'}>
              {so.couplingStatus === 'decoupled' ? 'Decoupled' : 'Coupled'}
            </span>
            {!so.crossFamily && <TriangleAlert className="shrink-0 text-[var(--draft)]" aria-label="Not cross-family" />}
            <span className="ml-auto min-w-0 truncate font-mono text-[10.5px] text-[var(--ink-3)]">{so.model}</span>
          </button>
          {open && (
            <div className="mt-2 space-y-3 pl-5">
              {!so.crossFamily && (
                <p className="flex items-start gap-1.5 leading-snug text-[var(--draft)]">
                  <TriangleAlert className="mt-px size-3.5 shrink-0" />
                  {so.family === 'fake'
                    ? 'Simulated audit (no second provider configured). Not an independent check.'
                    : `Same model family as the Architect (${so.family}). Not an independent cross-family check.`}
                </p>
              )}
              <p className="leading-relaxed text-[var(--ink-2)]">{so.summary}</p>
              {so.couplingRisks.length > 0 && (
                <div>
                  <div className="mb-1 text-[11px] font-medium text-[var(--ink-3)]">Coupling risks</div>
                  <Bullets items={so.couplingRisks} empty="" dot="var(--danger)" />
                </div>
              )}
              {so.hiddenAssumptions.length > 0 && (
                <div>
                  <div className="mb-1 text-[11px] font-medium text-[var(--ink-3)]">Hidden assumptions</div>
                  <Bullets items={so.hiddenAssumptions} empty="" dot="var(--draft)" />
                </div>
              )}
              {so.warnings.filter((w) => w).length > 0 && (
                <ul className="space-y-1">
                  {so.warnings.map((w, i) => (
                    <li key={i} className="flex items-start gap-1.5 leading-snug text-[var(--draft)]">
                      <TriangleAlert className="mt-px size-3.5 shrink-0" />
                      {w}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <p className="mt-2 text-[11.5px] text-[var(--ink-3)]">No second opinion yet.</p>
      )}
    </Section>
  );
}

function VerificationSection({ aside, children }: { aside?: ReactNode; children: ReactNode }) {
  return (
    <Section title="Verification" icon={<FlaskConical />} aside={aside}>
      {children}
    </Section>
  );
}

const verificationText = '-mx-2 block w-[calc(100%+1rem)] resize-none rounded-md border border-transparent bg-transparent px-2 py-1.5 font-mono text-[12px] leading-relaxed text-[var(--ink)] transition-colors';

/** As tall as its text, up to 200px. */
function useGrowing(text: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);
  return ref;
}

function VerificationText({ value }: { value: string }) {
  return <textarea ref={useGrowing(value)} rows={1} value={value} readOnly aria-label="Verification" className={verificationText} />;
}

/** Text that is not saved waits in `verificationDrafts`: hiding the panel, switching, or a plan that is being written never loses it. */
function VerificationField({
  initiativeId,
  value,
  locked,
  onSave,
}: {
  initiativeId: string;
  value: string;
  /** An agent writes the plan: nothing can be saved until it is done. */
  locked: boolean;
  onSave: (v: string) => void;
}) {
  const text = useSyncExternalStore(verificationDrafts.subscribe, () => verificationDrafts.shown(initiativeId, value));
  const [focused, setFocused] = useState(false);
  const ref = useGrowing(text);
  const unsaved = verificationDrafts.unsaved(initiativeId, value);
  /** Another value was saved since the edit was begun: only Save, next to that value, replaces it. */
  const overtaken = verificationDrafts.overtaken(initiativeId, value);

  function save() {
    if (locked) return;
    if (unsaved !== null) onSave(unsaved);
    verificationDrafts.drop(initiativeId);
  }
  function saveIfSeen() {
    if (!overtaken) save();
  }

  // Hiding the panel (⌘J) or leaving unmounts the field without a blur: save then too. Text left from while the plan
  // was being written waits for its Save.
  const flush = useRef(() => {});
  useLayoutEffect(() => {
    flush.current = focused ? saveIfSeen : () => {};
  });
  useEffect(() => () => flush.current(), []);

  return (
    <VerificationSection
      aside={
        unsaved !== null && !locked ? (
          <Button
            size="sm"
            variant="primary"
            className="h-6"
            // Keep the click from blurring first and double-saving.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              save();
              ref.current?.blur();
            }}
          >
            Save
          </Button>
        ) : undefined
      }
    >
      <textarea
        ref={ref}
        rows={1}
        value={text}
        readOnly={locked}
        aria-label="Verification"
        onChange={(e) => verificationDrafts.keep(initiativeId, e.target.value, value)}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          saveIfSeen();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.blur();
          } else if (e.key === 'Escape' && !locked) {
            verificationDrafts.drop(initiativeId);
            requestAnimationFrame(() => ref.current?.blur());
          }
        }}
        className={cn(
          verificationText,
          !locked && 'hover:border-[var(--line)] focus:border-[var(--line-strong)] focus:bg-[var(--surface)] focus:outline-none',
        )}
      />
      {overtaken && (
        <div role="status" className="mt-1.5 text-[11.5px] leading-snug text-[var(--draft)]">
          Changed while you were editing. It is now: <span className="whitespace-pre-wrap break-words font-mono text-[11px]">{value}</span>
        </div>
      )}
      {!locked && focused && (
        <div className="mt-1 text-[10.5px] text-[var(--ink-3)]">
          {overtaken ? 'Save replaces it · Esc drops your text' : 'Enter to save · Shift+Enter for a new line · Esc to cancel'}
        </div>
      )}
    </VerificationSection>
  );
}

function taskIdOf(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'task'
  );
}

function ProposedTasks({ tasks, locked, onEdit }: { tasks: ProposedTask[]; locked: boolean; onEdit: (edit: DraftEdit) => void }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const [track, setTrack] = useState<TaskTrack>('feature');
  const enabledCount = tasks.filter((t) => t.enabled).length;
  const byId = new Map(tasks.map((t) => [t.id, t]));

  function add(e: FormEvent) {
    e.preventDefault();
    const t = title.trim();
    if (!t) return;
    onEdit(addTask({ id: freeTaskId(taskIdOf(t), tasks), title: t, track }));
    setTitle('');
    setAdding(false);
  }

  return (
    <Section
      title="Proposed Tasks"
      icon={<ListChecks />}
      aside={
        <span className="font-mono text-[10.5px] text-[var(--ink-3)]">
          {enabledCount} of {tasks.length} enabled
        </span>
      }
    >
      <ul className="-mx-1.5 space-y-px">
        {tasks.map((t) => {
          const open = expanded === t.id;
          return (
            <li key={t.id} className="group rounded-md px-1.5 py-1.5 hover:bg-[var(--surface-hover)]">
              <div className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={t.enabled}
                  disabled={locked}
                  onChange={() => onEdit(setTaskEnabled(t.id, !t.enabled))}
                  aria-label={`Include "${t.title}" in Build`}
                  className="mt-[3px] size-3.5 shrink-0 cursor-pointer accent-[var(--ink)] disabled:cursor-default"
                />
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setExpanded(open ? null : t.id)}
                    className={cn(
                      'block w-full rounded text-left font-medium leading-snug',
                      t.enabled ? 'text-[var(--ink)]' : 'text-[var(--ink-3)] line-through decoration-[var(--line-strong)]',
                      focusRing,
                    )}
                  >
                    {t.title}
                  </button>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <Badge mono tone={TRACK_TONE[t.track]}>
                      {t.track}
                    </Badge>
                    {t.moduleTag && <Badge mono>{t.moduleTag}</Badge>}
                    {t.dependsOn.map((dep) => {
                      const d = byId.get(dep);
                      const off = d ? !d.enabled : true;
                      return (
                        <span
                          key={dep}
                          title={off ? 'Disabled: this dependency is skipped on Approve' : d?.title}
                          className={cn(
                            'inline-flex h-5 max-w-[160px] items-center truncate rounded-full px-1.5 font-mono text-[10.5px]',
                            off ? 'bg-[var(--draft-bg)] text-[var(--draft)]' : 'bg-[var(--sel-bg)] text-[var(--ink-3)]',
                          )}
                        >
                          <span className="truncate">after {d?.title ?? dep}</span>
                        </span>
                      );
                    })}
                  </div>
                  {open && (
                    <div className="mt-2 space-y-1.5 leading-snug text-[var(--ink-2)]">
                      {t.description && <p>{t.description}</p>}
                      {t.acceptanceCriteria.length > 0 && (
                        <ul className="space-y-1">
                          {t.acceptanceCriteria.map((a, i) => (
                            <Bullet key={i} dot="var(--info)">
                              {a}
                            </Bullet>
                          ))}
                        </ul>
                      )}
                      {t.verification && <p className="font-mono text-[11px] text-[var(--ink-3)]">verify · {t.verification}</p>}
                      {!t.description && t.acceptanceCriteria.length === 0 && !t.verification && (
                        <p className="text-[var(--ink-3)]">No details. Uses the initiative's Verification.</p>
                      )}
                    </div>
                  )}
                </div>
                {!locked && (
                  <button
                    type="button"
                    onClick={() => onEdit(removeTask(t.id))}
                    disabled={tasks.length <= 1}
                    aria-label={`Remove "${t.title}"`}
                    title={tasks.length <= 1 ? 'A draft keeps at least one task' : 'Remove task'}
                    className={cn(
                      'flex size-5 shrink-0 items-center justify-center rounded text-[var(--ink-3)] opacity-60 transition-opacity hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] hover:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-25 [&_svg]:size-3',
                      focusRing,
                    )}
                  >
                    <X />
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {!locked &&
        (adding ? (
          <form onSubmit={add} className="mt-2 space-y-2">
            <Input
              autoFocus
              value={title}
              maxLength={300}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setAdding(false);
              }}
              placeholder="Task title"
              aria-label="New task title"
            />
            <div className="flex items-center gap-2">
              <Select<TaskTrack>
                size="sm"
                mono
                value={track}
                onValueChange={setTrack}
                options={TRACKS.map((t) => ({ value: t, label: t }))}
                aria-label="Track"
                className="w-[110px]"
              />
              <div className="ml-auto flex items-center gap-1.5">
                <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
                <Button size="sm" variant="primary" type="submit" disabled={!title.trim() || tasks.length >= 20}>
                  Add
                </Button>
              </div>
            </div>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            disabled={tasks.length >= 20}
            className={cn(
              'mt-1.5 inline-flex h-6 items-center gap-1 rounded-md px-1 text-[11.5px] font-medium text-[var(--ink-3)] hover:text-[var(--ink)] disabled:opacity-45 [&_svg]:size-3.5',
              focusRing,
            )}
          >
            <Plus />
            Add task
          </button>
        ))}
    </Section>
  );
}

function cutState(c: SimplicityCut): { label: string; tone: Tone } {
  if (c.applied) return { label: 'Applied', tone: 'approved' };
  return c.source === 'second_opinion' ? { label: 'Suggested', tone: 'info' } : { label: 'Restored', tone: 'neutral' };
}

function SimplicityCuts({
  cuts,
  locked,
  onEdit,
  onAskWhy,
}: {
  cuts: SimplicityCut[];
  locked: boolean;
  onEdit: (edit: DraftEdit) => void;
  onAskWhy?: (text: string, target: AskTarget) => void;
}) {
  const applied = cuts.filter((c) => c.applied).length;
  return (
    <Section
      title="Simplicity Cuts"
      icon={<Scissors />}
      aside={<span className="font-mono text-[10.5px] text-[var(--ink-3)]">{applied} applied</span>}
    >
      {cuts.length === 0 ? (
        <Empty>No cuts proposed.</Empty>
      ) : (
        <ul className="space-y-3">
          {cuts.map((c) => {
            const st = cutState(c);
            return (
              <li key={c.id}>
                <div className="flex items-start gap-2">
                  <span className={cn('min-w-0 flex-1 leading-snug', c.applied ? 'text-[var(--ink)]' : 'text-[var(--ink-2)]')}>{c.text}</span>
                  <Badge tone={st.tone}>{st.label}</Badge>
                </div>
                {c.rationale && <p className="mt-0.5 leading-snug text-[var(--ink-3)]">{c.rationale}</p>}
                <div className="-ml-1.5 mt-1 flex items-center gap-0.5">
                  {!locked && (
                    <RowAction
                      onClick={() => onEdit(setCutApplied(c.id, !c.applied))}
                      aria-label={`${c.applied ? 'Restore' : 'Apply'} cut: ${c.text}`}
                      title={c.applied ? 'Put this back into v1 scope' : 'Cut this from v1 scope'}
                    >
                      {c.applied ? 'Restore' : 'Apply'}
                    </RowAction>
                  )}
                  {onAskWhy && (
                    <AskWhy
                      subject={c.text}
                      onClick={() => onAskWhy(`Why cut "${c.text}" from v1? What breaks if we keep it? My concern: `, 'architect')}
                    />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
