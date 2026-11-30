import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubbedEnv } from '#git';
import type { LoopbackHost } from './loopback-port.ts';

const LSOF_TIMEOUT_MS = 2_000;
const LSOF_MAX_OUTPUT = 1024 * 1024;
/** On the PATH, or where macOS has it (not on every PATH). */
const LSOF_BINS = ['lsof', '/usr/sbin/lsof'] as const;
/** The state of a listening socket in /proc/net/tcp. */
const PROC_LISTEN = '0A';

/**
 * Who answers on a port: a process of the group; someone else (or nobody); not known this time; or nothing on this
 * machine can tell.
 */
export type PortOwner = 'group' | 'other' | 'unknown' | 'unavailable';

/** A listening socket on the port in question. `address`: as in {@link LoopbackHost}, `*` for every address, or another one. */
export interface Listener {
  address: string;
  v6: boolean;
  /** It belongs to the process group. */
  own: boolean;
}

/**
 * Whether a connection to `host` reaches the group: the listener on exactly that address gets it, else the one on
 * every address of its family, else (for 127.0.0.1) the one on every IPv6 address. Where several share it, any may.
 */
export function answersInGroup(listeners: readonly Listener[], host: LoopbackHost): boolean {
  const exact = listeners.filter((l) => l.address === host);
  const any4 = listeners.filter((l) => l.address === '*' && !l.v6);
  const any6 = listeners.filter((l) => l.address === '*' && l.v6);
  const serving = exact.length > 0 ? exact : host === '127.0.0.1' && any4.length > 0 ? any4 : any6;
  return serving.length > 0 && serving.every((l) => l.own);
}

/** The listeners in `lsof -F pgtn` output. Null when it is something else (another program called lsof). */
export function parseLsof(output: string, group: number): Listener[] | null {
  const listeners: Listener[] = [];
  let processGroup: number | null = null;
  let v6 = false;
  for (const line of output.split('\n')) {
    if (line === '') continue;
    const value = line.slice(1);
    if (line[0] === 'p' && /^\d+$/.test(value)) processGroup = null;
    else if (line[0] === 'g' && /^\d+$/.test(value)) processGroup = Number(value);
    else if (line[0] === 't' && /^\w+$/.test(value)) v6 = value === 'IPv6';
    else if (line[0] === 'n' && /^.+:\d+$/.test(value)) {
      const address = value.slice(0, value.lastIndexOf(':')).replace(/^\[(?:::ffff:(?=\d+\.))?(.*)\]$/, '$1');
      listeners.push({ address, v6, own: processGroup === group });
    } else if (line[0] !== 'f' || !/^\w+$/.test(value)) return null;
  }
  return listeners;
}

type LsofResult = Listener[] | 'absent' | 'failed';

function lsof(bin: string, port: number, group: number): Promise<LsofResult> {
  const args = ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpgtn'];
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: LSOF_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: LSOF_MAX_OUTPUT, env: scrubbedEnv() }, (err, stdout) => {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) return resolve('absent');
      const code: unknown = err ? err.code : 0;
      if (code !== 0 && code !== 1) return resolve('failed'); // 1: nothing was found, or not everything could be looked at
      resolve(parseLsof(stdout, group) ?? 'absent');
    });
  });
}

/** `host` as /proc/net/tcp{,6} prints it: 32-bit words, each in this machine's byte order. */
function procAddress(hex: string): string {
  const words = hex.match(/.{8}/g) ?? [];
  const bytes = Buffer.concat(words.map((word) => (os.endianness() === 'LE' ? Buffer.from(word, 'hex').reverse() : Buffer.from(word, 'hex'))));
  const mapped = bytes.length === 16 && bytes.subarray(0, 12).toString('hex') === '00000000000000000000ffff';
  const v4 = mapped ? bytes.subarray(12) : bytes.length === 4 ? bytes : null;
  if (bytes.every((b) => b === 0)) return '*';
  if (v4) return v4.join('.');
  return bytes.subarray(0, 15).every((b) => b === 0) && bytes[15] === 1 ? '::1' : bytes.toString('hex');
}

/** The inodes of the sockets that processes of the group have open. */
function groupSockets(group: number, root: string): Set<string> {
  const inodes = new Set<string>();
  for (const pid of fs.readdirSync(root)) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = fs.readFileSync(path.join(root, pid, 'stat'), 'utf8');
      // "pid (name) state ppid pgrp …"; the name may contain anything.
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== group) continue;
      const dir = path.join(root, pid, 'fd');
      for (const fd of fs.readdirSync(dir)) {
        try {
          const inode = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(path.join(dir, fd)))?.[1];
          if (inode !== undefined) inodes.add(inode);
        } catch {
          // closed meanwhile
        }
      }
    } catch {
      // ended meanwhile, or another user's
    }
  }
  return inodes;
}

/** The listeners on the port from Linux's /proc. Null where there is none. */
export function procListeners(port: number, group: number, root = '/proc'): Listener[] | null {
  const tables: Array<{ v6: boolean; text: string }> = [];
  for (const [name, v6] of [['tcp', false], ['tcp6', true]] as const) {
    try {
      tables.push({ v6, text: fs.readFileSync(path.join(root, 'net', name), 'utf8') });
    } catch {
      if (!v6) return null; // a machine may have no IPv6
    }
  }
  const sockets = groupSockets(group, root);
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return tables.flatMap(({ v6, text }) =>
    text
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((cols) => cols[1]?.endsWith(suffix) && cols[3] === PROC_LISTEN)
      .map((cols) => ({ address: procAddress(cols[1]!.slice(0, -suffix.length)), v6, own: sockets.has(cols[9] ?? '') })),
  );
}

/** Who answers on `host:port`, seen from process group `group`: from lsof where it exists, else from /proc. */
export async function portOwner(port: number, host: LoopbackHost, group: number): Promise<PortOwner> {
  for (const bin of LSOF_BINS) {
    const found = await lsof(bin, port, group);
    if (found === 'failed') return 'unknown';
    if (found !== 'absent') return answersInGroup(found, host) ? 'group' : 'other';
  }
  const listeners = procListeners(port, group);
  if (listeners === null) return 'unavailable';
  return answersInGroup(listeners, host) ? 'group' : 'other';
}
