import {
  InvariantError,
  SIDE_CHAT_LIMITS,
  assert,
  type Initiative,
  type SideChat,
  type SideChatMessage,
  type SideChatRole,
  type SideMessageResult,
  type SideTurn,
} from '#shared';
import type { Store } from '#store';
import type { StoredAttachment } from './attachments.ts';
import type { RoleCall } from './role-call.ts';
import { agentOf, earlierQuestion } from './questions.ts';
import { TurnsInFlight } from './turns.ts';

export interface SideChatHooks {
  onSideChatUpdated?: (projectId: string, chat: SideChat) => void;
  onSideMessage?: (projectId: string, message: SideChatMessage) => void;
  onSideTurn?: (projectId: string, turn: SideTurn, state: 'start' | 'end') => void;
  onSideDelta?: (projectId: string, turn: SideTurn, delta: string) => void;
  onSideTool?: (projectId: string, turn: SideTurn, phase: 'start' | 'end', name: string) => void;
}

/** A question to a side chat. `attachments`: uploads sent with it, in order. */
type SideQuestion = { sideChatId: string; text: string; role?: SideChatRole; clientId?: string; attachments?: string[] };

/** What a role answered, ready to be stored. */
export type SideReply = Pick<SideChatMessage, 'authorName' | 'provider' | 'model' | 'text' | 'meta'>;

/**
 * Asking one role something beside an initiative's thread. A side chat reads that thread and its own messages and
 * writes only its own: it never takes the plan lock and never waits for it.
 */
export class SideChats {
  private readonly store: Store;
  private readonly hooks: SideChatHooks;
  private readonly answer: (initiative: Initiative, chat: SideChat, question: SideChatMessage, turn: SideTurn, call: RoleCall) => Promise<SideReply>;
  private readonly prepare: (initiative: Initiative, chat: SideChat, role: SideChatRole, text: string, attachments: readonly StoredAttachment[]) => RoleCall;
  private readonly turns: TurnsInFlight<SideTurn>;
  /** Questions whose reply is on its way. */
  private readonly answering = new Set<string>();

  constructor(deps: {
    store: Store;
    hooks: SideChatHooks;
    /** One model call of the chat's role over the chat's messages, the question last, with the model `prepare` checked. */
    answer: (initiative: Initiative, chat: SideChat, question: SideChatMessage, turn: SideTurn, call: RoleCall) => Promise<SideReply>;
    /**
     * Gets the role's session ready for that call (as the call would first), then refuses a question (with what is
     * attached to it) the call could not hold. Run once the role's author is taken, before the question is stored.
     * Returns the model it checked against, which the call uses.
     */
    prepare: (initiative: Initiative, chat: SideChat, role: SideChatRole, text: string, attachments: readonly StoredAttachment[]) => RoleCall;
  }) {
    this.store = deps.store;
    this.hooks = deps.hooks;
    this.answer = deps.answer;
    this.prepare = deps.prepare;
    this.turns = new TurnsInFlight((projectId, turn, state) => this.hooks.onSideTurn?.(projectId, turn, state));
  }

  listTurns(projectId: string): SideTurn[] {
    return this.turns.list(projectId);
  }

  create(initiative: Initiative, role: SideChatRole): SideChat {
    const chat = this.store.sideChats.create({ projectId: initiative.projectId, initiativeId: initiative.id, role });
    this.hooks.onSideChatUpdated?.(chat.projectId, chat);
    return chat;
  }

  rename(id: string, title: string): SideChat {
    const chat = this.store.sideChats.rename(id, title);
    assert(chat, 'SIDE_CHAT_NOT_FOUND', 'This side chat was deleted');
    this.hooks.onSideChatUpdated?.(chat.projectId, chat);
    return chat;
  }

  delete(id: string): void {
    const chat = this.require(id);
    this.assertIdle(id);
    this.store.sideChats.delete(id);
    this.hooks.onSideChatUpdated?.(chat.projectId, chat);
  }

