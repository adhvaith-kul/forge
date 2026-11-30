// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/RightPanelTabs.tsx
import {
  Fragment,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { Maximize2, Minimize2, MoreHorizontal, PanelLeft, PanelRight, Plus, X } from 'lucide-react';
import type { Project } from '#shared';
import { choiceDetail, choiceGroup, kindOf, PANEL_KINDS, renderSurface, surfaceTitle, type PanelKind, type TabAction } from '../../panel/registry.tsx';
import type { Surface } from '../../panel/panelState.ts';
import type { PanelContext, PanelHandle, PanelHost, StudioPlanHost } from '../../panel/types.ts';
import { useWide } from '../../panel/useWide.ts';
import { isNearBottom } from '../../shell/follow.ts';
import { shortcut } from '../../workbench.ts';
import { ShellChromeContext } from '../shell/ViewHeader.tsx';
import { Button, Kbd, Menu, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger, Sheet, Tooltip, cn, focusRing } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';
import { PanelFrame } from './PanelFrame.tsx';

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

/**
 * A view's main column with the side panel to its right (inline at xl and up, a right sheet below). A maximized
 * panel lies over the main column, which keeps its size, scroll and drafts underneath.
 */
export function PanelLayout({ host, panel, children }: { host: PanelHost | null; panel: ReactNode; children: ReactNode }) {
  const covered = host !== null && isMaximized(host);
  return (
    <div className="relative flex h-full min-h-0">
      <div inert={covered} className={cn('flex min-w-0 flex-1 flex-col', covered && 'invisible')}>
        {children}
      </div>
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
  make: PanelKind['make'] | null;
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
      // Beside "New …" even a single one is a choice.
      choices: choices.length > 1 || kind.make ? choices : [],
      surface: disabledReason === null ? kind.create(subject, data) : null,
      make: disabledReason === null ? (kind.make ?? null) : null,
    });
  }
  return out;
}

/** A subject with no tabs and nothing to open has no panel: no toggle, no ⌘J, nothing rendered. */
export function panelHasContent(host: PanelHost): boolean {
  return host.handle.panel.surfaces.length > 0 || offersFor(host.handle, host.data).length > 0;
}

function isMaximized(host: PanelHost): boolean {
  return host.maximized && panelHasContent(host);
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
  const ctx: PanelContext = {
    project,
    data: host.data,
    onRefresh,
    open: handle.open,
    openInBlueprint: (selection) => {
      host.openInBlueprint(selection);
      // Blueprint's own panel swaps the tab's content, and the button that was clicked goes with it.
      if (host.mainSelection === null) return;
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        document.querySelector<HTMLElement>('[data-side-panel] [data-tab-button][aria-pressed="true"]')?.focus();
      });
    },
    mainSelection: host.mainSelection,
    updateSideChats: host.updateSideChats,
    plan,
  };
  const maximized = isMaximized(host);
  const body = <PanelBody host={host} ctx={ctx} scrollPositions={scrollPositions} maximized={maximized} />;

  if (!panelHasContent(host)) return null;
  if (wide) {
    if (!handle.panel.open) return null;
    return <PanelFrame maximized={maximized}>{body}</PanelFrame>;
  }
  return (
    <Sheet open={handle.panel.open} onOpenChange={handle.setOpen} side="right" label="Side panel" className="w-full min-[480px]:w-[400px]">
      {body}
    </Sheet>
  );
}

function PanelBody({
  host,
  ctx,
  scrollPositions,
  maximized,
}: {
  host: PanelHost;
  ctx: PanelContext;
  scrollPositions: Map<string, number>;
  maximized: boolean;
}) {
  const { handle } = host;
  const { panel } = handle;
  const active = panel.surfaces.find((s) => s.id === panel.activeId) ?? null;
  const offers = offersFor(handle, ctx.data);
  const stripRef = useRef<HTMLDivElement>(null);
  const [making, setMaking] = useState(false);
  const [makeError, setMakeError] = useState<string | null>(null);

  /** A new record of a kind, opened when it is there, unless the user did something else in this panel meanwhile. */
  function make(offer: Offer) {
    if (!offer.make || making) return;
    const seq = panel.userActionSeq;
    setMaking(true);
    setMakeError(null);
    offer.make
      .run(handle.subject, ctx.updateSideChats)
      .then((surface) => handle.openProactive(surface, seq))
      .catch((e) => setMakeError((e as Error).message))
      .finally(() => setMaking(false));
  }

  /** Opening from the launcher removes the launcher: focus moves to the new active tab. */
  function openFromLauncher(surface: Surface) {
    handle.open(surface);
    requestAnimationFrame(() => stripRef.current?.querySelector<HTMLElement>('[data-tab-button][aria-pressed="true"]')?.focus());
  }

  return (
    <div data-panel-body className="flex min-h-0 flex-1 flex-col">
      <TabStrip
        handle={handle}
        ctx={ctx}
        offers={offers}
        stripRef={stripRef}
        onMake={make}
        making={making}
        maximized={maximized}
        onMaximize={host.setMaximized}
      />
      <ErrorNotice className="m-3 mb-0" message={makeError} onDismiss={() => setMakeError(null)} />
      <div className="flex min-h-0 flex-1 flex-col">
        {active ? (
          <Suspense key={active.id} fallback={<SurfaceSkeleton />}>
            <ScrollMemory id={active.id} positions={scrollPositions}>
              {renderSurface(active, ctx)}
            </ScrollMemory>
          </Suspense>
        ) : (
          <Launcher onOpen={openFromLauncher} onMake={make} making={making} offers={offers} data={ctx.data} />
        )}
      </div>
    </div>
  );
}

