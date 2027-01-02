# Decisions

Binding operator decisions. Agents read this before asking the operator; a question answered here is not asked again. Newest first. A decision with alternatives and consequences links its ADR in [docs/adr/](adr/README.md). Superseded entries are removed.

## Logical factories are budget groups, not tenants (2027-01-02, #1619)

An opt-in list groups repositories into factories with their own limits for parallel runs and starts per hour, within the global limits. A run counts against the factory it started in. Job keys stay as they are, and users and their rights are not separated. See [the ADR](adr/logical-factories.md).

## Workflows are defined in the trusted config file, and nothing runs them yet (2027-01-02, #177)

An opt-in `workflows` section describes stages of existing routes and built-in checks. It is validated and compiled at the start and cannot set CI, merge, hold, reviewer or quota policy. An executor needs the open questions at the end of the ADR decided first. See [the ADR](adr/workflow-schema.md).

## The audit chain is anchored in a Forgejo repository, without a signature (2027-01-02, #1621)

ForgeHands writes the newest audit link once an hour to a separate repository, with an account of its own that the agents cannot use. Checkpoints are not signed: the key would sit next to the ledger it protects. See [the ADR](adr/audit-anchor.md).

## No OIDC; static scoped roles when somebody needs them (2027-01-02, #1622)

The control API keeps its bearer tokens, and no identity provider is connected. Static roles with narrower rights are built when a second person or a script with limited rights needs access. Until then #1622 stays open and is not started.

## AGENTS.md maintenance starts without an agent (2027-01-02, #1615)

The first stage is a weekly check without a model run: one ticket for the files, links and npm scripts that `AGENTS.md` names and the repository does not have. An agent that proposes the correction comes as a second stage. It may only replace a reported name by another one, never reword a line, and a human merges its draft.

## The first workflow check is the documentation comparison, and it only reports (2027-01-02, #1620)

A factory profile can select the built-in check `documentation-drift`. It runs on every green commit of a pull request, has a time limit and never blocks a merge. Whether a check may block one is a separate decision.

## A factory profile may only tighten the review rules (2027-01-02, #1618)

A factory profile may lower the number of follow-up rounds and require an OK of the security review for every merge. It cannot loosen a review rule or release a guard.

## A factory profile lists its allowed tiers (2027-01-02, #1618)

A factory profile carries `allowed_tiers`, a list of the tiers its repositories may use, instead of one `tier`. A repository may narrow the list, never extend it. Tiers have no order, so there is no "cheaper" or "stronger" check. A route of another tier is held, not moved to an allowed one.

## Repository credentials start on the single instance `default` (2027-01-02, #1609)

Credential isolation per repository and role is delivered now for the one configured forge instance `default`; it does not wait for routing across several instances. The operator binds each enrolled repository to its instance explicitly in the trusted config file. A missing, ambiguous, unknown or non-default binding is held before any broker or OpenHands call. Repositories that are not enrolled are unchanged, and no production repository is enrolled by this decision.

## Epic #18 closes after one replay test (2027-01-02, #18)

The base branch per ticket is implemented. What is missing is a replay test that a ticket with a base directive ends in a pull request against that branch. The epic closes when that test is merged and the epic review finds nothing else; its criteria stay as they are. The release and hotfix tickets #19 to #24 stay parked until the operator needs them.

## One scope extension per ticket (2027-01-02, #79)

A ticket gets at most one scope extension. Every further request goes to a human, also one from the worker that the approval restarted. This replaces the behaviour of PR #1716, which treated that worker's request as a first request again.

## The themed release plan starts by signed comment, not by label; selection is a signed comment too (2026-12-21, #1699)

A themed release plan starts with a signed `/forgehands plan propose` comment on an open Forgejo issue, and features are approved with a signed `/forgehands plan select <digest> <ids>` comment. The `ai:release-plan` and `ai:plan` labels and the `/plan go` text of epic #17 are not used for these steps. The code already works this way and is covered by tests; the labels would need a second intake path with its own authorization. The operator confirmed this on 2027-01-02. The epic and sub-tickets #22 and #23 still name the label and `/plan go` and are to be updated by a human.

