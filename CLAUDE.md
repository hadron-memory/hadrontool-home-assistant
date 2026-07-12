# Agent dev guide — hadrontool-home-assistant

**hadrontool-home-assistant** is the Hadron platform's **Home Assistant
capability tool**: a stateless, DB-less bridge that lets hadron-server's
headless runs (spec 040) call the Home Assistant REST API deterministically.
Core owns the org-scoped registry (`HomeAssistantInstance` rows), the
encrypted long-lived access tokens, and ALL authorization (policy chain
`tool.ha__<slug>__<op>` + action budgets); this tool validates shape,
enforces the SSRF network policy, and speaks plain HA REST — no state
between requests.

Design + scope: [README.md](README.md). Core-side integration:
hadron-server `src/lib/haToolClient.ts`, `src/lib/homeAssistant.ts`,
`src/lib/runner/tools/haTools.ts`. Plan: hadron-server#640. HA-side
companion (inbound direction): github.com/hadron-memory/ha-hadron.

## Commands

```bash
npm run dev        # tsx watch (port 8080)
npm test           # vitest — real HTTP + a REAL in-process fixture HA
npm run typecheck
```

No database. No prisma. Tests need no setup at all.

## Structure

- `src/haApi.ts` — the ONLY HA-speaking module (fetch wrapper with SSRF
  guard + timeout + typed error mapping; one function per operation;
  response bounding).
- `src/routes/ops.ts` — the six `/ops/*` endpoints (bearer-gated,
  zod-validated, strict schemas).
- `src/ssrfGuard.ts` — byte-level private-address classifier (verbatim
  port of hadrontool-mcp's, which ports core's `src/lib/webFetch.ts`).
  **Keep the three in sync.**
- `src/test/fixtureHa.ts` — in-process fake HA REST API for the tests.

## Things to know

- **The SSRF flag is a product feature here.** Unlike hadrontool-mcp,
  `HA_TOOL_ALLOW_PRIVATE_NETWORKS=true` is a SUPPORTED production posture
  for self-hosted single-tenant deployments (Hadron next to HA on one
  LAN). The hosted platform leaves it unset.
- **Error codes are a public contract** (`src/errors.ts`) — core's
  haToolClient passes them through to run-hop failures verbatim. Add
  codes; never change meanings.
- **Zod is pinned to v3** (matches hadrontool-mcp; do not harmonize with
  ms-exchange's zod 4).
- The op list is a CLOSED catalog mirrored in core
  (`src/lib/homeAssistant.ts` HA_OPS) — adding an op here without the core
  catalog entry does nothing; adding it in core without the route breaks
  runs. Ship both sides together.
