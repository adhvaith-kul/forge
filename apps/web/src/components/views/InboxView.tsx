import { useEffect, useState } from 'react';
import { Check, GitMerge, MessageSquarePlus } from 'lucide-react';
import type { InboxItem, InboxOption, Initiative, Project, Task } from '#shared';
import { api } from '../../api.ts';
import { includesOpen } from '../../pr/comments.ts';
import { isHeadChanged, noteKey, taskAction, textDrafts, useComments, useTaskAction, useTextDraft } from '../../pr/data.ts';
import { shortSha } from '../../pr/diff.ts';
import { mergeState, resolutionAction } from '../../pr/page.ts';
import { ActorLabel } from '../BrandIcons.tsx';
import { ActionError } from '../pr/ActionError.tsx';
import { MergeUnknown } from '../pr/MergeNotices.tsx';
import { PanelLayout, PanelToggle, SidePanel } from '../panel/SidePanel.tsx';
import { inboxEntitySurface, kindOf, surfaceTitle } from '../../panel/registry.tsx';
import type { PanelHost } from '../../panel/types.ts';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { Badge, Button, EmptyState, Textarea, cn, focusRing } from '../ui/index.ts';
import { INBOX_KIND, Md, relativeTime } from './common.tsx';
import { MergeBox, taskChecks } from './MergeBox.tsx';

export const ENTITY_LABEL: Record<InboxItem['entityType'], string> = {
  initiative: 'Initiative',
  blueprint: 'Blueprint',
  task: 'Task',
  pr: 'PR',
  session: 'Session',
};

export interface Lookup {
  tasks: Task[];
  initiatives: Initiative[];
}

function linkedTask(item: InboxItem, lookup: Lookup): Task | null {
  if (item.entityType !== 'task' && item.entityType !== 'pr') return null;
  return lookup.tasks.find((t) => t.id === item.entityId) ?? null;
}

export function entityName(item: InboxItem, lookup: Lookup): string | null {
  if (item.entityType === 'initiative') return lookup.initiatives.find((i) => i.id === item.entityId)?.title ?? null;
  return linkedTask(item, lookup)?.title ?? null;
}

/** The reviewer family is explicit on the linked task's latest review; prefer it over a free-text requester. */
function requesterFamily(item: InboxItem, lookup: Lookup) {
  if (item.kind === 'decision') return null;
  return linkedTask(item, lookup)?.reviews.at(-1)?.reviewerFamily ?? null;
}

export function RequesterLabel({ item, lookup, project, className }: { item: InboxItem; lookup: Lookup; project: Project; className?: string }) {
  const family = requesterFamily(item, lookup);
  const review = linkedTask(item, lookup)?.reviews.at(-1);
  if (family && review && item.kind !== 'decision') {
    // e.g. "Codex Reviewer" for a review by the openai family.
    return <ActorLabel raw={`agent:reviewer:${family}`} className={className} />;
  }
  return <ActorLabel raw={item.requestedBy} roles={project.settings.roles} className={className} />;
}

/** Inbox: the selected item's detail (the item list is in the sidebar). */
export function InboxView({
  project,
  items,
  tasks,
  initiatives,
  selectedId,
  panel,
  onResolved,
}: {
  project: Project;
  items: InboxItem[];
  tasks: Task[];
  initiatives: Initiative[];
  /** Resolved selection (see `resolveSelection`). */
  selectedId: string | null;
  /** The selected item's side panel. */
  panel: PanelHost | null;
  onResolved: () => void;
}) {
  const lookup: Lookup = { tasks, initiatives };
  const selected = items.find((i) => i.id === selectedId) ?? null;

  if (!selected) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ViewHeader breadcrumb={[project.name, 'Inbox']} />
        <EmptyState className="flex-1" icon={<Check />} title="Inbox zero">
          Only Decisions, Sign-offs and Blockers land here. Nothing is waiting on you.
        </EmptyState>
      </div>
    );
  }

  return <InboxDetail key={selected.id} item={selected} lookup={lookup} project={project} panel={panel} onResolved={onResolved} />;
}