## A breaking feature on a minor plan proposes the next major (2026-12-21, #1699)

A plan that selects a breaking feature on a minor target does not block. Its release ticket and milestone carry the next major version (for example `2.0.0` for a `1.4.0` request), marked as a proposal. The operator's requested version stays in the plan request. The check looks at the planner's `breaking` flag of the selected features, not at commit messages; a commit-message scan (`!` or `BREAKING CHANGE`) is not implemented.

## ForgeHands does not deploy at present (2026-12-21, #160, #161, #1558, #1559, #1562, #1563)

ForgeHands does not deploy at present. The GitOps tickets are closed and are not in the backlog: the proposal flow, the outcome reading, the operator protections of the deployment repository and the bridge credentials. ForgeHands keeps no Komodo secret and no rollout right. Reopen only if the operator changes this decision. The backlog now focuses on hardening ForgeHands itself, inside and outside.

## Ticket #1166 stays shelved until its implementation is approved (2026-12-21, #1166)

No classification tickets and no `ai:ready` labels for the shadow classification yet. The ticket is low priority and asks for no implementation. The reuse rule of the 2026-12-13 comment stays: the existing `DecisionClient` from `createAiServices().decisions`, no second connector.

## Watchdog: `ai:needs-human` is the only automatic human block for worker tickets (2026-12-21, #1449)

The stall detection and `TICKET_STALL_MINUTES` stay. The configurable `ai:needs-human` threshold is the one automatic human block for worker tickets. A `ai:blocked` or `ai:hold` set by hand is never removed or replaced by the watchdog. The second stall no longer sets `ai:blocked` by itself.

## An unknown executed model is reported as unknown, the family policy is off by default (2026-12-21, #1614)

The reviewer family check reads only an attempt-bound field of the own, authenticated OpenHands API. Where the deployed version does not provide one, the origin is "unknown": `preferred` reports it, `required` holds the run. The policy `off`, `preferred` or `required` is set by the operator and is `off` by default. A gateway response, a header, a requested alias or a provider name is never proof.

## Epic #215 closes; the three red tests become their own bug ticket (2026-12-21, #215)

The scope work of #213, #519, #520 and #521 is done and the review's scope criteria are met. The `npm test` failures named in the last review did not reproduce on `master`, and the one remaining red check is the TypeScript environment problem of `forge-usage-tool`. The epic closes; the failing tests are tracked as their own ticket.

## No isolated Forgejo instance for live acceptance (2026-12-18, #1513, #445)

The operator decided that no isolated or disposable Forgejo instance exists and none will be created. #1513 (the writable disposable fixture) is therefore not a prerequisite that can be met. The live acceptance steps that needed such an instance are not run and stay recorded as not verified live: the live smoke steps of #445, the live steps of #446 to #449, #463, #465, #466 and #467, and the isolated release acceptance run of epic #3 (#98, #1378). How those steps are verified instead is the operator's decision and is not yet recorded.

## GitHub is a full forge kind, mirror of the Forgejo source (2026-12-18)

The operator chose option 3 of [the ADR](adr/github-forge.md): `github` becomes a routable forge kind in `FORGES` with a full `Forge` implementation (`src/forge/github/`). The Forgejo instance stays the source of truth, and the push mirror stays git only; issues and their state are not mirrored. The prototype that was read-only and not routable is superseded. Implementation starts in phases, each with its own pull request, as the ADR lists.

## rou3 is approved as a runtime dependency for the HTTP route table (2026-12-16)

The operator approves `rou3` (1.0.0, MIT, no runtime dependencies) as an exception to the zero-runtime-dependency rule. Every HTTP route of the server is matched through one route table (`src/server/app.ts`, `src/server/router.ts`), with rou3's own matching: a trailing slash is ignored, and a query string does not change the route. Changes to `package.json` and `package-lock.json` for this package require the `two_keys` security review and a human merge. The reasoning is in [docs/adr/route-table-rou3.md](adr/route-table-rou3.md).

