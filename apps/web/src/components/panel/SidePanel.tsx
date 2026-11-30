// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/RightPanelTabs.tsx
import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { PanelRight, Plus, X } from 'lucide-react';
import type { Project } from '#shared';
import { choiceDetail, kindOf, PANEL_KINDS, renderSurface, surfaceTitle, type PanelKind } from '../../panel/registry.tsx';
import type { Surface } from '../../panel/panelState.ts';
import type { PanelContext, PanelHandle, PanelHost, StudioPlanHost } from '../../panel/types.ts';
import { useWide } from '../../panel/useWide.ts';
import { shortcut } from '../../workbench.ts';
import { Button, Kbd, Menu, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger, Sheet, Tooltip, cn, focusRing } from '../ui/index.ts';

/** Hides the panel. Focus inside the inline panel moves to the header's toggle instead of getting lost. */
export function hidePanel(handle: PanelHandle): void {
  const inside = document.querySelector('[data-side-panel]')?.contains(document.activeElement) ?? false;
  handle.setOpen(false);
  if (inside) requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-panel-toggle]')?.focus());
}

/** Header button that shows / hides the current subject's panel (⌘J); absent when there is nothing to show. */
export function PanelToggle({ host }: { host: PanelHost }) {
  const { handle } = host;
  const open = handle.panel.open;
  if (!panelHasContent(host)) return null;
  return (
    <Tooltip label={open ? 'Hide panel' : 'Show panel'} shortcut={shortcut('J')}>
      <Button
        data-panel-toggle
        variant="ghost"
        size="icon-sm"
        aria-pressed={open}
        aria-label={open ? 'Hide panel' : 'Show panel'}
        onClick={() => handle.setOpen(!open)}
        className={cn(open && 'bg-[var(--sel-bg)] text-[var(--ink)]')}
      >
        <PanelRight />
      </Button>
    </Tooltip>
  );
}

/** A view's main column with the side panel to its right (inline at xl and up, a right sheet below). */
export function PanelLayout({ panel, children }: { panel: ReactNode; children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      {panel}
    </div>
  );
}

/** One launcher / "+" menu entry: a kind that is not hidden for this subject. */
interface Offer {
  kind: PanelKind;
  /** Null when disabled. */
  disabledReason: string | null;
  /** Several surfaces to choose from (a menu); otherwise the single surface opened. */
  choices: Surface[];
  surface: Surface | null;
}

function offersFor(handle: PanelHandle, data: PanelContext['data']): Offer[] {
  const { subject } = handle;
  const out: Offer[] = [];
  for (const kind of PANEL_KINDS) {
    const availability = kind.availability(subject.space, subject, data);
    if (availability === 'hidden') continue;
    const disabledReason = availability === 'available' ? null : availability.disabledReason;
    const choices = disabledReason === null ? (kind.choices?.(subject, data) ?? []) : [];
    out.push({
      kind,
      disabledReason,
      choices: choices.length > 1 ? choices : [],
      surface: disabledReason === null ? kind.create(subject, data) : null,
    });
  }
  return out;
}

/** A subject with no tabs and nothing to open has no panel: no toggle, no ⌘J, nothing rendered. */
export function panelHasContent(host: PanelHost): boolean {
  return host.handle.panel.surfaces.length > 0 || offersFor(host.handle, host.data).length > 0;
}

/** The side panel of one subject (key it by subject): tab strip, launcher, and the active surface. */
export function SidePanel({
  host,
  project,
  onRefresh,
  plan = null,
}: {
  host: PanelHost;
  project: Project;
  onRefresh: () => void;
  /** Studio's plan state; plan surfaces of other subjects are read-only. */
  plan?: StudioPlanHost | null;
}) {
  const wide = useWide();
  const { handle } = host;
  /** Scroll offsets by surface id, kept while this panel is mounted. */
  const scrollPositions = useRef(new Map<string, number>()).current;
  const ctx: PanelContext = { project, data: host.data, onRefresh, open: handle.open, openInBlueprint: host.openInBlueprint, plan };
  const body = <PanelBody handle={handle} ctx={ctx} scrollPositions={scrollPositions} />;

  if (!panelHasContent(host)) return null;
  if (wide) {
    if (!handle.panel.open) return null;
    return (
      <aside data-side-panel aria-label="Side panel" className="flex min-h-0 w-[400px] shrink-0 flex-col border-l border-[var(--line)] bg-[var(--sidebar)]">
        {body}
      </aside>
    );
  }
  return (
    <Sheet open={handle.panel.open} onOpenChange={handle.setOpen} side="right" label="Side panel" className="max-w-[400px]">
      {body}
    </Sheet>
  );
}

