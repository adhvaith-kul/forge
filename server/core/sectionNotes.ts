// Notes on a document's sections (docs/DESIGN.md → Documents › Notes on sections; Figma's comments, like Design's notes on
// screens): the owner writes a note on one section of the Spec or the Technical design — by its exact heading path, as
// artifacts.ts parseSections records it ("" = the text before the first heading) — on the version it was reading. A
// note is open until the owner or the stage's lead agent resolves it; the owner can reopen it. The lead sees the open
// notes in its context (context.ts, like attachments) and resolves one with its resolve_note tool. Explicit fields only:
// nothing about which section a note is about is inferred.
import { newId, nowIso, type Db } from '../db/index.ts';
import { parseSections, type Artifacts } from './artifacts.ts';
import type { Store } from './store.ts';
import type { AppTool } from './tools.ts';
import { arg, clip, label } from './toolLabel.ts';
import { documentWriter, isWriter, notWriterMessage } from './writer.ts';

/** The document kinds that take section notes (explicit; Design has notes on screens instead). */
export const NOTE_DOC_KINDS = ['spec', 'tech'] as const;
/** Longest note and resolution (characters). */
export const SECTION_NOTE_MAX = 2000;
export const RESOLUTION_MAX = 300;

export interface SectionNote {
  id: string; projectId: string; documentId: string; section: string; versionNumber: number; text: string;
  status: 'open' | 'resolved';
  /** Who resolved it: 'owner', or the lead agent's participant id; null while open. */
  resolvedBy: string | null;
  /** The lead's one line on how it was resolved ('' from the owner). */
  resolution: string;
  createdAt: string; resolvedAt: string | null;
}

export class SectionNoteError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

type Row = Record<string, any>;
const map = (r: Row): SectionNote => ({ id: r.id, projectId: r.project_id, documentId: r.document_id, section: r.section, versionNumber: r.version_number,
  text: r.text, status: r.status, resolvedBy: r.resolved_by ?? null, resolution: r.resolution ?? '', createdAt: r.created_at, resolvedAt: r.resolved_at ?? null });

export class SectionNotes {
  private readonly db: Db;
  private readonly artifacts: Artifacts;
  constructor(db: Db, artifacts: Artifacts) { this.db = db; this.artifacts = artifacts; }

  get(id: string) { const r = this.db.prepare('SELECT * FROM section_notes WHERE id=?').get(id); return r ? map(r as Row) : undefined; }

  /** A document's notes, oldest first; optionally only open or only resolved ones. */
  list(documentId: string, status?: SectionNote['status']): SectionNote[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM section_notes WHERE document_id=? AND status=? ORDER BY created_at, rowid').all(documentId, status)
      : this.db.prepare('SELECT * FROM section_notes WHERE document_id=? ORDER BY created_at, rowid').all(documentId);
    return (rows as Row[]).map(map);
  }

  /** The owner adds a note on one section of the document's latest version (the section must be in it). */
  add(documentId: string, section: string, text: string): SectionNote {
    const doc = this.artifacts.get(documentId);
    if (!doc) throw new SectionNoteError('Document not found.', 404);
    if (!(NOTE_DOC_KINDS as readonly string[]).includes(doc.kind)) throw new SectionNoteError('Notes on sections are for the spec and the technical design.', 409);
    const t = cleanText(text, SECTION_NOTE_MAX, 'note');
    const path = typeof section === 'string' ? section : '';
    const head = this.artifacts.head(documentId);
    if (path !== '' && !parseSections(head.content).some(s => s.path === path)) throw new SectionNoteError('That section is not in the latest version.', 409);
    const id = newId('sn_');
    this.db.prepare(`INSERT INTO section_notes (id, project_id, document_id, section, version_number, text, status, created_at)
      VALUES (?,?,?,?,?,?,'open',?)`).run(id, doc.projectId, doc.id, path, head.number, t, nowIso());
    return this.get(id)!;
  }

  /** The owner changes an open note's text. */
  edit(id: string, text: string): SectionNote {
    const n = this.must(id);
    if (n.status !== 'open') throw new SectionNoteError('Reopen the note to change it.', 409);
    this.db.prepare('UPDATE section_notes SET text=? WHERE id=?').run(cleanText(text, SECTION_NOTE_MAX, 'note'), n.id);
    return this.get(id)!;
  }

