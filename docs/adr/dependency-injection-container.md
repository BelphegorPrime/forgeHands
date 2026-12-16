# ADR: Dependency injection container (tsyringe)

- **Status:** Superseded by [Autowiring container with a build step](dependency-injection-autowiring.md) (operator decision, 2026-12-16). This was accepted on 2026-12-14 and described the token- and factory-only container.
- **Decision scope:** Which package composes the services, where it is allowed, and how it is used. This ADR changes no runtime behaviour; it records the container that `src/runtime/services.ts` already uses.

## Context

ForgeHands is a single Node.js process. Its dispatcher currently builds most of its collaborators itself, in field initialisers (`src/agent/dispatch.ts`, the Merger, Reminder, Workspace, ReviewSweep, RunWatcher, Scheduler and DeliveryCheck). Each collaborator then holds the whole dispatcher as its `host`. That makes the services hard to test in isolation and hard to move. The planned split into services (see the decision of 2026-12-14) needs one place where the services are built and where each one receives only the ports it uses.

The project rule is zero runtime dependencies, with Node's standard library preferred (AGENTS.md). Until now the one exception was the OpenTelemetry packages (decision of 2026-12-09). `tsyringe` is already in `package.json` and `src/runtime/services.ts` uses it, but the choice was never recorded.

## Decision

- `tsyringe` (4.10.0) and `reflect-metadata` (0.2.2) are runtime dependencies, as the second exception to the zero-dependency rule. Nothing else falls under this exception.
- The container is the composition root. `src/runtime/services.ts` creates a root container, registers each service under a symbol token with a factory, and builds child scopes for isolated groups (the AI services, the standalone stores). Collaborators take their dependencies as constructor or function parameters, as AGENTS.md asks; they do not look them up globally.
- Registrations are token- and factory-based. The code uses no decorators (`@injectable`, `@inject`), so it stays erasable TypeScript (`erasableSyntaxOnly`) and Node can run it without a build step.
- Only `src/runtime/services.ts` imports `tsyringe` and `reflect-metadata`. Modules that need a service receive it as a parameter, so they do not depend on the container.

## Consequences

- The runtime rule now has two named exceptions. A future package needs its own decision; it does not follow from this one.
- A change of the `tsyringe` or `reflect-metadata` version changes `package.json` and `package-lock.json`. Those need the `two_keys` security review and a human merge, as for the OpenTelemetry packages.
- Tests build services through the same composition or with fake collaborators, so a test does not need the container.
- The architecture ratchet test (`test/architecture-ratchet.test.ts`) keeps the boundaries that the split relies on. It does not check the container itself.

## Alternatives

- **Hand-wired composition in `src/index.ts`**, the state before the container. It works for a few services. It does not scale to the split, where every service needs ports from several others, and it keeps the dispatcher as the place that builds everything.
- **Node's standard library alone**, with factories written by hand. This is possible and would remove the exception. The cost is that every new service needs its own wiring code, and the composition root grows with each one. The operator approved the container exception instead.
