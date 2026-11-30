import { useState } from 'react';
import { Check, GitMerge, Inbox as InboxIcon, MessageSquarePlus } from 'lucide-react';
import type { InboxItem, InboxOption, Initiative, Project, Task } from '#shared';
import { api } from '../../api.ts';
import { ActorLabel } from '../BrandIcons.tsx';
import { BackButton, Badge, Button, EmptyState, Tabs, Textarea, cn, focusRing } from '../ui/index.ts';
import { ErrorNotice, INBOX_KIND, Md, relativeTime, useGuarded, useNarrowDetail } from './common.tsx';
import { MergeBox, taskChecks } from './MergeBox.tsx';

type Filter = 'all' | InboxItem['kind'];

const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'signoff', label: 'Sign-offs' },
  { value: 'decision', label: 'Decisions' },
  { value: 'blocker', label: 'Blockers' },
];

const ENTITY_LABEL: Record<InboxItem['entityType'], string> = {
  initiative: 'Initiative',
  blueprint: 'Blueprint',
  task: 'Task',
  pr: 'PR',
  session: 'Session',
};

interface Lookup {
  tasks: Task[];
  initiatives: Initiative[];
}

function linkedTask(item: InboxItem, lookup: Lookup): Task | null {
  if (item.entityType !== 'task' && item.entityType !== 'pr') return null;
  return lookup.tasks.find((t) => t.id === item.entityId) ?? null;
}

function entityName(item: InboxItem, lookup: Lookup): string | null {
  if (item.entityType === 'initiative') return lookup.initiatives.find((i) => i.id === item.entityId)?.title ?? null;
  return linkedTask(item, lookup)?.title ?? null;
}

/** The reviewer family is explicit on the linked task's latest review; prefer it over a free-text requester. */
function requesterFamily(item: InboxItem, lookup: Lookup) {
  if (item.kind === 'decision') return null;
  return linkedTask(item, lookup)?.reviews.at(-1)?.reviewerFamily ?? null;
}

function RequesterLabel({ item, lookup, project, className }: { item: InboxItem; lookup: Lookup; project: Project; className?: string }) {
  const family = requesterFamily(item, lookup);
  const review = linkedTask(item, lookup)?.reviews.at(-1);
  if (family && review && item.kind !== 'decision') {
    // e.g. "Codex Reviewer" for a review by the openai family.
    return <ActorLabel raw={`agent:reviewer:${family}`} className={className} />;
  }
  return <ActorLabel raw={item.requestedBy} roles={project.settings.roles} className={className} />;
}

