import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, FileText, Monitor, Play, Plus } from 'lucide-react';
import type { BlueprintDoc, ContextSnapshot, InboxItem, MockupScreen, Project, Task, Turn } from '#shared';
import { useTaskAction } from '../../pr/data.ts';
import { groupDocs, groupInbox, groupTasks, type groupInitiatives } from '../../shell/lists.ts';
import { fillColor } from '../../shell/contextFill.ts';
import { docKey, mockupKey } from '../../shell/selection.ts';
import { FamilyIcon, PROVIDER_FAMILY } from '../BrandIcons.tsx';
import { Working } from '../chat/Working.tsx';
import { fmtTokens } from '../ContextGrid.tsx';
import { Button, Menu, MenuItem, MenuPopup, MenuTrigger, Tooltip, cn, focusRing } from '../ui/index.ts';
import { sessionTitle } from '../views/ContextView.tsx';
import { ENTITY_LABEL, RequesterLabel, entityName, type Lookup } from '../views/InboxView.tsx';
import { PHASE_LABEL } from '../views/StudioView.tsx';
import { INBOX_KIND, TaskStatusIcon, relativeTime } from '../views/common.tsx';

/** Section header: uppercase 11px label, optional icon actions on the right. */
function ListHeader({ label, aside }: { label: string; aside?: ReactNode }) {
  return (
    <div className="flex h-7 items-center justify-between gap-2 pl-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">
      <span className="truncate">{label}</span>
      {aside}
    </div>
  );
}

/** Group label inside a section, with its item count. */
function GroupLabel({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex h-7 items-center justify-between gap-2 px-2.5 text-[11px] font-medium text-[var(--ink-3)]">
      <span className="truncate">{label}</span>
      <span className="font-mono tabular-nums">{count}</span>
    </div>
  );
}

function EmptyLine({ children }: { children: ReactNode }) {
  return <div className="px-2.5 py-2 text-xs text-[var(--ink-3)]">{children}</div>;
}

const rowBase = (active: boolean) =>
  cn(
    'w-full min-w-0 rounded-md px-2.5 text-left transition-colors duration-100',
    focusRing,
    active ? 'bg-[var(--sel-bg)]' : 'hover:bg-[var(--surface-hover)]',
  );

/** Two-line row (~48px): title 13px medium ink, meta 11px ink-3. */
function TwoLineRow({
  active,
  onClick,
  onFocusChange,
  icon,
  title,
  meta,
  className,
}: {
  active: boolean;
  onClick: () => void;
  onFocusChange?: (focused: boolean) => void;
  icon?: ReactNode;
  title: ReactNode;
  meta: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onFocus={onFocusChange && (() => onFocusChange(true))}
      onBlur={onFocusChange && (() => onFocusChange(false))}
      aria-current={active ? 'true' : undefined}
      className={cn(rowBase(active), 'grid min-h-12 items-center gap-x-2 py-1.5', icon ? 'grid-cols-[16px_minmax(0,1fr)]' : 'grid-cols-1', className)}
    >
      {icon && <span className="flex self-start pt-[3px]">{icon}</span>}
      <span className="min-w-0">
        <span className="block truncate text-[13px] font-medium text-[var(--ink)]">{title}</span>
        <span className="mt-0.5 block truncate text-[11px] text-[var(--ink-3)]">{meta}</span>
      </span>
    </button>
  );
}

const headerIconButton = 'h-6 w-6 [&_svg]:size-4';

// ---------------------------------------------------------------------------

const DONE_KEY = 'al.studio.done';

function initialDoneOpen(): boolean {
  try {
    return localStorage.getItem(DONE_KEY) === 'open';
  } catch {
    return false;
  }
}

/** When the initiative's earliest turn in flight started; null when only its tasks are running. */
function workingSince(initiativeId: string, turns: readonly Turn[]): string | null {
  return turns.filter((t) => t.initiativeId === initiativeId).map((t) => t.startedAt).sort()[0] ?? null;
}

