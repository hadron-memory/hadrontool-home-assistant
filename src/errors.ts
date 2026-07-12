/**
 * Typed error catalog — the tool's public contract. hadron-server's
 * haToolClient passes these codes through to GraphQL extensions /
 * run-hop failures verbatim, so their meanings must stay stable. New
 * codes may be added; existing ones never change meaning.
 */

/** Base class: every conduit error carries a stable `code` + HTTP status. */
export abstract class HaConduitError extends Error {
  abstract readonly code: string;
  abstract readonly httpStatus: number;

  /** JSON body shape every error response uses. */
  toBody(): Record<string, unknown> {
    return { error: this.code, message: this.message };
  }
}

/** Input failed schema or semantic validation. */
export class ValidationError extends HaConduitError {
  readonly code = 'validation_error';
  readonly httpStatus = 400;
  constructor(reason: string) {
    super(`This request couldn't be processed: ${reason}`);
  }
}

/** The upstream URL resolves to a private/loopback/link-local address. */
export class PrivateNetworkBlockedError extends HaConduitError {
  readonly code = 'private_network_blocked';
  readonly httpStatus = 400;
  constructor(host: string) {
    super(
      `The Home Assistant host "${host}" resolves to a private network address, which this tool refuses ` +
        `(self-hosted deployments may set HA_TOOL_ALLOW_PRIVATE_NETWORKS=true).`,
    );
  }
}

/** TCP/TLS/DNS failure before any Home Assistant exchange completed. */
export class UpstreamUnreachableError extends HaConduitError {
  readonly code = 'upstream_unreachable';
  readonly httpStatus = 502;
  constructor(detail?: string) {
    super(`The Home Assistant instance is unreachable${detail ? ` (${detail})` : ''}.`);
  }
}

/** The upstream did not answer within the per-request budget. */
export class UpstreamTimeoutError extends HaConduitError {
  readonly code = 'upstream_timeout';
  readonly httpStatus = 504;
  constructor() {
    super('The Home Assistant instance timed out.');
  }
}

/** Home Assistant rejected the access token (401/403). */
export class HaAuthFailedError extends HaConduitError {
  readonly code = 'ha_auth_failed';
  readonly httpStatus = 502;
  constructor() {
    super('Home Assistant rejected the access token — it may be revoked or mistyped.');
  }
}

/** Home Assistant answered 404 for the addressed resource (e.g. unknown entity). */
export class HaNotFoundError extends HaConduitError {
  readonly code = 'ha_not_found';
  readonly httpStatus = 404;
  constructor(what: string) {
    super(`Home Assistant does not know ${what}.`);
  }
}

/** Home Assistant answered with any other error status. */
export class HaApiError extends HaConduitError {
  readonly code = 'ha_error';
  readonly httpStatus = 502;
  constructor(status: number, detail?: string) {
    super(`Home Assistant answered ${status}${detail ? `: ${detail}` : ''}.`);
  }
}
