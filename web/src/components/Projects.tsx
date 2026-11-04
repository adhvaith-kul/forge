// Projects as separate workspaces: the switcher (the breadcrumb's first segment, `Project ▾`, led by the project's icon), the ⌃1–⌃9 shortcuts, the global shortcuts
// (the command palette ⌘K, the Inbox ⌥0, stages ⌥1–⌥4, Settings ⌘,), the ⌥⌘1–3 focus shortcuts and project settings.
import { useEffect, useMemo, useState } from 'react';
import {
  activeProject, archiveProject, attempt, inboxCount, loadArchivedProjects, loadInboxAll, openInbox, openSettings, orderProjects, setState, switchProject, unarchiveProject,
  updateProject, useStore, openStage, STAGES, toggleSidebar,
} from '../store.ts';
import type { Project } from '../types.ts';
import {
  Button, CrumbButton, Dialog, Field, Menu, MenuGroup, MenuItem, MenuItemRadio, MenuSeparator, ProjectIconPicker, ProjectMark, Submenu,
  confirmAction, type ProjectLook,
} from '../ui/index.ts';
import { digitKeys, digitOf, is, keysOf } from '../shortcuts.ts';
import { DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON } from '../projectIcons.ts';

/** Menu and help hints for the project shortcuts, from the shortcut registry (web/src/shortcuts.ts). */
export const SHORTCUT = {
  palette: keysOf('app.palette'),
  nth: (n: number) => digitKeys('app.project', n),
  pane: (n: number) => digitKeys('app.pane', n),
};

/** Small dot shown on a project while any of its agents is replying. */
export function WorkingDot({ count }: { count: number }) {
  if (!count) return <span className="proj-dot-slot" aria-hidden="true" />;
  return <span className="proj-dot" role="img" aria-label="Working" data-tip={`Agents working · ${count} ${count === 1 ? 'reply' : 'replies'} in progress`} />;
}

/** A project's name in a list row, with the working marker after it while any of its agents replies. */
export function ProjectName({ p }: { p: Project }) {
  return <span className="proj-name-line"><span className="proj-name">{p.name}</span>{(p.activeRuns ?? 0) > 0 && <WorkingDot count={p.activeRuns ?? 0} />}</span>;
}

/**
 * The breadcrumb's project segment, `Project ▾` led by the project's icon (Claude.ai's "Projects / Name ▾"): a menu with the projects (⌃1–⌃9),
 * New project…, Project settings… and Archived projects. Finding anything, projects included, is Search (⌘K). App settings live in Settings. Below a 900px
 * page width it shows the icon only (its name stays its accessible name).
 */
export function ProjectSwitcher({ onNewProject, onSettings }: {
  onNewProject: () => void; onSettings: () => void;
}) {
  const projects = useStore(s => s.projects);
  const current = useStore(activeProject);
  const archived = useStore(s => s.archivedProjects);
  const ordered = useMemo(() => orderProjects(projects), [projects]);
  const name = current?.name ?? 'No project';
  // Each project's "n to you": its own Inbox count (GET /inbox, fetched when the menu opens); the open project's live count.
  const byProject = useStore(s => s.inboxAll?.byProject);
  const here = useStore(s => inboxCount(s));
  const toYou = (id: string) => (id === current?.id ? here : byProject?.[id] ?? 0);
  return (
    <Menu label="Projects" placement="bottom-start" width={320} trigger={({ triggerProps, open }) => (
      <CrumbButton className="proj-switch" {...triggerProps} aria-label={`Project: ${name}`} data-tip="Switch project"
        onClick={() => {
          triggerProps.onClick();
          if (open) return;
          if (archived === null) void loadArchivedProjects().catch(() => {});
          void loadInboxAll().catch(() => {});
        }}>
        <ProjectMark p={current ?? { icon: DEFAULT_PROJECT_ICON, color: DEFAULT_PROJECT_COLOR }} />
        <span className="proj-switch-name">{name}</span>
        {current && (current.activeRuns ?? 0) > 0 && <span className="proj-dot" aria-hidden="true" />}
      </CrumbButton>
    )}>
      {() => <>
        {ordered.length > 0 && <>
          <MenuGroup label="Projects">
            {ordered.map((p, i) => (
              <MenuItemRadio key={p.id} checked={p.id === current?.id} leading={<ProjectMark p={p} />}
                secondary={<>{toYou(p.id) > 0 && <span className="nav-count proj-toyou">{toYou(p.id)} to you</span>}
                  {i < 9 && <kbd className="kbd-quiet">{SHORTCUT.nth(i + 1)}</kbd>}</>}
                onSelect={() => void attempt(() => switchProject(p.id))}><ProjectName p={p} /></MenuItemRadio>
            ))}
          </MenuGroup>
          <MenuSeparator />
        </>}
        <MenuItem onSelect={onNewProject}>New project…</MenuItem>
        {current && <MenuItem onSelect={onSettings}>Project settings…</MenuItem>}
        {archived && archived.length > 0 && (
          <Submenu label="Archived projects" value={String(archived.length)}>
            <MenuGroup label="Restore to the project list">
              {archived.map(p => (
                <MenuItem key={p.id} leading={<ProjectMark p={p} />} onSelect={() => void attempt(() => unarchiveProject(p.id))}>{p.name}</MenuItem>
              ))}
            </MenuGroup>
          </Submenu>
        )}
      </>}
    </Menu>
  );
}

