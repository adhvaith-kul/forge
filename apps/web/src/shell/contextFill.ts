import type { ContextSnapshot } from '#shared';

/** The session with the highest fillRatio (the first one wins a tie), or null when there are none. */
export function fullestSession(sessions: ContextSnapshot[]): ContextSnapshot | null {
  return sessions.reduce<ContextSnapshot | null>((max, s) => (max === null || s.fillRatio > max.fillRatio ? s : max), null);
}

/** Fill color for a session's usage relative to its auto-handoff threshold. */
export function fillColor(snapshot: Pick<ContextSnapshot, 'fillRatio' | 'handoffThreshold'>): string {
  if (snapshot.fillRatio >= snapshot.handoffThreshold) return 'var(--danger)';
  if (snapshot.fillRatio >= snapshot.handoffThreshold * 0.8) return 'var(--draft)';
  return 'var(--approved)';
}
