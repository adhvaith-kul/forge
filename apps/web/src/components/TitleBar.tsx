import { Layers, Moon, PanelLeft, Plus, Search, Sun } from 'lucide-react';
import type { Project } from '#shared';
import { IS_APPLE, shortcut } from '../workbench.ts';
import { Button, Kbd, Select, Tooltip, cn, focusRing } from './ui/index.ts';

/**
 * The 40px Workbench title bar.
 * Left: brand, project switcher, new project. Center: command palette trigger. Right: pane toggle, theme.
 */
export function TitleBar({
  projects,
  project,
  onProjectChange,
  onNewProject,
  onOpenPalette,
  listOpen,
  listToggleEnabled,
  onToggleList,
  dark,
  onToggleTheme,
}: {
  projects: Project[];
  project: Project | null;
  onProjectChange: (id: string) => void;
  onNewProject: () => void;
  onOpenPalette: () => void;
  listOpen: boolean;
  /** False on spaces without a secondary list pane (Plan, Settings). */
  listToggleEnabled: boolean;
  onToggleList: () => void;
  dark: boolean;
  onToggleTheme: () => void;
}) {
  const themeLabel = dark ? 'Switch to light theme' : 'Switch to dark theme';
  const listLabel = listOpen ? 'Hide side bar' : 'Show side bar';
  return (
    <header className="grid h-10 shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b border-[var(--line)] bg-[var(--sidebar)] pl-2.5 pr-1.5 md:grid-cols-[minmax(0,1fr)_minmax(0,240px)_minmax(0,1fr)] md:gap-3 md:pl-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,340px)_minmax(0,1fr)]">
      {/* Left: brand + project */}
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="flex shrink-0 items-center md:w-12 md:justify-center" title="Assembly Line">
          <Layers aria-hidden className="size-[18px] text-[var(--ink)]" strokeWidth={1.75} />
          <span className="sr-only">Assembly Line</span>
        </div>
        <div className="min-w-0 max-w-[220px] flex-1 md:w-[150px] md:flex-none lg:w-[200px]">
          <Select
            aria-label="Active project"
            size="sm"
            className="font-medium"
            value={project?.id ?? null}
            placeholder="No project yet"
            onValueChange={onProjectChange}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
          />
        </div>
        <Tooltip label="New project">
          <Button variant="ghost" size="icon-sm" onClick={onNewProject} aria-label="New project">
            <Plus />
          </Button>
        </Tooltip>
      </div>

      {/* Center: command palette trigger (desktop) */}
      <button
        type="button"
        onClick={onOpenPalette}
        aria-label="Search or jump to…"
        aria-keyshortcuts={IS_APPLE ? 'Meta+K' : 'Control+K'}
        className={cn(
          'hidden h-7 w-full min-w-0 items-center gap-2 rounded-md border border-[var(--line-strong)] bg-[var(--canvas)] pl-2.5 pr-1 text-xs text-[var(--ink-3)] transition-colors duration-100 hover:border-[color-mix(in_oklab,var(--line-strong),var(--ink-3)_35%)] hover:text-[var(--ink-2)] md:flex',
          focusRing,
        )}
      >
        <Search aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">Search or jump…</span>
        <Kbd>{shortcut('K')}</Kbd>
      </button>

      {/* Right: palette (mobile), pane toggle, theme */}
      <div className="flex items-center justify-end gap-0.5">
        <Button variant="ghost" size="icon-sm" className="md:hidden" onClick={onOpenPalette} aria-label="Search or jump to…">
          <Search />
        </Button>
        {/* The side bar only collapses where it sits beside the content (lg+). */}
        <div className="hidden lg:flex">
          <Tooltip label={listLabel} shortcut={shortcut('B')}>
            <Button
              variant="ghost"
              size="icon-sm"
              className={listOpen && listToggleEnabled ? 'text-[var(--ink)]' : undefined}
              onClick={onToggleList}
              disabled={!listToggleEnabled}
              aria-label={listLabel}
              aria-pressed={listToggleEnabled ? listOpen : undefined}
            >
              <PanelLeft />
            </Button>
          </Tooltip>
        </div>
        <Tooltip label={themeLabel}>
          <Button variant="ghost" size="icon-sm" onClick={onToggleTheme} aria-label={themeLabel}>
            {dark ? <Sun /> : <Moon />}
          </Button>
        </Tooltip>
      </div>
    </header>
  );
}
