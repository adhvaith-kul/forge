// PageHeader: the one header every page uses (docs/DESIGN.md → How to build a stage body). One row, in a fixed order:
//
//   [☰ narrow only] [n Stage › object]  [view switch]  ········  [activity] [actions] [primary] [⋯]
//
// - The title is the stage's name as the sidebar shows it ("2 Design"), or the page's name ("Inbox", "Usage"); the
//   object is what the page shows inside it ("Chapter 4", a document, a ticket). No back arrows: pages are siblings.
// - The view switch sits in the same place on every stage (a Segmented control).
// - `activity` is the stage's live state ("● 2 working" + Stop; HeaderActivity below); `primary` is the stage's one
//   primary action; `menu` holds only this page's actions and settings (never app settings).
// - Narrow windows show a sidebar button first (configurePageHeader wires it to the app's sidebar).
import type { ReactNode } from 'react';
import { Button, IconButton, cx } from './Button.tsx';
import { Segmented } from './Field.tsx';
import { Icon } from './Icon.tsx';
import { Menu } from './overlay/Popover.tsx';

let openSidebar: () => void = () => {};
/** Called once by the app: what the narrow-window sidebar button does (ui/ never imports the store). */
export function configurePageHeader(o: { openSidebar: () => void }) { openSidebar = o.openSidebar; }

export interface PageHeaderViews<V extends string> {
  /** Accessible name, e.g. "Define view". */
  label: string;
  value: V;
  options: { value: V; label: ReactNode; disabled?: boolean }[];
  onChange: (v: V) => void;
}

export interface PageHeaderProps<V extends string = string> {
  /** Stage pages: the stage's number (1–4), shown before its name. */
  n?: number;
  /** The stage's name as the sidebar says it ("Define"), or the page's name ("Inbox"). */
  title: string;
  /** Tooltip on the title, e.g. the room's own name ("Product chat"). */
  titleTip?: string;
  /** What the page shows inside the stage: a chapter, a document, a ticket. Shown after "›"; truncates first. */
  object?: ReactNode;
  objectTip?: string;
  /** A quiet fact after the title (e.g. "all projects", "6/15 done"). */
  meta?: ReactNode;
  /** The view switch (Segmented), always right after the title. */
  views?: PageHeaderViews<V>;
  /** The stage's live state, e.g. <HeaderActivity count={2} onStop={…} />. */
  activity?: ReactNode;
  /** Secondary controls before the primary action (participants, a column toggle, a chapter menu). */
  actions?: ReactNode;
  /** The page's one primary action (Button variant="primary"). */
  primary?: ReactNode;
  /** ⋯ menu items (MenuItem…): only this page's actions and its settings. Omit for no menu. */
  menu?: (close: () => void) => ReactNode;
  menuLabel?: string;
  className?: string;
}

export function PageHeader<V extends string = string>({ n, title, titleTip, object, objectTip, meta, views, activity, actions, primary, menu, menuLabel, className }: PageHeaderProps<V>) {
  return (
    <header className={cx('page-head', className)}>
      <IconButton label="Open sidebar" icon="menu" className="page-head-sidebar" onClick={() => openSidebar()} />
      <h1 className="page-head-title">
        <span className="page-head-name" data-tip={titleTip}>
          {n !== undefined && <span className="page-head-n" aria-hidden="true">{n}</span>}
          {title}
        </span>
        {object && <>
          <span className="page-head-sep" aria-hidden="true">›</span>
          <span className="page-head-object" data-tip={objectTip}>{object}</span>
        </>}
        {meta && <span className="page-head-meta">{meta}</span>}
      </h1>
      {views && <div className="page-head-views"><Segmented label={views.label} value={views.value} options={views.options} onChange={views.onChange} /></div>}
      <span className="page-head-spacer" />
      {activity}
      {actions && <div className="page-head-actions">{actions}</div>}
      {primary}
      {menu && (
        <Menu label={menuLabel ?? `${title} actions`} placement="bottom-end" trigger={({ triggerProps }) => (
          <IconButton label={menuLabel ?? `${title} actions`} icon="more" {...triggerProps} />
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
    <span className="page-head-activity" role="status">
      <span className="page-head-live" aria-hidden="true" />
      <span>{count} {label}</span>
      {onStop && <Button size="sm" onClick={onStop} data-tip={stopTip ?? 'Stop all replies, including queued ones'}><Icon name="stop" size={12} /> Stop</Button>}
    </span>
  );
}
