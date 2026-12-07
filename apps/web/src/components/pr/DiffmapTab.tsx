// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/pullRequest/guide/GuideTour.tsx
import { memo, useEffect, useEffectEvent, useMemo, useRef } from 'react';
import {
  Accessibility,
  ArrowRight,
  Boxes,
  CircleHelp,
  Database,
  FileWarning,
  FlaskConical,
  History,
  Layout,
  Plug,
  Scale,
  Settings2,
  ShieldAlert,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import type { Diffmap, DiffmapAttention, DiffmapExcerpt, Task } from '#shared';
import type { TaskDiff, TaskDiffFile } from '../../api.ts';
import { reloadDiff, taskPages, useFold } from '../../pr/data.ts';
import { fileNote, pathLabel, startsCollapsed } from '../../pr/diff.ts';
import { hunksIn, parseFilePatch, type ParsedPatch } from '../../pr/patch.ts';
import type { Loaded } from '../../shell/keyedLoads.ts';
import type { PrTarget, TaskPage } from '../../shell/taskPages.ts';
import { FileIcon } from '../BrandIcons.tsx';
import { DiffExcerpt } from '../diff/DiffExcerpt.tsx';
import { DiffWorkers } from '../diff/DiffWorkers.tsx';
import { isTextEntry, overlayOpen } from '../panel/SidePanel.tsx';
import { Badge, Button, Kbd, Notice, cn, focusRing, type Tone } from '../ui/index.ts';
import { plural } from '../views/common.tsx';
import { DiffCounts } from './DiffCounts.tsx';
import { MermaidDiagram } from './MermaidDiagram.tsx';
import { LoadFailed } from './LoadFailed.tsx';
import { useKeptScroll } from './useKeptScroll.ts';

type Stop = Diffmap['nodes'][number];
type StopFile = Stop['files'][number];

const KIND: Record<Stop['kind'], { label: string; Icon: LucideIcon; color: string }> = {
  module: { label: 'Module', Icon: Boxes, color: 'var(--info)' },
  api: { label: 'API', Icon: Plug, color: 'var(--cyan)' },
  ui: { label: 'UI', Icon: Layout, color: 'var(--merged)' },
  data: { label: 'Data', Icon: Database, color: 'var(--draft)' },
  test: { label: 'Test', Icon: FlaskConical, color: 'var(--approved)' },
  config: { label: 'Config', Icon: Settings2, color: 'var(--ink-3)' },
};

const ATTENTION: Record<DiffmapAttention['kind'], { label: string; Icon: LucideIcon; tone: Tone }> = {
  risk: { label: 'Risk', Icon: ShieldAlert, tone: 'danger' },
  contract: { label: 'Contract', Icon: FileWarning, tone: 'draft' },
  tradeoff: { label: 'Tradeoff', Icon: Scale, tone: 'info' },
  product: { label: 'Product', Icon: Sparkles, tone: 'merged' },
  accessibility: { label: 'Accessibility', Icon: Accessibility, tone: 'cyan' },
};

/** The walkthrough was written for another commit than the task's head: the task changed after it. */
function diffmapStale(diffmap: Diffmap, taskHead: string | null): boolean {
  return Boolean(diffmap.headSha && taskHead && diffmap.headSha !== taskHead);
}

/** The change as a tour: the diagram, then its stops in order, each with the hunks it is about. */
export default memo(DiffmapTab);

function DiffmapTab({
  task,
  pageKey,
  page,
  active,
  diff,
  onGoTo,
}: {
  task: Task;
  pageKey: string;
  page: TaskPage;
  active: boolean;
  diff: Loaded<TaskDiff>;
  onGoTo: (to: PrTarget) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useKeptScroll(
    scrollRef,
    active,
    () => taskPages.scrollOf(pageKey, 'diffmap'),
    (top) => taskPages.keepScroll(pageKey, 'diffmap', top),
  );
  const headingRef = useRef<HTMLHeadingElement>(null);
  const stops = task.diffmap?.nodes ?? [];
  const at = Math.max(0, stops.findIndex((s) => s.id === page.stop));
  const stop = stops[at];
  const moved = useRef(false);

  function select(next: Stop | undefined) {
    if (!next || next.id === stop?.id) return;
    moved.current = true;
    taskPages.selectStop(pageKey, next.id);
  }

  // A step shows the stop it went to.
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    headingRef.current?.scrollIntoView({ block: 'nearest' });
  }, [stop?.id]);

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    const here = scrollRef.current;
    // Under a maximized panel it is still mounted, but not what is looked at.
    if ((key !== 'j' && key !== 'k') || !here || here.closest('[inert]') || isTextEntry(document.activeElement) || overlayOpen(here)) return;
    e.preventDefault();
    select(stops[at + (key === 'j' ? 1 : -1)]);
  });
  useEffect(() => {
    if (!active) return;
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [active]);

  if (!task.diffmap) return null;
  const stale = diffmapStale(task.diffmap, task.headSha);
  // Excerpt lines are of the walkthrough's commit: they are read from the loaded diff only when it is of that commit.
  const excerptDiff = diff.value && (!task.diffmap.headSha || !diff.value.headSha || diff.value.headSha === task.diffmap.headSha) ? diff.value : null;
  return (
    <div ref={scrollRef} aria-keyshortcuts="J K" className="@container h-full overflow-y-auto">
      <div>
        {stale && (
          <Notice tone="draft" role="status" className="mx-6 mt-5">
            <History className="mt-px" aria-hidden />
            <span>
              <span className="font-semibold">Stale walkthrough.</span> It was written for {task.diffmap.headSha!.slice(0, 7)}; the branch is now at{' '}
              {task.headSha!.slice(0, 7)}. Its stops and excerpts may not match the current diff until the next run writes a new one.
            </span>
          </Notice>
        )}
        <section aria-label="Diagram" className="border-b border-[var(--line)] px-6 py-8">
          <MermaidDiagram chart={task.diffmap.mermaidDiagram} />
        </section>
        <div className="grid gap-x-6 px-6 py-5 @min-[900px]:grid-cols-[240px_minmax(0,1fr)]">
          <nav aria-label="Stops" className="mb-5 self-start @min-[900px]:sticky @min-[900px]:top-5 @min-[900px]:mb-0">
            <ol className="space-y-px">
              {stops.map((s, i) => (
                <li key={s.id}>
                  <StopRow stop={s} number={i + 1} active={s === stop} onSelect={() => select(s)} />
                </li>
              ))}
            </ol>
            {stops.length > 1 && (
              <p className="mt-2 flex items-center gap-1.5 px-2 text-[11px] text-[var(--ink-3)] [@media(hover:none)]:hidden">
                <Kbd>J</Kbd>
                <Kbd>K</Kbd>
                next, previous
              </p>
            )}
          </nav>
          {stop && (
            <DiffWorkers>
              <section key={stop.id} aria-label={stop.title} className="min-w-0">
                <h3 ref={headingRef} className="flex scroll-mt-5 items-center gap-2 text-[15px] font-semibold text-[var(--ink)]">
                  <span className="min-w-0 truncate">{stop.title}</span>
                  <span className="shrink-0 text-xs font-normal text-[var(--ink-3)]">{KIND[stop.kind].label}</span>
                </h3>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--ink-2)]">{stop.summary}</p>
                {stop.attention && <AttentionNote attention={stop.attention} />}
                {diff.error !== null && <LoadFailed className="mt-4" message={diff.error} onRetry={() => void reloadDiff(task.id)} />}
                {(stop.excerpts ?? []).length > 0 && (
                  <section aria-label="Lines to read" className="mt-4 space-y-3">
                    {(stop.excerpts ?? []).map((ex, i) => (
                      <ExcerptBlock
                        key={`${ex.path}:${ex.side}:${ex.start}:${i}`}
                        excerpt={ex}
                        diff={excerptDiff}
                        loading={diff.value === null && diff.error === null}
                        hasCode={task.branch !== null}
                        onGoTo={onGoTo}
                      />
                    ))}
                  </section>
                )}
                {(stop.questions ?? []).length > 0 && <Questions questions={stop.questions!} />}
                <ul className="mt-4 space-y-4">
                  {stop.files.map((f, i) => (
                    <li key={i}>
                      <StopFileBlock pageKey={pageKey} stopFile={f} diff={diff.value} failed={diff.error !== null} hasCode={task.branch !== null} onGoTo={onGoTo} />
                    </li>
                  ))}
                </ul>
              </section>
            </DiffWorkers>
          )}
        </div>
      </div>
    </div>
  );
}

