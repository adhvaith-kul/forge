import type { StudioMessage } from '#shared';

/** Two views of one thread as one: each message once, in thread order. Messages are only ever added. Pure. */
export function mergeMessages(a: readonly StudioMessage[], b: readonly StudioMessage[]): StudioMessage[] {
  const byId = new Map([...a, ...b].map((m) => [m.id, m]));
  return [...byId.values()].sort((x, y) => x.seq - y.seq);
}
