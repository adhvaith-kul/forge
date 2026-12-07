// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx
import { Suspense, lazy, useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { InboxItem, Project, Task } from '#shared';
import { actionKey, overlaps as overlapLoads, reloadDiff, taskPages, useComments, useLoad, useTaskDiff, useTaskLog } from '../../pr/data.ts';
import { filesLabel, mergeTarget } from '../../pr/diff.ts';
import { overlapsOf, tabStates } from '../../pr/page.ts';
import { fileTree, usePref } from '../../pr/prefs.ts';
import { logSurface, previewSurface, sessionSurface } from '../../panel/panelState.ts';
import { taskSessions } from '../../panel/registry.tsx';
import type { PanelData, PanelHandle } from '../../panel/types.ts';
import type { PrTab, PrTarget } from '../../shell/taskPages.ts';
import { Button, Notice } from '../ui/index.ts';
import { ActionError, RequestError } from './ActionError.tsx';
import { DetailsCard } from './DetailsCard.tsx';
import { MergeUnknown } from './MergeNotices.tsx';
import { PrHeader } from './PrHeader.tsx';
import { PrTabBar, tabId, tabPanelId } from './PrTabBar.tsx';
import { SummaryTab } from './SummaryTab.tsx';
import { TabBoundary } from './TabBoundary.tsx';
import { ChecksStatus, CodeTools, TimelineOrderToggle } from './TabTools.tsx';
import { TimelineTab } from './TimelineTab.tsx';
import { useElementWidth } from './useElementWidth.ts';

const CodeTab = lazy(() => import('../diff/CodeTab.tsx'));
const DiffmapTab = lazy(() => import('./DiffmapTab.tsx'));

/** Below this a panel's diff would be too narrow beside its tree. */
const PANEL_TREE_MIN_WIDTH = 768;

const TAB_ORDER: readonly PrTab[] = ['summary', 'diffmap', 'timeline', 'code'];

/** Everything about one task's change (key it by task). `panel`: no actions, beside the Inbox item. */
export function PrPage({
  task,
  project,
  data,
  variant,
  panel,
  panelToggle,
  onRefresh,
  onRun,
  onOpenInBuild,
}: {
  task: Task;
  project: Project;
  data: Pick<PanelData, 'tasks' | 'sessions'> & { inbox: InboxItem[] };
  variant: 'page' | 'panel';
  /** The task's side panel (page only). */
  panel: PanelHandle | null;
  panelToggle?: ReactNode;
  onRefresh: () => void;
  onRun: () => void;
  onOpenInBuild?: () => void;
}) {
  const pageKey = `${variant}:${task.id}`;
  const page = useSyncExternalStore(taskPages.subscribe, () => taskPages.get(pageKey));
  const log = useTaskLog(task.id);
  const comments = useComments(task.id);
  const shared = useLoad(overlapLoads, project.id, data.tasks);
  const treeOpen = usePref(fileTree) === 'open';
  const [changesOpen, setChangesOpen] = useState(false);
  const [treeSheet, setTreeSheet] = useState(false);
  const [codeWidth, setCodeWidth] = useState<number | null>(null);

  const states = tabStates(task, log, comments.value);
  const active = states[page.tab] === 'available' ? page.tab : 'summary';
  const { full, shown, error: diffError } = useTaskDiff(task, active === 'code' || active === 'diffmap');
  const outdated = mergeTarget(task, shown).blocked !== null && (full.stale || diffError !== null);
  const sessions = taskSessions(task.id, data.sessions);
  const overlaps = useMemo(() => overlapsOf(task.id, shared.value ?? []), [task.id, shared.value]);
  const closeTree = useCallback(() => setTreeSheet(false), []);
  const goTo = useCallback((to: PrTarget) => taskPages.goTo(pageKey, to), [pageKey]);
  const pageRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(pageRef);
  /** Whether there is room for the file tree beside the diff; a panel has it when it is wide or maximized. */
  const treeInline = useLarge() && (variant === 'page' || (width !== null && width >= PANEL_TREE_MIN_WIDTH));

  const tabs: Record<PrTab, () => ReactNode> = {
    summary: () => <SummaryTab task={task} pageKey={pageKey} active={active === 'summary'} page={page} comments={comments} shown={shown} overlaps={overlaps} onGoTo={goTo} />,
    diffmap: () => <DiffmapTab task={task} pageKey={pageKey} page={page} active={active === 'diffmap'} diff={full} onGoTo={goTo} />,
    timeline: () => (
      <TimelineTab
        task={task}
        pageKey={pageKey}
        active={active === 'timeline'}
        log={log}
        comments={comments.value}
        inbox={data.inbox}
        shown={shown}
        roles={project.settings.roles}
        onGoTo={goTo}
      />
    ),
    code: () => (
      <CodeTab
        task={task}
        pageKey={pageKey}
        page={page}
        active={active === 'code'}
        diff={full}
        comments={comments.value}
        tree={treeInline ? (treeOpen ? 'inline' : 'none') : treeSheet ? 'sheet' : 'none'}
        onCloseTree={closeTree}
        onWidth={setCodeWidth}
        onGoTo={goTo}
      />
    ),
  };

  return (
    <div ref={pageRef} className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <PrHeader
        task={task}
        project={project}
        inbox={data.inbox}
        sessions={sessions}
        log={log}
        diff={shown}
        comments={comments.value}
        onRefresh={onRefresh}
        onRun={onRun}
        changesOpen={changesOpen}
        onChangesOpenChange={setChangesOpen}
        onOpenLog={panel ? () => panel.open(logSurface(task.id)) : null}
        onOpenInBuild={variant === 'panel' ? onOpenInBuild : undefined}
        tools={
          panel && (
            <>
              <DetailsCard
                task={task}
                project={project}
                sessions={sessions}
                diff={shown}
                onOpenApp={() => panel.open(previewSurface(task.id))}
                onOpenCode={() => taskPages.showTab(pageKey, 'code')}
                onOpenSession={(id) => panel.open(sessionSurface(id))}
                onOpenReview={(reviewId) => goTo({ tab: 'summary', section: 'review', reviewId })}
              />
              {panelToggle}
            </>
          )
        }
      />
      {variant === 'page' && <ActionError subject={task.id} except={changesOpen ? 'changes' : null} className="mx-6 mb-3" />}
      {variant === 'page' && <RequestError requestKey={actionKey('cancel', task.id)} className="mx-6 mb-3" />}
      {variant === 'page' && <MergeUnknown task={task} onChecked={onRefresh} asksAtOnce className="mx-6 mb-3" />}
      {/* Code says so itself. */}
      {outdated && active !== 'code' && (
        <Notice
          tone="draft"
          className="mx-6 mb-3"
          action={
            <Button size="sm" className="-my-1 h-6" disabled={full.loading} onClick={() => void reloadDiff(task.id)}>
              Reload
            </Button>
          }
        >
          {diffError !== null ? `Couldn’t load the changes: ${diffError}` : 'These changes have a new commit'}
        </Notice>
      )}
      <PrTabBar pageKey={pageKey} active={active} states={states} onShow={(tab) => taskPages.showTab(pageKey, tab)}>
        {active === 'summary' && <ChecksStatus task={task} />}
        {active === 'timeline' && <TimelineOrderToggle />}
        {active === 'code' && (
          <CodeTools
            files={shown && filesLabel(shown)}
            width={codeWidth}
            treeOpen={treeInline ? treeOpen : treeSheet}
            onToggleTree={() => (treeInline ? fileTree.set(treeOpen ? 'closed' : 'open') : setTreeSheet((o) => !o))}
          />
        )}
      </PrTabBar>

      {/* A tab stays mounted once it was shown, so nothing in it is lost. */}
      <div className="min-h-0 flex-1">
        {TAB_ORDER.filter((tab) => tab === active || (page.visited.includes(tab) && states[tab] === 'available')).map((tab) => (
          <div
            key={tab}
            id={tabPanelId(pageKey, tab)}
            role="tabpanel"
            aria-labelledby={tabId(pageKey, tab)}
            hidden={tab !== active}
            className="h-full"
          >
            <TabBoundary resetKey={`${task.id}:${task.headSha}:${full.value?.headSha}`}>
              <Suspense fallback={<p className="px-6 py-5 text-xs text-[var(--ink-3)]">Loading…</p>}>{tabs[tab]()}</Suspense>
            </TabBoundary>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Tailwind's `lg` breakpoint. */
const LARGE_QUERY = '(min-width: 1024px)';

function subscribeLarge(onChange: () => void): () => void {
  const mq = window.matchMedia(LARGE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

function useLarge(): boolean {
  return useSyncExternalStore(subscribeLarge, () => window.matchMedia(LARGE_QUERY).matches);
}