function StopRow({ stop, number, active, onSelect }: { stop: Stop; number: number; active: boolean; onSelect: () => void }) {
  const kind = KIND[stop.kind];
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active ? 'step' : undefined}
      className={cn(
        'grid w-full grid-cols-[16px_minmax(0,1fr)] gap-x-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
        focusRing,
        active ? 'bg-[var(--sel-bg)]' : 'hover:bg-[var(--surface-hover)]',
      )}
    >
      <kind.Icon className="mt-px size-3.5" style={{ color: kind.color }} aria-hidden />
      <span className="min-w-0">
        <span className="block truncate font-medium text-[var(--ink)]">
          {number}. {stop.title}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--ink-3)]">
          <span className="min-w-0 truncate">
            {kind.label} · {plural(stop.files.length, 'file')}
          </span>
          {stop.attention && (
            <Badge tone={ATTENTION[stop.attention.kind].tone} className="h-4 px-1.5 text-[10px]">
              {ATTENTION[stop.attention.kind].label}
            </Badge>
          )}
        </span>
      </span>
    </button>
  );
}

function StopFileBlock({
  pageKey,
  stopFile,
  diff,
  failed,
  hasCode,
  onGoTo,
}: {
  pageKey: string;
  stopFile: StopFile;
  diff: TaskDiff | null;
  failed: boolean;
  hasCode: boolean;
  onGoTo: (to: PrTarget) => void;
}) {
  const { path, startLine, endLine, reason } = stopFile;
  const range = startLine === undefined ? null : { start: startLine, end: endLine ?? startLine };
  const file = diff?.files.find((f) => f.path === path);
  const label = file ? pathLabel(file) : path;
  return (
    <div className="overflow-clip rounded-lg border border-[var(--line)]">
      <div className="flex min-h-9 items-center gap-2 border-b border-[var(--line)] bg-[var(--surface)] px-3 py-1 text-xs">
        <FileIcon path={path} />
        <span className="min-w-0 truncate font-mono text-[12px] text-[var(--ink)]" title={label}>
          {label}
          {range && <span className="text-[var(--ink-3)]"> · L{range.start === range.end ? range.start : `${range.start}–${range.end}`}</span>}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {file && file.additions + file.deletions > 0 && <DiffCounts additions={file.additions} deletions={file.deletions} className="text-[11px]" />}
          {file && hasCode && (
            <Button variant="ghost" size="sm" onClick={() => onGoTo({ tab: 'code', file: path, side: 'additions', line: range?.start ?? null })}>
              Open in Code
              <ArrowRight />
            </Button>
          )}
        </span>
      </div>
      <p className="px-3 py-2 text-xs leading-relaxed text-[var(--ink-2)]">{reason}</p>
      {file ? (
        <Hunks pageKey={pageKey} file={file} range={range} of={diff!} />
      ) : (
        !failed && <p className="border-t border-[var(--line)] px-3 py-2 text-xs text-[var(--ink-3)]">{diff === null ? 'Loading the diff…' : diff.truncated ? 'Not among the listed files' : 'Not changed in this branch'}</p>
      )}
    </div>
  );
}