export function InboxView({
  project,
  items,
  tasks,
  initiatives,
  onResolved,
  listOpen = true,
}: {
  project: Project;
  items: InboxItem[];
  tasks: Task[];
  initiatives: Initiative[];
  onResolved: () => void;
  /** Whether the item list shows beside the detail at `lg`+ (⌘B). */
  listOpen?: boolean;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const narrow = useNarrowDetail(listOpen);
  const lookup: Lookup = { tasks, initiatives };

  const visible = filter === 'all' ? items : items.filter((i) => i.kind === filter);
  const selected = visible.find((i) => i.id === selectedId) ?? visible[0] ?? null;
  const counts: Record<Filter, number> = {
    all: items.length,
    signoff: items.filter((i) => i.kind === 'signoff').length,
    decision: items.filter((i) => i.kind === 'decision').length,
    blocker: items.filter((i) => i.kind === 'blocker').length,
  };

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col lg:grid',
        listOpen ? 'lg:grid-cols-[300px_minmax(0,1fr)]' : 'lg:grid-cols-[minmax(0,1fr)]',
      )}
    >
      {/* Master list */}
      <section
        aria-label="Inbox items"
        className={cn('min-h-0 flex-1 flex-col border-[var(--line)] bg-[var(--sidebar)] lg:border-r', narrow.masterClass)}
      >
        <div className="flex h-11 shrink-0 items-stretch justify-between border-b border-[var(--line)] px-1.5">
          <Tabs
            dense
            aria-label="Filter inbox"
            items={FILTERS.map((f) => ({ value: f.value, label: f.label, count: counts[f.value] }))}
            value={filter}
            onChange={setFilter}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {visible.length === 0 ? (
            <EmptyState icon={<Check />} title={items.length === 0 ? 'Inbox zero' : 'Nothing in this view'}>
              {items.length === 0
                ? 'Only Decisions, Sign-offs and Blockers land here. Nothing is waiting on you.'
                : 'Switch filters to see the rest of your inbox.'}
            </EmptyState>
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {visible.map((item) => {
                const kind = INBOX_KIND[item.kind];
                const active = selected?.id === item.id;
                const entity = entityName(item, lookup);
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => {
                        setSelectedId(item.id);
                        narrow.open();
                      }}
                      className={cn(
                        'grid w-full grid-cols-[16px_minmax(0,1fr)] gap-x-2.5 px-4 py-3 text-left transition-colors duration-100',
                        focusRing,
                        active ? 'bg-[var(--sel-bg)]' : 'hover:bg-[var(--surface-hover)]',
                      )}
                    >
                      <kind.Icon aria-label={kind.label} className="mt-0.5 size-4" style={{ color: kind.color }} />
                      <div className="min-w-0">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate text-[13px] font-medium text-[var(--ink)]">{item.title}</span>
                          <span className="shrink-0 text-[11px] text-[var(--ink-3)]">{relativeTime(item.createdAt)}</span>
                        </div>
                        <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--ink-3)]">
                          <RequesterLabel item={item} lookup={lookup} project={project} className="shrink-0 text-[var(--ink-2)]" />
                          <span aria-hidden>·</span>
                          <span className="truncate">
                            {ENTITY_LABEL[item.entityType]}
                            {entity ? ` · ${entity}` : ''}
                          </span>
                        </div>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {/* Detail */}
      <section aria-label="Selected item" className={cn('min-h-0 min-w-0 flex-1 flex-col bg-[var(--canvas)]', narrow.detailClass)}>
        {selected ? (
          <InboxDetail
            key={selected.id}
            item={selected}
            lookup={lookup}
            project={project}
            onBack={narrow.back}
            onResolved={() => {
              setSelectedId(null);
              narrow.back();
              onResolved();
            }}
          />
        ) : (
          <EmptyState className="flex-1" icon={<InboxIcon />} title="Select an item">
            Decisions, sign-offs and blockers open here.
          </EmptyState>
        )}
      </section>
    </div>
  );
}

function InboxDetail({
  item,
  lookup,
  project,
  onBack,
  onResolved,
}: {
  item: InboxItem;
  lookup: Lookup;
  project: Project;
  onBack: () => void;
  onResolved: () => void;
}) {
  const kind = INBOX_KIND[item.kind];
  const task = linkedTask(item, lookup);
  const entity = entityName(item, lookup);
  const { busy, error, setError, run } = useGuarded();

  async function resolve(input: { chosenOption?: string; note?: string; dismiss?: boolean }) {
    const ok = await run(() => api.resolveInbox(item.id, input));
    if (ok) onResolved();
  }

  const mergeOption = item.kind === 'signoff' ? item.options.find((o) => o.id === 'merge') : undefined;
  const changesOption = item.kind === 'signoff' ? item.options.find((o) => o.id === 'request_changes') : undefined;

  return (
    <>
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--line)] px-4">
        <div className="flex min-w-0 items-center gap-2.5 text-[13px]">
          <BackButton onClick={onBack} label="Inbox" />
          <Badge tone={kind.tone}>
            <kind.Icon />
            {kind.label}
          </Badge>
          <RequesterLabel item={item} lookup={lookup} project={project} className="text-[var(--ink-2)]" />
        </div>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void resolve({ dismiss: true })}>
          Dismiss
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <article className="mx-auto w-full max-w-[760px] px-6 py-7">
          <h1 className="text-[17px] font-semibold leading-snug tracking-tight text-[var(--ink)]">{item.title}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-3)]">
            <span>
              {ENTITY_LABEL[item.entityType]}
              {entity ? ` · ${entity}` : ''}
            </span>
            <span aria-hidden>·</span>
            <span>{relativeTime(item.createdAt)}</span>
          </div>

          <Md className="mt-5 text-[14px] text-[var(--ink-2)]">{item.body}</Md>

          <ErrorNotice className="mt-5" message={error} onDismiss={() => setError(null)} />

          <div className="mt-6">
            {mergeOption && changesOption ? (
              <SignoffBox
                task={task}
                baseBranch={project.settings.defaultBranch}
                mergeOption={mergeOption}
                busy={busy}
                onMerge={() => void resolve({ chosenOption: mergeOption.id })}
                onRequestChanges={(note) => void resolve({ chosenOption: changesOption.id, note })}
              />
            ) : (
              <OptionPicker
                options={item.options}
                busy={busy}
                confirmLabel={item.kind === 'decision' ? 'Confirm Decision' : 'Resolve'}
                onConfirm={(optionId, note) => void resolve({ chosenOption: optionId, note })}
              />
            )}
          </div>
        </article>
      </div>
    </>
  );
}

