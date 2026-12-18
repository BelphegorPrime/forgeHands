# AGENTS.md

ForgeHands is a bridge between a git forge (Forgejo, Gitea or GitLab) and OpenHands: a small Node.js 26 service in TypeScript, compiled by `tsc` into `dist/` and run by Node. The README is the specification: "How the loop works" and "Behaviour in detail" describe what the code must do. Read the section for the behaviour you change before you touch it.

For a quick operational reference, start at the [OKF knowledge index](knowledge/index.md). After editing files under `knowledge/`, regenerate and commit the inventory with `node tools/okf-inventory.mjs --write`.

## Rules of the project

- **Prefer Node's standard library.** Use the existing runtime dependencies only where required; the service container reuses TSyringe. Prefer Node's standard library (`fetch`, `node:crypto`, `node:test`, `node:fs`). A feature that seems to need a package gets written by hand, small, such as the glob matcher in `src/utils/glob.ts`.
- **Compiled, typed TypeScript.** `tsc` compiles `src/` to `dist/` in the Docker builder stage and for the tests; Node runs the compiled output, not the sources (see [docs/adr/dependency-injection-autowiring.md](docs/adr/dependency-injection-autowiring.md)). Use `type`, `interface` and plain classes, and keep the `.ts` extension in imports. Decorators are used only for the container (`@injectable()`, `@inject()`). Enums and namespaces stay out of the code. Tests import the compiled backend through `#src/*.js`; a test file itself stays type-stripped and has no decorator syntax.
- **Dependencies come from the container.** Classes that the application builds are `@injectable()` and receive their collaborators through the constructor. Only the composition root in `src/runtime/` creates a container or resolves from it. A value that is not a class is registered under a typed `Token<T>`, never an unchecked cast. A service that holds a resource implements `dispose()`, and the composition root disposes it at shutdown.
- **Policy lives in operator-owned ForgeHands configuration, never in the repository it acts on.** Routes, limits, `MERGE_POLICY` and who may trigger come from environment settings or the trusted mounted config file. Do not mount that file from an agent checkout. Secrets stay in the environment.
- **Text from the forge is untrusted input.** Issue and pull request text, comments and bot changelogs go into prompts between markers and are labelled as data. Only `ALLOWED_SENDERS` (else the sender of the label) can steer an agent.
- **A human is mentioned only when one is needed** (`HUMAN_LOGIN`). Every new hand-over goes through `handOver` (`src/agent/handover.ts`, via `markForHuman`) or `remark`, so this stays in one place.
- **A `Forge` is one client for one git server, and it is the only way to reach a git server.** A `Forge` is implemented as `forgejo`, `gitea` or `gitlab` (the kind), in `src/forge/<name>/`, which also holds the provider-specific webhook normalizers. Every call to a git server, including the release-plan and hotfix reads that used to build raw paths, is a method of the `Forge` interface (`src/types/forge.ts`). The core, the release code and the services hold a `Forge`, or a set of them, and never branch on the kind or build a path. A capability one kind lacks is an optional method (`createIssue?`, `readFile?`): the core checks it is present and refuses where it is absent. Writes go through the transport, where `DRY_RUN` is enforced. Where to add a forge: CONTRIBUTING.md.
- **ForgeHands may run several `Forge` instances** (planned, epic #1412). Each instance has its own URL, credentials and webhook secret, and a repository is routed to the one instance that hosts it; the core addresses a repository by its instance, never by a kind.
- **Network calls are best effort.** A failed forge or OpenHands call is logged and the tick goes on. The ledger (`src/store/jobs.ts`) is the state that survives a restart, so anything that must outlive one belongs there.

## Code style

- Comments explain _why_ in one or two plain English sentences above the function or branch. The existing comments in `src/agent/dispatch.ts` set the tone.
- Functions take their collaborators (`fetch`, clock, logger, config) as parameters so tests can pass doubles. Follow that seam in new code instead of reaching for globals.
- Every new environment variable is validated in `src/config.ts` with a clear error message, typed in `src/types.ts` and documented in a README table and in `.env.example`.

## Tests

`npm run typecheck` and `npm test` both pass before a commit (Forgejo CI runs both, `.forgejo/workflows/ci.yaml`). Tests live in `test/*.test.ts` (`node:test`, run one file at a time) and drive the real code with fake forge and OpenHands APIs; see `fakeApi()` in `test/direct.test.ts`. A behaviour change comes with a test that names the behaviour in its title, in the style of the existing ones.

## Commits, pull requests, releases

- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`), subject in plain words about the behaviour ("look at a pull request's branch when a run on it ends"). The body says what went wrong or what was missing and why the change fixes it.
- One issue per branch (`feat/…`, `fix/…`, `docs/…`) and one pull request with `Closes #n`. The body covers behaviour and security implications.
- A behaviour change updates its README section in the same pull request.
- An API change (a route, a parameter, a status code, or a field of /status.json or /api/dashboard) updates openapi.yaml in the same pull request; the tests in test/openapi-*.test.ts check it.
- The primary repository is on Forgejo; GitHub is a push mirror that builds the image (`.github/workflows/ghcr.yml`). Branches and pull requests go to Forgejo only, since the mirror overwrites anything pushed to GitHub.
- A pull request that changes behaviour adds one entry per change under `## Unreleased` in `CHANGELOG.md` (Added, Changed or Fixed, one or two plain sentences, in the same pull request). The release renames that heading to the release's version: the RC proposal (`src/release/rc-proposal-files.ts`) does it itself and keeps the entries, and the maintainer does it by hand otherwise.
- Releases are a separate `chore: release vX.Y.Z` commit that bumps `package.json` and `package-lock.json` and adds the release's section to `CHANGELOG.md`, made by the maintainer. Feature branches leave the version alone. A change an operator has to act on also gets a section in `docs/UPGRADING.md`, written in the same pull request as the change, or in a pull request of its own when the change is a release's. A prerelease image is tagged without the leading `v` (`1.0.0-rc.1`), a final one with it (`v1.0.0`).

## Working unattended

Nobody answers questions while an agent runs. Take the most reasonable reading of the issue, record that reading and any open question in the pull request body, and say what you could not verify. When a reviewer asks for a change in a file outside the ticket's file list, say so in the pull request instead of working around it: the operator extends the ticket.

## Operator decisions

Read [docs/decisions.md](docs/decisions.md) before asking the operator anything: decisions recorded there are binding and are not asked again. New operator decisions are added there as short entries. A decision with real alternatives also gets an ADR in `docs/adr/` (see [docs/adr/README.md](docs/adr/README.md)), linked from its entry. Superseded entries are removed from `docs/decisions.md`.
