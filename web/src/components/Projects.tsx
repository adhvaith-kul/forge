// Projects as separate workspaces: the switcher at the top of the sidebar, the quick switcher (⌘K), the ⌃1–⌃9
// shortcuts, the ⌥⌘1–3 pane shortcuts and the project settings dialog.
import { useEffect, useId, useMemo, useState } from 'react';
import {
  activeProject, archiveProject, attempt, getState, loadArchivedProjects, orderProjects, setState, switchProject, toggleDocs, unarchiveProject,
  updateProject, useStore,
} from '../store.ts';
import type { Project } from '../types.ts';
import {
  Button, Dialog, Field, Icon, ListboxView, Menu, MenuGroup, MenuItem, MenuItemRadio, MenuSeparator, Submenu, confirmAction, listKey,
  type ListOption,
} from '../ui/index.ts';
import { AppearanceSubmenu } from './Appearance.tsx';

/**
 * Platform keys (an explicit rule): ⌘K / ⌃1–⌃9 / ⌥⌘1–3 on macOS, where ⌘1–⌘9 belong to the browser's tabs;
 * Ctrl+K / Alt+1–9 / Ctrl+Alt+1–3 elsewhere.
 */
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const SHORTCUT = {
  quick: IS_MAC ? '⌘K' : 'Ctrl+K',
  nth: (n: number) => (IS_MAC ? `⌃${n}` : `Alt+${n}`),
  pane: (n: number) => (IS_MAC ? `⌥⌘${n}` : `Ctrl+Alt+${n}`),
};

/** Small dot shown on a project while GPT or Claude is working in it. */
function WorkingDot({ count }: { count: number }) {
  if (!count) return <span className="proj-dot-slot" aria-hidden="true" />;
  return <span className="proj-dot" role="img" aria-label="Working" data-tip={`GPT/Claude working (${count} ${count === 1 ? 'turn' : 'turns'})`} />;
}

export function ProjectSwitcher({ onNewProject, onSettings, onQuickSwitch }: {
  onNewProject: () => void; onSettings: () => void; onQuickSwitch: () => void;
}) {
  const projects = useStore(s => s.projects);
  const current = useStore(activeProject);
  const archived = useStore(s => s.archivedProjects);
  const ordered = useMemo(() => orderProjects(projects), [projects]);
  return (
    <Menu label="Projects" placement="bottom-start" width={280} trigger={({ triggerProps, open }) => (
      <button type="button" className="proj-switch" {...triggerProps} data-tip={`Switch project (${SHORTCUT.quick})`}
        onClick={() => { triggerProps.onClick(); if (!open && archived === null) void loadArchivedProjects().catch(() => {}); }}>
        <span className="brand-mark" aria-hidden="true" />
        <span className="proj-switch-name">{current?.name ?? 'Assembly Line'}</span>
        {current && (current.activeRuns ?? 0) > 0 && <span className="proj-dot" aria-hidden="true" />}
        <Icon name="chevronDown" size={14} />
      </button>
    )}>
      {() => <>
        <MenuGroup label="Projects">
          {ordered.map((p, i) => (
            <MenuItemRadio key={p.id} checked={p.id === current?.id} leading={<WorkingDot count={p.activeRuns ?? 0} />}
              secondary={i < 9 ? <kbd className="kbd-quiet">{SHORTCUT.nth(i + 1)}</kbd> : undefined}
              onSelect={() => void attempt(() => switchProject(p.id))}>{p.name}</MenuItemRadio>
          ))}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem onSelect={onQuickSwitch} trailing={<kbd>{SHORTCUT.quick}</kbd>}>Switch project…</MenuItem>
        <MenuItem onSelect={onNewProject}>New project…</MenuItem>
        {current && <MenuItem onSelect={onSettings}>Project settings…</MenuItem>}
        <AppearanceSubmenu />
        {archived && archived.length > 0 && (
          <Submenu label="Archived projects" value={String(archived.length)}>
            <MenuGroup label="Restore to the project list">
              {archived.map(p => (
                <MenuItem key={p.id} onSelect={() => void attempt(() => unarchiveProject(p.id))}>{p.name}</MenuItem>
              ))}
            </MenuGroup>
          </Submenu>
        )}
      </>}
    </Menu>
  );
}

