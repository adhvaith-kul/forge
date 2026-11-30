import { assert } from '#shared';

/**
 * Process groups this server started (children spawned with `detached: true`, so the child's pid is the group
 * id). A group id stays reserved by the kernel while any member lives, so it is signalled only while it has
 * been seen alive without interruption and never again after it was seen gone.
 */
const live = new Set<number>();
let exitHookInstalled = false;

/** Sends `signal` (0 = only look) to the group. False when the group no longer exists. */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    // Anything but "no such group" counts as alive (macOS answers EPERM for members that are dead but not yet reaped).
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Remembers a group, so that it dies with this process even on an abrupt `process.exit` or uncaught error. */
export function trackGroup(pgid: number): void {
  assert(Number.isInteger(pgid) && pgid > 1, 'PROCESS_GROUP', `Bad process group ${pgid}`);
  live.add(pgid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const id of live) signalGroup(id, 'SIGKILL');
  });
}

const POLL_MS = 50;
/** How long to wait for the kernel to clear a group after SIGKILL. */
const AFTER_KILL_MS = 2_000;

async function waitGone(pgid: number, limitMs: number): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    if (!signalGroup(pgid, 0)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/**
 * SIGTERM now, SIGKILL after `graceMs`; resolves once the whole group is gone, or with false when it still is not
 * 2 s after SIGKILL (the signal stays pending, so it is not sent again).
 */
export async function terminateGroup(pgid: number, graceMs: number): Promise<boolean> {
  if (!live.has(pgid)) return true;
  let gone = !signalGroup(pgid, 'SIGTERM') || (await waitGone(pgid, graceMs));
  if (!gone) gone = !signalGroup(pgid, 'SIGKILL') || (await waitGone(pgid, AFTER_KILL_MS));
  live.delete(pgid);
  return gone;
}
