import type { ReactNode, Ref } from 'react';
import { ChevronDown, FolderGit2, Moon, PanelLeft, Plus, Search, Settings, Sun, X } from 'lucide-react';
import type { ContextSnapshot, Project } from '#shared';
import type { LiveStatus } from '../../api.ts';
import { fillColor } from '../../shell/contextFill.ts';
import type { NavSpace } from '../../shell/spaces.ts';
import { IS_APPLE, SPACES, shortcut, type SpaceDef } from '../../workbench.ts';
import { Button, Kbd, Menu, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger, Tooltip, cn, focusRing } from '../ui/index.ts';

/** Shared 32px sidebar row: 13px text, 16px icons, selection by background only. */
const sidebarRowClass = (active: boolean) =>
  cn(
    'flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left text-[13px] transition-colors duration-100 [&_svg]:size-4 [&_svg]:shrink-0',
    focusRing,
    active ? 'bg-[var(--sel-bg)] text-[var(--ink)]' : 'text-[var(--ink-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
  );

/**
 * The 256px workbench sidebar: project switcher, search, space nav with trailing values, the current
 * space's list, connection row (offline only) and the Settings/theme footer.
 */
export function Sidebar({
  projects,
  project,
  onProjectChange,
  onNewProject,
  onOpenPalette,
  space,
  onSpace,
  inboxCount,
  awaitingCount,
  fullest,
  readyProviders,
  totalProviders,
  live,
  dark,
  onToggleTheme,
  onCollapse,
  variant,
  collapseButtonRef,
  list,
  className,
}: {
  projects: Project[];
  project: Project | null;
  onProjectChange: (id: string) => void;
  onNewProject: () => void;
  onOpenPalette: () => void;
  space: NavSpace;
  onSpace: (space: NavSpace) => void;
  /** Open inbox items. */
  inboxCount: number;
  /** Tasks with status `pr_open`. */
  awaitingCount: number;
  /** Session with the highest fillRatio, if any session exists. */
  fullest: ContextSnapshot | null;
  readyProviders: number;
  totalProviders: number;
  live: LiveStatus;
  dark: boolean;
  onToggleTheme: () => void;
  onCollapse: () => void;
  /** Docked beside the content (md and up) or inside the mobile sheet. */
  variant: 'docked' | 'sheet';
  collapseButtonRef?: Ref<HTMLButtonElement>;
  /** The current space's list section (header + rows), or null for spaces without one. */
  list: ReactNode;
  className?: string;
}) {
  const themeLabel = dark ? 'Switch to light theme' : 'Switch to dark theme';
  const collapseLabel = variant === 'sheet' ? 'Close sidebar' : 'Hide sidebar';

  function trailing(def: SpaceDef): { value: ReactNode; tooltip: string } {
    if (!project) return { value: null, tooltip: def.label };
    if (def.id === 'inbox' && inboxCount > 0) {
      return { value: <span className="text-[var(--ink)]">{inboxCount}</span>, tooltip: def.label };
    }
    if (def.id === 'build' && awaitingCount > 0) {
      return { value: <span className="text-[var(--ink-3)]">{awaitingCount}</span>, tooltip: `${awaitingCount} awaiting merge` };
    }
    if (def.id === 'context' && fullest) {
      return {
        value: <span style={{ color: fillColor(fullest) }}>{Math.round(fullest.fillRatio * 100)}%</span>,
        tooltip: def.label,
      };
    }
    return { value: null, tooltip: def.label };
  }

  return (
    <aside aria-label="Sidebar" className={cn('flex h-full min-h-0 w-64 shrink-0 flex-col border-r border-[var(--line)] bg-[var(--sidebar)]', className)}>
      {/* Top block: project + collapse, search */}
      <div className="space-y-0.5 px-2 pt-2">
        <div className="flex items-center gap-1">
          <Menu>
            <MenuTrigger
              aria-label="Switch project"
              render={
                <button type="button" className={cn(sidebarRowClass(false), 'min-w-0 flex-1 font-medium text-[var(--ink)] data-[popup-open]:bg-[var(--surface-hover)]')}>
                  <span className="min-w-0 flex-1 truncate">{project?.name ?? 'No project'}</span>
                  <ChevronDown className="text-[var(--ink-3)]" />
                </button>
              }
            />
            <MenuPopup className="w-60">
              {project && (
                <MenuGroupLabel className="font-mono">
                  <div className="truncate">{project.githubRepo ?? project.repoPath}</div>
                  <div className="truncate">{project.settings.defaultBranch}</div>
                </MenuGroupLabel>
              )}
              {projects.map((p) => (
                <MenuItem key={p.id} icon={<FolderGit2 />} label={p.name} checked={p.id === project?.id} onClick={() => onProjectChange(p.id)} />
              ))}
              {projects.length > 0 && <MenuSeparator />}
              <MenuItem icon={<Plus />} label="New project…" onClick={onNewProject} />
            </MenuPopup>
          </Menu>
          <Tooltip label={collapseLabel} shortcut={shortcut('B')}>
            <Button
              ref={collapseButtonRef}
              variant="ghost"
              size="icon-sm"
              className="h-8 w-8 [&_svg]:size-4"
              aria-label={collapseLabel}
              onClick={onCollapse}
            >
              {variant === 'sheet' ? <X /> : <PanelLeft />}
            </Button>
          </Tooltip>
        </div>
        <button
          type="button"
          onClick={onOpenPalette}
          aria-keyshortcuts={IS_APPLE ? 'Meta+K' : 'Control+K'}
          className={sidebarRowClass(false)}
        >
          <Search />
          <span className="min-w-0 flex-1 truncate">Search</span>
          <Kbd>{shortcut('K')}</Kbd>
        </button>
      </div>

      <div aria-hidden className="mx-2 my-2 h-px bg-[var(--line)]" />

      {/* Space nav */}
      <nav aria-label="Spaces" className="space-y-0.5 px-2">
        {SPACES.map((def) => {
          const t = trailing(def);
          const active = space === def.id;
          return (
            <Tooltip key={def.id} label={t.tooltip} shortcut={def.digit ? shortcut(String(def.digit)) : undefined} side="right">
              <button type="button" onClick={() => onSpace(def.id)} aria-current={active ? 'page' : undefined} className={sidebarRowClass(active)}>
                <def.Icon aria-hidden />
                <span className="min-w-0 flex-1 truncate">{def.label}</span>
                {t.value && <span className="shrink-0 font-mono text-[11px] tabular-nums">{t.value}</span>}
              </button>
            </Tooltip>
          );
        })}
      </nav>

      {/* Current space's list (Plan and Settings have none) */}
      {list ? (
        <>
          <div aria-hidden className="mx-2 my-2 h-px bg-[var(--line)]" />
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">{list}</div>
        </>
      ) : (
        <div className="flex-1" />
      )}

      {live === 'offline' && (
        <div role="status" className="flex h-8 shrink-0 items-center gap-2 px-4 text-[12px] text-[var(--ink-3)]">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--danger)]" />
          Offline · reconnecting
        </div>
      )}

      {/* Footer */}
      <div className="flex h-10 shrink-0 items-center gap-1 border-t border-[var(--line)] px-2">
        <button
          type="button"
          onClick={() => onSpace('settings')}
          aria-current={space === 'settings' ? 'page' : undefined}
          aria-label={`Settings, ${readyProviders} of ${totalProviders} agent runtimes ready`}
          className={cn(sidebarRowClass(space === 'settings'), 'flex-1')}
        >
          <Settings aria-hidden />
          <span className="min-w-0 flex-1 truncate">Settings</span>
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums text-[var(--ink-3)]">
            <span
              aria-hidden
              className="size-1.5 rounded-full"
              style={{ background: readyProviders >= 1 ? 'var(--approved)' : 'var(--line-strong)' }}
            />
            {readyProviders}/{totalProviders}
          </span>
        </button>
        <Tooltip label={themeLabel}>
          <Button variant="ghost" size="icon-sm" className="h-8 w-8 [&_svg]:size-4" aria-label={themeLabel} onClick={onToggleTheme}>
            {dark ? <Sun /> : <Moon />}
          </Button>
        </Tooltip>
      </div>
    </aside>
  );
}
