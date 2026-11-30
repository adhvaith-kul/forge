import net from 'node:net';
import { InvariantError } from '#shared';

const MAX_ATTEMPTS = 20;
const CONNECT_TIMEOUT_MS = 1_000;
/** This machine has no such address (no IPv6 loopback): nothing can be listening on it either. */
const NO_ADDRESS: ReadonlySet<string> = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

/** Listens on `host:port` (0 = the OS chooses). Null when the port is taken there; 'none' when there is no such address. */
function bind(host: string, port: number): Promise<net.Server | null | 'none'> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') resolve(null);
      else if (NO_ADDRESS.has(err.code ?? '')) resolve('none');
      else reject(err);
    });
    server.listen({ port, host, exclusive: true }, () => resolve(server));
  });
}

const release = (server: net.Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

function portOf(server: net.Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new InvariantError('PREVIEW_PORT', 'No port was assigned');
  return address.port;
}

/**
 * A port nothing listens on at 127.0.0.1 and ::1: both are held at the same time, released, and then proved silent,
 * which also shows a listener on every address (`0.0.0.0`, `::`) that a bind to one address does not collide with.
 * `isUsed` excludes ports handed out before; `candidate` says which port to try (0 = the OS chooses).
 */
export async function reserveLoopbackPort(
  opts: { isUsed?: (port: number) => boolean; candidate?: (attempt: number) => number } = {},
): Promise<number> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const v4 = await bind('127.0.0.1', opts.candidate?.(attempt) ?? 0);
    if (v4 === 'none') throw new InvariantError('PREVIEW_PORT', 'This machine has no address 127.0.0.1');
    if (v4 === null) continue;
    const port = portOf(v4);
    let v6: net.Server | null | 'none' = null;
    try {
      v6 = await bind('::1', port);
    } finally {
      await release(v4);
      if (v6 instanceof net.Server) await release(v6);
    }
    if (v6 === null || opts.isUsed?.(port) === true) continue;
    if ((await acceptingHost(port)) === null) return port;
  }
  throw new InvariantError('PREVIEW_PORT', `No free port was found in ${MAX_ATTEMPTS} attempts`);
}

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.on('error', () => done(false));
  });
}

/** The loopback address (as written in a URL) that accepts connections on `port`, if any. */
export async function acceptingHost(port: number): Promise<string | null> {
  if (await accepts('127.0.0.1', port)) return '127.0.0.1';
  if (await accepts('::1', port)) return '[::1]';
  return null;
}
