/**
 * HTTP/WebSocket trust boundary for a local-first server.
 *
 * Explicit rules (no heuristics):
 *  - Host: its hostname MUST be a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or one of the
 *    configured `allowedHosts`. This defeats DNS-rebinding: a rebound attacker domain arrives with
 *    its own name in Host.
 *  - Origin: when present it MUST be the origin the request was sent to, or one of the configured `allowedOrigins`.
 *    This server only speaks plain HTTP, so its own origin is `http://` + the Host header. Another port is another
 *    origin: it may be serving third-party code (an app preview). Behind a TLS proxy the browser's origin is the
 *    proxy's (`https://name`), which has to be listed in `allowedOrigins` (env `AL_ALLOWED_ORIGINS`).
 *    `Origin: null` (sandboxed frames, file://) is rejected.
 */
export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface TrustPolicy {
  /** Extra hostnames (no port) accepted in Host, e.g. a LAN name when binding 0.0.0.0. */
  allowedHosts: ReadonlySet<string>;
  /** Extra origins (`http://name:port`) whose pages may call this server. */
  allowedOrigins: ReadonlySet<string>;
}

/** A malformed allowed origin is a configuration error and throws. */
function normalizeOrigin(raw: string): string {
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    // reported below
  }
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.pathname !== '/' || url.search || url.hash || url.username) {
    throw new Error(`Allowed origin "${raw}" must look like http://name:port`);
  }
  return url.origin;
}

export function createTrustPolicy(allowedHosts: readonly string[] = [], allowedOrigins: readonly string[] = []): TrustPolicy {
  return {
    allowedHosts: new Set(allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean)),
    allowedOrigins: new Set(allowedOrigins.map((o) => o.trim()).filter(Boolean).map(normalizeOrigin)),
  };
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

/**
 * `Origin` header → allowed? Absent is allowed (non-browser clients). `host` is the request's Host header, which
 * must itself be allowed ({@link isAllowedHostHeader}) for an Origin to match it.
 */
export function isAllowedOrigin(origin: string | undefined | null, host: string | undefined | null, policy: TrustPolicy): boolean {
  if (origin === undefined || origin === null) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // includes `null`
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (policy.allowedOrigins.has(url.origin)) return true;
  return isAllowedHostHeader(host, policy) && url.origin === new URL(`http://${host}`).origin;
}

/** The one check for HTTP requests and WebSocket upgrades alike: why the request is refused, or null. */
export function refuseRequest(
  headers: { host?: string; origin?: string },
  policy: TrustPolicy,
): 'FORBIDDEN_HOST' | 'FORBIDDEN_ORIGIN' | null {
  if (!isAllowedHostHeader(headers.host, policy)) return 'FORBIDDEN_HOST';
  return isAllowedOrigin(headers.origin, headers.host, policy) ? null : 'FORBIDDEN_ORIGIN';
}

/** JSON is the only accepted body type for state-changing `/api/*` requests. */
export function isJsonContentType(contentType: string | undefined | null): boolean {
  if (!contentType) return false;
  return contentType.split(';')[0]!.trim().toLowerCase() === 'application/json';
}
