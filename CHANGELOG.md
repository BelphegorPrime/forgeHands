# Changelog

What changed in each release, from 0.4.0 on, taken from the commits. Behaviour that an operator has to act on is in [docs/UPGRADING.md](docs/UPGRADING.md).

## Unreleased

### Added

- **The audit timeline is hash-chained and can be verified offline.** Each new audit record links to the one before it with a SHA-256 link, and the ledger keeps the newest link as its head. `verifyAuditChain` reports an edited, deleted, reordered or truncated record as broken and reports records written before chaining as unverified; it writes nothing.
- **The audit chain can be anchored outside the ledger (off by default).** With `AUDIT_ANCHOR_REPO` and `AUDIT_ANCHOR_TOKEN` ForgeHands writes the newest link to a separate Forgejo or Gitea repository at most once an hour, and `node tools/verify-audit.ts jobs.json --anchors <clone>` detects a complete rewrite of the anchored records. Checkpoints hold no event content and are not signed.
- **The repository engineering contract is validated (schema only).** `.forgehands/contract.yaml` is read from a pinned base commit and checked against the operator floor, which it can only tighten; a candidate head cannot weaken the contract that governs its own review. The merge gate does not consult it yet.
- **A weekly check of AGENTS.md (off by default).** With `AGENTS_MD_CHECK=1` one ticket per repository names the files, links and npm scripts that `AGENTS.md` mentions and the repository does not have. No agent runs.
- **Factory profiles in the trusted config file (opt-in).** A `factory_profiles` section defines reusable, versioned limits and assigns them to repositories with allowlisted, tightening overrides; an unknown profile, check or override stops the start or refuses a reload. Runs of an assigned repository keep to the profile's allowed tiers, iteration limit, budget, concurrency and follow-up rounds, and store the profile's revision. A profile can require an OK of the security review for every merge. `tools/explain-factories.ts` prints the effective settings. A profile can select built-in workflow checks by id and version; the first one is `documentation-drift`, which comments like `DOCUMENTATION_DRIFT_REPORT` and blocks nothing.
- **An attributable scope approval extends the ticket and resumes the worker.** The decision of a finished approval run counts only as a fresh `Scope decision:` line from the worker's verified login for the exact requested paths; it adds them to the Files section once and queues the worker again, and every other outcome is handed to a human without a write.
- **Offline ticket catalog assessment.** `node tools/catalog-assess.ts` reads a reviewed evidence packet and one advisory suggestion from local files and reports whether a later accepted decision partially or fully supersedes an older ticket, with cited evidence kept apart from implementation status. It makes no forge call and changes no ticket.
- **A scope approval is queued once per request.** A pending scope request of a worker starts one dedicated run on `SPLIT_LABEL`, found again after a restart instead of queued twice; the run ends without a planner outcome, split or hand-over, and without a merge permission. Without a planner route the request is blocked and handed to a human.
- **A scope approval has its own prompt.** An internal scope approval run gets a prompt that quotes the requested paths as data and asks for one `Scope decision:` line; it has no planner or worker instructions, and a webhook cannot start one.
- **Reviewer model family policy (off by default).** `REVIEWER_FAMILY_POLICY` (`off`, `preferred` or `required`) decides whether the reviewer and the worker of a pull request must run on different model families. Only an attempt-bound field of the OpenHands API counts; until the deployed version provides one every attempt is `unknown`, which `preferred` reports and `required` holds.
- **The merge path applies the reviewer model family policy.** With `REVIEWER_FAMILY_POLICY=required`, an approved head whose reviewer and worker families are unknown or the same is held with one comment; `preferred` merges and says so in the merge comment. The default family source still reports every family as unknown.
- **The repository-role credential policy is read from the mounted file.** `openHands.repositoryCredentials` in `config.yaml` is decoded and validated at start, and an invalid policy stops the start with a message that names the entry and role, never a value. It is not read from the environment, it is restart-only, and dispatch does not use it yet.
- **A `reader` credential role for clone and read (opt-in).** `openHands.repositoryCredentials` accepts a `reader` role, kept apart from the worker, reviewer and managed reviewer identities: its value must be unique and must not be a publisher or control secret. Enrolled starts do not send it yet.
- **Rollout outcome of a deployment proposal.** With `gitops` set in `RELEASE_REPOS`, ForgeHands reads the merged deployment's commit status from the configured publisher and records success, failure, or only the merge (`configuration_merged`). A merge alone never counts as success.
- **Human blockers in the decision inbox.** With `DECISION_INBOX=1`, a ticket that waits for a human after a hand-back, and a pull request the watchdog found blocked, appear in `/api/decisions`, the status page and the Decisions page as read-only rows with no options. They never take an answer.
- **Labels created at start.** ForgeHands creates the labels its configuration names (route labels, blocked, hold, approved, changes and the other operator labels) on every repository in `ALLOWED_REPOS` when it starts. Labels that exist keep their colour and description; none are removed.
- **Risk rules rollout and rollback are documented.** [docs/UPGRADING.md](docs/UPGRADING.md) says how to move a repository from advisory to enforced risk rules, what each refusal means, and how to roll back, with the ledger backup. Nothing changes at runtime.
- **Workers and reviewers report missing files.** Issue workers and follow-up rounds post a `Needs files: <path> — <reason>` line when a file is missing from the ticket, and reviewers list such paths as a finding in their NOT OK verdict. A reviewer's list grants no scope, and a dependency bot's pull request gets neither request.
- **Scope request outcomes are counted.** `forgehands_scope_requests_total{outcome}` counts each committed `requested`, `extended` or `blocked` change of a worker's request for more ticket files, once per change; no path, issue, repository or reason is in a label.
- **A worker's ticket records its base branch at admission.** The branch its `Base:` line names (`release/X.Y`, or `vX.Y.Z` for that line) or else the default branch is stored on the job; a named branch the forge does not have, and an invalid `Base:` line, start no run.
- **Token comparison script.** `scripts/token-compare.mjs` compares the tokens per run kind of two date ranges from a saved `/status.json` or the ledger.

