# ADR: Autowiring container with a build step

- **Status:** Accepted (operator decision, 2026-12-16, see [docs/decisions.md](../decisions.md)). Supersedes [Dependency injection container (tsyringe)](dependency-injection-container.md).
- **Decision scope:** Changes the build and the runtime start, the TypeScript rules, and the use of the container across the whole application. Changes no ForgeHands behaviour: the same services run, built differently.

## Context

The container of 2026-12-14 is token- and factory-based and was kept erasable on purpose, because Node 26 runs TypeScript by type stripping and cannot run decorators. Under that rule every registration is written by hand, and the dispatcher still builds about 41 collaborators itself with `new` (`src/agent/dispatch.ts`, `src/agent/composition.ts`). The planned split (decision of 2026-12-14) needs a place where each service gets its ports, and multi-instance forges (epic #1412) need one scope per forge instance.

Three gaps remain with the current container:

- `resolve<T>(token)` is an unchecked type assertion. A wrong registration compiles and fails only at run time, if at all.
- Nothing shuts services down. `src/index.ts` stops the dispatcher, the server and the log file one by one.
- Constructor parameters cannot be injected, so every class needs a factory that lists its dependencies by hand.

Autowiring needs decorators and emitted parameter types. Node cannot strip them, so the backend needs a compile step. The Docker image already has a builder stage (`Dockerfile`) that runs the typecheck; it can emit the compiled output as well.

## Decision

- **Build step.** `tsc` compiles `src/` to `dist/` in the Docker builder stage. The runtime stage copies only the compiled output and the production dependencies, and runs `node dist/index.js`. No bundler and no further package: the compiler is the TypeScript package already in `devDependencies`.
- **Decorators and metadata.** `tsconfig` enables `experimentalDecorators` and `emitDecoratorMetadata`, the legacy form that tsyringe reads (`reflect-metadata`). Classes that the container builds carry `@injectable()`, and their constructor parameters are injected by type. A parameter that is not a class is injected with `@inject(token)`.
- **Tests run on the build.** Decorated classes cannot be stripped at run time, and a decorated class pulls in its imports, so `npm test` runs the compiled tests from `dist/`. The test script compiles first.
- **Typed tokens.** A value that is not a class is registered under a token that carries its type, `Token<T>`. `resolve` takes a `Token<T>` and returns `T` without an assertion. Classes are their own tokens.
- **Disposal.** A service that holds a resource (a timer, a file, a socket, a span exporter) implements `dispose(): void | Promise<void>`. The scope tracks every resolved service that has one, and `dispose()` calls them in reverse resolution order. Each disposer is best effort: a failure is logged and the rest go on, as network calls do.
- **Scopes.** The root scope builds the application. Child scopes isolate the AI services, each Forge instance (epic #1412) and the standalone stores. A child scope disposes its own services.
- **Where the container may be used.** The application composes through the container, so any file under `src/` may import `tsyringe` for `@injectable()` and `@inject()`. Only the composition root (`src/runtime/`) creates a container, resolves from it, or registers services. `test/architecture-ratchet.test.ts` enforces this.
- **Erasable syntax is not required any more.** `erasableSyntaxOnly` is removed so that the compiler can emit decorators and parameter properties. The rule of plain classes, `type`, `interface` and the `.ts` import extension is kept in the code style, so the change is about what the compiler accepts, not about how the code is written.

## Known limits

- TypeScript cannot check that the parameter type of an `@inject(token)` parameter matches the type of the token. The composition root resolves every token once at start, so a wrong pairing fails at start, not in production.
- The compiler and the test run take longer than stripping did. The image build is the only place that installs the development dependencies.

## Alternatives

- **Keep the factory-only container and hand-wired composition.** It is erasable and needs no build. It keeps the three gaps above, and every new service needs its own wiring code.
- **Decorators with type stripping.** Not possible: Node 26 does not strip decorators.
- **A bundler (esbuild, SWC, tsx).** It would be a new package, so it needs its own decision and the `two_keys` review. `tsc` already exists in the project and emits what Node needs.
- **Another container (InversifyJS, Awilix).** InversifyJS also needs `reflect-metadata` and is larger. Awilix has no autowiring by decorator and no typed tokens by default. tsyringe is already approved, so it is kept.

## Consequences

- The start command changes from `node src/index.ts` to the compiled entry point. Operators who run `node --env-file=.env src/index.ts` (README) must run `npm run build` first. `docs/UPGRADING.md` says so in the same pull request as the change.
- `npm test` builds before it runs. The `pretest` step that builds the dashboard stays.
- `tsconfig.json` gets the decorator options and loses `erasableSyntaxOnly`. A separate build configuration emits `dist/` and excludes `ui/`.
- The Docker runtime stage no longer contains `src/`. The image is built and checked in the same builder stage.
- The rule in `AGENTS.md` about erasable TypeScript and the zero-build start changes with this ADR, and the README sections about the start and the build change with the implementation.
- A change of `tsyringe` or `reflect-metadata` still needs the `two_keys` security review and a human merge.
