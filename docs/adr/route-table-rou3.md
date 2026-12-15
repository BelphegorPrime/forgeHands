# ADR: rou3 for the server route table

- **Status:** Accepted, 2026-12-16 (the entry in [docs/decisions.md](../decisions.md)).
- **Decision scope:** Adds one runtime dependency, `rou3` (1.0.0, MIT, no dependencies of its own). Changes how every HTTP route of the server is matched. Some paths that were refused before are now answered, and a query string no longer changes a route (see Decision).

## Context

The HTTP server in `src/server/app.ts` matched its routes with a chain of `if` checks on the method and the path. Most of them are exact paths, and the only parameterised one is the dashboard asset path under `/assets/`, whose name is checked by `decodeDashboardAssetPath`. The project prefers the Node standard library, and a runtime dependency needs an operator decision (see [docs/dependency-candidates.md](../dependency-candidates.md)).

## Decision

`rou3` is added as a runtime dependency, pinned to 1.0.0. Every route is one entry in a route table (`SERVER_ROUTES` in `src/server/app.ts`, the webhook path added per forge), matched with rou3's own matching (`src/server/router.ts`). Each handler keeps its own checks: the token, the body and the switches. Consequences of rou3's matching that are accepted: one trailing slash is ignored, `/assets` without its slash reaches the asset check (which refuses it with 404, after the status token check, as for any `/assets` path), and a query string no longer changes the route (so `/healthz?x` and a webhook with a query string are answered as their path). The WebSocket upgrade (`src/server/websocket.ts`) keeps its own path check; it is not a request route.

## Alternatives

- **Keep the hand-written `if` chain.** No new package, and the routes are simple. Still the simplest option, and the one the project rules favour when no router is needed.
- **`find-my-way`** (9.10.2, MIT, three small dependencies). The matcher of Fastify, proven, but it brings three packages for the same job.
- **A framework (Express, Hono, Fastify, h3).** Each would replace the whole server, including the websocket upgrade, which the frameworks do not handle for us. Rejected as a rewrite, not a router change.

## Consequences

- The operator approves one more runtime package. It is checked by the `two_keys` security review, and merged by a human.
- All HTTP routes use the table; a new route is one entry in `SERVER_ROUTES` (and in openapi.yaml, as the route tests check).
- Upgrades of `rou3` need a new review, like any runtime package.
