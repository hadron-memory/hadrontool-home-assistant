/**
 * The Home Assistant REST API client — the tool's upstream side. One
 * fetch wrapper (SSRF guard + timeout + typed error mapping) and one
 * function per supported operation. Deterministic passthroughs: no LLM,
 * no retries, no interpretation — hadron-server's run kernel decides
 * what a result means.
 *
 * Response bounding happens HERE as well as in core (defense in depth):
 * a house with thousands of entities must not inflate a response body
 * unbounded.
 */
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent } from 'undici';
import { config } from './config.js';
import {
  HaApiError,
  HaAuthFailedError,
  HaConduitError,
  HaNotFoundError,
  UpstreamTimeoutError,
  UpstreamUnreachableError,
  ValidationError,
} from './errors.js';
import { assertAllowedUpstream, isPrivateAddress } from './ssrfGuard.js';

/** The Home Assistant instance a request is aimed at (from core's registry). */
export interface HaTarget {
  baseUrl: string;
  accessToken: string;
}

/** HA entity ids are `<domain>.<object_id>`, lowercase snake. */
const ENTITY_ID_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
/** Service/event/domain identifiers, lowercase snake. */
const IDENT_RE = /^[a-z0-9_]+$/;

/** Cap on returned state objects (list-states) — beyond this, `truncated`. */
const MAX_STATES = 500;
/** Cap on changed-state objects echoed back from a service call. */
const MAX_CHANGED_STATES = 50;

/** One entity state as returned to core (attributes passed through). */
interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}

/**
 * Read a response body as text without ever buffering more than `limit`
 * bytes — the defense this module's header promises: a huge /api/states,
 * /api/services, or template body must not exhaust memory. Enforces
 * Content-Length up front when the upstream declares it, then bounds the
 * actual stream and cancels the moment the cap is crossed. Overflow surfaces
 * as ha_error (a bounded-upstream signal, not a transport failure).
 */
export async function readBoundedText(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {});
    throw new HaApiError(res.status, `upstream response exceeds ${limit}-byte limit`);
  }
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new HaApiError(res.status, `upstream response exceeds ${limit}-byte limit`);
    }
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

/**
 * Build an undici dispatcher that pins every connection to the addresses the
 * SSRF guard already validated — the fix for the resolve-then-connect DNS
 * rebinding window. Plain fetch re-resolves the hostname at connect time, so
 * a hostile authoritative server can answer public during the guard's check
 * and private at connect; supplying the checked addresses as the connect
 * `lookup` means no second resolution happens and the socket can only land on
 * an already-cleared address. The Host header and TLS SNI still derive from
 * the URL hostname, so virtual hosting and certificate validation are intact.
 */
/**
 * The connect-time `lookup` the pin installs: it never re-resolves, it just
 * hands back the addresses the guard already cleared. Re-checks them as a
 * last line of defense so a private address can never reach the socket.
 */
export function pinnedLookup(addresses: LookupAddress[]) {
  return (
    _hostname: string,
    options: { all?: boolean; family?: number },
    callback: (err: Error | null, address?: LookupAddress[] | string, family?: number) => void,
  ): void => {
    if (addresses.length === 0) {
      callback(new Error('no pinned addresses available'));
      return;
    }
    // Defense in depth: these came straight from the guard, but never hand the
    // connector a private address even if that invariant ever regressed.
    if (addresses.some((a) => isPrivateAddress(a.address))) {
      callback(new Error('pinned address failed re-validation'));
      return;
    }
    // Honor an explicitly requested family (4/6); 0 or unset means any. In
    // practice undici's connector calls this with { all: true } and no family,
    // so the array branch is the live path — the single-address form is a
    // fallback for other callers.
    const wanted = options?.family ? addresses.filter((a) => a.family === options.family) : addresses;
    if (wanted.length === 0) {
      callback(new Error(`no pinned address for family ${options.family}`));
      return;
    }
    if (options?.all) callback(null, wanted);
    else callback(null, wanted[0].address, wanted[0].family);
  };
}

function pinnedDispatcher(addresses: LookupAddress[]): Agent {
  return new Agent({ connect: { lookup: pinnedLookup(addresses) as unknown as LookupFunction } });
}