function PanelBody({ handle, ctx, scrollPositions }: { handle: PanelHandle; ctx: PanelContext; scrollPositions: Map<string, number> }) {
  const { panel } = handle;
  const active = panel.surfaces.find((s) => s.id === panel.activeId) ?? null;
  const offers = offersFor(handle, ctx.data);
  const stripRef = useRef<HTMLDivElement>(null);

  /** Opening from the launcher removes the launcher: focus moves to the new active tab. */
  function openFromLauncher(surface: Surface) {
    handle.open(surface);
    requestAnimationFrame(() => stripRef.current?.querySelector<HTMLElement>('[data-tab-button][aria-pressed="true"]')?.focus());
  }

  return (
    <>
      <TabStrip handle={handle} ctx={ctx} offers={offers} stripRef={stripRef} />
      <div className="flex min-h-0 flex-1 flex-col">
        {active ? (
          <Suspense key={active.id} fallback={<SurfaceSkeleton />}>
            <ScrollMemory id={active.id} positions={scrollPositions}>
              {renderSurface(active, ctx)}
            </ScrollMemory>
          </Suspense>
        ) : (
          <Launcher onOpen={openFromLauncher} offers={offers} data={ctx.data} />
        )}
      </div>
    </>
  );
}

/** Restores and records the scroll offset of the surface's `[data-panel-scroll]` element. */
function ScrollMemory({ id, positions, children }: { id: string; positions: Map<string, number>; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>('[data-panel-scroll]');
    if (!el) return;
    el.scrollTop = positions.get(id) ?? 0;
    const save = () => positions.set(id, el.scrollTop);
    el.addEventListener('scroll', save, { passive: true });
    return () => el.removeEventListener('scroll', save);
  }, [id, positions]);
  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col">
      {children}
    </div>
  );
}