/** ⌘K: filter projects by name (case-insensitive substring) and switch with Enter. */
export function QuickSwitcher({ onClose }: { onClose: () => void }) {
  const projects = useStore(s => s.projects);
  const currentId = useStore(s => s.activeProjectId);
  const [q, setQ] = useState('');
  const ordered = useMemo(() => orderProjects(projects), [projects]);
  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? ordered.filter(p => p.name.toLowerCase().includes(needle)) : ordered;
  }, [ordered, q]);
  const [active, setActive] = useState(0);
  useEffect(() => { setActive(matches.length ? 0 : -1); }, [matches]);
  const id = useId();
  const options: ListOption[] = matches.map(p => ({
    value: p.id, label: p.name, text: p.name, leading: <WorkingDot count={p.activeRuns ?? 0} />,
    secondary: p.id === currentId ? 'Current' : undefined,
  }));
  const pick = (i: number) => {
    const p = matches[i];
    if (!p) return;
    onClose();
    void attempt(() => switchProject(p.id));
  };
  return (
    <Dialog size="sm" title="Switch project" onClose={onClose}>
      <div className="quick-switch">
        <input data-autofocus className="control" value={q} onChange={e => setQ(e.target.value)} placeholder="Project name" aria-label="Filter projects"
          role="combobox" aria-expanded aria-controls={`${id}-list`} aria-activedescendant={active >= 0 ? `${id}-o${active}` : undefined}
          onKeyDown={e => { listKey(e, options, active, setActive, pick); }} />
        <div id={`${id}-list`} role="listbox" aria-label="Projects" className="quick-switch-list">
          <ListboxView id={id} options={options} active={active} isSelected={v => v === currentId} onHover={setActive} onPick={pick}
            label="Projects" />
        </div>
        <p className="hint">Enter to switch. {SHORTCUT.nth(1)}–{SHORTCUT.nth(9)} jump straight to a project.</p>
      </div>
    </Dialog>
  );
}

/**
 * Global shortcuts: the quick switcher, and the Nth project in switcher order. Digits are ignored while a dialog is
 * open so they never act behind one.
 */
export function useProjectShortcuts(openQuick: () => void, dialogOpen: boolean) {
  const projects = useStore(s => s.projects);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const quick = (IS_MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k';
      if (quick) { e.preventDefault(); if (!dialogOpen) openQuick(); return; }
      const nth = (IS_MAC ? e.ctrlKey && !e.metaKey : e.altKey && !e.ctrlKey) && !e.shiftKey && /^Digit[1-9]$/.test(e.code);
      if (!nth || dialogOpen) return;
      const p = orderProjects(projects)[Number(e.code.slice(5)) - 1];
      if (!p) return;
      e.preventDefault();
      void attempt(() => switchProject(p.id));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [projects, openQuick, dialogOpen]);
}

/** The three panes, in the order of their numbered titles: [1] workspace, [2] discussion, [3] pane. */
const PANES = ['.sidebar', '.chat', '.docs'];

/**
 * ⌥⌘1/2/3 (Ctrl+Alt+1/2/3 elsewhere) move focus to a pane; the focused pane shows the accent frame. A hidden pane is
 * shown first (the side pane opens; on narrow windows the sidebar slides in). Ignored while a dialog is open.
 */
export function usePaneShortcuts(dialogOpen: boolean) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const combo = IS_MAC ? e.metaKey && e.altKey && !e.ctrlKey : e.ctrlKey && e.altKey && !e.metaKey;
      if (!combo || e.shiftKey || !/^Digit[1-3]$/.test(e.code) || dialogOpen) return;
      e.preventDefault();
      const n = Number(e.code.slice(5));
      const s = getState();
      if (n === 1 && matchMedia('(max-width: 900px)').matches) setState({ sidebarOpen: true });
      if (n === 3 && !s.docsOpen && s.appView !== 'usage') toggleDocs();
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
  const [busy, setBusy] = useState(false);
  const dirty = name.trim() !== project.name || description !== project.description || instructions !== project.instructions;
  const save = async () => {
    if (!name.trim() || !dirty) return;
    setBusy(true);
    const ok = await attempt(() => updateProject(project.id, { name: name.trim(), description, instructions }).then(() => true));
    setBusy(false);
    if (ok) onClose();
  };
  const archive = async () => {
    const yes = await confirmAction({
      title: `Archive ${project.name}?`,
      body: 'It leaves the project list; its discussions, documents and knowledge are kept. You can restore it from Archived projects in the project menu.',
      confirmLabel: 'Archive project', danger: true,
    });
    if (!yes) return;
    onClose();
    await attempt(() => archiveProject(project.id));
  };
  return (
    <Dialog title="Project settings" onClose={onClose} footer={<>
      <Button variant="danger" className="footer-start" onClick={() => void archive()}>Archive project</Button>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!name.trim() || !dirty || busy} onClick={() => void save()}>Save</Button>
    </>}>
      <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <Field label="Name"><input data-autofocus value={name} onChange={e => setName(e.target.value)} maxLength={200} /></Field>
        <Field label="Description" hint="Included in the project briefing.">
          <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} placeholder="What is this product or initiative?" />
        </Field>
        <Field label="Project instructions" hint="Sent to every participant at the start of each discussion in this project.">
          <textarea rows={6} value={instructions} onChange={e => setInstructions(e.target.value)}
            placeholder="e.g. This is an adaptive learning platform for secondary schools. Prefer boring, proven technology." />
        </Field>
      </form>
    </Dialog>
  );
}
