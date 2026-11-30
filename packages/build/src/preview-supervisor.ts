/**
 * Runs one app preview and is the leader of its process group. Started by `SupervisedApp` as a Node process of its
 * own (no shell) with an IPC channel; imports nothing of this project at run time, so it starts fast.
 *
 * The app runs in this group, with its output going straight to the server's pipes. The group is ended on a `stop`
 * message, when the channel closes (so also when the server is killed), on SIGTERM, SIGHUP or SIGINT, and when the
 * app exits: SIGTERM to the group, a grace period until this process is its only member left, then SIGKILL to the
 * group. This process lives until the end, so the group id it signals can belong to nothing else.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { SupervisorCommand, SupervisorReport } from './supervised-app.ts';

const POLL_MS = 100;
const PGREP_TIMEOUT_MS = 2_000;
/** How long the last report may take to be handed over before the group is killed anyway. */
const LAST_REPORT_MS = 500;
/** Grace period before `start` said otherwise; nothing runs in the group then. */
let graceMs = 0;
let started = false;
/** The app's own process was started and its exit was not reported yet. */
let appRunning = false;
let ending = false;

function report(message: SupervisorReport, then: () => void = () => {}): void {
  if (!process.connected) return then();
  process.send!(message, undefined, undefined, () => then());
}

/** SIGTERM, SIGKILL only to the group this process leads: if it led none, this would reach nothing. */
function signalOwnGroup(signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(-process.pid, signal);
  } catch {
    // ESRCH/EPERM: nobody left that could be signalled
  }
}

/** Is anyone but this process left in the group? Null when that cannot be found out. */
function othersLeft(): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile('pgrep', ['-g', String(process.pid)], { timeout: PGREP_TIMEOUT_MS, killSignal: 'SIGKILL' }, (err, stdout) => {
      if (err && err.code !== 1) return resolve(null); // 1 = no match; anything else (or no pgrep) = unknown
      resolve(stdout.split('\n').some((pid) => pid.trim() !== '' && Number(pid) !== process.pid));
    });
  });
}

function killGroup(): void {
  let done = false;
  const kill = () => {
    if (done) return;
    done = true;
    signalOwnGroup('SIGKILL');
  };
  setTimeout(kill, LAST_REPORT_MS);
  // Reported first: afterwards the server could not tell this from a supervisor that someone else killed.
  report({ type: 'killing' }, kill);
}

function end(): void {
  if (ending) return;
  ending = true;
  setTimeout(killGroup, graceMs);
  signalOwnGroup('SIGTERM');
  const poll = async () => {
    const left = await othersLeft();
    if (left === false && !appRunning) process.exit(0);
    if (left !== null) setTimeout(poll, POLL_MS);
    // null: the whole grace period is waited for
  };
  void poll();
}

function start(command: Extract<SupervisorCommand, { type: 'start' }>): void {
  if (started || ending) return;
  started = true;
  graceMs = command.graceMs;
  let app: ChildProcess;
  try {
    app = spawn(command.bin, command.args, { cwd: command.cwd, env: command.env, shell: false, stdio: ['ignore', 'inherit', 'inherit'] });
  } catch (err) {
    report({ type: 'start_failed', message: (err as Error).message });
    return end();
  }
  app.on('error', (err) => {
    if (app.pid !== undefined) return; // it runs; its exit is what counts
    report({ type: 'start_failed', message: err.message });
    end();
  });
  app.once('exit', (code, signal) => {
    if (app.pid === undefined) return; // it never ran
    appRunning = false;
    report({ type: 'exited', code, signal });
    end(); // whatever it left running ends with it
  });
  if (app.pid === undefined) return; // 'error' follows
  appRunning = true;
  report({ type: 'started' });
}

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(signal, end);
process.on('disconnect', end);
process.on('uncaughtException', end);
process.on('message', (message) => {
  const command = message as SupervisorCommand;
  if (command.type === 'start') start(command);
  else if (command.type === 'stop') end();
});
// Not started by `SupervisedApp`, or the server is already gone.
if (!process.connected) end();