/**
 * Restores and records the scroll offset of the surface's `[data-panel-scroll]` element; an `end` one stays at its
 * end unless it was scrolled away.
 */
function ScrollMemory({ id, positions, children }: { id: string; positions: Map<string, number>; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>('[data-panel-scroll]');
    if (!el) return;
    const atEnd = el.dataset.panelScroll === 'end';
    const saved = positions.get(id);
    if (saved !== undefined || !atEnd) el.scrollTop = saved ?? 0;
    const save = () => {
      if (atEnd && isNearBottom(el)) positions.delete(id);
      else positions.set(id, el.scrollTop);
    };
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
  onMake,
  making,
  maximized,
  onMaximize,
}: {
  handle: PanelHandle;
  ctx: PanelContext;
  offers: Offer[];
  stripRef: RefObject<HTMLDivElement | null>;
  onMake: (offer: Offer) => void;
  making: boolean;
  maximized: boolean;
  onMaximize: (maximized: boolean) => void;
}) {
  const { panel } = handle;
  const wide = useWide();
  const chrome = useContext(ShellChromeContext);
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  /** The tab whose menu was last opened; read when the menu has closed and `menu` is already null. */
  const menuTab = useRef<string | null>(null);
  /** A dialog of a tab's menu; picked there, opened once the menu has closed. */
  const [dialog, setDialog] = useState<{ id: string; action: TabAction } | null>(null);
  const pickedDialog = useRef<{ id: string; action: TabAction } | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const pickedMake = useRef<Offer | null>(null);
  const pickMake = (offer: Offer) => {
    pickedMake.current = offer;
  };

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
  const menuActions = menuSurface ? (kindOf(menuSurface).tabActions ?? []) : [];
  const dialogSurface = dialog ? panel.surfaces.find((s) => s.id === dialog.id) : undefined;

  function closeDialog() {
    setDialog(null);
    // Its tab may have closed with it.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) focusAfterMenu()?.focus();
    });
  }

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
      {/* The main column's header, which offers this, is covered. */}
      {maximized && chrome && !chrome.sidebarOpen && (
        <div className="flex shrink-0 items-center pl-2.5">
          <Tooltip label="Show sidebar" shortcut={shortcut('B')}>
            <Button data-panel-show-sidebar variant="ghost" size="icon-sm" aria-label="Show sidebar" onClick={chrome.onShowSidebar}>
              <PanelLeft />
            </Button>
          </Tooltip>
        </div>
      )}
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
        {panel.activeId !== null && (
          // Touch has neither right-click nor a context-menu key.
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Tab actions"
            aria-haspopup="menu"
            className="[@media(hover:hover)]:hidden"
            onClick={(e) => {
              if (panel.activeId === null) return;
              menuTab.current = panel.activeId;
              setMenu({ id: panel.activeId, anchor: e.currentTarget });
            }}
          >
            <MoreHorizontal />
          </Button>
        )}
        {offers.length > 0 && (
          <Menu
            // Making waits for the menu's focus return, so the new tab can take focus.
            onClosed={() => {
              const offer = pickedMake.current;
              pickedMake.current = null;
              if (offer) onMake(offer);
            }}
          >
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
            <MenuPopup align="end" className={choiceMenuClass}>
              {offers.map((o, i) =>
                o.choices.length > 0 ? (
                  <Fragment key={o.kind.kind}>
                    {i > 0 && <MenuSeparator />}
                    <ChoiceItems offer={o} data={ctx.data} named making={making} onPick={handle.open} onMake={() => pickMake(o)} />
                  </Fragment>
                ) : (
                  <Fragment key={o.kind.kind}>
                    {i > 0 && offers[i - 1]!.choices.length > 0 && <MenuSeparator />}
                    <MenuItem
                      icon={<o.kind.icon />}
                      label={o.kind.label}
                      disabled={o.surface === null && (o.make === null || making)}
                      onClick={() => (o.surface ? handle.open(o.surface) : pickMake(o))}
                    />
                  </Fragment>
                ),
              )}
            </MenuPopup>
          </Menu>
        )}
        {wide && (
          <Tooltip label={maximized ? 'Restore panel' : 'Maximize panel'}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={maximized ? 'Restore panel' : 'Maximize panel'}
              onClick={() => onMaximize(!maximized)}
            >
              {maximized ? <Minimize2 /> : <Maximize2 />}
            </Button>
          </Tooltip>
        )}
        <Tooltip label="Hide panel" shortcut={shortcut('J')}>
          <Button variant="ghost" size="icon-sm" aria-label="Hide panel" onClick={() => hidePanel(handle)}>
            <PanelRight />
          </Button>
        </Tooltip>
      </div>

      <Menu
        open={menu !== null}
        onOpenChange={(open) => !open && setMenu(null)}
        onClosed={() => {
          if (pickedDialog.current) setDialog(pickedDialog.current);
          pickedDialog.current = null;
        }}
      >
        <MenuPopup anchor={menu?.anchor ?? null} finalFocus={focusAfterMenu}>
          <MenuItem label="Close" onClick={() => menuSurface && handle.close(menuSurface.id)} />
          <MenuItem
            label="Close others"
            disabled={panel.surfaces.length < 2}
            onClick={() => menuSurface && handle.closeOthers(menuSurface.id)}
          />
          {menuActions.length > 0 && <MenuSeparator />}
          {menuActions.map((action) => (
            <MenuItem
              key={action.id}
              icon={<action.icon />}
              label={action.label}
              variant={action.danger ? 'danger' : 'default'}
              onClick={() => {
                if (menuSurface) pickedDialog.current = { id: menuSurface.id, action };
              }}
            />
          ))}
        </MenuPopup>
      </Menu>
      {dialog && dialogSurface && dialog.action.dialog(dialogSurface, ctx, closeDialog)}
    </div>
  );
}

