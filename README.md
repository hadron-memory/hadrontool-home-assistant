# hadrontool-home-assistant

Hadron capability tool for [Home Assistant](https://www.home-assistant.io/):
a **stateless, DB-less** bridge that lets hadron-server's headless runs call
the Home Assistant REST API — deterministically, without an LLM in the loop
per call. The eighth tool in the `hadrontool-*` family, deployed on the
internal-only pdf/mcp rails.

Companion project: [ha-hadron](https://github.com/hadron-memory/ha-hadron),
the Home-Assistant-side custom component (HA → Hadron triggering, run-result
events). This tool covers the other direction: **runs acting on / reading
from Home Assistant**.

## Design (Hadron-blind boundary, cor:int:030:01)

hadron-server owns the registry (`HomeAssistantInstance`: base URL +
encrypted long-lived access token, org-scoped), walks the policy chain
(`tool.ha__<slug>__<op>`), and decrypts the token per call. This tool sees
`{ baseUrl, accessToken, ...args }` per request and holds **no state, no
database, no Hadron identifiers**.

## Operations

| Endpoint | HA API | Purpose |
|---|---|---|
| `POST /ops/call-service` | `POST /api/services/<domain>/<service>` | The universal action primitive (`automation.trigger`, `light.turn_on`, `notify.*`, …) |
| `POST /ops/get-state` | `GET /api/states/<entity_id>` | One entity's current state |
| `POST /ops/list-states` | `GET /api/states` (filtered) | The read plane; filter by domain or explicit entity ids, bounded at 500 |
| `POST /ops/render-template` | `POST /api/template` | Token-efficient reads: one Jinja template instead of dumping states |
| `POST /ops/fire-event` | `POST /api/events/<event_type>` | Decoupled actuation — the HA user's automations decide what an event means |
| `POST /ops/list-services` | `GET /api/services` | Discovery (slimmed to domain/service/description) |

Plus `GET /healthz` (public-safe liveness) and `GET /info` (bearer-gated
capability listing).

## Error contract

Stable typed codes (hadron-server's `haToolClient` passes them through):
`validation_error`, `private_network_blocked`, `upstream_unreachable`,
`upstream_timeout`, `ha_auth_failed`, `ha_not_found`, `ha_error`.

## Environment

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `HA_TOOL_TOKEN` | — | Shared bearer gating `/ops/*` + `/info`. **Required in production.** |
| `HA_TOOL_REQUEST_TIMEOUT_MS` | `25000` | Per-request budget for one HA API call. Keep below core's haToolClient timeout. |
| `HA_TOOL_ALLOW_PRIVATE_NETWORKS` | unset | SSRF posture. **Unset on the hosted platform** (the tool shares a Docker network with internal services). Setting `true` is a SUPPORTED posture for self-hosted single-tenant deployments where Hadron runs on the same LAN as Home Assistant. Also permits plain `http://` upstreams (LAN use); when unset, upstreams must be `https://`. |
| `HA_TOOL_MAX_RESPONSE_BYTES` | `8388608` (8 MiB) | Hard cap on bytes read from an upstream HA response body. Over the cap → `ha_error`. |
| `MAX_BODY_SIZE` | `1mb` | Express JSON body limit |

## Security posture

- **SSRF guard**: upstream hosts resolving to private/loopback/link-local
  addresses are refused unless `HA_TOOL_ALLOW_PRIVATE_NETWORKS=true`
  (byte-level IPv6 parsing — the core webFetch classifier).
- **DNS-rebinding pin**: the addresses cleared by the guard are pinned
  through a per-request undici dispatcher (custom connect `lookup`), so the
  socket can only land on an address that was validated — closing the
  resolve-then-connect TOCTOU window. The Host header and TLS SNI still use
  the original hostname, so certificate validation is unaffected.
- **https required for public upstreams**: with the private-networks flag
  unset (the hosted posture), a plain `http://` upstream is refused — the
  long-lived access token must never transit a public network in cleartext.
  `http://` stays allowed for trusted self-hosted LANs (flag set).
- **Response bounding**: upstream bodies are read under a byte cap
  (`HA_TOOL_MAX_RESPONSE_BYTES`), so a huge `/api/states`, `/api/services`,
  or template response can't exhaust memory.
- **Redirects are not followed** (`redirect: 'manual'`) — the policy was
  checked against the registered destination only.
- **Malformed-body failures** map to the `validation_error` contract rather
  than Express's default HTML response.
- Access tokens transit per request and are never logged or persisted.

## Development

```bash
npm install
npm test          # supertest against an in-process fixture HA
npm run typecheck
npm run dev       # tsx watch
```

Manual smoke test against a real HA instance:

```bash
HA_TOOL_ALLOW_PRIVATE_NETWORKS=true npm run dev
curl -s localhost:8080/ops/get-state -H 'content-type: application/json' -d '{
  "baseUrl": "http://homeassistant.local:8123",
  "accessToken": "<long-lived access token>",
  "entityId": "sun.sun"
}'
```
