// File icons (docs/DESIGN.md → Icons, Themes): the icons of the project's things — roadmap items, documents, screens,
// knowledge, sources, tickets, chapters — the way VS Code's file icon theme draws files. One table, FILE_ICONS: each kind
// has one Lucide glyph and one hue. The kind always comes from an explicit field through a fixed rule below (never from
// a title or text). The file icon theme (Settings › Themes) decides the colour:
//   "Assembly Line" (default) — each kind in its hue (--fi-<hue>, generated and checked ≥ 3:1 in web/tools/palettes.mjs),
//     in the spirit of VS Code's Seti icons;
//   "Minimal" — the same glyphs in ink-2, so only status carries colour.
// The hues stay clear of the state colours (no green, amber or red) and colour icons only, never text.
import {
  AppWindow, Activity, Ban, BookMarked, BookText, File, FileCode, FileDown, FileImage, FilePen, FileScan, FileText, FileType, Folder,
  FolderGit2, FolderOpen, GitPullRequestArrow, Lightbulb, ListChecks, Lock, MessageCircleQuestion, Signpost, Swords, Target,
  type LucideIcon,
} from 'lucide-react';
import type { DiscussionDocument, KbKind, RoadmapItem, Source } from './types.ts';

/** The hues, by name; palettes.mjs generates one --fi-<hue> per name in each mode (test/icons.test.ts keeps them equal). */
export const FILE_HUES = ['slate', 'blue', 'teal', 'purple', 'pink', 'orange'] as const;
export type FileHue = typeof FILE_HUES[number];

export interface FileIconDef { glyph: LucideIcon; hue: FileHue; label: string }

export const FILE_ICONS = {
  // Roadmap (Plan): phases, features and subfeatures are folders, closed or open as the tree shows them.
  folder: { glyph: Folder, hue: 'slate', label: 'Folder' },
  folderOpen: { glyph: FolderOpen, hue: 'slate', label: 'Open folder' },
  // Steps by explicit kind (stepKind): a UI, a technical design, otherwise a task.
  stepUi: { glyph: AppWindow, hue: 'purple', label: 'Step with a UI' },
  stepCode: { glyph: FileCode, hue: 'orange', label: 'Step that needs a technical design' },
  stepTask: { glyph: File, hue: 'blue', label: 'Step' },
  // Documents by kind (DiscussionDocument.kind; none = other).
  docSpec: { glyph: FileText, hue: 'blue', label: 'Spec' },
  docDesign: { glyph: FilePen, hue: 'purple', label: 'Design document' },
  docTech: { glyph: FileCode, hue: 'orange', label: 'Technical design' },
  docOther: { glyph: File, hue: 'slate', label: 'Document' },
  // A mockup screen (Design): a window, like a step with a UI.
  screen: { glyph: AppWindow, hue: 'purple', label: 'Screen' },
  // Chapters of a room.
  chapter: { glyph: BookMarked, hue: 'teal', label: 'Chapter' },
  // Tickets by kind (Ticket.kind; none = step).
  ticketStep: { glyph: GitPullRequestArrow, hue: 'teal', label: 'Ticket' },
  ticketDocs: { glyph: BookText, hue: 'blue', label: 'Docs ticket' },
  // Knowledge by kind (KB_KINDS).
  kbObjective: { glyph: Target, hue: 'pink', label: 'Objective' },
  kbRequirement: { glyph: ListChecks, hue: 'blue', label: 'Requirement' },
  kbConstraint: { glyph: Lock, hue: 'orange', label: 'Constraint' },
  kbDecision: { glyph: Signpost, hue: 'teal', label: 'Decision' },
  kbRejected: { glyph: Ban, hue: 'slate', label: 'Rejected' },
  kbQuestion: { glyph: MessageCircleQuestion, hue: 'purple', label: 'Question' },
  kbDisagreement: { glyph: Swords, hue: 'pink', label: 'Disagreement' },
  kbDiscovery: { glyph: Lightbulb, hue: 'orange', label: 'Discovery' },
  kbStatus: { glyph: Activity, hue: 'teal', label: 'Status' },
  // Sources by type (Source.mime, the server's exact MIME types; any other = file) and connected repositories.
  srcPdf: { glyph: FileScan, hue: 'pink', label: 'PDF' },
  srcDocx: { glyph: FileType, hue: 'blue', label: 'Word document' },
  srcMd: { glyph: FileDown, hue: 'teal', label: 'Markdown' },
  srcTxt: { glyph: FileText, hue: 'slate', label: 'Text' },
  srcImage: { glyph: FileImage, hue: 'purple', label: 'Image' },
  srcFile: { glyph: File, hue: 'slate', label: 'File' },
  repo: { glyph: FolderGit2, hue: 'orange', label: 'Repository' },
} satisfies Record<string, FileIconDef>;

export type FileIconKind = keyof typeof FILE_ICONS;

// ------------------------------------------------------------------ fixed rules: explicit field → kind

/** A step's kind, in this order: it has a UI (hasUi) → stepUi; it needs a technical design → stepCode; else stepTask. */
export function stepKind(i: Pick<RoadmapItem, 'hasUi' | 'needsTechDesign'>): FileIconKind {
  return i.hasUi ? 'stepUi' : i.needsTechDesign ? 'stepCode' : 'stepTask';
}
/** A roadmap row: a parent level is a folder (open while its children show); a step by stepKind. */
export function roadmapKind(i: Pick<RoadmapItem, 'level' | 'hasUi' | 'needsTechDesign'>, open: boolean): FileIconKind {
  return i.level === 'step' ? stepKind(i) : open ? 'folderOpen' : 'folder';
}

export const DOC_KIND: Record<NonNullable<DiscussionDocument['kind']>, FileIconKind> = {
  spec: 'docSpec', design: 'docDesign', tech: 'docTech', other: 'docOther',
};
/** A document's kind field (DocumentSummary.kind is a string on the wire): looked up in DOC_KIND; anything else is other. */
export const docKind = (kind: string | null | undefined): FileIconKind => DOC_KIND[kind as keyof typeof DOC_KIND] ?? 'docOther';

export const KB_KIND: Record<KbKind, FileIconKind> = {
  objective: 'kbObjective', requirement: 'kbRequirement', constraint: 'kbConstraint', decision: 'kbDecision', rejected: 'kbRejected',
  question: 'kbQuestion', disagreement: 'kbDisagreement', discovery: 'kbDiscovery', status: 'kbStatus',
};

/** The server's MIME type per source kind (server/sources/extract.ts KIND_MIME), matched exactly. */
export const SOURCE_MIME: Record<string, FileIconKind> = {
  'application/pdf': 'srcPdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'srcDocx',
  'text/markdown': 'srcMd',
  'text/plain': 'srcTxt',
  'image/png': 'srcImage',
  'image/jpeg': 'srcImage',
  'image/gif': 'srcImage',
  'image/webp': 'srcImage',
};
export const sourceKind = (s: Pick<Source, 'mime'>): FileIconKind => SOURCE_MIME[s.mime] ?? 'srcFile';

export const TICKET_KIND: Record<'step' | 'docs', FileIconKind> = { step: 'ticketStep', docs: 'ticketDocs' };
export const ticketKind = (kind: 'step' | 'docs' | undefined): FileIconKind => TICKET_KIND[kind ?? 'step'];
