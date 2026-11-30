/**
 * Runs one command that can merge, and is the leader of its process group. Started by `MergeProcess` as a Node process
 * of its own (no shell) with an IPC channel; imports nothing of this project at run time, so it starts fast.
 *
 * Nothing runs before the server says "go": until then it ends when the channel closes. From then on the command is
 * finished even when the server is gone, and this process lives until it is the only one left in its group. So as long
 * as anything that can still merge is alive, so is something with this process's group id. It ends the group only past
 * the time it was given, or on a signal: SIGTERM to the group, a grace period, then SIGKILL.
 */
import { execFile, spawn } from 'node:child_process';
import type { MergeCheck, MergeCommand, MergeUnmet, RunnerCommand, RunnerReport } from './merge-process.ts';

const POLL_MS = 50;
const PS_TIMEOUT_MS = 5_000;
const MAX_OUTPUT = 64 * 1024;
/** After a command exited, how long its last output may take to be read. */
const LAST_OUTPUT_MS = 200;
/** For a signal, which names no grace period of its own, and for taking back what an ended command began. */
const SIGNAL_GRACE_MS = 5_000;

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

let going = false;
let ending = false;
let killTimer: NodeJS.Timeout | null = null;

function killAfter(graceMs: number): void {
  if (killTimer !== null) clearTimeout(killTimer);
  killTimer = setTimeout(() => signalOwnGroup('SIGKILL'), graceMs);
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
    const ps = execFile('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], { timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      const group = stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter(([, pgid]) => Number(pgid) === process.pid);
      resolve(group.some(([pid, , stat]) => Number(pid) !== process.pid && Number(pid) !== ps.pid && !stat?.startsWith('Z')));
    });
  });
}

async function untilAlone(): Promise<void> {
  while ((await othersLeft()) === true) await new Promise((r) => setTimeout(r, POLL_MS));
}

function exec({ bin, args, cwd, env }: MergeCommand): Promise<Result> {
  return new Promise((resolve) => {
    const out = { stdout: '', stderr: '' };
    const keep = (name: 'stdout' | 'stderr') => (chunk: Buffer) => {
      out[name] = (out[name] + chunk.toString('utf8')).slice(-MAX_OUTPUT);
    };
    try {
      const child = spawn(bin, args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', keep('stdout'));
      child.stderr.on('data', keep('stderr'));
      child.once('error', (err) => {
        if (child.pid === undefined) resolve({ ...out, code: null, stderr: err.message });
      });
      child.once('exit', (code) => {
        const done = () => resolve({ ...out, code });
        const timer = setTimeout(done, LAST_OUTPUT_MS); // what it left running may hold the pipes
        child.once('close', () => {
          clearTimeout(timer);
          done();
        });
      });
    } catch (err) {
      resolve({ ...out, code: null, stderr: (err as Error).message });
    }
  });
}

function report(message: RunnerReport): Promise<void> {
  return new Promise((resolve) => {
    if (!process.connected) return resolve();
    process.send!(message, undefined, undefined, () => resolve());
  });
}

async function firstUnmet(checks: MergeCheck[]): Promise<MergeUnmet | null> {
  for (const [index, { command, equals }] of checks.entries()) {
    const found = await exec(command);
    const printed = found.stdout.trim();
    if (found.code !== 0 || printed !== equals) return { index, code: found.code, said: found.stderr.trim() || printed };
  }
  return null;
}

async function go({ checks, command, cleanup, timeoutMs, graceMs }: RunnerCommand): Promise<void> {
  setTimeout(() => end(graceMs), timeoutMs);
  const unmet = await firstUnmet(checks);
  if (unmet !== null || ending) {
    await untilAlone();
    await report({ type: 'done', code: null, stdout: '', stderr: '', ended: ending, unmet });
    process.exit(0);
  }
  const result = await exec(command);
  // Everything it started is gone: nothing can merge any more.
  await untilAlone();
  if (result.code !== 0 && cleanup) {
    if (ending) killAfter(SIGNAL_GRACE_MS); // the command is gone; what it began gets its own time to be taken back
    const found = await exec(cleanup.check);
    if (found.code === 0 && found.stdout.trim() === cleanup.equals) await exec(cleanup.command);
    await untilAlone();
  }
  await report({ type: 'done', ...result, ended: ending, unmet: null });
  process.exit(0);
}

function end(graceMs: number): void {
  if (!going) process.exit(0);
  if (ending) return;
  ending = true;
  killAfter(graceMs);
  signalOwnGroup('SIGTERM');
}

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(signal, () => end(SIGNAL_GRACE_MS));
process.on('disconnect', () => {
  if (!going) process.exit(0);
});
process.on('message', (message) => {
  if (going || ending) return;
  going = true;
  void go(message as RunnerCommand);
});
// Not started by `MergeProcess`, or the server is already gone.
if (!process.connected) process.exit(0);
