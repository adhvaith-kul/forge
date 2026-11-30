import type { ContextEngine } from '#context';
import type { Store } from '#store';

const QUESTION = 'Why a daily-rotating hash instead of a 30-day one?';
const ANSWER =
  'A 30-day hash is a persistent identifier in practice: it links a visitor across days, which is what most privacy rules treat as tracking, and it would put you back in consent-banner territory. The daily salt means yesterday’s hash can’t be recomputed once the salt is gone, so there is nothing to ask consent for.\n\nThe cost is real: a visitor who signs up after midnight UTC counts as a new session. For 7d and 30d funnels of same-day steps that moves the totals very little. If cross-day funnels ever matter, ask people to sign in rather than lengthening the hash.';

/** A side chat with the Architect beside the Funnel initiative's thread, with its own /context session. */
export function seedSideChat(store: Store, context: ContextEngine, ids: { projectId: string; initiativeId: string }): void {
  const chat = store.sideChats.create({ ...ids, role: 'architect' });
  const model = 'fake-studio-v2';
  const session = context.ensureSession({
    projectId: ids.projectId,
    agentRole: 'side:architect',
    scopeType: 'side_chat',
    scopeId: chat.id,
    provider: 'fake',
    model,
    tier: 'owned',
    handoffThreshold: 0.65,
  });
  context.recordItem({ sessionId: session.id, category: 'conversation', label: 'ARCHITECT reply', content: ANSWER });
  const question = store.sideChats.append(chat.id, { authorId: 'human:local', authorKind: 'human', authorName: 'Founder', text: QUESTION });
  store.sideChats.append(chat.id, {
    authorId: 'agent:architect',
    authorKind: 'agent',
    authorName: 'Architect',
    provider: 'fake',
    model,
    text: ANSWER,
    meta: {
      replyTo: question.id,
      sessionId: session.id,
      receipt: {
        provider: 'fake',
        model,
        tier: 'owned',
        sessionId: session.id,
        inputTokens: 2_140,
        outputTokens: 168,
        cacheReadTokens: 1_620,
        costUsd: 0,
        durationMs: 3_900,
        toolsUsed: ['context_query'],
        toolCounts: { context_query: 1 },
      },
    },
  });
}