/** Excerpts are not virtualized, as Code is. */
const MAX_ROWS = 2_000;

/** The file's hunks showing any line of `range`; the whole diff without one. A large one opens on request, as in Code. */
function Hunks({ pageKey, file, range, of }: { pageKey: string; file: TaskDiffFile; range: { start: number; end: number } | null; of: TaskDiff }) {
  const [open, setOpen] = useFold(pageKey, `stop:${file.path}`, !startsCollapsed(file));
  const { start, end } = range ?? { start: 0, end: 0 };
  const patch = useMemo(() => (start === 0 ? file.patch : hunksIn(parseFilePatch(file.patch), start, end)), [file, start, end]);
  const note =
    fileNote(file) ??
    (patch === null ? `No change in ${start === end ? `line ${start}` : `lines ${start}–${end}`}` : patch.split('\n').length > MAX_ROWS ? 'Too long to show here' : null);
  if (patch === null || note !== null) return <p className="border-t border-[var(--line)] px-3 py-2 text-xs text-[var(--ink-3)]">{note}</p>;
  if (!open) {
    return (
      <div className="border-t border-[var(--line)] px-3 py-2">
        <Button size="sm" onClick={() => setOpen(true)}>
          Show the diff
        </Button>
      </div>
    );
  }
  const version = of.commentable ? `${of.baseSha}..${of.headSha}` : `${file.patch.length}`;
  return (
    <div className="border-t border-[var(--line)]">
      <DiffExcerpt file={file} patch={patch} cacheKey={`${version} ${file.path} ${start}-${end}`} />
    </div>
  );
}

function AttentionNote({ attention }: { attention: DiffmapAttention }) {
  const { label, Icon, tone } = ATTENTION[attention.kind];
  return (
    <Notice tone={tone} className="mt-3">
      <Icon className="mt-px" aria-hidden />
      <span>
        <span className="font-semibold">{label}:</span> {attention.note}
      </span>
    </Notice>
  );
}

