import { NEW_SIDE_CHAT_TITLE, SIDE_CHAT_LIMITS, assert, type SideChat, type SideChatMessage, type SideChatRole } from '#shared';
import type { AttachmentStore, FillOptions } from './attachments.ts';
import { laterThan, newId, nowIso, tx, type Db } from './db.ts';

type Row = Record<string, any>;

/** Side chats (`side_chats`) and their messages: bounded per initiative and per chat, never part of `studio_messages`. */
export class SideChatStore {
  private readonly db: Db;
  private readonly attachments: AttachmentStore;

  constructor(db: Db, attachments: AttachmentStore) {
    this.db = db;
    this.attachments = attachments;
  }

  private map(r: Row): SideChat {
    return {
      id: r.id,
      projectId: r.project_id,
      initiativeId: r.initiative_id,
      role: r.role,
      title: r.title || NEW_SIDE_CHAT_TITLE,
      messageCount: r.message_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private select(where: string): string {
    return `SELECT c.*, (SELECT COUNT(*) FROM side_chat_messages m WHERE m.side_chat_id = c.id) AS message_count
            FROM side_chats c WHERE ${where} ORDER BY c.updated_at DESC, c.rowid DESC`;
  }

  get(id: string): SideChat | undefined {
    const row = this.db.prepare(this.select('c.id = ?')).get(id) as Row | undefined;
    return row ? this.map(row) : undefined;
  }

  /** The initiative's side chats, last used first. */
  list(initiativeId: string): SideChat[] {
    return (this.db.prepare(this.select('c.initiative_id = ?')).all(initiativeId) as Row[]).map((r) => this.map(r));
  }

  /** Every initiative's side chats, last used first. */
  listForProject(projectId: string): SideChat[] {
    return (this.db.prepare(this.select('c.project_id = ?')).all(projectId) as Row[]).map((r) => this.map(r));
  }

  create(input: { projectId: string; initiativeId: string; role: SideChatRole }): SideChat {
    return tx(this.db, () => {
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM side_chats WHERE initiative_id = ?').get(input.initiativeId) as Row;
      assert(
        Number(count.n) < SIDE_CHAT_LIMITS.maxPerInitiative,
        'SIDE_CHAT_LIMIT',
        `An initiative can have at most ${SIDE_CHAT_LIMITS.maxPerInitiative} side chats. Delete one first.`,
      );
      const id = newId('sdc_');
      const now = nowIso();
      this.db
        .prepare('INSERT INTO side_chats (id, project_id, initiative_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, input.projectId, input.initiativeId, input.role, now, now);
      return this.get(id)!;
    });
  }

  rename(id: string, title: string): SideChat | undefined {
    return tx(this.db, () => {
      const chat = this.get(id);
      if (!chat) return undefined;
      this.db.prepare('UPDATE side_chats SET title = ?, updated_at = ? WHERE id = ?').run(title, this.changedAt(chat), id);
      return this.get(id);
    });
  }

  /** Deletes the chat with its messages, the agent sessions that answered in it and what they captured. */
  delete(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM side_chats WHERE id = ?').run(id).changes) > 0;
  }

  /** When a chat changes now: always later than its last change, so any two of its records have an order. */
  private changedAt(chat: SideChat): string {
    return laterThan(chat.updatedAt);
  }

  /** A side chat's messages, oldest first. `{ pastedText: false }`: without pasted texts' bodies (for building prompts). */
  messages(id: string, options: FillOptions = {}): SideChatMessage[] {
    const chat = this.get(id);
    if (!chat) return [];
    const rows = this.db.prepare('SELECT * FROM side_chat_messages WHERE side_chat_id = ? ORDER BY seq ASC').all(id) as Row[];
    return this.attachments.fill(rows.map((r) => this.mapMessage(chat, r)), options);
  }

  private mapMessage(chat: SideChat, r: Row): SideChatMessage {
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(r.meta_json) as Record<string, unknown>;
    } catch {
      // unreadable meta: the text still shows
    }
    return {
      id: r.id,
      projectId: chat.projectId,
      initiativeId: chat.initiativeId,
      sideChatId: chat.id,
      seq: r.seq,
      authorId: r.author_id,
      authorKind: r.author_kind,
      authorName: r.author_name,
      role: r.author_kind === 'agent' ? chat.role : null,
      provider: r.provider ?? null,
      model: r.model ?? null,
      text: r.text,
      meta,
      createdAt: r.created_at,
    };
  }

  /** Adds a message. The first question names the chat (unless it was renamed) and fixes who answers in it (`role`). */
  append(
    id: string,
    input: Pick<SideChatMessage, 'authorId' | 'authorKind' | 'authorName' | 'text'> &
      Partial<Pick<SideChatMessage, 'provider' | 'model' | 'meta'>> & { role?: SideChatRole; attachmentIds?: readonly string[] },
  ): SideChatMessage {
    return tx(this.db, () => {
      const chat = this.get(id);
      assert(chat, 'SIDE_CHAT_NOT_FOUND', 'This side chat was deleted');
      assert(chat.messageCount < SIDE_CHAT_LIMITS.maxMessages, 'SIDE_CHAT_FULL', `A side chat can have at most ${SIDE_CHAT_LIMITS.maxMessages} messages`);
      const role = input.role ?? chat.role;
      assert(role === chat.role || chat.messageCount === 0, 'SIDE_CHAT_ROLE', 'Another role already answers in this side chat');
      const last = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM side_chat_messages WHERE side_chat_id = ?').get(id) as Row;
      const messageId = newId('smg_');
      const now = nowIso();
      this.db
        .prepare(
          `INSERT INTO side_chat_messages (id, side_chat_id, seq, author_kind, author_id, author_name, provider, model, text, meta_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          id,
          Number(last.n) + 1,
          input.authorKind,
          input.authorId,
          input.authorName,
          input.provider ?? null,
          input.model ?? null,
          input.text,
          JSON.stringify(input.meta ?? {}),
          now,
        );
      this.attachments.claim(input.attachmentIds ?? [], messageId);
      const title = input.authorKind === 'human' ? Array.from(input.text).slice(0, SIDE_CHAT_LIMITS.maxTitle).join('') : '';
      this.db
        .prepare("UPDATE side_chats SET role = ?, title = CASE WHEN title = '' THEN ? ELSE title END, updated_at = ? WHERE id = ?")
        .run(role, title, this.changedAt(chat), id);
      const row = this.db.prepare('SELECT * FROM side_chat_messages WHERE id = ?').get(messageId) as Row;
      return this.attachments.fill([this.mapMessage({ ...chat, role }, row)])[0]!;
    });
  }
}
