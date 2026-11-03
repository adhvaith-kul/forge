// PageHeader: the one header every page uses (docs/DESIGN.md → How to build a stage body). One 45px row, in a fixed order:
//
//   [sidebar button*] [▢ Project ▾ / Page / Object ▾]  [view tabs]  ········  [activity] [actions] [primary] [run] [⋯]
//
// - The breadcrumb (Claude.ai's "Projects / Name ▾"): the project segment is the project switcher (the app provides it
//   through ProjectCrumbSlot; app-wide pages such as Settings and Usage have none); the page segment is the stage's or
//   page's name, plain; the object is what the page shows inside it ("Chapter 4 ▾", the chapter switcher; a ticket).
//   No back arrows: pages are siblings. Below a 900px page width the object hides and the project shows its mark only.
// - The view switch sits in the same place on every page (underlined tabs).
// - `activity` is the stage's live state ("● 2 working" + Stop; HeaderActivity below); `primary` is the stage's one
//   primary action; `menu` holds only this page's actions and settings (never app settings).
// - `run` is the project's Run control (components/Run.tsx), the same on every project page (HeaderEndSlot).
// - *The sidebar button shows when the sidebar is hidden: collapsed, or a narrow window (configurePageHeader wires it).
import { createContext, forwardRef, useCallback, useContext, useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Button, IconButton, cx } from './Button.tsx';
import { Segmented } from './Field.tsx';
import { Icon } from './Icon.tsx';
import { Menu } from './overlay/Popover.tsx';

let openSidebar: () => void = () => {};
/** Called once by the app: what the header's sidebar button does (ui/ never imports the store). */
export function configurePageHeader(o: { openSidebar: () => void }) { openSidebar = o.openSidebar; }

/** The breadcrumb's first segment, the project switcher, provided by the app; null on app-wide pages (Settings, Usage). */
export const ProjectCrumbSlot = createContext<ReactNode>(null);
/** The header's project-wide control at its right end, before ⋯ (the Run control), provided by the app; null on app-wide pages. */
export const HeaderEndSlot = createContext<ReactNode>(null);

/**
 * A breadcrumb segment that opens a menu (`▢ Project ▾`, `Chapter 4 ▾`): Claude's 28px title button — 14px text,
 * radius 8, no border until hovered. Pass the Menu's triggerProps.
 */
export const CrumbButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(function CrumbButton(
  { className, children, type = 'button', ...rest }, ref,
) {
  return (
    <button ref={ref} type={type} className={cx('crumb-btn', className)} {...rest}>
      {children}
      <Icon name="chevronDown" size={14} />
    </button>
  );
});

export interface PageHeaderViews<V extends string> {
  /** Accessible name, e.g. "Define view". */
  label: string;
  value: V;
  options: { value: V; label: ReactNode; disabled?: boolean }[];
  onChange: (v: V) => void;
}

export interface PageHeaderProps<V extends string = string> {
  /** Stage pages: the stage's number (1–4), for the title's tooltip. */
  n?: number;
  /** The page segment: the stage's name as the sidebar says it ("Define"), or the page's name ("Inbox"). */
  title?: string;
  /** Tooltip on the title, e.g. the room's own name ("Product chat"). */
  titleTip?: string;
  /** The object segment: what the page shows inside the stage (a chapter menu, a document, a ticket). Truncates first. */
  object?: ReactNode;
  objectTip?: string;
  /** A quiet fact after the breadcrumb (e.g. "all projects", "6/15 done"). */
  meta?: ReactNode;
  /** The view switch, always right after the breadcrumb. */
  views?: PageHeaderViews<V>;
  /** The stage's live state, e.g. <HeaderActivity count={2} onStop={…} />. */
  activity?: ReactNode;
  /** Secondary controls before the primary action (participants, the output chip). */
  actions?: ReactNode;
  /** The page's one primary action (Button variant="primary"). */
  primary?: ReactNode;
  /** ⋯ menu items (MenuItem…): only this page's actions and its settings. Omit for no menu. */
  menu?: (close: () => void) => ReactNode;
  menuLabel?: string;
  className?: string;
  /** The header element, for a page that folds parts by its width (useWidth). */
  headRef?: (el: HTMLElement | null) => void;
}

/**
 * An element's width in px, kept current by a ResizeObserver (0 until measured); pass the ref to the element. A page
 * compares it with fixed breakpoints (layout.ts) where a container query cannot reach (a menu's items).
 */
export function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [w, setW] = useState(0);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el) return;
    setW(Math.round(el.getBoundingClientRect().width));
    if (typeof ResizeObserver === 'undefined') return;
    ro.current = new ResizeObserver(() => setW(Math.round(el.getBoundingClientRect().width)));
    ro.current.observe(el);
  }, []);
  useEffect(() => () => ro.current?.disconnect(), []);
  return [ref, w];
}

export function PageHeader<V extends string = string>({ n, title, titleTip, object, objectTip, meta, views, activity, actions, primary, menu, menuLabel, className, headRef }: PageHeaderProps<V>) {
  const project = useContext(ProjectCrumbSlot);
  const end = useContext(HeaderEndSlot);
  const tip = titleTip ?? (n !== undefined && title ? `Stage ${n} · ${title}` : undefined);
  return (
    <header ref={headRef} className={cx('page-head', className)}>
      <IconButton label="Show sidebar" icon="sidebar" className="page-head-sidebar" onClick={() => openSidebar()} />
      <nav className="crumbs" aria-label="Breadcrumb">
        <ol>
          {project && <li className="crumb">{project}</li>}
          {title && <li className="crumb"><h1 className="crumb-title" data-tip={tip}>{title}</h1></li>}
          {/* A plain-text object (a ticket title) truncates on one line like the other segments; a menu brings its own button. */}
          {object && <li className="crumb crumb-object" data-tip={objectTip}>{typeof object === 'string' ? <span className="crumb-text">{object}</span> : object}</li>}
        </ol>
      </nav>
      {meta && <span className="page-head-meta">{meta}</span>}
      {views && <div className="page-head-views"><Segmented label={views.label} value={views.value} options={views.options} onChange={views.onChange} /></div>}
      <span className="page-head-spacer" />
      {activity}
      {actions && <div className="page-head-actions">{actions}</div>}
      {primary}
      {end}
      {menu && (
        <Menu label={menuLabel ?? `${title ?? 'Page'} actions`} placement="bottom-end" trigger={({ triggerProps }) => (
          <IconButton label={menuLabel ?? `${title ?? 'Page'} actions`} icon="more" {...triggerProps} />
        )}>
          {close => menu(close)}
        </Menu>
      )}
    </header>
  );
}

/**
 * The stage's live state in the header: "● n working" (accent dot) and, when given, Stop. Renders nothing when idle.
 * `label` replaces "working" (e.g. "replying").
 */
export function HeaderActivity({ count, label = 'working', onStop, stopTip }: { count: number; label?: string; onStop?: () => void; stopTip?: string }) {
  if (!count) return null;
  return (
    <span className="page-head-activity" role="status" data-tip={`${count} ${label}`}>
      <span className="page-head-live" aria-hidden="true" />
      <span>{count}<span className="page-head-activity-label"> {label}</span></span>
      {onStop && <Button size="sm" onClick={onStop} data-tip={stopTip ?? 'Stop all replies, including queued ones'}><Icon name="stop" size={12} /> Stop</Button>}
    </span>
  );
}