/** Radio option rows + an optional note that is hidden until asked for. */
function OptionPicker({
  options,
  busy,
  confirmLabel,
  onConfirm,
}: {
  options: InboxOption[];
  busy: boolean;
  confirmLabel: string;
  onConfirm: (optionId: string | undefined, note: string | undefined) => void;
}) {
  const [chosen, setChosen] = useState<string | null>(options.find((o) => o.recommended)?.id ?? options[0]?.id ?? null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');

  return (
    <div className="space-y-4">
      {options.length > 0 && (
        <div role="radiogroup" aria-label="Options" className="overflow-hidden rounded-lg border border-[var(--line)]">
          {options.map((opt, i) => {
            const active = chosen === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setChosen(opt.id)}
                className={cn(
                  'grid w-full grid-cols-[16px_minmax(0,1fr)] gap-x-3 px-4 py-3 text-left transition-colors duration-100',
                  i > 0 && 'border-t border-[var(--line)]',
                  focusRing,
                  active ? 'bg-[var(--sel-bg)]' : 'hover:bg-[var(--surface-hover)]',
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'mt-0.5 flex size-4 items-center justify-center rounded-full border transition-colors',
                    active ? 'border-[var(--ink)]' : 'border-[var(--line-strong)]',
                  )}
                >
                  {active && <span className="size-2 rounded-full bg-[var(--ink)]" />}
                </span>
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--ink)]">{opt.label}</span>
                    {opt.recommended && <Badge tone="approved">Recommended</Badge>}
                  </span>
                  {opt.consequence && (
                    <span className="mt-0.5 block text-xs leading-snug text-[var(--ink-3)]">{opt.consequence}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {noteOpen ? (
        <Textarea
          autoFocus
          rows={3}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Why this choice? Recorded to the Decision Log."
          aria-label="Decision Log note"
        />
      ) : (
        <button
          type="button"
          onClick={() => setNoteOpen(true)}
          className={cn(
            'inline-flex items-center gap-1.5 rounded text-xs text-[var(--ink-3)] hover:text-[var(--ink)] [&_svg]:size-3.5',
            focusRing,
          )}
        >
          <MessageSquarePlus />
          Add note to Decision Log
        </button>
      )}

      <div className="flex justify-end">
        <Button
          variant="primary"
          disabled={busy || (options.length > 0 && !chosen)}
          onClick={() => onConfirm(chosen ?? undefined, note.trim() || undefined)}
        >
          <Check />
          {busy ? 'Saving…' : confirmLabel}
        </Button>
      </div>
    </div>
  );
}

/** Sign-off with explicit `merge` + `request_changes` options: merge box with the linked task's checklist. */
function SignoffBox({
  task,
  baseBranch,
  mergeOption,
  busy,
  onMerge,
  onRequestChanges,
}: {
  task: Task | null;
  baseBranch: string;
  mergeOption: InboxOption;
  busy: boolean;
  onMerge: () => void;
  onRequestChanges: (note: string | undefined) => void;
}) {
  const [changesOpen, setChangesOpen] = useState(false);
  const [note, setNote] = useState('');

  return (
    <MergeBox
      checks={task ? taskChecks(task) : []}
      showChecks
      branch={task?.branch ?? null}
      baseBranch={baseBranch}
      consequence={mergeOption.consequence}
      footer={
        changesOpen && (
          <Textarea
            autoFocus
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What should change? Sent to the worker as feedback."
            aria-label="Requested changes"
          />
        )
      }
      actions={
        changesOpen ? (
          <>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setChangesOpen(false);
                setNote('');
              }}
            >
              Cancel
            </Button>
            <Button disabled={busy} onClick={() => onRequestChanges(note.trim() || undefined)}>
              Send Request
            </Button>
          </>
        ) : (
          <>
            <Button disabled={busy} onClick={() => setChangesOpen(true)}>
              Request Changes
            </Button>
            <Button variant="positive" disabled={busy} onClick={onMerge}>
              <GitMerge />
              {busy ? 'Merging…' : 'Approve & Merge'}
            </Button>
          </>
        )
      }
    />
  );
}
