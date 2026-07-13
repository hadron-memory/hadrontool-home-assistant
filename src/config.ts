/**
 * Environment configuration, validated once at import time (the
 * hadrontool-pdf / hadrontool-mcp posture): fail LOUD at boot in
 * production for anything the service cannot safely run without; degrade
 * gracefully in development. This tool is STATELESS — no database, no
 * encryption keys, no per-connection state. Everything it needs to reach
 * a Home Assistant instance (base URL + long-lived access token) arrives
 * on each request from hadron-server, which owns the registry and has
 * already authorized the call.
 */
import 'dotenv/config';

/** True when NODE_ENV is production. */
export const isProduction = process.env.NODE_ENV === 'production';

/** Read an env var, trimmed; empty string counts as unset. */
function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v === '' ? undefined : v;
}

/** Read a required-in-production env var; throws at boot when missing there. */
function required(name: string): string | undefined {
  const v = env(name);
  if (!v && isProduction) {
    throw new Error(`${name} is required in production — refusing to start`);
  }
  return v;
}

/**
 * Read a positive-integer env var. An invalid value (non-numeric like `8mb`,
 * `Infinity`, zero, or negative) is a misconfiguration that would silently
 * weaken a bound — fail LOUD at boot in production, fall back to the default
 * in development.
 */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    if (isProduction) {
      throw new Error(`${name} must be a positive integer — refusing to start (got "${raw}")`);
    }
    return fallback;
  }
  return n;
}

export const config = {
  port: Number(env('PORT') ?? 8080),

  /** Bearer token gating /ops/* and /info. Required in production. */
  toolToken: required('HA_TOOL_TOKEN'),

  /** Per-request budget for a Home Assistant API call (ms). Keep it below
   *  core's haToolClient timeout (30s) so the typed upstream_timeout wins
   *  over a blunt conduit-unreachable abort. */
  requestTimeoutMs: Number(env('HA_TOOL_REQUEST_TIMEOUT_MS') ?? 25_000),

  maxBodySize: env('MAX_BODY_SIZE') ?? '1mb',

  /** Hard cap on bytes read from an upstream HA response body. Bounds memory
   *  even when a huge install — or a rebinding/hostile upstream — answers a
   *  giant /api/states, /api/services, or template body. Validated so a
   *  mis-set value can't silently disable the cap. */
  maxResponseBytes: positiveIntEnv('HA_TOOL_MAX_RESPONSE_BYTES', 8 * 1024 * 1024),
} as const;

/**
 * SSRF posture: private/loopback/link-local upstream addresses are refused
 * unless this flag is set. Read dynamically (not frozen at import) so
 * tests can exercise both sides. UNLIKE the mcp conduit, flipping this ON
 * is a SUPPORTED production posture for self-hosted deployments where
 * Hadron runs on the same LAN as Home Assistant — the hosted platform
 * must leave it unset (the tool shares a Docker network with internal
 * services, and a registered URL must never become a probe into them).
 */
export function allowPrivateNetworks(): boolean {
  return (process.env.HA_TOOL_ALLOW_PRIVATE_NETWORKS ?? '').trim().toLowerCase() === 'true';
}