## The decision inbox is built before its live fixture exists (2026-12-15, #1513, #445)

The operator releases #445 from its open prerequisite #1513 (a writable disposable Forgejo fixture). #445 and the chain after it (#446 to #449, #463, #465, #466, #467) are implemented against fake forge APIs. The live acceptance smoke steps of #445 are not run and stay open until a fixture exists; the operator records the result when one does. The steps of #446 to #449 that need an enabled staging service also stay open. The inbox remains opt-in (`DECISION_INBOX=1`).

## Cost is reported as token use per model; money is secondary (2026-12-15, #322, #1277)

ForgeHands does not calculate money. Tokens are the primary figure everywhere: the dashboard and the status snapshot show token counts, per model (the configured `agent.llm.model` of each attempt), and sorting and the "most expensive" ranking use tokens. Money is secondary. A reported cost is kept in the ledger only where it arrives with the token counts of the same LLM request or metrics read; ForgeHands adds no source, read or calculation for it. Where it is shown, it comes after the tokens and is never the headline or the sort key. The `$` columns and the "USD" wording from #322 and #1277 are dropped, and the README says so. A currency that the ledger reports is kept as reported, never converted or summed.

## The release path routes by instance; the wait for instance routing is over (2027-01-02, #1502)

Epic #1412 is closed, so the condition of the earlier entry (2026-12-15, #1481) is met. The release path (tag and release, artifact wait, deployment proposal) writes through the forge server that hosts the repository, chosen by the top-level `repositoryInstances` map. One configured server is used as before, from the flat settings and under the name `default`. With several, a missing, ambiguous or unknown entry refuses the release and never falls back to `default`, and a server whose client lacks a release call is refused too. A delivery belongs to the server whose own webhook secret verifies it; servers with one shared secret are refused at start. Only the release merges of a server other than the flat one are handled, and a failed deployment hand-over is written through its server. Other forge calls, the ordinary dispatcher path and the hotfix stage workflows are not routed yet. See the README, Release and hotfix tickets.

## Release tickets stay on Forgejo; the GitLab check is not part of epic #3 (2026-12-15, #1481)

The isolated GitLab preparation is not verified in epic #3. The release kind stays Forgejo until the release plan is generalised (decision of 2026-12-14). The operator check in `docs/e2e.md` for GitLab is not run for epic #3 and is removed from its gaps.

## #173 adds the dependency-blocker writer itself (2026-12-15, #1366)

The operator chose the option of extending #173's file list. #173 gets `src/types.ts`, `src/agent/dispatch.ts`, `src/agent/scheduler.ts` and `src/store/jobs.ts`, and adds the minimal writer of `Job.dependency_blockers` through `readDependencyBlockers` itself. #172 stays closed.

## The managed-epic closure by E2E proof is dropped (2026-12-15, #1043)

