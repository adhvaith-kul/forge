// Product icons (docs/DESIGN.md → Icons, Themes): the app names its interface icons by role ("inbox", "send"), and the
// product icon theme (Settings › Themes, VS Code's "Product Icon Theme") decides how each role is drawn.
//   Lucide (lucide.dev, ISC; the default) — LUCIDE below, one Lucide icon per role.
//   Codicons (VS Code's own product icons, @vscode/codicons: code MIT, icons CC BY 4.0) — CODICON below, one Codicon per
//   role, or the role is listed in CODICON_FALLBACK and keeps its Lucide icon. Nothing is matched by name similarity:
//   every role is in exactly one of the two tables (test/icons.test.ts).
// Pure data (no React), so tests and the Codicon generator (web/tools/codicons.mjs) can read it.
import {
  ArrowDown, ArrowLeft, ArrowUp, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleHelp, Copy, Diamond,
  Ellipsis, Eye, FileText, Minimize2, FlaskConical, GitBranch, Gauge, History, House, Inbox, Library, Link, Maximize2, Menu, Minus,
  Network, NotebookText, PanelLeft, PanelRight, PenLine, PenTool, Pencil, Play, Plug, Plus, Reply, RotateCw, Search,
  Settings, ShieldCheck, Square, SquareTerminal, Ticket, Upload, Wrench, WrapText, X, CornerDownRight,
  GitPullRequestArrow, MessagesSquare, GitMerge, TriangleAlert, CircleX, KeyRound,
  Signpost, Heading, Smartphone, Tablet, Monitor, MessageSquare, Wallet, FolderTree, ListChecks, Archive, type LucideIcon,
} from 'lucide-react';

export const LUCIDE = {
  plus: Plus,
  menu: Menu,
  doc: FileText,
  settings: Settings,
  stop: Square,
  send: ArrowUp,
  reply: Reply,
  copy: Copy,
  edit: Pencil,
  retry: RotateCw,
  chevron: ChevronRight,
  chevronDown: ChevronDown,
  check: Check,
  inbox: Inbox,
  home: House,
  library: Library,
  column: PanelRight,
  sidebar: PanelLeft,
  minus: Minus,
  close: X,
  wrap: WrapText,
  plug: Plug,
  arrowDown: ArrowDown,
  arrowUp: ArrowUp,
  arrowLeft: ArrowLeft,
  external: ArrowUpRight,
  expand: Maximize2,
  minimize: Minimize2,
  gauge: Gauge,
  brief: NotebookText,
  search: Search,
  upload: Upload,
  more: Ellipsis,
  help: CircleHelp,
  replies: MessagesSquare,
  pane: PanelRight,
  // Design's device widths (Figma's device frames) and its notes (Figma's comments).
  mobile: Smartphone,
  tablet: Tablet,
  desktop: Monitor,
  note: MessageSquare,
  branch: GitBranch,
  pr: GitPullRequestArrow,
  history: History,
  link: Link,
  play: Play,
  terminal: SquareTerminal,
  org: Network,
  // Org chart kinds (Build › Team).
  cto: Diamond,
  ticket: Ticket,
  worker: Wrench,
  review: Eye,
  designer: PenTool,
  security: ShieldCheck,
  qa: FlaskConical,
  writer: PenLine,
  subagent: CornerDownRight,
  // Inbox kinds (Inbox.tsx KIND_ICON).
  heading: Heading,
  decision: Signpost,
  merge: GitMerge,
  alert: TriangleAlert,
  failed: CircleX,
  account: KeyRound,
  budget: Wallet,
  files: FolderTree,
  // A room's chapter actions in the page header: Wrap up (review what the chapter produced) and Close chapter (file it).
  wrapUp: ListChecks,
  closeChapter: Archive,
} satisfies Record<string, LucideIcon>;

export type IconRole = keyof typeof LUCIDE;
export const ICON_ROLES = Object.keys(LUCIDE) as IconRole[];

/** Role → Codicon id (a file in @vscode/codicons/src/icons). Chosen by hand from VS Code's own use of each icon. */
export const CODICON: Partial<Record<IconRole, string>> = {
  plus: 'add',
  menu: 'menu',
  doc: 'file',
  settings: 'settings-gear',
  stop: 'debug-stop',
  send: 'arrow-up',
  reply: 'reply',
  copy: 'copy',
  edit: 'edit',
  retry: 'refresh',
  chevron: 'chevron-right',
  chevronDown: 'chevron-down',
  check: 'check',
  inbox: 'inbox',
  home: 'home',
  library: 'library',
  column: 'layout-sidebar-right',
  sidebar: 'layout-sidebar-left',
  minus: 'remove',
  close: 'close',
  wrap: 'word-wrap',
  plug: 'plug',
  arrowDown: 'arrow-down',
  arrowUp: 'arrow-up',
  arrowLeft: 'arrow-left',
  external: 'link-external',
  expand: 'screen-full',
  minimize: 'screen-normal',
  gauge: 'dashboard',
  brief: 'notebook',
  search: 'search',
  upload: 'cloud-upload',
  more: 'ellipsis',
  help: 'question',
  replies: 'comment-discussion',
  pane: 'layout-sidebar-right',
  mobile: 'device-mobile',
  desktop: 'vm', // VS Code's device-desktop is an alias of vm
  note: 'comment',
  branch: 'git-branch',
  pr: 'git-pull-request',
  history: 'history',
  link: 'link',
  play: 'play',
  terminal: 'terminal',
  org: 'type-hierarchy',
  ticket: 'issues',
  worker: 'tools',
  review: 'eye',
  designer: 'paintcan',
  security: 'shield',
  qa: 'beaker',
  decision: 'milestone',
  merge: 'git-merge',
  alert: 'warning',
  failed: 'error',
  account: 'key',
  budget: 'credit-card',
  files: 'list-tree',
  wrapUp: 'checklist',
  closeChapter: 'archive',
};

/**
 * Roles Codicons has no icon for: under the Codicons theme they keep their Lucide icon (explicit, never a near match).
 *   tablet — Codicons has phone and desktop devices only; cto — no diamond; subagent — no "corner down right";
 *   heading — no heading mark (only text-size, which means font size); writer — Codicons' pencil is the edit icon, and
 *   the writer must not look like Edit.
 */
export const CODICON_FALLBACK: IconRole[] = ['tablet', 'cto', 'subagent', 'heading', 'writer'];
