# ADR: Workflow definitions in the trusted config file, compiled at startup and run by nothing yet

- **Status:** Accepted, 2027-01-02 (the entry in [docs/decisions.md](../decisions.md)). The open decisions at the end are not part of it.
- **Decision scope:** Adds an opt-in `workflows` section to the trusted config file (ticket #177). It is validated and compiled at startup, and it is read by a read-only diagnostic. No stage runs, no route, event, label or policy changes, and a file without the section behaves as before.

## Context

ForgeHands starts work from labels: each `LABEL_ROUTES` entry is one agent route with its profile, tier and limits, and event routes (`ci_failure`, `ci_success`, `conflict`, `epic_done`, `main_red`, `release`, `sensitive_review`) start work on forge events. A planned workflow engine needs a way to say "plan, then fix, then check" with its gates, and it must not be able to change the policy that already guards merges. The existing policy lives in the trusted mounted config file (`FORGEHANDS_CONFIG_FILE`, see [docs/configuration.md](../configuration.md)), which the factory profiles (#1618) and the workflow checks (#1620) already use. Repository, issue and agent text is untrusted input (AGENTS.md).

The ticket's dependency #187 changes the OpenHands and dispatch call sites in parallel. This schema needs none of them.

## Decision

1. **Where it lives.** A top-level `workflows:` section of the trusted config file, read as one section by its own parser (`src/runtime/config/workflows.ts`), like `factory_profiles`. It has no environment name, so a leftover variable cannot supply it. It is restart-only: a live edit is refused and the previous settings stay, as for factory profiles. No second file is introduced.
2. **Shape (version 1).** `version: 1` and `definitions`, a list of up to 20 workflows. A workflow has an `id`, an integer `version`, a `trigger` with one `label`, `repositories` (1 to 20, each in `ALLOWED_REPOS`), `on_failure: human`, and `stages` (1 to 12). A stage has an `id`, exactly one of `route` (a `LABEL_ROUTES` entry) or `check` (a registered workflow check with its version), `depends_on` (up to 4 stage ids), `timeout_minutes` (1 to 1440, required) and `retries` (0 to 3, default 0). The graph is a DAG: parallel stages are stages that do not depend on each other.
3. **Relation to LABEL_ROUTES.** The legacy routes are untouched. A workflow trigger may not carry a label that `LABEL_ROUTES` routes, because both would start for one event. A stage may name only an `issue` or `pull_request` route, so an event route, a release route or a sensitive review route keeps its own gate and cannot be driven by a workflow.
4. **Relation to event routes and merge policy.** A workflow never replaces an event route, and no key of a workflow can set CI, merge, hold, reviewer, quota or allowed-sender policy. Such a key is refused by name. A `check` stage selects only a built-in check, which reports and never blocks, as in #1620.
5. **Legacy routes: a compatibility boundary, not a translation.** A file without `workflows` compiles to no plans: `config.workflows` is absent, the dispatch path reads nothing new, and `LABEL_ROUTES` keeps working exactly as before. A stage refers to its route by label and copies the route's settings into the compiled plan. Legacy routes are never rewritten into plans, so there is no second dispatch path to keep in step.
6. **Validation.** Startup (and a refused reload) stops with a message that names the definition and stage, never a value: a missing route or check, a route of another kind, a duplicate id, an ambiguous trigger (two workflows on one label, or a label that LABEL_ROUTES routes), a cycle (the stages on it are named), a self or unknown dependency, fan-out above 4 dependents, too many stages or workflows, retries or timeouts out of range, a repository outside `ALLOWED_REPOS`, an unknown field, a policy field, a field whose name suggests a secret, and a value that has the shape of a token or of template or shell syntax. The ids of workflows and stages are echoed only when they have the shape of an id; until then, the message gives the position in the list.
7. **Compilation and pinning.** Stages are put in execution order: among the ready stages the first declared goes first, so one graph has one order. Each workflow has a `revision`, the SHA-256 of its canonical plan: the trigger, the repositories, and each stage with the route settings (label, kind, tier, profile, iteration and budget limits) or the pinned check revision, its dependencies and its limits. A change to any of them gives another revision. Nothing executes a workflow yet, so nothing stores the revision. When the executor lands, a run records the id, version and revision it started with; that ledger field is added then, with the user it serves. A changed file is read at the next start.
8. **Diagnostics.** `node tools/explain-workflows.ts CONFIG_FILE` prints the compiled plans with their revisions. It reads the one file, uses the routes and allowed repositories of that file, asks no server and starts nothing. There is no API route, so `openapi.yaml` does not change.

## Alternatives

- **A separate workflow file.** It would be a second operator-owned home beside the trusted file, with its own mount, reload and trust rules. Rejected: the trusted file already holds the operator's policy, and the ticket asks for no second home without a reason.
- **Workflow definitions inside `LABEL_ROUTES`.** It would overload a map that routes labels to profiles, and its entries are keyed by one label each, which cannot express stages. Rejected.
- **Translating legacy routes into one plan each.** It would make every existing label a workflow and put the legacy dispatch behind a new path. Rejected as speculative: the boundary by label keeps the existing path unchanged until a workflow asks for a stage.
- **A scripting or expression language for conditions.** Rejected by the ticket; the graph carries the dependencies and the retries are bounded.
- **A ledger field for the revision now.** Rejected: nothing executes a workflow, so there is no run to pin. The revision is computed and reported, and the field comes with its executor.
- **A hash of the raw YAML.** Rejected: whitespace and key order would change it. The canonical plan changes only when what runs changes.

## Consequences

- An install without the section is unchanged, and the tests check that `config.workflows` is absent.
- A definition that names a missing or wrong-kind route stops the start. The operator fixes the file and restarts.
- The limits (12 stages, fan-out 4, 3 retries, 1440 minutes, 20 workflows) are fixed in code for version 1. Raising one is a schema change.
- The ticket's files (`src/config.ts`, `src/agent/dispatch.ts`, `src/agent/scheduler.ts`) are not touched: the parser lives under `src/runtime/config/`.
- The operator has to decide the open questions below before an executor is built on this schema.

## Open decisions for the operator

- Whether a trigger may be more than a label (for example a pull request event). The schema allows one label only.
- Whether a `check` stage may ever block. Today it reports only, as #1620 decided.
- Whether `on_failure` may offer another choice than `human`.
- Whether a workflow may name a repository that has no factory profile, and whether a factory's `allowed_tiers` must cover the tiers of its workflow routes.
- The limits above, and whether a run records its revision in the ledger (the field that pins a run).
