import { createContext, useContext, type ReactNode, type RefObject } from 'react';
import { Menu, PanelLeft } from 'lucide-react';
import { shortcut } from '../../workbench.ts';
import { Breadcrumb, Button, Tooltip } from '../ui/index.ts';

/** What views need from the shell: the way to a task in Build, and what offers the sidebar when it is not visible. */
export interface ShellChrome {
  /** Goes to Build with this task selected. */
  onOpenTask: (taskId: string) => void;
  /** Desktop sidebar visible (⌘B). */
  sidebarOpen: boolean;
  /** Shows the desktop sidebar. */
  onShowSidebar: () => void;
  /** Opens the sidebar sheet (below md). */
  onOpenSidebarSheet: () => void;
  /** The mounted header's Show sidebar button, so focus can land on it after the sidebar hides. */
  showSidebarButtonRef: RefObject<HTMLButtonElement | null>;
  /** The mounted header's hamburger, so focus returns to it when the sheet closes. */
  menuButtonRef: RefObject<HTMLButtonElement | null>;
}

export const ShellChromeContext = createContext<ShellChrome | null>(null);

/**
 * The one 44px header every view uses:
 * [show-sidebar button when collapsed / hamburger below md] Breadcrumb · optional status Badge · spacer · actions.
 */
export function ViewHeader({ breadcrumb, status, actions }: { breadcrumb: ReactNode[]; status?: ReactNode; actions?: ReactNode }) {
  const chrome = useContext(ShellChromeContext);
  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--line)] px-4">
      {chrome && (
        <>
          <Button
            ref={chrome.menuButtonRef}
            variant="ghost"
            size="icon-sm"
            className="-ml-1.5 md:hidden"
            aria-label="Open sidebar"
            onClick={chrome.onOpenSidebarSheet}
          >
            <Menu />
          </Button>
          {!chrome.sidebarOpen && (
            <span className="-ml-1.5 hidden md:inline-flex">
              <Tooltip label="Show sidebar" shortcut={shortcut('B')}>
                <Button ref={chrome.showSidebarButtonRef} variant="ghost" size="icon-sm" aria-label="Show sidebar" onClick={chrome.onShowSidebar}>
                  <PanelLeft />
                </Button>
              </Tooltip>
            </span>
          )}
        </>
      )}
      <div className="flex min-w-0 items-center gap-2 text-[13px]">
        <Breadcrumb items={breadcrumb} />
        {status && <span className="hidden shrink-0 sm:inline-flex">{status}</span>}
      </div>
      <div className="flex-1" />
      {actions !== undefined && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}