### Changed

- **A breaking themed-release selection proposes the next major.** A plan with `Breaking: yes` that selects a breaking feature on a minor target no longer stops with a block: its milestone, feature tickets and the release ticket carry the next major version, marked as a proposal. The commit messages are not scanned yet; the planner's breaking flag decides.
- **The dashboard WebSocket is capped and sends changes only.** `DASHBOARD_WS_MAX_CLIENTS` (default `50`, `1` to `1000`) limits the clients connected to `/dashboard/ws` at once; the next one is refused after the handshake with close code `1013`. A client gets a snapshot only when the status changed since the last one it was sent, checked every three seconds; the message format is unchanged.
- **The ticket watchdog calls the human with `ai:needs-human` only.** After `NEEDS_HUMAN_RUNS` (default 3) runs in a row end without a delivery, the ticket gets `NEEDS_HUMAN_LABEL` (default `ai:needs-human`), one comment and no more runs; the second stall no longer sets `ai:blocked`. The tickets are listed in `/status.json` as `needs_human`.
- **The status page and the dashboard send security headers.** Their HTML responses carry a `Content-Security-Policy` (`default-src 'self'`, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`; the status page's inline style moved to a stylesheet allowed by hash. JSON responses are unchanged.

- **A worker ticket over the size budget goes back to the planner before any run.** A ticket that lists more than 3 files in `Files` or more than 6 steps in `Steps` breaks the new ticket pre-flight rule 7: its comment names the count and it goes to `SPLIT_LABEL`, or to `NEEDS_HUMAN_LABEL` when it is already a slice of a split that reached `SPLIT_DEPTH`.

### Fixed

- **A held ticket no longer starts when its dependency closes.** The labels are read again right before a run on a ticket starts: `ai:hold`, `needs:operator` or an `ai:blocked` put on in the meantime keeps it in the queue until the label is off.
- **A revert merged into a release branch is seen.** A push to `release/<major>.<minor>` now reads the reverts merged into that same branch, so the merge they undid is counted as reverted and its ticket is reopened; a revert into the default branch is not read from a release push, and a release push closes no other ticket.
- **A queued decision retry is checked again before it starts.** A retry that was queued by an answer is refused at start when its issue gets `ai:hold`, its branch head moves, or its block is not the one its own hand-back comment names; the refused run waits and other queued tickets still start. The audit of a control answer is confirmed only by its exact text, not by its marker.
- **A decision answer is checked again after its forge reads.** A retry whose deadline passes, or whose hand-back job is replaced, while ForgeHands reads the branch and the issue is refused before it is written: an expired decision applies no option, and a replaced job is not resolved.
- **Answers to one decision are serialized and read the deadline again before they are written.** Two answers to the same decision ID now run one after the other, the second judged against the stored result, so a race can no longer write two options; an answer whose deadline passes during a forge check expires the decision instead of retrying it.
- **The log masks secrets inside message text.** A message, including the text of an error from the forge or OpenHands, passes through the same redaction as run comments, so a token or a `password=` pair in it is written as `[redacted]`; a normal message is unchanged.
- **AGENT_SECRETS refuses every server secret.** Only `CONTROL_TOKEN` was refused before. Now the start stops when `AGENT_SECRETS` names `STATUS_TOKEN`, `FORGE_WEBHOOK_SECRET`, `OPENHANDS_API_KEY` or another server secret, so no agent receives ForgeHands' own credentials. `FORGE_TOKEN` stays allowed.
- **The ledger and delivery store sync their temporary file before the rename.** A power loss could publish a new `jobs.json` whose contents had not reached the disk; the temporary file is now synced, then the directory, as the configuration file already was.
- **The previous ledger generation is kept as a `.bak` file, and a damaged ledger names it on start.** Before each save the replaced `jobs.json` or `deliveries.json` is copied to `<file>.bak`, so a corrupt file no longer leaves nothing to restore. A start that cannot read a ledger stops with a message that says how to restore the `.bak` copy by hand; nothing is restored automatically.
- **A worker run checks out its ticket's Base branch.** The run's prompt names the stored branch and tells the worker to check it out, branch from it and open the pull request against it; a ticket without a `Base:` line still works on the default branch.
- **A decision retry is refused when its recorded policy or run evidence does not match.** A retry of a decision written under another hand-back policy, or whose run reference names another head or run, is refused (`policy_changed`, `evidence_missing`, `evidence_mismatch`) before any forge call, with no audit comment and no queued run.

- **A decision retry is checked against the ledger run it was written for.** A retry whose recorded run is missing from the ledger, is not the failed hand-back of that issue, or has a different run generation is refused (`evidence_missing`, `evidence_mismatch`) before any forge call, with no audit comment and no queued run.

- **A competing decision answer is a conflict.** When two answers to the same decision race, the one that loses gets `409 conflict` instead of a generic `stale`, so the caller can tell it apart from an out-of-date version.
- **A risk hand-over wins over a missing named check.** In enforced risk mode a pull request whose migration proof failed, or that has another explicit human reason, goes to a human even when an ordinary required check is also missing; it used to wait with `risk_checks_missing`, which never reached the person. The missing check stays in the risk record, and a missing check alone still waits.
- **A decision retry is queued only for the failed run it names.** A retry accepted while its audit comment was still pending is checked against the ledger job again before it is requeued, so a replacement job that reuses the key is never requeued. A hand-back decision whose run cannot be verified now fails closed.

## 1.0.0-rc.10

### Added

- **GitHub as a full forge kind (`FORGE=github`).** ForgeHands reads and writes pull requests, reviews, comments, labels, issues and their dependencies on GitHub, and receives its webhooks at `/webhooks/github` (checked with `X-Hub-Signature-256`). Tags and releases, milestones, file reads and writes, workflow dispatch and reruns are available too. The hotfix checks and the release plan stay off there, because they read Forgejo's own records. Writes honour `DRY_RUN`. Setup is in the README's GitHub section. Existing installations change nothing.
- **Mounted YAML configuration.** Docker reads `/app/data/config.yaml`; if the file is absent, schema v1 is initialized from supported non-secret environment values and defaults. An existing file takes precedence, with environment fallback for omitted values. Mount the directory, keep credentials in environment variables, and see the [configuration guide](docs/configuration.md). Supported scheduler and run-history settings reload on save; invalid or restart-only edits keep the last valid settings active. The ledger moves to version 8; see [docs/UPGRADING.md](docs/UPGRADING.md).
- **Opt-in release automation for Forgejo.** A signed request can lead to a release proposal and draft PR. The protected tag step requires separate approval and green checks for the exact merged commit, including both image architectures. Publication is not enabled by upgrading. An optional isolated OpenHands profile can help draft release notes without a provider key in ForgeHands.
- **Hotfixes from the affected release line.** The opt-in workflow verifies the stable Git base, keeps unrelated master changes out, and separates patch publication and forward-porting to master.
- **Protected npm artifact verification.** Enrolled repositories can wait for an exact version, verify an independently pinned SHA-512 digest, and record durable proof. An optional deployment draft updates one configured pin only after separate approval.
- **Repository queues and operator controls.** Inspect queue order by repository and use guarded priority controls, scoped pause and drain, and expiring runtime limits when configured.
- **Run diagnostics.** Optional OTLP trace export, redacted run-history context, ticket usage summaries, and bounded review-risk evidence make runs easier to inspect.

### Changed

- **Deployment proposals record the verified artifact.** A release ticket's deployment proposal that ForgeHands creates or adopts keeps the verified artifact identity (`image@digest` or `package@version (integrity)`) beside its pull request. Ledger version 8 carries it; tickets from before the upgrade are not backfilled.

### Fixed

- A new dependency discovered during start preparation defers the worker without leaving an open start record.
- A cached self-dependency is removed only when a fresh, complete Forgejo dependency read proves it stale. Real and ambiguous dependencies are kept.
- Provider recovery uses a single trial per tier and does not clear manual ticket holds.
- **RC proposals accept an Unreleased section.** The proposal renames `## Unreleased` to the new version and keeps its entries, instead of refusing a changelog whose first heading is not the last release.

## 1.0.0-rc.9

### Added

- **Release and hotfix label flow (opt-in).** With `RELEASE_TICKETS=1`, a human merge of a pull request with the `release` or `hotfix` label creates the tag and the forge release for the version the merge carries, with the forge token. The changelog section comes from the commits since the last tag. With `artifact_check`, ForgeHands waits for the artifact and proposes the deployment pin as a pull request it never merges.
- **Optional exhaustion split depth cap.** In direct mode, `SPLIT_DEPTH` (0–10; default `0` is unlimited) counts ancestor exhaustion splits. When the cap is reached, ForgeHands sends the issue to a human and increments `forgehands_split_refused_total` instead of starting another planner.
- **Ledger v4.** Adds bounded risk explanations without backfill. Releases that read only through v3 refuse a v4 file; back up the ledger before upgrading.
- **Optional epic replan labels.** `EPIC_GAP_LABELS` lets operators limit automatic replans to epics with any matching label. An empty list leaves behavior unchanged. An otherwise eligible epic without a matching label goes to the human with its review gaps, without spending a replan.

- **Optional run history.** `RUN_HISTORY=1` saves compact, redacted summaries alongside the ledger. Capture is off by default. When enabled, summaries are retained for 90 days by default; `RUN_HISTORY_DAYS=0` keeps them indefinitely.
- **Optional run-history context and ticket snapshots.** Direct-mode issue workers can use a bounded, structured excerpt from a verified same-repository parent with `RUN_HISTORY_PARENT_CONTEXT=1`. With capture enabled, `RUN_HISTORY_TICKET_SNAPSHOT=1` also saves a private, redacted ticket snapshot; the snapshot is not sent to workers. Both options are off by default.
- **Dashboard detail pages.** The overview separates detailed views into dedicated pages.
- **Optional dispatch control.** Direct-mode operators can read, pause, drain, or resume dispatch scopes through the HTTP control API. It is disabled without a separate `CONTROL_TOKEN`; keep it behind private TLS ingress. Pausing and draining do not stop active runs.
- **Release preparation, not automatic publication.** Offline tools can classify committed changes, evaluate when to propose an RC, record a plan, and rehearse a tag decision. The opt-in Forgejo `/forgehands release` command records an authenticated receipt only; it does not start a release, create a tag, or publish an image.
- **Scope hand-backs on Forgejo.** A verified request for missing files is recorded without consuming a follow-up round; an unchanged PR discussion is not a push. ForgeHands does not yet extend the scope or restart the worker automatically.

### Fixed

- **Fallback after a silent model.** When a configured fallback is available, ForgeHands first confirms that the silent conversation has paused. A still-running conversation is not retried on another provider.
- **Planner dependency inheritance.** New sub-issues inherit only verified open dependencies in their own repository. An issue number from another repository is never treated as a local blocker.

- **Queue status.** Queued workers are no longer displayed as running.

### Release verification

- The image pipeline builds once, tests the exact image on AMD64 and ARM64 in [isolated end-to-end scenarios](docs/e2e.md#deterministic-github-ci-check), then publishes the same image if both pass. Startup no longer runs the old live E2E suite; remove `E2E_ON_START` from deployments.
- Before upgrading or tagging a candidate, review the [ledger backup and rollback notes](docs/UPGRADING.md#upgrading-to-ledger-version-4).

## 1.0.0-rc.7 (2026-12-07)

### Added

- **Label priorities.** `PRIORITY_LABELS` now orders queued work within a repository, after begun work and before the root ticket. A label counts only when `HUMAN_LOGIN` or `@control` added it, proven by a label-change delivery against a known snapshot; other setters are ignored and logged once. Setters stored by earlier versions are dropped on upgrade (except `@control`), so existing priority labels must be removed and added again.
- **Fallback while a provider is down.** When a run fails because the model provider of its tier is unavailable (`LLMServiceUnavailableError` and the other provider codes) and its route has `fallback_to`, ForgeHands holds that tier for 15 minutes like a quota hold and starts the job again at once on the fallback route, without spending an infrastructure retry (at most 8 times per job). New metric `forgehands_provider_fallbacks_total`.
- **Scheduling by root ticket.** A queued job stores the issue number of the root of its `Part of` chain, and the queue sorts by that root after begun work, so the sub-issues of an older epic go before those of a newer one. The setters of priority labels are recorded in the ledger.
- **Control records.** Scoped control decisions (hold, drain) are persisted in the ledger and drain snapshots are derived from them; the HTTP control API follows in a later release.
- **Ledger v3** with a validated, pruned `attempts` collection (per-attempt telemetry).
- **Early escalation.** A review that blames the ticket (`Ticket fault:`) or repeats the same blocking finding escalates instead of starting another round. A follow-up round that leaves the pull request head unchanged is not a delivery; `rounds_without_commit` appears in status and metrics.
- **Structured review evidence.** The reviewer names the reviewed head and each finding in a fixed form; mirrored verdicts are matched by that evidence, and a same-head re-review is evidenced and done once.
- **Release requests.** A release request is parsed from an issue title and body and resolved against the existing tags (SemVer); nothing publishes yet.
- **Forge adapters:** GitLab issue dependencies, an issue dependency method, shared knowledge read helpers, and response size caps for Forgejo and Gitea transports.
- **E2E recovery.** At startup, conversations of an interrupted end-to-end run are checked inactive and its unstarted jobs are dropped before recovery touches branches.
- Docs: a first-run guide for Docker and Forgejo, the ForgeHands logo, and a README synced with the current features.

### Fixed

- **A CI review no longer waits for a worker job that never started.** A worker job that waits on open issue dependencies no longer keeps a CI outcome back, so a pull request whose ticket waits for its own epic gets reviewed (#499).
- **One retry path for clone failures.** finished run that hands back clone failure now uses infrastructure retry (`infra_retry`, 10/30/80 minute backoff) like run that ends in error; `clone_retries` is read for old jobs and no longer written, and the constants `CLONE_RETRY_LIMIT` and `CLONE_RETRY_DELAY_MS` are no longer used for retry scheduling.

- Conflict rounds use `CONFLICT_ROUNDS` rather than `MAX_ROUNDS`, and the README documents the separate limit and blocked status.

- The shipped trusted prompt instructs the agent to run `export GIT_CONFIG_GLOBAL="$GIT_CONFIG_GLOBAL"` before any other command, making the per-conversation Git config available to later Git commands in the same persistent shell. Container-level cleanup limits rewrite persistence, not exposure before cleanup.
- End-to-end clone breaker coverage and operator documentation for its hold, recovery trial, handover alert, and transition metric.
- Token totals that OpenHands reports sparsely are parsed per observed key, with high-water marks across polls; status handles missing fields.
- Reviews: approvals in comments are observed in both verdict modes and without a merge policy; a re-review runs on the route that triggered it; review claims for the same head survive ledger pruning and restarts.
- Re-review workspaces get their own directory and are cleaned up.
- Conflict rounds: exhaustion is reported on its own, and a failed fix keeps its status while conflict rounds remain.
- Epic reviews: retries exhausted in older reviews no longer suppress a newer stall decision; infrastructure failures of an epic review stay out of the gap handling.
- Scope hand-backs insert their bullets before an open code fence.

## 1.0.0-rc.6 (2026-12-03)

### Fixed

- **Token counts.** OpenHands keeps the totals of a conversation in `accumulated_token_usage` and leaves the per-call list empty, so every run since about 2026-11-21 recorded 0 tokens. The totals are read again; a conversation without any report counts as unknown, not as 0.
- Conversation costs are parsed strictly, their growth persists across polls, and a replacement conversation starts a new cost baseline.
- Scope hand-backs: fenced requests and lists, indented fences and fences inside list items are handled.
- Synchronous dependency lookup failures are classified; an invalid GitLab project identity is rejected for links.

### Added

- **Scope hand-backs** are parsed from a worker's comment and can extend the declared file list of its ticket.

## 1.0.0-rc.5 (2026-12-02)

### Added

- **Token and cost usage per ticket** in `/status.json`: per run (`tokens`), per ticket and run kind (`usage`), and the ten most expensive open tickets (`expensive`).
- **Priority scheduling settings** (`PRIORITY_LABELS`, `PRIORITY_AGING_HOURS`, `PRIORITY_INHERIT`): validated and stored; they do not change the order yet.
- Release basics: SemVer parsing and ordering and tag pattern matching.
- Forge adapters: a paged issue inventory for Forgejo, `Issue.dependencyRepository` for linked issues, issue body updates on Forgejo, Gitea and GitLab, and a re-review marker on forge events.
- Infrastructure CI retry records in the ledger and sanitized attempt records.

### Fixed

- Conflict rounds are counted apart from fix rounds and capped by `CONFLICT_ROUNDS`, also in the branch refresher.
- A review that runs out of infrastructure retries reports the pull request as not checkable instead of a verdict; queued clone retries skip verdict handling; legacy clone retry counts are preserved.
- Re-review jobs for the same commit are allowed; native dependency blockers are classified.

### Changed

- Dependency updates (`lucide-react`, `tailwind-merge`, `@vitejs/plugin-react`).

## 1.0.0-rc.4 (2026-12-02)

The same code as 1.0.0-rc.3, released again because the 1.0.0-rc.3 image was not built (the version in `openapi.yaml` did not match the tag). The release command now bumps both.

## 1.0.0-rc.3 (2026-12-02, no image)

### Added

- **Infrastructure failures cost no round.** A classifier tells provider, clone and CI failures from code failures; they are retried with a bounded backoff, recorded in the ledger, counted in `forgehands_infra_failures_total` and shown in status.
- **The clone breaker** settles its half-open trial from the run outcome and detects clone failures from run comments.
- **`CONFLICT_ROUNDS`**, a limit of its own for conflict rounds.
- **Epic gaps:** `EPIC_GAP_REPLAN` defaults to 2 with narrower later replans while the gaps shrink, `EPIC_GAP_MAX_TICKETS`, and the replan progress on status; a later replan needs usable reviewer evidence.
- **OpenAPI:** `GET /openapi.yaml` without a token, shipped in the image, with a test that every served route is documented.
- Pull request body edits are normalized; tag names are read through the Forge interface.

### Changed

- Vite 8 and `@vitejs/plugin-react` 6; dependency updates.

## 1.0.0-rc.2 (2026-11-30)

### Added

- **The clone breaker.** Three confirmed clone failures in three conversations across at least two repositories within ten minutes hold every new start for ten minutes; then one half-open trial may start, and only a successful checkout closes the breaker. The state lives in the ledger (`meta.clone_breaker`), so a restart keeps the hold, the trial claim and the single notification of the incident. `/status`, `/status.json` (`clone_breaker`), the dashboard and the gauge `forgehands_clone_breaker_state` show it; `idle.reasons.clone_breaker` counts the held jobs.
- **Clone hand-backs.** A run that hands its ticket back with a confirmed clone failure is reported to the breaker and queued again instead of escalated or retried as an error. Only the agent's own comments count, on the ticket, on its pull request (when its head is verifiably in the same repository) or on a parent that names the ticket as a complete reference.
- **A Git global config per conversation.** Every start gets `GIT_CONFIG_GLOBAL` pointing at a file of its own outside the clone, so what one run writes with `git config --global` cannot reach another; a configured `GIT_CONFIG_GLOBAL` in `AGENT_SECRETS` is ignored.
- **A Git authentication rule in every prompt**, outside the untrusted blocks: authenticate per command, write no global URL rewrites, headers or credential helpers, and report a failed clone instead of changing the configuration.
- **Release settings** (`RELEASE_REPOS`, opt-in per repository): loaded and validated, including the artifact check and the deployment entry. Nothing acts on them yet; the release flow follows in later releases.

### Fixed

- A notification claim of the clone breaker counts only once the ledger holds it, and a trial the ledger did not persist is not admitted.
- Overlapping clone breaker transitions are counted once.
- Dashboard: the reason of a ticket waiting for a human is readable text (it broke into single letters), factory health cards keep their own height, the revert rate table is no longer cut, and the start time of a run stays on one line.

### Changed

- Forgejo is the primary repository; GitHub is a push mirror that builds the image. CI runs on Forgejo (`.forgejo/workflows/ci.yaml`).
- Dependency updates (Node.js image, `@types/node`, `@types/react`, `tailwind-merge`, `lucide-react`, `vite` 6.4.6, GitHub actions `checkout` and `setup-node` v7).

## 1.0.0-rc.1 (2026-11-26)

The first release under the versioning promise in the README ("Stability and versioning"): from here on, the environment variables, the ledger file, the webhook paths, the labels, branches and verdict lines on the forge, the metric names and `/status.json` change only in a major release.

### Removed

- `FORGEJO_URL`, `FORGEJO_TOKEN` and `FORGEJO_WEBHOOK_SECRET`: use `FORGE_URL`, `FORGE_TOKEN` and `FORGE_WEBHOOK_SECRET`, also in `AGENT_SECRETS`. The agents still receive `FORGEJO_URL` and `FORGEJO_TOKEN`.
- `HUMAN_REVIEW_ROUNDS`: a request for changes of `HUMAN_LOGIN` always starts a round.
- `HANDBACK_HANDLING`: a run that hands its ticket back by a comment is always handled as a hand-back.
- A start with one of these still set stops with a message that says what to set instead (see docs/UPGRADING.md).
- `TIER_WEEKLY_BUDGETS` (removed in 0.4.0) is no longer mentioned at start.

## 0.11.0 (2026-11-26)

### Added

- GitLab: when `FORGE_WEBHOOK_SECRET` is a signing token (`whsec_...`, GitLab 19.0 and later), a delivery is checked by its HMAC signature and must be at most five minutes old.
- `STATUS_PUBLIC=1` opens the status page and the metrics without a token.
- The README states what the version number promises, and a test pins the public interface: the variables, the metric names, the webhook paths and the ledger version.
- A changelog, and every upgrade note now names its release. The notes start with an overview of the features that have been on by default since 0.4.

### Changed

- **The dashboard, `/status`, `/status.json`, `/metrics` and the dashboard's WebSocket are closed without `STATUS_TOKEN`.** They answer `401` unless `STATUS_PUBLIC=1` is set (see docs/UPGRADING.md).
- `FORGEJO_URL`, `FORGEJO_TOKEN`, `FORGEJO_WEBHOOK_SECRET`, `HUMAN_REVIEW_ROUNDS` and `HANDBACK_HANDLING` are deprecated. They still work and warn at start, and go in 1.0.0.
- The error for a short webhook secret names the variable that is set.
- Five variables that were missing from `.env.example` are added.

### Fixed

- An epic handed to the human no longer keeps its gap record in the ledger after it is closed.

### Tests

- The replay tests run through the real app with signed webhooks, and model pull requests, CI, two keys and merge holds, epics, a red default branch with reruns and reverts, dependency bot pull requests and native reviews. A scheduled workflow runs 3,000 seeds per mode every night.

## 0.10.0 (2026-11-26)

### Changed

- `ai:hold` stops every merge, not only a two-key one (see docs/UPGRADING.md)
- The ledger reads its file version: a ledger of a newer ForgeHands stops the start, and invalid entries are logged when they are dropped
- The dispatcher is split into one module per concern (no behaviour change)

### Fixed

- Let a fresh run take over when the label is set again while the last run is checked

## 0.9.24 (2026-11-26)

### Fixed

- Close the run's own blockers before a ticket, and leave e2e tickets to the suite

## 0.9.23 (2026-11-25)

### Fixed

- Start the epic review when the last sub-issue closed outside the normal path
- Filter the epic listing to open issues with the label

## 0.9.22 (2026-11-24)

### Fixed

- Revert a red default branch only when the failing check was green before the merge
- Rerun a flaky red check once before reverting

## 0.9.21 (2026-11-23)

### Fixed

- Comment and restart once when concurrent pushes see the same revert
- Take the status clock from the dispatcher, not Date.now
- Decide an epic whose replan run created no sub-issues

## 0.9.20 (2026-11-22)

### Added

- Link issues and pull requests to the forge
- Operator card under waiting for a human, links in the server status page

## 0.9.19 (2026-11-22)

### Fixed

- Ticket watchdog skips closed tickets and rotates its reads

## 0.9.18 (2026-11-22)

### Added

- Show the factory health signals on the dashboard
- Operator prerequisites wait for a human, not a worker

### Fixed

- Count the revert restart by its marker, not every run
- Hand a parent comment back and restart stalled tickets

## 0.9.17 (2026-11-20)

### Fixed

- An issue deleted in the forge leaves the status page

## 0.9.16 (2026-11-20)

### Fixed

- Say why an approved pull request is not merged, and sweep stranded approvals

## 0.9.15 (2026-11-20)

### Fixed

- Judge the cleanup's restore at the commit it wrote

## 0.9.14 (2026-11-20)

### Fixed

- Count a run from its start, and clean up what a closed ticket leaves behind
- A WIP title is not a merge conflict

## 0.9.13 (2026-11-19)

### Added

- Rules 1 and 4 advise, TICKET_PREFLIGHT_BLOCK picks the blocking rules

## 0.9.12 (2026-11-19)

### Fixed

- Stop rejecting workable tickets on code, versions and created files

## 0.9.11 (2026-11-19)

### Fixed

- The no-delivery notice names the escalation
- Blocks no longer hold back an answer to a planner
- Restore main in passes, judge the cleanup by the run's paths

## 0.9.10 (2026-11-18)

### Fixed

- Watch WIP-titled, revert and conflicting agent pull requests
- A worker that hands its ticket back by a comment is not a delivery
- An epic left open by its review goes back to the planner, then a human

## 0.9.9 (2026-11-18)

### Added

- File a check ticket for a NOT OK point that recurs
- Count the merges a revert undid, and alert above a revert rate

### Fixed

- Make scenario tickets pass the pre-flight and fail fast

## 0.9.8 (2026-11-18)

### Added

- Read the forge's check result and give it to the reviewer
- Reject broken worker tickets before a run starts
- Run end-to-end scenarios against a test repository after a deploy

## 0.9.7 (2026-11-18)

### Added

- A stuck agent pull request reaches a human, and the last round's NOT OK does too

### Fixed

- Read a pull request's branch from its head label once the branch is deleted

## 0.9.6 (2026-11-18)

### Fixed

- An issue run that finishes empty twice escalates before the human

## 0.9.5 (2026-11-18)

### Added

- Reopen and restart a ticket after its revert is merged

## 0.9.4 (2026-11-18)

### Added

- Improve ui

## 0.9.3 (2026-11-18)

### Added

- Start the review of a pull request head that has none

## 0.9.2 (2026-11-18)

### Fixed

- A same-files wait that closes a cycle is not taken
- The wait graph reads a done epic's dependencies from the forge

## 0.9.1 (2026-11-18)

### Added

- Delete the OpenHands conversations of old archived runs

## 0.9.0 (2026-11-18)

### Added

- A comment of the operator answers a planner without sub-issues

## 0.8.2 (2026-11-18)

### Added

- Hold a two-key merge for TWO_KEYS_HOLD_MINUTES
- Limit the merges through two keys per day
- Revert a merge of ForgeHands that turns the default branch red

### Fixed

- A ticket deleted in the forge drops its waiting and queued jobs

## 0.8.1 (2026-11-18)

### Fixed

- A timed out nudge is checked in the events, not resent blindly

## 0.8.0 (2026-11-18)

### Added

- Close the tickets the forge has closed without an event
- Leave closed tickets older than STATUS_HIDE_DAYS off the page
- Show the follow-up fixes after automatic merges
- A paused run is resumed, not split
- A paused run whose ticket was stopped is not resumed
- Nudge a worker run that explores without pushing a branch
- Say why queued work waits, and alert when nothing starts
- Count the tokens of finished runs per tier and repository

## 0.7.0 (2026-11-18)

### Added

- Clean finished clones and orphans, guard the disk

## 0.6.0 (2026-11-18)

### Added

- A comment on the parent counts as a worker delivery
- Continue a stuck or timed out run before a human is called
- A request for changes of the operator starts a round

## 0.5.1 (2026-11-17)

### Added

- Add live operations dashboard

## 0.5.0 (2026-11-17)

- Maintenance only.

## 0.4.11 (2026-11-17)

### Added

- A comment of HUMAN_LOGIN restarts a failed run

## 0.4.10 (2026-11-17)

### Added

- Review and merge a pull request in a repository without CI

## 0.4.9 (2026-11-17)

### Added

- BOT_REPOS limits dependency bot pull requests to some repositories

## 0.4.8 (2026-11-17)

### Added

- The mail as HTML with tables and links; a failed list that is up to date

## 0.4.7 (2026-11-17)

### Added

- Tell the human by a message of ForgeHands' own (SMTP, webhook, daily digest)

## 0.4.6 (2026-11-17)

### Fixed

- A ticket the forge refuses to close does not stop the sweep or repeat

## 0.4.5 (2026-11-17)

### Added

- A security review route can have a forge user of its own

## 0.4.4 (2026-11-17)

### Added

- Success per tier and closed tickets leave the waiting lists
- Hold tickets that touch the same files and close the pull request of a ticket sent to the planner

## 0.4.3 (2026-11-17)

### Added

- Two keys for selected protected paths

### Fixed

- Two keys need a second key the author cannot forge

## 0.4.2 (2026-11-17)

### Fixed

- No model available is treated like a used-up quota
- The pause for 'no model available' grows

## 0.4.1 (2026-11-17)

### Fixed

- A worker run that finishes without delivering is run once more

## 0.4.0 (2026-11-17)

### Added

- Resolve conflicts of approved pull requests; one clear hand-over
- Add a DRY_RUN mode that judges events but writes nothing
- Escalate the last round to a stronger profile before calling the human
- Review and merge dependency bot pull requests
- Fallback_to takes over a route whose tier is out of quota
- Remind the human of pull requests that wait for him
- Remind of blocked dependency bot pull requests
- Token auth and a throughput summary for the status page
- Prometheus /metrics endpoint
- FORGE=gitea, a Gitea variant of the Forgejo forge
- Native Forgejo reviews as the verdict, with a Forgejo user per reviewer
- Support GitLab as a forge (FORGE=gitlab)
- GitLab native reviews as verdict notes plus approvals

### Fixed

- An iteration limit is not an error to retry; wait for quota by time
- The run that hits the quota falls back at once; read reset times given in words

## Before 0.4.0

See the git history and the 0.3 to 0.4 notes in [docs/UPGRADING.md](docs/UPGRADING.md).
