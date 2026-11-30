import { FileText, FolderGit2, Moon, PanelLeft, Plus, Sparkles as StudioIcon, Sun } from 'lucide-react';
import type { Project } from '#shared';
import { FamilyIcon, PROVIDER_FAMILY, formatSessionRole } from '../components/BrandIcons.tsx';
import type { PaletteCommand } from '../components/CommandPalette.tsx';
import { INITIATIVE_STATUS } from '../components/views/StudioView.tsx';
import { TASK_STATUS } from '../components/views/common.tsx';
import { SETTINGS_SPACE, SPACES, shortcut } from '../workbench.ts';
import { docKey } from './selection.ts';
import type { NavSpace } from './spaces.ts';
import type { ProjectData } from './useProjectData.ts';

/** Everything ⌘K offers: spaces, commands, projects, and the active project's items. */
export function paletteCommands(input: {
  projects: Project[];
  project: Project | null;
  data: ProjectData;
  dark: boolean;
  goSpace: (space: NavSpace) => void;
  select: (space: NavSpace, id: string) => void;
  switchProject: (id: string) => void;
  toggleSidebar: () => void;
  toggleTheme: () => void;
  newProject: () => void;
}): PaletteCommand[] {
  const { project, data, dark, select } = input;
  const out: PaletteCommand[] = [];
  for (const def of [...SPACES, SETTINGS_SPACE]) {
    out.push({
      id: `space:${def.id}`,
      group: 'Spaces',
      label: def.label,
      icon: <def.Icon />,
      shortcut: def.digit ? shortcut(String(def.digit)) : undefined,
      keywords: 'go to open space',
      run: () => input.goSpace(def.id),
    });
  }
  out.push(
    {
      id: 'cmd:toggle-sidebar',
      group: 'Commands',
      label: 'Toggle Side Bar',
      icon: <PanelLeft />,
      shortcut: shortcut('B'),
      keywords: 'sidebar list pane collapse expand',
      run: input.toggleSidebar,
    },
    {
      id: 'cmd:toggle-theme',
      group: 'Commands',
      label: 'Toggle Theme',
      detail: dark ? 'Switch to light' : 'Switch to dark',
      icon: dark ? <Sun /> : <Moon />,
      keywords: 'dark light mode appearance',
      run: input.toggleTheme,
    },
    {
      id: 'cmd:new-project',
      group: 'Projects',
      label: 'New Project…',
      icon: <Plus />,
      keywords: 'create add repository',
      run: input.newProject,
    },
  );
  for (const p of input.projects) {
    out.push({
      id: `project:${p.id}`,
      group: 'Projects',
      label: p.name,
      detail: p.id === project?.id ? 'Current project' : (p.githubRepo ?? undefined),
      icon: <FolderGit2 />,
      keywords: 'switch project',
      run: () => input.switchProject(p.id),
    });
  }
  for (const ini of data.initiatives) {
    out.push({
      id: `initiative:${ini.id}`,
      group: 'Initiatives',
      label: ini.title,
      detail: INITIATIVE_STATUS[ini.status].label,
      icon: <StudioIcon />,
      keywords: 'initiative studio',
      run: () => select('studio', ini.id),
    });
  }
  for (const t of data.tasks) {
    const st = TASK_STATUS[t.status];
    out.push({
      id: `task:${t.id}`,
      group: 'Tasks',
      label: t.title,
      detail: [st.label, t.prNumber ? `#${t.prNumber}` : null, t.branch].filter(Boolean).join(' · '),
      icon: <st.Icon style={{ color: st.color }} />,
      keywords: 'task build pr',
      run: () => select('build', t.id),
    });
  }
  for (const d of data.docs) {
    out.push({
      id: `doc:${d.id}`,
      group: 'Blueprint',
      label: d.title,
      detail: `${d.kind} · v${d.version}`,
      icon: <FileText />,
      keywords: 'blueprint doc document',
      run: () => select('blueprint', docKey(d.id)),
    });
  }
  for (const s of data.sessions) {
    out.push({
      id: `session:${s.sessionId}`,
      group: 'Agent Sessions',
      label: formatSessionRole(s.agentRole).label,
      detail: `${s.model} · ${(s.fillRatio * 100).toFixed(1)}% full`,
      icon: <FamilyIcon family={PROVIDER_FAMILY[s.provider]} />,
      keywords: `context session ${s.agentRole} ${s.provider}`,
      run: () => select('context', s.sessionId),
    });
  }
  return out;
}
