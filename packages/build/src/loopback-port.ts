import net from 'node:net';
import { InvariantError } from '#shared';

const MAX_ATTEMPTS = 20;
const CONNECT_TIMEOUT_MS = 1_000;
/** For reserving a port as a whole: every attempt and everything it has to clean up. */
const RESERVE_DEADLINE_MS = 5_000;
/** This machine has no such address (no IPv6 loopback): nothing can be listening on it either. */
const NO_ADDRESS: ReadonlySet<string> = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

export const LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const;
export type LoopbackHost = (typeof LOOPBACK_HOSTS)[number];

/** Servers that hold a port right now. Once `signal` is aborted every one of them is closed, also one that starts later. */
interface Held {
  servers: Set<net.Server>;
  signal: AbortSignal;
}

/** Listens on `host:port` (0 = the OS chooses). Null when the port is taken there; 'none' when there is no such address. */
function bind(host: LoopbackHost, port: number, held: Held): Promise<net.Server | null | 'none'> {
  return new Promise((resolve, reject) => {
    // Nobody is served here, so nobody is waited for: closing a server waits for its open connections.
    const server = net.createServer((socket) => socket.destroy());
    held.servers.add(server);
    server.once('error', (err: NodeJS.ErrnoException) => {
      held.servers.delete(server);
      if (err.code === 'EADDRINUSE') resolve(null);
      else if (NO_ADDRESS.has(err.code ?? '')) resolve('none');
      else reject(err);
    });
    server.listen({ port, host, exclusive: true }, () => {
      if (held.signal.aborted) server.close();
      resolve(server);
    });
  });
}

function release(server: net.Server, held: Held): Promise<void> {
  return new Promise((resolve) =>
    server.close(() => {
      held.servers.delete(server);
      resolve();
    }),
  );
}

function portOf(server: net.Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new InvariantError('PREVIEW_PORT', 'No port was assigned');
  return address.port;
}

export interface ReserveOptions {
  /** Excludes ports handed out before. */
  isUsed?: (port: number) => boolean;
  /** Which port to try (0 = the OS chooses). */
  candidate?: (attempt: number) => number;
  /** Shorter for tests. */
  deadlineMs?: number;
}

/**
 * A port nothing listens on at 127.0.0.1 and ::1: both are held at the same time, released, and then proved silent,
 * which also shows a listener on every address (`0.0.0.0`, `::`) that a bind to one address does not collide with.
 * Takes at most the deadline, whatever other programs do with the port meanwhile.
 */
export async function reserveLoopbackPort(opts: ReserveOptions = {}): Promise<number> {
  const deadlineMs = opts.deadlineMs ?? RESERVE_DEADLINE_MS;
  const deadline = new AbortController();
  const held: Held = { servers: new Set(), signal: deadline.signal };
  let timer!: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      deadline.abort();
      reject(new InvariantError('PREVIEW_PORT', `No port could be reserved within ${deadlineMs / 1_000} s`));
    }, deadlineMs);
  });
  const search = findPort(opts, held);
  search.catch(() => {}); // once it is late, nobody waits for it any more
  try {
    return await Promise.race([search, late]);
  } finally {
    clearTimeout(timer);
    for (const server of held.servers) server.close();
  }
}

async function findPort(opts: ReserveOptions, held: Held): Promise<number> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS && !held.signal.aborted; attempt++) {
    const v4 = await bind('127.0.0.1', opts.candidate?.(attempt) ?? 0, held);
    if (v4 === 'none') throw new InvariantError('PREVIEW_PORT', 'This machine has no address 127.0.0.1');
    if (v4 === null) continue;
    const port = portOf(v4);
    let v6: net.Server | null | 'none' = null;
    try {
      v6 = await bind('::1', port, held);
    } finally {
      await Promise.all([release(v4, held), v6 instanceof net.Server ? release(v6, held) : undefined]);
    }
    if (v6 === null || opts.isUsed?.(port) === true) continue;
    const answers = await Promise.all(LOOPBACK_HOSTS.map((host) => accepts(host, port, held.signal)));
    if (!answers.includes(true)) return port;
  }
  throw new InvariantError('PREVIEW_PORT', `No free port was found in ${MAX_ATTEMPTS} attempts`);
}

/** Does anything accept a connection on `host:port`? */
export function accepts(host: LoopbackHost, port: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(ok);
    };
    const onAbort = () => done(false);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.on('error', () => done(false));
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) done(false);
  });
}
