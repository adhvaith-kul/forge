import type { ServerEvent, SideTurn, Turn } from '#shared';

// A side chat is a thread of its own, with the same turns, text and messages as an initiative's. Read as one
// (its id in place of the initiative's), it goes through the same live state and requests. Pure (no React/DOM).

export function sideThreadTurn(turn: SideTurn): Turn {
  return { turnId: turn.turnId, initiativeId: turn.sideChatId, authorId: turn.authorId, kind: turn.kind, startedAt: turn.startedAt };
}

/** A side-chat event as its own thread's, or null for every other event. */
export function sideThreadEvent(event: ServerEvent): ServerEvent | null {
  switch (event.type) {
    case 'sidechat.turn':
      return { type: 'studio.turn', projectId: event.projectId, initiativeId: event.sideChatId, turn: sideThreadTurn(event.turn), state: event.state };
    case 'sidechat.delta': {
      const { projectId, sideChatId, authorId, turnId, delta } = event;
      return { type: 'studio.delta', projectId, initiativeId: sideChatId, authorId, turnId, kind: 'chat', delta };
    }
    case 'sidechat.thought':
      return { type: 'studio.thought', projectId: event.projectId, initiativeId: event.sideChatId, turnId: event.turnId, delta: event.delta };
    case 'sidechat.tool':
      return { type: 'studio.tool', projectId: event.projectId, initiativeId: event.sideChatId, turnId: event.turnId, phase: event.phase, name: event.name };
    case 'sidechat.message':
      return { type: 'studio.message', projectId: event.projectId, initiativeId: event.sideChatId, message: event.message };
    default:
      return null;
  }
}