/**
 * Perform one authenticated request against the instance's REST API.
 * `redirect: 'manual'` — the SSRF policy was checked against THIS
 * destination only; following a 3xx could tunnel to an internal address
 * (the core webFetch per-hop posture). Returns the parsed JSON body, or
 * raw text when `textResponse` is set (the template endpoint).
 */
async function haFetch(
  target: HaTarget,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  opts: { textResponse?: boolean } = {},
): Promise<unknown> {
  const { url: base, pin } = await assertAllowedUpstream(target.baseUrl);
  const url = `${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`;
  const dispatcher = pin ? pinnedDispatcher(pin) : undefined;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.requestTimeoutMs);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${target.accessToken}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
      });
    } catch (err) {
      if (controller.signal.aborted) throw new UpstreamTimeoutError();
      throw new UpstreamUnreachableError(String((err as Error)?.message ?? err));
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new HaApiError(res.status, 'redirects are not followed');
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new HaAuthFailedError();
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      throw new HaNotFoundError(path);
    }
    // Error bodies carry HA's own message (e.g. a template syntax error) —
    // author-facing signal, bounded and passed through.
    let text: string;
    try {
      text = await readBoundedText(res, config.maxResponseBytes);
    } catch (err) {
      if (err instanceof HaConduitError) throw err; // over the byte cap → ha_error
      // A mid-body read failure (dropped connection, stream error) must NOT
      // degrade to an empty body — that would surface as e.g. zero states and
      // read as "everything is off". Fail loud as a transport error.
      throw new UpstreamUnreachableError(err instanceof Error ? err.message : String(err));
    }
    if (!res.ok) {
      throw new HaApiError(res.status, text.slice(0, 500));
    }
    if (opts.textResponse) return text;
    try {
      return text === '' ? null : JSON.parse(text);
    } catch {
      throw new HaApiError(res.status, 'non-JSON response body');
    }
  } finally {
    // Per-request agent — close it once the body is consumed so sockets don't
    // leak (the tool is stateless: one request per call, no pooling benefit).
    // Fire-and-forget: the body is already read, so the TCP teardown must not
    // be added to the request's latency.
    if (dispatcher) dispatcher.close().catch(() => {});
  }
}

/** Shape-check one HA state object (third-party payload — never trust). */
function asState(raw: unknown): HaState | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.entity_id !== 'string' || typeof s.state !== 'string') return null;
  return {
    entity_id: s.entity_id,
    state: s.state,
    attributes:
      s.attributes && typeof s.attributes === 'object' && !Array.isArray(s.attributes)
        ? (s.attributes as Record<string, unknown>)
        : {},
    ...(typeof s.last_changed === 'string' ? { last_changed: s.last_changed } : {}),
    ...(typeof s.last_updated === 'string' ? { last_updated: s.last_updated } : {}),
  };
}

/**
 * POST /api/services/<domain>/<service> — the universal HA action
 * primitive (`automation.trigger`, `light.turn_on`, `notify.*`, …).
 * Returns the states the call changed, bounded.
 */
export async function callService(
  target: HaTarget,
  domain: string,
  service: string,
  serviceData: Record<string, unknown>,
): Promise<{ changedStates: HaState[]; truncated: boolean }> {
  if (!IDENT_RE.test(domain)) throw new ValidationError('domain must be lowercase snake_case');
  if (!IDENT_RE.test(service)) throw new ValidationError('service must be lowercase snake_case');
  const raw = await haFetch(target, 'POST', `/api/services/${domain}/${service}`, serviceData);
  const all = Array.isArray(raw) ? raw.map(asState).filter((s): s is HaState => s !== null) : [];
  return {
    changedStates: all.slice(0, MAX_CHANGED_STATES),
    truncated: all.length > MAX_CHANGED_STATES,
  };
}

/** GET /api/states/<entity_id> — one entity's current state. */
export async function getState(target: HaTarget, entityId: string): Promise<{ state: HaState }> {
  if (!ENTITY_ID_RE.test(entityId)) {
    throw new ValidationError('entityId must look like "domain.object_id"');
  }
  const raw = await haFetch(target, 'GET', `/api/states/${entityId}`);
  const state = asState(raw);
  if (!state) throw new HaApiError(200, 'unexpected state payload');
  return { state };
}

