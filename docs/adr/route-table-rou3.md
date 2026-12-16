# ADR: rou3 for the dashboard route table

- **Status:** Accepted, 2026-12-16 (the entry in [docs/decisions.md](../decisions.md)).
- **Decision scope:** Adds one runtime dependency, `rou3` (1.0.0, MIT, no dependencies of its own). Changes how the dashboard routes (`/`, `/api/dashboard`, `/assets/**`) are matched. Two paths that were refused before are now answered (see Decision).

## Context

The HTTP server in `src/server/app.ts` matches its routes with a chain of `if` checks on the method and the path. Nearly all of them are exact paths. The only parameterised one is the dashboard asset path under `/assets/`, and its name is checked by `decodeDashboardAssetPath`, which has its own tests. The project prefers the Node standard library, and a runtime dependency needs an operator decision (see [docs/dependency-candidates.md](../dependency-candidates.md)).

## Decision

`rou3` is added as a runtime dependency, pinned to 1.0.0. It matches the dashboard routes through a small route table in `src/server/router.ts`, with rou3's own matching. Two consequences of that matching are accepted: `/api/dashboard/` (one trailing slash) is answered like `/api/dashboard`, and `/assets` without its slash reaches the asset check, which refuses it with 404 (after the status token check, as for any `/assets` path). The asset name check and the response code stay where they were.

## Alternatives

- **Keep the hand-written `if` chain.** No new package, and the dashboard routes are only three. Still the simplest option, and the one the project rules favour when no router is needed.
- **`find-my-way`** (9.10.2, MIT, three small dependencies). The matcher of Fastify, proven, but it brings three packages for the same job.
- **A framework (Express, Hono, Fastify, h3).** Each would replace the whole server, including the websocket upgrade, which the frameworks do not handle for us. Rejected as a rewrite, not a router change.

## Consequences

- The operator approves one more runtime package. It is checked by the `two_keys` security review, and merged by a human.
- Only the dashboard routes use the table. The other routes in `app.ts` stay hand-written. A later change could move them, but that is a separate decision.
- Upgrades of `rou3` need a new review, like any runtime package.
