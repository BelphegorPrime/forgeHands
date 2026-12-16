# Runtime dependency candidates

Packages that would replace hand-written code, with the operator's status for each. Only an entry in [docs/decisions.md](decisions.md) makes a package allowed. Adding one to `package.json` or `package-lock.json` needs the `two_keys` security review and a human merge.

Versions and dependencies come from the npm registry (checked 2026-12-14). "No runtime deps" means the registry metadata lists no `dependencies` for that version.

## Status

| Package | Version | Licence | Runtime deps | Replaces or enables | Status |
| --- | --- | --- | --- | --- | --- |
| `zod` | 4.6.7 | MIT | none | Config validation in `src/config.ts` and `src/config-decoders.ts`; typed boundary schemas | **Approved** (2026-12-14) |
| `cron-parser` | 5.10.7 | MIT | `luxon` 3.x | Cron expressions in `src/agent/recurring.ts` | **Approved** with `luxon` (2026-12-14) |
| `jose` | 6.3.1 | MIT | none | Backend and frontend API authentication (JWT) | **Deferred** until the API security work starts (2026-12-14) |
| `rou3` | 1.0.0 | MIT | none | Route table of every HTTP route in `src/server/router.ts` | **Approved** (2026-12-16), see [docs/adr/route-table-rou3.md](adr/route-table-rou3.md) |
| `picomatch` | 4.0.7 | MIT | none | `src/utils/glob.ts` | **Approved** (2026-12-14) |
| `semver` | 7.8.6 | ISC | none | Version and prerelease handling in `src/release/` | **Approved** (2026-12-14) |
| `pino` | 10.4.0 | MIT | 10 packages | Logging | **Not pursued**, see below |

## Notes

### zod

- One schema gives the type and the runtime check. That removes hand-written decoders and keeps input shapes in one place.
- Constraint: every new environment variable needs a clear error message (AGENTS.md). Zod messages must be customised per field.
- The migration of `src/config-decoders.ts` must be behaviour-neutral; the existing tests must pass unchanged.

### cron-parser and luxon

- `luxon` is the time-zone handling that `cron-parser` needs. It is approved together with `cron-parser`, not as a separate package.

### jose

- Deferred. It is the planned package for JWT checks between backend and frontend. Its decision comes with the API security work.

### Logging: no pino, in-house logger instead

- pino has no OpenTelemetry support built in. Its OpenTelemetry helpers are separate packages: `@opentelemetry/instrumentation-pino` adds trace IDs to log lines, and `pino-opentelemetry-transport` ships logs over OTLP. Log export is not covered by the current OpenTelemetry approval (traces only), and pino brings 10 runtime packages.
- Better fit: a small logger in `src/` that writes one JSON object per line, takes the logger as a parameter (the existing seam), and adds `trace_id` and `span_id` from `trace.getActiveSpan()` of the already approved `@opentelemetry/api`. It needs no new package, and it correlates logs with traces without a log exporter.
- Decision needed later, separately: OTLP log export. That needs its own operator decision.

## Still open

- `jose`: deferred, see above.
- Log export over OTLP: needs its own operator decision.