  /**
   * Stores the question once (`clientId`) and asks the role. A failed reply keeps the question, to be asked again: the
   * same text for the same role.
   */
  async send(input: SideQuestion): Promise<SideMessageResult> {
    const { sideChatId, role } = input;
    const found = this.require(sideChatId);
    const { initiativeId, projectId } = found;
    const initiative = this.store.getInitiative(initiativeId);
    assert(initiative, 'INITIATIVE_NOT_FOUND', `Initiative ${initiativeId} not found`);

    // Pasted texts are not read here; a question that is sent back is, with its own.
    const before = this.store.sideChats.messages(sideChatId, { pastedText: false });
    const listed = earlierQuestion(before, { ...input, targets: role && [role] });
    const earlier = listed && this.store.attachments.fill([listed])[0]!;
    const answered = earlier && before.find((m) => m.meta.replyTo === earlier.id);
    if (earlier && answered) return { sideChat: found, userMessage: earlier, reply: answered, failed: null };
    assert(!earlier || !this.answering.has(earlier.id), 'MESSAGE_IN_PROGRESS', 'This message is being answered');
    // A question and its reply: both must fit before the role is asked.
    const needed = earlier ? 1 : 2;
    assert(
      before.length + needed <= SIDE_CHAT_LIMITS.maxMessages,
      'SIDE_CHAT_FULL',
      `A side chat can have at most ${SIDE_CHAT_LIMITS.maxMessages} messages. Start a new one.`,
    );

    // The first question decides who answers; a later one for another role is refused when it is stored.
    const answers = before.length === 0 ? (role ?? found.role) : found.role;
    const authorId = agentOf(answers);
    // Uploads a new question takes must be there and free; a refusal below leaves them so, to be sent again.
    const attached = earlier ? (earlier.attachments ?? []) : this.store.attachments.assertClaimable(input.attachments ?? []);
    // Taken before the session is changed or the question checked: a request refused as busy has changed nothing. No
    // await between the checks above and this: two requests cannot both pass them.
    this.turns.take(projectId, sideChatId, [authorId]);
    let userMessage = earlier;
    try {
      const call = this.prepare(initiative, found, answers, input.text.trim(), attached);
      userMessage ??= this.storeQuestion(input, answers);
      const question = userMessage;
      this.answering.add(question.id);
      const chat = this.require(sideChatId);
      try {
        const reply = await this.turns.answer(sideChatId, { initiativeId, sideChatId, authorId, kind: 'chat' }, async (turn) => {
          const given = await this.answer(initiative, chat, question, turn, call);
          const stored = this.store.sideChats.append(sideChatId, {
            ...given,
            authorId,
            authorKind: 'agent',
            meta: { ...given.meta, turnId: turn.turnId, replyTo: question.id },
          });
          this.hooks.onSideMessage?.(projectId, stored);
          return stored;
        });
        return { sideChat: this.require(sideChatId), userMessage: question, reply, failed: null };
      } catch (err) {
        return { sideChat: chat, userMessage: question, reply: null, failed: { authorId, error: err instanceof Error ? err.message : String(err) } };
      }
    } finally {
      if (userMessage) this.answering.delete(userMessage.id);
      this.turns.release(sideChatId, [authorId]);
    }
  }

  private storeQuestion(input: SideQuestion, answers: SideChatRole): SideChatMessage {
    const message = this.store.sideChats.append(input.sideChatId, {
      authorId: 'human:local',
      authorKind: 'human',
      authorName: 'Founder',
      text: input.text.trim(),
      role: input.role,
      meta: { targets: [answers], ...(input.clientId === undefined ? {} : { clientId: input.clientId }) },
      attachmentIds: input.attachments ?? [],
    });
    this.hooks.onSideMessage?.(message.projectId, message);
    return message;
  }

  private require(id: string): SideChat {
    const chat = this.store.sideChats.get(id);
    if (!chat) throw new InvariantError('SIDE_CHAT_NOT_FOUND', 'This side chat was deleted');
    return chat;
  }

  private assertIdle(id: string): void {
    assert(!this.turns.has(id), 'SIDE_CHAT_BUSY', 'Wait for the current reply in this side chat');
  }
}
