// The owner's notes on a screen (docs/ARCHITECTURE.md §6.5): written in the Design stage's screen view about one screen
// version at one device width, kept as drafts, then sent to the Designer with an explicit "Send to Designer" action as one
// owner message. The message's text is written by the app from the notes' fields (never by a model), and its meta carries
// the same structured references ({ screen, version, device }), so nothing about which screen a note is about is inferred.
import { newId, nowIso, tx, type Db } from '../db/index.ts';
import type { Mockups } from './mockups.ts';

export const NOTE_DEVICES = ['mobile', 'tablet', 'desktop'] as const;
export type NoteDevice = typeof NOTE_DEVICES[number];
/** Device widths (CSS px), as the app's preview renders them (web/src/mockup.ts DEVICE_WIDTHS). */
export const NOTE_DEVICE_WIDTH: Record<NoteDevice, number> = { mobile: 390, tablet: 834, desktop: 1280 };
const DEVICE_LABEL: Record<NoteDevice, string> = { mobile: 'Mobile', tablet: 'Tablet', desktop: 'Desktop' };
/** Longest note (characters). */
export const NOTE_MAX_CHARS = 2000;
/** Most notes sent in one message. */
export const NOTE_MAX_SEND = 50;

export interface MockupNote {
  id: string; projectId: string; documentId: string; screen: string; version: number; device: NoteDevice; text: string;
  status: 'draft' | 'sent'; messageId: string | null; createdAt: string; sentAt: string | null;
}
/** A note as carried by the owner message that sent it (MessageMeta.mockupNotes). */
export interface NoteRef { noteId: string; documentId: string; screen: string; title: string; version: number; device: NoteDevice; text: string }

export class NoteError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

type Row = Record<string, any>;
const map = (r: Row): MockupNote => ({ id: r.id, projectId: r.project_id, documentId: r.document_id, screen: r.screen, version: r.version, device: r.device,
  text: r.text, status: r.status, messageId: r.message_id, createdAt: r.created_at, sentAt: r.sent_at });

export class MockupNotes {
  private readonly db: Db;
  private readonly mockups: Mockups;
  constructor(db: Db, mockups: Mockups) { this.db = db; this.mockups = mockups; }

  get(id: string) { const r = this.db.prepare('SELECT * FROM mockup_notes WHERE id=?').get(id); return r ? map(r as Row) : undefined; }

  /** A document's notes, oldest first; optionally only drafts or only sent ones. */
  list(documentId: string, status?: 'draft' | 'sent'): MockupNote[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM mockup_notes WHERE document_id=? AND status=? ORDER BY created_at, rowid').all(documentId, status)
      : this.db.prepare('SELECT * FROM mockup_notes WHERE document_id=? ORDER BY created_at, rowid').all(documentId);
    return (rows as Row[]).map(map);
  }

  add(n: { documentId: string; screen: string; version: number; device: string; text: string }): MockupNote {
    const text = String(n.text ?? '').trim();
    if (!text) throw new NoteError('Write the note before adding it.');
    if (text.length > NOTE_MAX_CHARS) throw new NoteError(`A note can be at most ${NOTE_MAX_CHARS} characters.`);
    if (!(NOTE_DEVICES as readonly string[]).includes(n.device)) throw new NoteError(`device must be one of ${NOTE_DEVICES.join(', ')}.`);
    const m = this.mockups.byVersion(n.documentId, String(n.screen ?? ''), Number(n.version));
    if (!m) throw new NoteError('That screen version does not exist.', 404);
    const id = newId('mn_');
    this.db.prepare(`INSERT INTO mockup_notes (id, project_id, document_id, screen, version, device, text, status, created_at)
      VALUES (?,?,?,?,?,?,?,'draft',?)`).run(id, m.projectId, m.documentId, m.screen, m.version, n.device, text, nowIso());
    return this.get(id)!;
  }

  /** Change a draft's text (sent notes are part of a message and stay as sent). */
  edit(id: string, text: string): MockupNote {
    const n = this.mustDraft(id);
    const t = String(text ?? '').trim();
    if (!t) throw new NoteError('A note cannot be empty. Delete it instead.');
    if (t.length > NOTE_MAX_CHARS) throw new NoteError(`A note can be at most ${NOTE_MAX_CHARS} characters.`);
    this.db.prepare('UPDATE mockup_notes SET text=? WHERE id=?').run(t, n.id);
    return this.get(id)!;
  }

  remove(id: string) {
    const n = this.mustDraft(id);
    this.db.prepare('DELETE FROM mockup_notes WHERE id=?').run(n.id);
  }

  /**
   * Send drafts to the Designer: `post` writes the owner message (its text and meta come from noteMessage); the notes are
   * then marked sent with the message's id. Only drafts of this document; each at most once.
   */
  send(documentId: string, noteIds: string[], post: (text: string, refs: NoteRef[]) => { id: string }): { messageId: string; notes: MockupNote[] } {
    const ids = [...new Set((Array.isArray(noteIds) ? noteIds : []).map(String))];
    if (!ids.length) throw new NoteError('Choose the notes to send.');
    if (ids.length > NOTE_MAX_SEND) throw new NoteError(`Send at most ${NOTE_MAX_SEND} notes at once.`);
    const notes = ids.map(id => this.get(id));
    if (notes.some(n => !n || n.documentId !== documentId)) throw new NoteError('A note was not found on this design.', 404);
    if (notes.some(n => n!.status !== 'draft')) throw new NoteError('A note was already sent. Reload the notes and try again.', 409);
    // In the order they were written (created_at, then insertion order).
    const ordered = this.list(documentId).filter(n => ids.includes(n.id));
    const refs: NoteRef[] = ordered.map(n => ({ noteId: n.id, documentId: n.documentId, screen: n.screen, version: n.version, device: n.device, text: n.text,
      title: this.mockups.byVersion(n.documentId, n.screen, n.version)?.title ?? n.screen }));
    const message = post(noteMessage(refs), refs);
    tx(this.db, () => {
      const st = this.db.prepare("UPDATE mockup_notes SET status='sent', message_id=?, sent_at=? WHERE id=?");
      const at = nowIso();
      for (const n of ordered) st.run(message.id, at, n.id);
    });
    return { messageId: message.id, notes: ordered.map(n => this.get(n.id)!) };
  }

  private mustDraft(id: string) {
    const n = this.get(id);
    if (!n) throw new NoteError('Note not found.', 404);
    if (n.status !== 'draft') throw new NoteError('This note was already sent to the Designer.', 409);
    return n;
  }
}

/**
 * The owner message that carries notes, written from their fields: grouped by screen version and device in the order the
 * notes were written, each group naming the screen's title, slug, version and width, then the notes, numbered.
 */
export function noteMessage(refs: NoteRef[]): string {
  const groups: { key: string; head: string; items: string[] }[] = [];
  for (const r of refs) {
    const key = `${r.screen}\u0000${r.version}\u0000${r.device}`;
    let g = groups.find(x => x.key === key);
    if (!g) {
      g = { key, head: `**${r.title}** — screen \`${r.screen}\` v${r.version}, ${DEVICE_LABEL[r.device]} (${NOTE_DEVICE_WIDTH[r.device]} px)`, items: [] };
      groups.push(g);
    }
    g.items.push(r.text.replace(/\s*\n\s*/g, ' '));
  }
  const n = refs.length;
  return [`My ${n === 1 ? 'note' : `${n} notes`} on the screens:`,
    ...groups.map(g => `${g.head}\n${g.items.map((t, i) => `${i + 1}. ${t}`).join('\n')}`)].join('\n\n');
}
