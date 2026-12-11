/**
 * Shared by the two Node processes that lead a process group of their own (`preview-supervisor.ts`,
 * `merge-runner.ts`). Imports nothing but the language's own, so they still start fast.
 */

/** SIGTERM, SIGKILL only to the group this process leads: if it led none, this would reach nothing. */
export function signalOwnGroup(signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(-process.pid, signal);
  } catch {
    // ESRCH/EPERM: nobody left that could be signalled
  }
}