function SurfaceSkeleton() {
  return (
    <div aria-hidden className="space-y-2.5 px-4 py-5">
      <div className="h-3 w-2/5 rounded bg-[var(--surface-hover)]" />
      <div className="h-3 w-4/5 rounded bg-[var(--surface-hover)]" />
      <div className="h-3 w-3/5 rounded bg-[var(--surface-hover)]" />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab strip
// ---------------------------------------------------------------------------

function TabStrip({
  handle,
  ctx,
  offers,
  stripRef,
}: {
  handle: PanelHandle;
  ctx: PanelContext;
  offers: Offer[];
  stripRef: RefObject<HTMLDivElement | null>;
}) {
  const { panel } = handle;
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  /** The tab whose menu was last opened; read when the menu has closed and `menu` is already null. */
  const menuTab = useRef<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);

  // Keep the active tab in view when it changes.
  useEffect(() => {
    if (!panel.activeId) return;
    stripRef.current?.querySelector(`[data-surface-id="${CSS.escape(panel.activeId)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [panel.activeId]);

  /** After the tab menu closes: the menu's tab if it is still there, else the active tab, else "+". */
  function focusAfterMenu(): HTMLElement | null {
    const strip = stripRef.current;
    const id = menuTab.current;
    const own = id ? strip?.querySelector<HTMLElement>(`[data-surface-id="${CSS.escape(id)}"] [data-tab-button]`) : null;
    return own ?? strip?.querySelector<HTMLElement>('[data-tab-button][aria-pressed="true"]') ?? addRef.current;
  }

  const menuSurface = menu ? panel.surfaces.find((s) => s.id === menu.id) : undefined;

  /** Closing from the tab's own x button removes the focused control: focus moves to the new active tab. */
  function closeFromButton(id: string) {
    handle.close(id);
    requestAnimationFrame(() => {
      const next = stripRef.current?.querySelector<HTMLElement>('[data-tab-button][aria-pressed="true"]');
      (next ?? addRef.current)?.focus();
    });
  }

  return (
    <div className="flex h-11 shrink-0 items-stretch border-b border-[var(--line)]">
      <div ref={stripRef} className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {panel.surfaces.map((s) => (
          <Tab
            key={s.id}
            surface={s}
            title={surfaceTitle(s, ctx.data)}
            active={s.id === panel.activeId}
            onActivate={() => handle.activate(s.id)}
            onClose={() => closeFromButton(s.id)}
            onMenu={(anchor) => {
              menuTab.current = s.id;
              setMenu({ id: s.id, anchor });
            }}
          />
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 px-1.5">
        {offers.length > 0 && (
          <Menu>
            <Tooltip label="Open in panel">
              <MenuTrigger
                aria-label="Open in panel"
                render={
                  <Button ref={addRef} variant="ghost" size="icon-sm">
                    <Plus />
                  </Button>
                }
              />
            </Tooltip>
            <MenuPopup align="end">
              {offers.map((o) =>
                o.choices.length > 0 ? (
                  <ChoiceGroup key={o.kind.kind} offer={o} ctx={ctx} onOpen={handle.open} />
                ) : (
                  <MenuItem
                    key={o.kind.kind}
                    icon={<o.kind.icon />}
                    label={o.kind.label}
                    disabled={o.surface === null}
                    onClick={() => o.surface && handle.open(o.surface)}
                  />
                ),
              )}
            </MenuPopup>
          </Menu>
        )}
        <Tooltip label="Hide panel" shortcut={shortcut('J')}>
          <Button variant="ghost" size="icon-sm" aria-label="Hide panel" onClick={() => hidePanel(handle)}>
            <PanelRight />
          </Button>
        </Tooltip>
      </div>

      <Menu open={menu !== null} onOpenChange={(open) => !open && setMenu(null)}>
        <MenuPopup anchor={menu?.anchor ?? null} finalFocus={focusAfterMenu}>
          <MenuItem label="Close" onClick={() => menuSurface && handle.close(menuSurface.id)} />
          <MenuItem
            label="Close others"
            disabled={panel.surfaces.length < 2}
            onClick={() => menuSurface && handle.closeOthers(menuSurface.id)}
          />
        </MenuPopup>
      </Menu>
    </div>
  );
}

function ChoiceGroup({ offer, ctx, onOpen }: { offer: Offer; ctx: PanelContext; onOpen: (s: Surface) => void }) {
  return (
    <>
      <MenuSeparator />
      <MenuGroupLabel>{offer.kind.label}</MenuGroupLabel>
      {offer.choices.map((s) => (
        <MenuItem
          key={s.id}
          icon={<offer.kind.icon />}
          label={surfaceTitle(s, ctx.data)}
          detail={choiceDetail(s, ctx.data)}
          onClick={() => onOpen(s)}
        />
      ))}
    </>
  );
}

function Tab({
  surface,
  title,
  active,
  onActivate,
  onClose,
  onMenu,
}: {
  surface: Surface;
  title: string;
  active: boolean;
  onActivate: () => void;
  onClose: () => void;
  onMenu: (anchor: HTMLElement) => void;
}) {
  const Icon = kindOf(surface).icon;
  const ref = useRef<HTMLDivElement>(null);

  function onKeyDown(e: ReactKeyboardEvent) {
    // Keyboard equivalent of right-click: Shift+F10 or the context-menu key.
    if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
      e.preventDefault();
      if (ref.current) onMenu(ref.current);
    }
  }

  return (
    <div
      ref={ref}
      data-surface-id={surface.id}
      onContextMenu={(e) => {
        e.preventDefault();
        if (ref.current) onMenu(ref.current);
      }}
      className={cn(
        'group relative flex shrink-0 items-center border-r border-[var(--line)] text-[12.5px] transition-colors',
        active ? 'text-[var(--ink)]' : 'text-[var(--ink-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
      )}
    >
      <button
        type="button"
        data-tab-button
        aria-pressed={active}
        aria-haspopup="menu"
        onClick={onActivate}
        onKeyDown={onKeyDown}
        className={cn('flex h-full min-w-0 items-center gap-1.5 rounded-sm pl-3 pr-1 outline-none', focusRing)}
      >
        <Icon aria-hidden className="size-3.5 shrink-0 text-[var(--ink-3)]" />
        <span className="max-w-[180px] truncate">{title}</span>
      </button>
      <button
        type="button"
        aria-label={`Close ${title}`}
        onClick={onClose}
        className={cn(
          'mr-1.5 flex size-5 shrink-0 items-center justify-center rounded text-[var(--ink-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100 [&_svg]:size-3',
          active ? 'opacity-100' : 'opacity-0',
          focusRing,
        )}
      >
        <X />
      </button>
      {active && <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-[var(--ink)]" />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Launcher ("Open"): the empty panel
// ---------------------------------------------------------------------------

/** A text-entry target: letter shortcuts never fire while typing. */
export function isTextEntry(el: Element | null): boolean {
  return el?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])') != null;
}

/** A menu, dialog or popover is open (other than the sheet holding `launcher` itself). */
export function overlayOpen(launcher: HTMLElement): boolean {
  return [...document.querySelectorAll('[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]')].some(
    (el) => !el.contains(launcher),
  );
}

function Launcher({ onOpen, offers, data }: { onOpen: (surface: Surface) => void; offers: Offer[]; data: PanelContext['data'] }) {
  const ref = useRef<HTMLDivElement>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  /** Picked in a menu, opened once that menu has closed: opening unmounts the launcher and the menu with it. */
  const picked = useRef<Surface | null>(null);

  function openPicked() {
    const surface = picked.current;
    picked.current = null;
    if (surface) onOpen(surface);
  }

  function run(o: Offer) {
    if (o.choices.length > 0) setMenuFor(o.kind.kind);
    else if (o.surface) onOpen(o.surface);
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const launcher = ref.current;
      if (!launcher || isTextEntry(document.activeElement) || overlayOpen(launcher)) return;
      const key = e.key.toUpperCase();
      const offer = offers.find((o) => o.disabledReason === null && o.kind.shortcutKey === key);
      if (!offer) return;
      e.preventDefault();
      run(offer);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div ref={ref} className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6">
      <div className="w-full max-w-xs py-6">
        <h3 className="mb-3 text-center text-[13px] font-medium text-[var(--ink)]">Open</h3>
        <div className="flex flex-col gap-0.5">
          {offers.map((o) => {
            const row = (
              <>
                <o.kind.icon aria-hidden className="size-4 shrink-0 text-[var(--ink-3)]" />
                <span className="min-w-0 flex-1 truncate">{o.kind.label}</span>
                <Kbd>{o.kind.shortcutKey}</Kbd>
              </>
            );
            const rowClass = 'flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px]';
            if (o.disabledReason !== null) {
              return (
                <Tooltip key={o.kind.kind} label={o.disabledReason}>
                  <div tabIndex={0} aria-disabled="true" className={cn(rowClass, 'cursor-default text-[var(--ink)] opacity-45', focusRing)}>
                    {row}
                  </div>
                </Tooltip>
              );
            }
            const buttonClass = cn(rowClass, 'text-[var(--ink)] hover:bg-[var(--surface-hover)]', focusRing);
            if (o.choices.length > 0) {
              return (
                <Menu
                  key={o.kind.kind}
                  open={menuFor === o.kind.kind}
                  onOpenChange={(open) => setMenuFor(open ? o.kind.kind : null)}
                  onClosed={openPicked}
                >
                  <MenuTrigger
                    render={
                      <button type="button" className={buttonClass}>
                        {row}
                      </button>
                    }
                  />
                  <MenuPopup align="start">
                    {o.choices.map((s) => (
                      <MenuItem
                        key={s.id}
                        icon={<o.kind.icon />}
                        label={surfaceTitle(s, data)}
                        detail={choiceDetail(s, data)}
                        onClick={() => {
                          picked.current = s;
                        }}
                      />
                    ))}
                  </MenuPopup>
                </Menu>
              );
            }
            return (
              <button key={o.kind.kind} type="button" className={buttonClass} onClick={() => run(o)}>
                {row}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