function Questions({ questions }: { questions: readonly string[] }) {
  return (
    <section aria-label="Questions for the reviewer" className="mt-4 rounded-lg border border-[var(--line)] px-3 py-2.5">
      <h4 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ink)]">
        <CircleHelp className="size-3.5 text-[var(--ink-3)]" aria-hidden />
        Before approving, check
      </h4>
      <ul className="mt-1.5 list-disc space-y-1 pl-5 text-xs leading-relaxed text-[var(--ink-2)]">
        {questions.map((q, i) => (
          <li key={i}>{q}</li>
        ))}
      </ul>
    </section>
  );
}

type ExcerptRow = { line: number; text: string; change: 'add' | 'del' | 'ctx' };

/** Every line of `start..end` on one side of the patch, with how it changed; null unless the patch shows each one. */
function excerptRows(patch: ParsedPatch, side: DiffmapExcerpt['side'], start: number, end: number): ExcerptRow[] | null {
  const found = new Map<number, ExcerptRow>();
  for (const hunk of patch.hunks) {
    for (const row of hunk.rows) {
      const line = side === 'new' ? row.new : row.old;
      if (line === null || line < start || line > end) continue;
      found.set(line, { line, text: row.text, change: row.old === null ? 'add' : row.new === null ? 'del' : 'ctx' });
    }
  }
  const rows: ExcerptRow[] = [];
  for (let n = start; n <= end; n++) {
    const row = found.get(n);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

const CHANGE_ROW: Record<ExcerptRow['change'], { mark: string; className: string }> = {
  add: { mark: '+', className: 'bg-[var(--approved-bg)]' },
  del: { mark: '-', className: 'bg-[var(--danger-bg)]' },
  ctx: { mark: ' ', className: '' },
};

/** The few lines a stop asks the reviewer to read, as the diff shows them, and a way to them in Code. */
function ExcerptBlock({
  excerpt,
  diff,
  loading,
  hasCode,
  onGoTo,
}: {
  excerpt: DiffmapExcerpt;
  /** The loaded diff, when it is of the walkthrough's commit. */
  diff: TaskDiff | null;
  loading: boolean;
  hasCode: boolean;
  onGoTo: (to: PrTarget) => void;
}) {
  const { path, side, start, end, caption } = excerpt;
  const file = diff?.files.find((f) => f.path === path);
  const rows = useMemo(() => (file && file.patch !== '' ? excerptRows(parseFilePatch(file.patch), side, start, end) : null), [file, side, start, end]);
  const range = start === end ? `L${start}` : `L${start}–${end}`;
  const note = loading
    ? 'Loading the diff…'
    : diff === null
      ? 'These lines are of the commit the walkthrough was written for; open the file to see it now.'
      : rows === null
        ? 'The loaded diff does not show these lines.'
        : null;
  return (
    <div className="overflow-clip rounded-lg border border-[var(--line)]">
      <div className="flex min-h-9 items-center gap-2 border-b border-[var(--line)] bg-[var(--surface)] px-3 py-1 text-xs">
        <FileIcon path={path} />
        <span className="min-w-0 truncate font-mono text-[12px] text-[var(--ink)]" title={path}>
          {path}
          <span className="text-[var(--ink-3)]">
            {' '}
            · {range} {side === 'old' ? '(before)' : ''}
          </span>
        </span>
        {hasCode && (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            onClick={() => onGoTo({ tab: 'code', file: path, side: side === 'new' ? 'additions' : 'deletions', line: start })}
          >
            Open in Code
            <ArrowRight />
          </Button>
        )}
      </div>
      {caption && <p className="px-3 py-2 text-xs leading-relaxed text-[var(--ink-2)]">{caption}</p>}
      {rows && note === null ? (
        <pre className="overflow-x-auto border-t border-[var(--line)] py-1 font-mono text-[12px] leading-[1.6] text-[var(--ink)]">
          {rows.map((r) => (
            <div key={r.line} className={cn('flex min-w-max pr-3', CHANGE_ROW[r.change].className)}>
              <span className="w-12 shrink-0 select-none pr-2 text-right text-[var(--ink-3)]">{r.line}</span>
              <span className="w-4 shrink-0 select-none text-[var(--ink-3)]">{CHANGE_ROW[r.change].mark}</span>
              <span className="whitespace-pre">{r.text}</span>
            </div>
          ))}
        </pre>
      ) : (
        <p className="border-t border-[var(--line)] px-3 py-2 text-xs text-[var(--ink-3)]">{note}</p>
      )}
    </div>
  );
}