export function StudioList({
  groups,
  turns,
  selectedId,
  onSelect,
  onNew,
}: {
  groups: ReturnType<typeof groupInitiatives>;
  /** Studio turns in flight. */
  turns: readonly Turn[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  const [doneOpen, setDoneOpen] = useState(initialDoneOpen);
  const [focusedId, setFocusedId] = useState<string | null>(null);

  function keepDone(open: boolean) {
    setDoneOpen(open);
    try {
      localStorage.setItem(DONE_KEY, open ? 'open' : 'closed');
    } catch {
      // storage unavailable: the group simply isn't remembered
    }
  }

  return (
    <>
      <ListHeader
        label="Initiatives"
        aside={
          <Tooltip label="New initiative">
            <Button variant="ghost" size="icon-sm" className={headerIconButton} aria-label="New initiative" onClick={onNew}>
              <Plus />
            </Button>
          </Tooltip>
        }
      />
      {groups.length === 0 && <EmptyLine>No initiatives yet.</EmptyLine>}
      {/* One flat list: a row that moves to another group stays the same element, and so keeps keyboard focus. */}
      <div className="space-y-px">
        {groups.flatMap((group) => {
          // The group of the selected initiative, and of the focused row, is always open.
          const open = group.id !== 'done' || doneOpen || group.initiatives.some((ini) => ini.id === selectedId || ini.id === focusedId);
          const Chevron = open ? ChevronDown : ChevronRight;
          const label =
            group.id === 'done' ? (
              <button
                type="button"
                aria-expanded={open}
                onClick={() => keepDone(!open)}
                className={cn(
                  'flex h-7 w-full items-center gap-1 rounded-md px-2.5 text-[11px] font-medium text-[var(--ink-3)] transition-colors hover:text-[var(--ink-2)]',
                  focusRing,
                )}
              >
                <span className="truncate">{group.label}</span>
                <Chevron aria-hidden className="size-3" />
                <span className="ml-auto font-mono tabular-nums">{group.initiatives.length}</span>
              </button>
            ) : (
              <GroupLabel label={group.label} count={group.initiatives.length} />
            );
          const rows = open
            ? group.initiatives.map((ini) => (
                <TwoLineRow
                  key={ini.id}
                  active={selectedId === ini.id}
                  onClick={() => onSelect(ini.id)}
                  onFocusChange={(focused) => setFocusedId((cur) => (focused ? ini.id : cur === ini.id ? null : cur))}
                  title={ini.title}
                  meta={
                    group.id === 'working' ? (
                      <Working since={workingSince(ini.id, turns)} className="text-[var(--info)]" />
                    ) : (
                      <>
                        <span className={ini.phase === 'build' ? 'text-[var(--approved)]' : undefined}>{PHASE_LABEL[ini.phase]}</span>
                        {' · '}
                        {relativeTime(ini.updatedAt)}
                      </>
                    )
                  }
                />
              ))
            : [];
          return [
            <div key={`group:${group.id}`} className="pt-1 first:pt-0">
              {label}
            </div>,
            ...rows,
          ];
        })}
      </div>
    </>
  );
}

export function BuildList({
  tasks,
  selectedId,
  onSelect,
  onRun,
}: {
  tasks: Task[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onRun: (taskId: string) => void;
}) {
  const groups = groupTasks(tasks);
  return (
    <>
      <ListHeader label="Tasks" />
      {tasks.length === 0 && <EmptyLine>No tasks yet. Add some in Plan.</EmptyLine>}
      {groups.map((group) => (
        <div key={group.label} className="mb-1">
          <GroupLabel label={group.label} count={group.tasks.length} />
          {group.tasks.map((t) => (
            <div key={t.id} className="group relative">
              <TwoLineRow
                active={selectedId === t.id}
                onClick={() => onSelect(t.id)}
                icon={<TaskStatusIcon status={t.status} className="size-4" />}
                title={t.title}
                meta={
                  <span className="font-mono">
                    {t.prNumber ? `#${t.prNumber} · ` : ''}
                    {t.branch ?? t.track}
                  </span>
                }
                className={t.status === 'ready' ? 'pr-14' : undefined}
              />
              {t.status === 'ready' && <RunButton task={t} onRun={() => onRun(t.id)} />}
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

function RunButton({ task, onRun }: { task: Task; onRun: () => void }) {
  const { pending } = useTaskAction(task.id);
  return (
    <Button
      size="sm"
      variant="secondary"
      className="absolute right-1.5 top-1/2 h-6 -translate-y-1/2 px-2 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
      disabled={pending !== null}
      onClick={onRun}
      aria-label={`Run ${task.title}`}
    >
      <Play />
      Run
    </Button>
  );
}

function VersionChip({ version, approved }: { version: number; approved: boolean }) {
  return (
    <span
      className="shrink-0 font-mono text-[11px]"
      style={{ color: approved ? 'var(--approved)' : 'var(--draft)' }}
      title={approved ? 'Approved' : 'Draft changes awaiting approval'}
    >
      v{version}
    </span>
  );
}

export function BlueprintList({
  docs,
  mockups,
  selectedId,
  onSelect,
  onNewDoc,
  onNewMockup,
}: {
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  /** Namespaced id: `doc:<id>` or `mockup:<id>`. */
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNewDoc: () => void;
  onNewMockup: () => void;
}) {
  const groups = groupDocs(docs);
  const row = (active: boolean) => cn(rowBase(active), 'flex h-8 items-center gap-2 text-[13px] [&_svg]:size-4 [&_svg]:shrink-0');
  return (
    <>
      <ListHeader
        label="Documents"
        aside={
          <Menu>
            <Tooltip label="New">
              <MenuTrigger
                aria-label="New document or mockup"
                render={
                  <Button variant="ghost" size="icon-sm" className={headerIconButton}>
                    <Plus />
                  </Button>
                }
              />
            </Tooltip>
            <MenuPopup align="end">
              <MenuItem icon={<FileText />} label="New document" onClick={onNewDoc} />
              <MenuItem icon={<Monitor />} label="New mockup" onClick={onNewMockup} />
            </MenuPopup>
          </Menu>
        }
      />
      {docs.length === 0 && mockups.length === 0 && <EmptyLine>No documents yet.</EmptyLine>}
      {groups.map((g) => (
        <div key={g.kind.id} className="mb-1">
          <GroupLabel label={g.kind.label} count={g.docs.length} />
          {g.docs.map((d) => {
            const active = selectedId === docKey(d.id);
            return (
              <button key={d.id} type="button" aria-current={active ? 'true' : undefined} onClick={() => onSelect(docKey(d.id))} className={row(active)}>
                <FileText className="text-[var(--cyan)]" />
                <span className="min-w-0 flex-1 truncate font-medium text-[var(--ink)]">{d.title}</span>
                <VersionChip version={d.version} approved={d.approvedVersion === d.version} />
              </button>
            );
          })}
        </div>
      ))}
      {mockups.length > 0 && (
        <div className="mb-1">
          <GroupLabel label="Mockups" count={mockups.length} />
          {mockups.map((m) => {
            const active = selectedId === mockupKey(m.id);
            return (
              <button key={m.id} type="button" aria-current={active ? 'true' : undefined} onClick={() => onSelect(mockupKey(m.id))} className={row(active)}>
                <Monitor className="text-[var(--merged)]" />
                <span className="min-w-0 flex-1 truncate font-medium text-[var(--ink)]">{m.title}</span>
                <VersionChip version={m.version} approved={m.approved} />
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

export function InboxList({
  items,
  lookup,
  project,
  selectedId,
  onSelect,
}: {
  items: InboxItem[];
  lookup: Lookup;
  project: Project;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const groups = groupInbox(items);
  return (
    <>
      <ListHeader label="Items" />
      {groups.length === 0 && <EmptyLine>Nothing is waiting on you.</EmptyLine>}
      {groups.map((g) => (
        <div key={g.kind} className="mb-1">
          <GroupLabel label={g.label} count={g.items.length} />
          {g.items.map((item) => {
            const kind = INBOX_KIND[item.kind];
            const active = selectedId === item.id;
            const entity = entityName(item, lookup);
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelect(item.id)}
                className={cn(rowBase(active), 'grid min-h-12 grid-cols-[16px_minmax(0,1fr)] gap-x-2 py-1.5')}
              >
                <kind.Icon aria-label={kind.label} className="mt-[3px] size-4" style={{ color: kind.color }} />
                <span className="min-w-0">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[13px] font-medium text-[var(--ink)]">{item.title}</span>
                    <span className="shrink-0 text-[11px] text-[var(--ink-3)]">{relativeTime(item.createdAt)}</span>
                  </span>
                  <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--ink-3)]">
                    <RequesterLabel item={item} lookup={lookup} project={project} className="shrink-0 text-[var(--ink-2)]" />
                    <span aria-hidden>·</span>
                    <span className="truncate">
                      {ENTITY_LABEL[item.entityType]}
                      {entity ? ` · ${entity}` : ''}
                    </span>
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </>
  );
}

export function ContextList({
  sessions,
  tasks,
  selectedId,
  onSelect,
}: {
  sessions: ContextSnapshot[];
  tasks: Task[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <>
      <ListHeader label="Sessions" aside={<span className="pr-2.5 font-mono font-normal tabular-nums">{sessions.length}</span>} />
      {sessions.length === 0 && <EmptyLine>No active sessions.</EmptyLine>}
      <div className="space-y-px">
        {sessions.map((s) => {
          const active = selectedId === s.sessionId;
          const t = sessionTitle(s, tasks);
          const pct = s.fillRatio * 100;
          return (
            <button
              key={s.sessionId}
              type="button"
              aria-current={active ? 'true' : undefined}
              onClick={() => onSelect(s.sessionId)}
              className={cn(rowBase(active), 'py-2 text-xs')}
            >
              <div className="flex items-center gap-2">
                <FamilyIcon family={PROVIDER_FAMILY[s.provider]} className="size-4" />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ink)]">{t.label}</span>
                <span
                  className={cn(
                    'shrink-0 rounded px-1 font-mono text-[10px] leading-4',
                    s.tier === 'owned' ? 'bg-[var(--cyan-bg)] text-[var(--cyan)]' : 'bg-[var(--sel-bg)] text-[var(--ink-3)]',
                  )}
                  title={s.tier === 'owned' ? 'API · Full Control' : 'CLI · Handoff Control'}
                >
                  {s.tier === 'owned' ? 'API' : 'CLI'}
                </span>
              </div>
              <div className="mt-2 flex items-center gap-2 pl-6">
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--sel-bg)]">
                  <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct)}%`, background: fillColor(s) }} />
                </div>
                <span className="w-9 shrink-0 text-right font-mono text-[11px] tabular-nums text-[var(--ink-3)]">{pct.toFixed(0)}%</span>
              </div>
              <div className="mt-1 flex justify-between gap-2 pl-6 font-mono text-[11px] text-[var(--ink-3)]">
                <span className="truncate">{t.sub}</span>
                <span className="shrink-0">{fmtTokens(s.usedTokens)}</span>
              </div>
            </button>
          );
        })}
      </div>
    </>
  );
}