function InboxDetail({
  item,
  lookup,
  project,
  panel,
  onResolved,
}: {
  item: InboxItem;
  lookup: Lookup;
  project: Project;
  panel: PanelHost | null;
  onResolved: () => void;
}) {
  const kind = INBOX_KIND[item.kind];
  const task = linkedTask(item, lookup);
  const entity = entityName(item, lookup);
  const { reviewed, refused } = useReviewed(task);
  // One action at a time per task, whichever of its views began it.
  const subject = task?.id ?? item.id;
  const { pending } = useTaskAction(subject);
  const merge = task === null ? null : mergeState(task);
  const busy = pending !== null || merge !== null;

  async function resolve(input: { chosenOption?: string; note?: string; dismiss?: boolean }): Promise<boolean> {
    const action = resolutionAction(input.dismiss ? null : (input.chosenOption ?? null));
    const headSha = reviewed?.headSha ?? null;
    const done = await taskAction(subject, action, async () => {
      try {
        await api.resolveInbox(item.id, action === 'merge' ? { ...input, headSha } : input);
      } catch (e) {
        if (isHeadChanged(e)) refused(headSha);
        throw e;
      }
    });
    // Refused because of a new commit, too: the item and its task are loaded again.
    onResolved();
    return done;
  }

  /** The note goes once it was sent; anything typed since stays. */
  async function requestChanges(optionId: string, note: string) {
    const sent = await resolve({ chosenOption: optionId, note: note.trim() || undefined });
    if (sent) textDrafts.drop(changesKey, note);
  }

  // The same note as on the task's own page: both send it back to the same worker.
  const changesKey = noteKey(task?.id ?? item.id);

  const mergeOption = item.kind === 'signoff' ? item.options.find((o) => o.id === 'merge') : undefined;
  const changesOption = item.kind === 'signoff' ? item.options.find((o) => o.id === 'request_changes') : undefined;
  const entitySurface = panel ? inboxEntitySurface(item, panel.data) : null;
  const EntityIcon = entitySurface ? kindOf(entitySurface).icon : null;

  return (
    <PanelLayout host={panel} panel={panel && <SidePanel key={panel.handle.subject.key} host={panel} project={project} onRefresh={onResolved} />}>
      <ViewHeader
        breadcrumb={[project.name, 'Inbox']}
        status={
          <Badge tone={kind.tone}>
            <kind.Icon />
            {kind.label}
          </Badge>
        }
        actions={
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void resolve({ dismiss: true })}>
              Dismiss
            </Button>
            {panel && <PanelToggle host={panel} />}
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <article className="mx-auto w-full max-w-[760px] px-6 py-7">
          <h1 className="text-[17px] font-semibold leading-snug tracking-tight text-[var(--ink)]">{item.title}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-3)]">
            <RequesterLabel item={item} lookup={lookup} project={project} className="text-[var(--ink-2)]" />
            <span aria-hidden>·</span>
            <span>
              {ENTITY_LABEL[item.entityType]}
              {entity ? ` · ${entity}` : ''}
            </span>
            <span aria-hidden>·</span>
            <span>{relativeTime(item.createdAt)}</span>
            {panel && entitySurface && EntityIcon && (
              <Button size="sm" className="ml-auto" onClick={() => panel.handle.open(entitySurface)}>
                <EntityIcon />
                <span className="max-w-[200px] truncate">{surfaceTitle(entitySurface, panel.data)}</span>
              </Button>
            )}
          </div>

          <Md className="mt-5 text-[14px] text-[var(--ink-2)]">{item.body}</Md>

          <ActionError subject={subject} className="mt-5" />
          {task && <MergeUnknown task={task} onChecked={onResolved} className="mt-5" />}

          <div className="mt-6">
            {mergeOption && changesOption ? (
              <SignoffBox
                task={reviewed}
                changesKey={changesKey}
                baseBranch={project.settings.defaultBranch}
                mergeOption={mergeOption}
                busy={busy}
                merging={pending === 'merge' || merge === 'merging'}
                onMerge={() => void resolve({ chosenOption: mergeOption.id })}
                onRequestChanges={(note) => void requestChanges(changesOption.id, note)}
              />
            ) : (
              <OptionPicker
                options={item.options}
                headSha={reviewed?.headSha ?? null}
                busy={busy}
                confirmLabel={item.kind === 'decision' ? 'Confirm Decision' : 'Resolve'}
                onConfirm={(optionId, note) => void resolve({ chosenOption: optionId, note })}
              />
            )}
          </div>
        </article>
      </div>
    </PanelLayout>
  );
}

/**
 * The linked task as it was when the item was shown: what its checklist says, and what merging names. It follows the
 * task while its commit stays the same, and once a merge of that commit was refused.
 */
function useReviewed(task: Task | null): { reviewed: Task | null; refused: (headSha: string | null) => void } {
  const [shown, setShown] = useState(task);
  const [refused, setRefused] = useState<{ headSha: string | null } | null>(null);
  const follows = task !== null && (shown === null || task.headSha === shown.headSha || refused?.headSha === shown.headSha);
  const reviewed = follows ? task : shown;
  useEffect(() => setShown(reviewed), [reviewed]);
  return { reviewed, refused: (headSha) => setRefused({ headSha }) };
}

/** Radio option rows + an optional note that is hidden until asked for. */
function OptionPicker({
  options,
  headSha,
  busy,
  confirmLabel,
  onConfirm,
}: {
  options: InboxOption[];
  /** The commit an option that merges is about. */
  headSha: string | null;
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
                  {opt.id === 'override_merge' && headSha !== null && (
                    <span className="mt-0.5 block text-xs leading-snug text-[var(--ink-3)]">
                      Merges exactly <span className="font-mono">{shortSha(headSha)}</span>
                    </span>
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
  changesKey,
  baseBranch,
  mergeOption,
  busy,
  merging,
  onMerge,
  onRequestChanges,
}: {
  /** As it was reviewed. */
  task: Task | null;
  /** Which note Request Changes writes. */
  changesKey: string;
  baseBranch: string;
  mergeOption: InboxOption;
  busy: boolean;
  merging: boolean;
  onMerge: () => void;
  onRequestChanges: (note: string) => void;
}) {
  const [changesOpen, setChangesOpen] = useState(false);
  const note = useTextDraft(changesKey) ?? '';
  const included = includesOpen(useComments(task?.id ?? null).value);

  return (
    <MergeBox
      checks={task ? taskChecks(task) : []}
      branch={task?.branch ?? null}
      baseBranch={baseBranch}
      consequence={mergeOption.consequence}
      footer={
        changesOpen && (
          <div className="space-y-2">
            <Textarea
              autoFocus
              rows={3}
              value={note}
              readOnly={busy}
              onChange={(e) => textDrafts.set(changesKey, e.target.value)}
              placeholder="What should change? Sent to the worker as feedback."
              aria-label="Requested changes"
            />
            {included !== null && <p className="text-xs text-[var(--ink-3)]">{included}</p>}
          </div>
        )
      }
      actions={
        changesOpen ? (
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setChangesOpen(false)}>
              Cancel
            </Button>
            <Button disabled={busy} onClick={() => onRequestChanges(note)}>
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
              {merging ? 'Merging…' : 'Approve & Merge'}
            </Button>
          </>
        )
      }
    />
  );
}