/**
 * GET /api/states, filtered — the read plane. `domain` and/or explicit
 * `entityIds` narrow the result; unfiltered calls are legal but bounded
 * (MAX_STATES + truncated flag), so a huge install degrades visibly.
 */
export async function listStates(
  target: HaTarget,
  filter: { domain?: string; entityIds?: string[] },
): Promise<{ states: HaState[]; truncated: boolean }> {
  if (filter.domain !== undefined && !IDENT_RE.test(filter.domain)) {
    throw new ValidationError('domain must be lowercase snake_case');
  }
  for (const id of filter.entityIds ?? []) {
    if (!ENTITY_ID_RE.test(id)) throw new ValidationError(`invalid entityId "${id}"`);
  }
  const raw = await haFetch(target, 'GET', '/api/states');
  const wanted = filter.entityIds ? new Set(filter.entityIds) : null;
  const all = (Array.isArray(raw) ? raw : [])
    .map(asState)
    .filter((s): s is HaState => s !== null)
    .filter((s) => (filter.domain ? s.entity_id.startsWith(`${filter.domain}.`) : true))
    .filter((s) => (wanted ? wanted.has(s.entity_id) : true));
  return { states: all.slice(0, MAX_STATES), truncated: all.length > MAX_STATES };
}

/**
 * POST /api/template — evaluate a Jinja template against live HA state.
 * The token-efficient read: one template answers questions that would
 * otherwise require dumping hundreds of entity states. HA answers a
 * template error as 400 with a message; that surfaces as ha_error with
 * the (bounded) message — author-facing signal, not a transport failure.
 */
export async function renderTemplate(target: HaTarget, template: string): Promise<{ result: string }> {
  const raw = await haFetch(target, 'POST', '/api/template', { template }, { textResponse: true });
  return { result: String(raw) };
}

/**
 * POST /api/events/<event_type> — fire a custom event on the HA bus. The
 * decoupled actuation path: the HA user's own automations decide what an
 * event means.
 */
export async function fireEvent(
  target: HaTarget,
  eventType: string,
  eventData: Record<string, unknown>,
): Promise<{ message: string }> {
  if (!IDENT_RE.test(eventType)) throw new ValidationError('eventType must be lowercase snake_case');
  const raw = await haFetch(target, 'POST', `/api/events/${eventType}`, eventData);
  const message =
    raw !== null && typeof raw === 'object' && typeof (raw as Record<string, unknown>).message === 'string'
      ? ((raw as Record<string, unknown>).message as string)
      : `Event ${eventType} fired.`;
  return { message: message.slice(0, 500) };
}

/** One service as advertised by GET /api/services, slimmed for the LLM. */
interface HaServiceInfo {
  domain: string;
  service: string;
  description: string;
}

/**
 * GET /api/services — discovery so a flow author (or the LLM) can find
 * service names. Slimmed to domain/service/description: the raw payload
 * (full field schemas) runs to hundreds of KB on a real install.
 */
export async function listServices(
  target: HaTarget,
  domain?: string,
): Promise<{ services: HaServiceInfo[] }> {
  if (domain !== undefined && !IDENT_RE.test(domain)) {
    throw new ValidationError('domain must be lowercase snake_case');
  }
  const raw = await haFetch(target, 'GET', '/api/services');
  const services: HaServiceInfo[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (entry === null || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.domain !== 'string') continue;
    if (domain && e.domain !== domain) continue;
    const svc = e.services;
    if (svc === null || typeof svc !== 'object' || Array.isArray(svc)) continue;
    for (const [name, def] of Object.entries(svc as Record<string, unknown>)) {
      const description =
        def !== null && typeof def === 'object' && typeof (def as Record<string, unknown>).description === 'string'
          ? ((def as Record<string, unknown>).description as string)
          : '';
      services.push({ domain: e.domain, service: name, description: description.slice(0, 300) });
    }
  }
  return { services };
}
