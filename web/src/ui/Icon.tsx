// Line icons: Lucide (lucide.dev, ISC licence), the set Conductor uses, at a 1.75 stroke. The app names icons by role
// ("inbox", "send"); this table maps each role to one Lucide icon, so every call site stays the same and one place
// decides the look. Decorative unless `label` is given. An unknown name draws nothing (an empty square of the same size).
import {
  ArrowDown, ArrowLeft, ArrowUp, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleHelp, Copy, Diamond,
  Ellipsis, Eye, FileText, Minimize2, FlaskConical, GitBranch, Gauge, History, House, Inbox, Library, Link, Maximize2, Menu, Minus,
  Network, NotebookText, PanelLeft, PanelRight, PenLine, PenTool, Pencil, Play, Plug, Plus, Reply, RotateCw, Search,
  Settings, ShieldCheck, Square, SquareTerminal, Ticket, Upload, Wrench, WrapText, X, CornerDownRight,
  GitPullRequestArrow, ClipboardList, CodeXml, Compass, BookOpen, ChartLine, Bot, MessagesSquare, GitMerge, TriangleAlert, CircleX, KeyRound,
  Signpost, Heading, Smartphone, Tablet, Monitor, MessageSquare, Wallet, FolderTree, type LucideIcon,
} from 'lucide-react';
import type { RoleIcon } from '../roleIcons.ts';

const ICONS: Record<string, LucideIcon> = {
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
};

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16, label }: { name: IconName | string; size?: number; label?: string }) {
  const Glyph = ICONS[name];
  const a11y = label ? { role: 'img' as const, 'aria-label': label } : { 'aria-hidden': true as const };
  if (!Glyph) return <svg width={size} height={size} viewBox="0 0 24 24" {...a11y} />;
  return <Glyph size={size} strokeWidth={1.75} absoluteStrokeWidth={false} {...a11y} />;
}

/**
 * Role icons (web/src/roleIcons.ts → Lucide): one explicit entry per id; RoleMark draws them. Where a role also appears
 * in the org chart (designer, reviewer, QA, security, writer, engineer = worker) it uses the same glyph.
 */
export const ROLE_GLYPHS: Record<RoleIcon, LucideIcon> = {
  pm: ClipboardList,
  'tech-lead': CodeXml,
  designer: PenTool,
  cto: Compass,
  engineer: Wrench,
  reviewer: Eye,
  qa: FlaskConical,
  security: ShieldCheck,
  writer: PenLine,
  researcher: BookOpen,
  analyst: ChartLine,
  generic: Bot,
};

export function RoleGlyph({ icon, size }: { icon: RoleIcon; size: number }) {
  const Glyph = ROLE_GLYPHS[icon];
  return Glyph ? <Glyph size={size} strokeWidth={2} aria-hidden={true} /> : null;
}