Closing an epic on proof from end-to-end tests is not part of the design, because an end-to-end result is never a gate. The tickets of that epic (#1043, #1044, #1045, #1260, #1262, #1263, #1264) are closed as superseded. Reviewer isolation for managed epics is dropped with them.

## No evaluation credentials for an isolated Decision provider (2026-12-15, #1306)

The operator declined to provide isolated access to a Decision endpoint for test purposes. The evaluation of #1167 does not go through #1306.

## Provider block release: a human change is detected and handed back, not prevented (2026-12-15, PR #1495 follow-up)

The forges have no compare-and-delete, so a human change between the read and the removal of a provider block's label cannot be prevented. ForgeHands re-reads the label history after the removal. A change by anyone else after the observed event puts the blocked label back and hands the ticket to a human, instead of requeuing the job. The residual window is accepted. See [docs/adr/provider-block-release-residual-risk.md](adr/provider-block-release-residual-risk.md).

## A Stable release needs the verified RC and green required checks, not a post-rollout end-to-end result (2026-12-15, #1494)

A Stable release needs a verified release candidate and green required checks on the merge commit. No end-to-end result is required after the rollout, and no operator rollout confirmation is read by the gate. The RC rollout observer and the old scenario suite are removed with the suite. The operator decided this on 2026-12-15, as the consequence of the end-to-end rule below.

## Only the end-to-end suite of the GitHub pipeline is an end-to-end test (2026-12-15, #9)

The old scenario suite (`src/e2e/`, its run route and its status) is removed. The end-to-end tests are the ones that run in the GitHub pipeline (`test/ci-e2e/run.sh`, run by `.github/workflows/ghcr.yml` against the built image). Nothing else is called an end-to-end test in code, docs or status. The removal is tracked in its own ticket; until it lands, the old suite is not extended.

## An end-to-end result is never a release gate (2026-12-15, #9)

A release is gated by the repository's own checks, as the label flow already does: `required_checks` in `RELEASE_REPOS` must be green at the merge commit. No end-to-end result is read, recorded or required for a release, final or hotfix. The final-version gate of #9 is dropped. The operator decided this on 2026-12-15.

## Releases are possible for every repository in RELEASE_REPOS (2026-12-15, #3)

The release flow is not limited to one repository. Each repository in `RELEASE_REPOS` can release through its label flow. No setting names ForgeHands' own repository, and a release never depends on another repository's suite.

## Hotfix tickets skip the staging gate (2026-12-15)

The operator accepts that a ticket hotfix (`RELEASE_TICKETS=1`, `HOTFIX_TICKET_LABEL`) is released on a merge with the required checks green and an authorized merger, without the staging workflow of `docs/e2e.md`. The operator judges the faster emergency path more correct than the staged one for urgent dependency bumps. The weaker protection is accepted knowingly. The pull request that carries the hotfix label must itself bring the version bump and the changelog section; ForgeHands does not write version numbers. Release candidates are not hotfixes and use the release label.

## The release label flow is the release design; the ai:release ticket flow is dropped (2026-12-15, #3)

A release or hotfix starts when a human merges a pull request that carries the `release` or `hotfix` label (`RELEASE_TICKETS=1`, see the README section "Release and hotfix tickets"). This replaces the `ai:release` ticket design of epic #3 (#4, #5, #6, #9, #13, #363, #364, #851, #852). Those tickets are closed as superseded. The label flow stays as it is. Still wanted on top of it, as separate tickets: the wait for the artifact and the deployment proposal (#8), and the end-to-end result and acceptance (#98). Epic #3 closes when those are done or recorded as not needed. #850 (the dispatcher admission for `ai:release`) is closed as superseded too. Its code stays in `src/agent/release-flow.ts` until a separate ticket removes it. #9 stays open until #8 is done, because it depends on #8.

## A planner suggests a release with a comment and a label; a human starts it (2026-12-15)

A planner may suggest a release or hotfix on a ticket it judges a feature worth releasing. The suggestion is one comment with the reason, plus the `release-suggested` label. The planner never sets `release`, `hotfix` or another route label. Only a human merge of a pull request with the `release` or `hotfix` label starts a release. The suggestion uses the same profile as the `ai:plan` route. The `release-suggested` label is removed automatically when the release is tagged. Tracked in #1482.

## Release and hotfix tags are written by ForgeHands with the forge token (2026-12-15)

The operator chose Option A for the release and hotfix flow. A merge that ends a release or hotfix ticket makes ForgeHands itself create the tag and the forge release, in the repository the webhook event came from. The target is never taken from a payload or configuration field, and the repository must be in `ALLOWED_REPOS` and `RELEASE_REPOS`. The writes use the same forge token as the other calls to that forge (`FORGE_TOKEN`, or the instance's token in multi-instance mode). No separate tag token is introduced. The operator accepts that this token can now create tags and releases in every release repository, as it already can create and merge pull requests. The tag-only CI secret path (`FORGEHANDS_RC_TAG_TOKEN`) and the ForgeHands-repository RC workflows are superseded once the new flow replaces them. The mirror and the container image are optional per repository. The README, `openapi.yaml` and `docs/UPGRADING.md` follow when the flow is implemented.

## Webhook mode is removed (2026-12-15)

The operator decided to remove the webhook mode, the signed relay of issue events to an OpenHands Automation custom webhook. No known installation runs it. ForgeHands runs the direct mode only: `OPENHANDS_API_URL` is required, and `OPENHANDS_WEBHOOK_URL` or `OPENHANDS_WEBHOOK_SECRET` stop the start. The README, `.env.example`, `openapi.yaml` and `docs/UPGRADING.md` follow this decision.

## Dispatcher wrappers: tests call the owning service (2026-12-14, #1454)

The operator chose Option 1 for #1454: the forwarding methods and getters on the facade `Dispatcher` are deleted, and test files call the owning service directly (for example `dispatcher.ticketCleanup.deleteOld`). Only the call path changes; test assertions are unchanged. The facade keeps composition, the forge-event entries and the tick, as the issue says.
## Hotfix staging starts through the Forge with the configured token; GitHub prototype (2026-12-14, #1453)

The staging workflow start (`hotfix-stage-anchor.yaml`) goes through the `dispatchWorkflow` method of the forge, with the forge's configured token (`FORGE_TOKEN`), like the other hotfix calls. The separate staging token is removed. The operator accepts that the general token can also start the staging workflow. The host comes from the forge instance, not from a constant. Every release repository must carry the stage workflow: a repository without it refuses the start.

The merge checks read the source forge and the mirror through their forge instances. The metadata token is merged with `FORGE_TOKEN` (see the entry above). The GitHub prototype part of this entry is superseded by the entry on GitHub as a full forge.

## The reviewer metadata token may equal FORGE_TOKEN (2026-12-14, #1453)

The operator allows `EPIC_REVIEWER_METADATA_TOKEN` to be the same value as `FORGE_TOKEN`. The start-up guard that refused equal values is removed, and the README and `.env.example` say so. The operator accepts that the reviewer key lookup then runs with the general forge token. The rule that the metadata token must differ from every `key_secret` value stays. This supersedes the README rule of the same name.

## Hotfix calls go through the Forge with the configured token (2026-12-14)

The operator decided that a hotfix is a special kind of release. Its Forgejo calls (run and job reads for the stage and the approval, the stable-release witness, the forward-port pull request) go through `Forge` methods into the Forgejo client, with the configured forge token (`FORGE_TOKEN`), as the release plan does. The per-binding hotfix and operator tokens are no longer used for these calls. The operator accepts the security change: one credential reads and writes the release and hotfix paths, so the approval check no longer proves the operator's own token. Git protocol calls (clone, fetch, push) remain git operations; they take the configured access from the composition root, not from the Forge. The approval checks themselves (trigger user, inputs, the job) are unchanged.

## Several forge instances: config file, routing, ledger, identity (2026-12-14, #1412)

The operator wants several forge servers at once (epic #1412). The instance list lives in the trusted config file (the code is in master from 2026-12-14). Each instance has its own URL, token and webhook secret; secrets stay in the environment. A repository is routed to its instance by an explicit map in the config. Ledger keys include the instance name, so the same owner/repo on two servers never collides, and the single current instance is migrated as `default`. The agent login and the human login are per instance. Release routes are allowed only on forges that support them: Forgejo today; Gitea and GitLab may follow later as a feature. Every call to a git server goes through a `Forge` method, including the release-plan and hotfix reads (the `Forge` interface is widened with optional methods; option A). A `Forge` is one client for one server of one kind, and the core knows only `Forge`, never the kind. Release stays on the Forgejo kind until the release plan is generalised. AGENTS.md states this rule.

## Cron is ForgeHands' own parser; semver is not used; TZ sets the schedule zone (2026-12-14)

The operator does not adopt `semver` (release versions stay in `src/release/semver.ts`) and does not adopt `cron-parser` or `luxon`. Cron expressions are parsed by ForgeHands' own five-field parser in `src/schedule/cron.ts`, evaluated with `Intl` from the standard library. `TZ` (IANA name, UTC when unset) is the time zone of every schedule: the digest, the reminders and cron jobs. `NOTIFY_TIMEZONE` is removed: it is refused at start, and the digest uses `TZ` too (decided later the same day). These decisions supersede the approvals of `cron-parser`, `luxon` and `semver` from earlier in this file.
## picomatch approved; logger as a container service (2026-12-14)

The operator approves `picomatch` (4.0.7), without runtime dependencies, as an exception to the zero-runtime-dependency rule. It is used for the glob matching in `src/utils/glob.ts`. The logger is an in-house service in the service container in `src/runtime/services.ts`, not `pino`. It writes one JSON object per line and adds `trace_id` and `span_id` from the already approved `@opentelemetry/api`. Changes to `package.json` and `package-lock.json` for these packages require the `two_keys` security review and a human merge.

## Single ForgeHands instance for now (2026-12-14)

ForgeHands stays a single process with one file ledger (option 1). The PostgreSQL and multi-replica proposal in [docs/adr/optional-durable-scheduler.md](adr/optional-durable-scheduler.md) stays *Proposed* and is not scheduled. The service split does not depend on it.

## Runtime package zod approved, jose deferred (2026-12-14)

The operator approves `zod` (4.6.7, no runtime dependencies) for schema validation at the configuration and input boundaries, as an exception to the zero-runtime-dependency rule. `jose` is deferred: it is to be decided when backend and frontend communication is secured, and is not approved now. Logging does not use `pino`; the logger stays in-house on the approved `@opentelemetry/api` for trace correlation. Changes to `package.json` and `package-lock.json` for these packages require the `two_keys` security review and a human merge, as the OpenTelemetry packages do. The candidate list is in [docs/dependency-candidates.md](dependency-candidates.md).

## Service split as soon as possible (2026-12-14)

The split of the dispatcher into services (the plan of 2026-12-14, starting with the architecture ratchet test in `test/architecture-ratchet.test.ts`) is done as soon as possible and is not postponed behind roadmap phase 4. Every later move would add dependencies and more rework. This decision does not change the hold on the tickets of the previous entry.

## Autowiring container with a build step, typed tokens and disposal (2026-12-16)

The operator approves a build step for the backend: `tsc` compiles `src/` to `dist/` in the Docker builder stage, and the runtime image runs the compiled output. The erasable-only rule is lifted for this purpose. Decorators (`@injectable()`, `@inject()`) with `experimentalDecorators` and `emitDecoratorMetadata` are approved for autowiring with the already approved `tsyringe` (4.10.0) and `reflect-metadata` (0.2.2). No bundler and no other package comes with it. The container composes the whole application, not only `src/runtime/services.ts`; only the composition root creates or resolves from it. Every value resolved from the container has a typed token, so a wrong registration is a compile error and not an unchecked cast. Every service that holds a resource implements `dispose()`, and the scope disposes its services in reverse order at shutdown. The change of either package version still needs the `two_keys` security review and a human merge. The reasoning is in [docs/adr/dependency-injection-autowiring.md](adr/dependency-injection-autowiring.md), which replaces the container ADR of 2026-12-14.

## Official OpenTelemetry packages only (2026-12-09, #780)

The [operator decision on #780](https://git.szb.marcel.codes/marcel/forgeHands/issues/780#issuecomment-34031) makes an exception to the zero-runtime-dependency rule for the official OpenTelemetry API, trace SDK, resources and OTLP trace exporter. Load the SDK only when tracing is enabled. With tracing off, ForgeHands sends no telemetry. Changes to `package.json` and `package-lock.json` require the existing `two_keys` security review and a human merge.

## Run history: digests in the workspace, not transcripts (2026-12-07, #502)

Agents read compact, redacted digests of earlier runs from files that ForgeHands writes under `WORKSPACE_DIR/.forgehands/history/` (variant a). No full transcripts, no new token or endpoint; agents keep having no OpenHands API key.

## Open dependencies keep a ticket waiting (2026-12-06, #315)

A ticket with a known open dependency keeps waiting and starts automatically when the last blocker closes; the guard is checked again just before the worker starts. `ai:escalate` is for scope gaps in the ticket body only.

## Phase 1 does not wait for the Phase 3 workflow engine (2026-12-06, #183, #188)

#188 (audit trail, replay) ships with current routing and run provenance and leaves workflow revision and stage unset; #183 (risk gates) uses existing mechanisms (exact-head named CI checks, the independent security review, the human hand-off) and stays advisory, with no existing merge guard relaxed. Workflow-specific parts follow with #177/#178.

## #175 owns the shared decision contract (2026-12-06, #175, #162)

The first #175 sub-issue defines the typed decision request/result types; #162 depends on #175 and reuses them.

## Project bootstrap uses a dedicated provisioning identity (2026-12-06, #155)

Repositories are created and seeded by a dedicated provisioning account with its own least-privilege token, limited to approved namespaces and available only to the provisioning service; never an agent token. The operator sets it up when that work starts.

## Tickets held until roadmap phase 4 (2026-12-01, #168, #169, #172, #173, #174)

Held until roadmap phase 4 (order agreed 2026-12-01). The `ai:ready` label comes back when phase 4 starts.

## Release gating and artifact verification (2026-12-01, #3, #8)

A release needs an explicit operator-authorized trigger, separate from ordinary merges; coding agents never get publication credentials. Versions follow SemVer with the prerelease identifier and tag pattern of `RELEASE_REPOS`. Artifacts are verified by exact version or tag and immutable digest (or npm integrity); missing, mismatched or unverified artifacts block downstream deployment. Repositories without `RELEASE_REPOS` are unaffected and a dry run performs no writes.

## Clone failure at the end of an error run is an infrastructure retry (2026-12-01, #92)

Such a clone failure is `infra_retry` (`infra_failures.clone`, backoff of `INFRA_RETRY_DELAYS_MS`), not `clone_retries` and not an error retry. The clone breaker still counts it once per conversation. A run that finishes and hands back with a clone comment keeps `clone_retries` until a follow-up unifies the two paths.

## Provider failures are infrastructure, not quota (2026-12-01, #92)

`LLMServiceUnavailableError`, `BadGatewayError` and `LLMTimeoutError` without a rate-limit signal are provider failures with the infrastructure backoff. Only errors that state a rate limit (or carry `retry_after` or a reset time) keep the quota hold and `QUOTA_GIVE_UP_HOURS`.

## Transport byte cap is signature only for now (2026-12-02, #224, #300)

#224 adds the optional `maxBytes` parameter to the Forge and Transport signatures only. Runtime enforcement and overflow tests are deferred to the adapter tickets.

## Git global config is cleaned, not hand-edited (2026-12-02, #269)

A URL rewrite that an agent wrote into the shared Git global config broke clone. Global Git config lives in a host folder that `git-config-guard` cleans every minute: give credentials per command.

## CONTROL_TOKEN is staged outside AGENT_SECRETS (2026-12-02, #263)

The ForgeHands control bearer `CONTROL_TOKEN` is staged in Infisical, is not in `AGENT_SECRETS` and is not reused from another credential. Injection into the forgehands service waits for the first release that contains #105; the post-rollout check is tracked on epic #103.

## OpenHands API key stays away from agents (2026-12-02, #211, #277)

Agents get no OpenHands API key: with the backend key a run could read and steer other conversations. E2E quiescence is verified against the fake OpenHands API of the replay harness; the live check is done by the operator at rollout.

## Open pull requests of closed tickets are closed (2026-12-17, #1540)

A CI event of an agent pull request whose ticket is closed starts no run and closes the pull request (comment first, branch kept), so the factory cleans up after itself. On by default; `CLOSE_PULL_ON_CLOSED_TICKET=0` keeps the pull request open. Epic reviews are excluded, since their ticket is closed by design.

## Merged agent branches are deleted by a sweep, off by default (2026-12-17)

The branch of a merged agent pull request (`ai/issue-<n>`, `ai/revert-<n>`) is deleted by a periodic sweep, also for merges by a human. `BRANCH_CLEANUP_MINUTES` defaults to `0`, so operators opt in; the suggested value is `60`. Closed, unmerged pull requests keep their branch, because their work only lives there.