/** A menu of records: bounded in height (it scrolls) and width. */
const choiceMenuClass = 'max-w-[min(24rem,calc(100vw-2rem))] [&>div]:max-h-[min(24rem,var(--available-height))]';

/** A kind's records to choose from, under their group headings; "New …" first where the kind makes them. */
function ChoiceItems({
  offer,
  data,
  named = false,
  making,
  onPick,
  onMake,
}: {
  offer: Offer;
  data: PanelContext['data'];
  /** Among other kinds: the headings name this one. */
  named?: boolean;
  making: boolean;
  onPick: (s: Surface) => void;
  onMake: () => void;
}) {
  const { kind, choices } = offer;
  const heading = (s: Surface) => {
    const group = choiceGroup(s, data);
    return named && group !== undefined ? `${kind.label} · ${group}` : (group ?? (named ? kind.label : null));
  };
  return (
    <>
      {offer.make && (
        <>
          {named && <MenuGroupLabel>{kind.label}</MenuGroupLabel>}
          <MenuItem icon={<Plus />} label={offer.make.label} disabled={making} onClick={onMake} />
          {!named && <MenuSeparator />}
        </>
      )}
      {choices.map((s, i) => {
        const label = offer.make ? null : heading(s);
        return (
          <Fragment key={s.id}>
            {label !== null && (i === 0 || heading(choices[i - 1]!) !== label) && <MenuGroupLabel>{label}</MenuGroupLabel>}
            <MenuItem icon={<kind.icon />} label={surfaceTitle(s, data)} detail={choiceDetail(s, data)} onClick={() => onPick(s)} />
          </Fragment>
        );
      })}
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

function Launcher({
  onOpen,
  onMake,
  making,
  offers,
  data,
}: {
  onOpen: (surface: Surface) => void;
  onMake: (offer: Offer) => void;
  making: boolean;
  offers: Offer[];
  data: PanelContext['data'];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  /** Picked in a menu, opened once that menu has closed: opening unmounts the launcher and the menu with it. */
  const picked = useRef<(() => void) | null>(null);

  function openPicked() {
    const open = picked.current;
    picked.current = null;
    open?.();
  }

  function run(o: Offer) {
    if (o.choices.length > 0) setMenuFor(o.kind.kind);
    else if (o.surface) onOpen(o.surface);
    else onMake(o);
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
                  <MenuPopup align="start" className={choiceMenuClass}>
                    <ChoiceItems
                      offer={o}
                      data={data}
                      making={making}
                      onPick={(surface) => {
                        picked.current = () => onOpen(surface);
                      }}
                      onMake={() => {
                        picked.current = () => onMake(o);
                      }}
                    />
                  </MenuPopup>
                </Menu>
              );
            }
            return (
              <button key={o.kind.kind} type="button" disabled={making && o.surface === null} className={cn(buttonClass, 'disabled:opacity-45')} onClick={() => run(o)}>
                {row}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