/**
 * Global shortcuts: the command palette, Settings, the Inbox, the stages and the Nth project in switcher order. They are
 * ignored while a dialog is open so they never act behind one.
 */
export function useProjectShortcuts(openPalette: () => void, dialogOpen: boolean) {
  const projects = useStore(s => s.projects);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (is('app.palette', e)) { e.preventDefault(); if (!dialogOpen) openPalette(); return; }
      if (is('app.settings', e)) { e.preventDefault(); if (!dialogOpen) openSettings(); return; }
      if (is('app.sidebar', e)) { e.preventDefault(); if (!dialogOpen) toggleSidebar(); return; }
      if (is('app.inbox', e)) { e.preventDefault(); if (!dialogOpen) openInbox(); return; }
      const stage = digitOf('app.stage', e);
      if (stage !== null) { e.preventDefault(); if (!dialogOpen) openStage(STAGES[stage - 1]); return; }
      const nth = digitOf('app.project', e);
      if (nth === null || dialogOpen) return;
      const p = orderProjects(projects)[nth - 1];
      if (!p) return;
      e.preventDefault();
      void attempt(() => switchProject(p.id));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [projects, openPalette, dialogOpen]);
}

/** The three focus areas, in order: 1 the sidebar, 2 the page (its main surface), 3 the right column. */
const PANES = ['.sidebar', 'main.chat .cl-chat, main.chat .sv-main, main.chat', '.cl-output, .sv-panel'];

/**
 * ⌥⌘1/2/3 (Ctrl+Alt+1/2/3 elsewhere) move focus to a pane; the focused pane shows the accent frame. A hidden pane is
 * shown first (on narrow windows the sidebar slides in). Ignored while a dialog is open.
 */
export function usePaneShortcuts(dialogOpen: boolean) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const n = digitOf('app.pane', e);
      if (n === null || dialogOpen) return;
      e.preventDefault();
      if (n === 1 && matchMedia('(max-width: 900px)').matches) setState({ sidebarOpen: true });
      requestAnimationFrame(() => {
        const pane = document.querySelector<HTMLElement>(PANES[n - 1]);
        if (!pane) return;
        // Focusable by script only, so Tab order is unchanged; Tab then continues inside the pane.
        if (!pane.hasAttribute('tabindex')) pane.tabIndex = -1;
        pane.focus({ preventScroll: true });
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialogOpen]);
}

export function ProjectSettingsDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [instructions, setInstructions] = useState(project.instructions);
  const [look, setLook] = useState<ProjectLook>({ icon: project.icon, color: project.color });
  const [busy, setBusy] = useState(false);
  const dirty = name.trim() !== project.name || description !== project.description || instructions !== project.instructions
    || look.icon !== project.icon || look.color !== project.color;
  const save = async () => {
    if (!name.trim() || !dirty) return;
    setBusy(true);
    const ok = await attempt(() => updateProject(project.id, { name: name.trim(), description, instructions, ...look }).then(() => true));
    setBusy(false);
    if (ok) onClose();
  };
  const archive = async () => {
    const yes = await confirmAction({
      title: `Archive ${project.name}?`,
      body: 'It is removed from the project list. Its chats, documents and knowledge are kept, and you can restore it from Archived projects in the project menu.',
      confirmLabel: 'Archive project', danger: true,
    });
    if (!yes) return;
    onClose();
    await attempt(() => archiveProject(project.id));
  };
  return (
    <Dialog title="Project settings" onClose={onClose} footer={<>
      <Button variant="danger" className="footer-start" onClick={() => void archive()}>Archive project</Button>
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!name.trim() || !dirty || busy} onClick={() => void save()}>Save</Button>
    </>}>
      <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <Field label="Name" leading={<ProjectIconPicker value={look} onChange={setLook} />}><input data-autofocus value={name} onChange={e => setName(e.target.value)} maxLength={200} /></Field>
        <Field label="Description" hint="Included in the project briefing.">
          <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} placeholder="What is this product or initiative?" />
        </Field>
        <Field label="Project instructions" hint="Every agent in this project receives these instructions.">
          <textarea rows={6} value={instructions} onChange={e => setInstructions(e.target.value)}
            placeholder="e.g. This is an adaptive learning platform for secondary schools. Prefer boring, proven technology." />
        </Field>
      </form>
    </Dialog>
  );
}