  remove(id: string) { this.must(id); this.db.prepare('DELETE FROM section_notes WHERE id=?').run(id); }

  /** Resolve an open note: by the owner, or by the lead agent (its participant id) with a one-line resolution. */
  resolve(id: string, by: 'owner' | { participantId: string }, resolution = ''): SectionNote {
    const n = this.must(id);
    if (n.status === 'resolved') throw new SectionNoteError('This note is already resolved.', 409);
    const who = by === 'owner' ? 'owner' : by.participantId;
    const r = by === 'owner' ? '' : cleanText(resolution, RESOLUTION_MAX, 'resolution');
    this.db.prepare(`UPDATE section_notes SET status='resolved', resolved_by=?, resolution=?, resolved_at=? WHERE id=?`).run(who, r, nowIso(), n.id);
    return this.get(id)!;
  }

  /** The owner reopens a resolved note. */
  reopen(id: string): SectionNote {
    const n = this.must(id);
    if (n.status === 'open') throw new SectionNoteError('This note is already open.', 409);
    this.db.prepare(`UPDATE section_notes SET status='open', resolved_by=NULL, resolution='', resolved_at=NULL WHERE id=?`).run(n.id);
    return this.get(id)!;
  }

  private must(id: string) { const n = this.get(id); if (!n) throw new SectionNoteError('Note not found.', 404); return n; }
}

function cleanText(v: unknown, max: number, what: string): string {
  const t = String(v ?? '').trim();
  if (!t) throw new SectionNoteError(`Write the ${what} first.`);
  if (t.length > max) throw new SectionNoteError(`A ${what} can be at most ${max} characters.`);
  return t;
}

/** The open notes as the lead agent reads them in its context: one line each, with the id its resolve_note tool takes. */
export function notesContext(title: string, notes: SectionNote[]): string {
  if (!notes.length) return '';
  const lines = notes.map(n => `- [note ${n.id}] section "${n.section || '(top of the document)'}" (written on v${n.versionNumber}): ${n.text.replace(/\s*\n\s*/g, ' ')}`);
  return [`The owner's open notes on "${title}" (resolve each with resolve_note once the document addresses it):`, ...lines].join('\n');
}

/**
 * resolve_note: the document's writer (the stage's lead) resolves one of the owner's open notes once the document
 * addresses it, with one line on how. Anyone else is refused; the owner can reopen it.
 */
export function resolveNoteTool(deps: { store: Store; artifacts: Artifacts; notes: SectionNotes; changed: (documentId: string) => void }): AppTool {
  const { store, artifacts, notes } = deps;
  return {
    spec: {
      name: 'resolve_note',
      description: 'Writer only (the room\'s lead): resolve one of the owner\'s open notes on a section of your document, once the document addresses it (or you explained in the chat why it should not change). Your turn note lists the open notes with their ids. The owner can reopen it.',
      parameters: { type: 'object', additionalProperties: false, required: ['note_id', 'resolution'], properties: {
        note_id: { type: 'string', description: 'The note id from your turn note (sn_…)' },
        resolution: { type: 'string', description: `One line: what you changed for it, or why nothing changed (at most ${RESOLUTION_MAX} characters)` },
      } },
    },
    run(a, ctx) {
      const n = notes.get(String(a.note_id ?? ''));
      const d = n ? artifacts.get(n.documentId) : undefined;
      if (!n || !d || d.projectId !== ctx.projectId) return `Note ${a.note_id} not found.`;
      const w = documentWriter(store, d);
      if (!isWriter(w, ctx.participantId)) return notWriterMessage(w, `resolve notes on "${d.title}"`);
      if (n.status === 'resolved') return 'This note is already resolved.';
      try { notes.resolve(n.id, { participantId: ctx.participantId }, String(a.resolution ?? '')); }
      catch (e) { return (e as Error).message; }
      deps.changed(d.id);
      return `Resolved the note on "${n.section || 'the top of the document'}". The owner sees your resolution and can reopen it.`;
    },
    describe(a) {
      const n = notes.get(arg(a.note_id));
      const d = n ? artifacts.get(n.documentId) : undefined;
      return label('resolve', { noun: 'note', object: d ? d.title : arg(a.note_id), detail: n?.section ? `› ${n.section.split(' > ').at(-1)}` : undefined,
        note: clip(arg(a.resolution), 160), link: d ? { kind: 'document', documentId: d.id, section: n?.section || undefined } : undefined });
    },
  };
}
