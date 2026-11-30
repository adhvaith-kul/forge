/**
 * HTTP/WebSocket trust boundary for a local-first server.
 *
 * Explicit rules (no heuristics):
 *  - Host: its hostname MUST be a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or one of the
 *    configured `allowedHosts`. This defeats DNS-rebinding: a rebound attacker domain arrives with
 *    its own name in Host.
 *  - Origin: when present it MUST parse as http(s) with an allowed hostname (any port, so the Vite
 *    dev server on :5173 works). `Origin: null` (sandboxed frames, file://) is rejected.
 */
export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface TrustPolicy {
  /** Extra hostnames (no port) accepted in Host/Origin, e.g. a LAN name when binding 0.0.0.0. */
  allowedHosts: ReadonlySet<string>;
}

export function createTrustPolicy(allowedHosts: readonly string[] = []): TrustPolicy {
  return { allowedHosts: new Set(allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean)) };
}

function hostnameAllowed(hostname: string, policy: TrustPolicy): boolean {
  const h = hostname.toLowerCase();
  return LOOPBACK_HOSTNAMES.has(h) || policy.allowedHosts.has(h);
}

/** `Host` header value (`name[:port]`) → allowed? A missing or malformed Host is rejected. */
export function isAllowedHostHeader(host: string | undefined | null, policy: TrustPolicy): boolean {
  if (!host || /[\s/@?#\\]/.test(host)) return false;
  let url: URL;
  try {
    url = new URL(`http://${host}`);
  } catch {
    return false;
  }
  return hostnameAllowed(url.hostname, policy);
}

/** `Origin` header → allowed? Absent is allowed (non-browser clients); present must be same-trust. */
export function isAllowedOrigin(origin: string | undefined | null, policy: TrustPolicy): boolean {
  if (origin === undefined || origin === null) return true;
  if (origin === 'null') return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return hostnameAllowed(url.hostname, policy);
}

/** JSON is the only accepted body type for state-changing `/api/*` requests. */
export function isJsonContentType(contentType: string | undefined | null): boolean {
  if (!contentType) return false;
  return contentType.split(';')[0]!.trim().toLowerCase() === 'application/json';
}
