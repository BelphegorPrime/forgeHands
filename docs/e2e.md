# The end-to-end suite

The suite runs scenarios against a **dedicated test repository** through the same forge client ForgeHands uses. Each scenario is a short list of steps (create a ticket with a label, wait for a condition, assert on the forge, settle) and is carried out by the real ForgeHands instance: the ticket gets its run, the agent opens a pull request, the reviewer and the merge do what they do in production. The suite only watches, and cleans up afterwards.

It is **off by default**. Nothing runs until `E2E_REPO` names a repository, and a run needs the forge's API access (`FORGE_URL`, `FORGE_TOKEN`).

> **Never point `E2E_REPO` at a repository with real work in it.** A run creates tickets, closes them, closes the open pull requests it finds above its first ticket, deletes the `ai/issue-<n>` and `ai/revert-<n>` branches of its own numbers, and puts the default branch back to the tree it had at the start. Use a repository that exists only for this.

## Deterministic GitHub CI check

The former startup scenarios now gate publication in CI; ordinary deployments and restarts do not launch a live suite. When startup finds an interrupted suite, it first closes its tickets and pull requests, stops its jobs and verifies that the dedicated repository's original default-branch tree is restored. Only then can dispatch and webhook intake begin and a replacement suite run. Recovery matches tickets by the suite identity recorded in the checkpoint and in each ticket body, not by labels or issue numbers alone. If recovery fails, the checkpoint lacks a valid suite identity, or the configured repository or branch changed, startup stops with the original checkpoint intact. Older checkpoints without an identity require operator intervention. `/status` and `/status.json` show the recovered interruption separately from the last completed result.

The GHCR workflow runs **Test → Build → E2E → Publish**. Build makes one multi-platform OCI archive. The AMD64 and ARM64 E2E jobs each load their platform from that archive and verify its checksum and source revision. Only after both jobs pass does Publish copy the same archive to GHCR, preserving its digests and without rebuilding. Pull requests never publish. To run the fixture locally with Docker and Compose:

```sh
bash test/ci-e2e/run.sh
```

By default it builds the checkout. To test an already loaded local image without a rebuild, pass `--image IMAGE`. In either case it starts a fresh SQLite Forgejo, the built ForgeHands image and a scripted OpenHands service on a private Compose network, then removes the network, containers and volumes. No ports, production tokens or model providers are needed. Forgejo creates and delivers real ticket, label and push events and stores real commits, statuses, pull requests and merges. Only OpenHands behavior and Actions completion events are scripted; this does not exercise a live Actions runner or a real model provider.

The check starts a worker from a ticket, restarts ForgeHands with that worker still running and verifies that the same attempt completes with one draft PR. The normal-delivery scenario verifies a review verdict, merge, content and issue closure. A second ticket runs revert-on-red independently: it verifies red CI, the revert PR, the cause comment exactly once, the restored tree, green CI, and one restart of the reopened issue. Each GitHub E2E job runs on its native architecture. The live-agent suite below remains separate.

### Image and test-suite coverage

The GitHub **Test** job uploads `forgehands-suite-coverage-*`, which measures the backend coverage of the full Node test suite. This is separate from the image E2E artifacts: the reports have the same `src/` scope but exercise different paths, so the percentages should not be added together.

After a passing E2E run, each matrix job reports ForgeHands backend coverage in the GitHub job summary. Download its architecture-specific artifact for LCOV, an HTML report, and JSON totals. The report combines both service processes across the restart and counts unexecuted `src/` files too. It does not measure the dashboard, mock, Forgejo, or provider code. No coverage percentage is required, but a missing or empty report fails the check.

To generate a local report, use a fresh raw output directory:

```sh
npm ci
E2E_COVERAGE_RAW_DIR=/tmp/forgehands-e2e-v8 bash test/ci-e2e/run.sh
node test/ci-e2e/coverage.mjs /tmp/forgehands-e2e-v8 /tmp/forgehands-e2e-coverage
```

## Set up the test repository

1. **A repository of its own**, for example `team/forgehands-e2e`, with a default branch `main`, and its name in `ALLOWED_REPOS` (the webhooks of the forge must reach ForgeHands for it, like any other repository).
2. **Labels and routes** in `LABEL_ROUTES` as for any repository: the scenarios use the worker label `ai:ready`. The experimental scenarios also use `ai:escalate` (with `escalate_to` on `ai:ready`), `ai:blocked` and, for the conflict round, a route `ai:conflict` with `"on": "conflict"`.
3. **The forge user of ForgeHands** must be allowed to push to `main` (the cleanup puts the tree back with commits; see below). Do not protect `main` against that user.
4. **The CI step** (scenario `revert-on-red` needs it). The repository needs a workflow that fails on the default branch while the marker file `e2e/red.marker` exists. Put this in `.forgejo/workflows/e2e.yaml` (Gitea: `.gitea/workflows/`):

   ```yaml
   name: e2e-marker
   on:
     push:
     pull_request:
   jobs:
     marker:
       runs-on: docker
       steps:
         - name: Fail on the default branch while the red marker exists
           run: |
             # Only the default branch is judged: the pull request that adds the marker stays green, and its merge turns main red.
             if [ "$GITHUB_REF" = "refs/heads/main" ] && [ -f e2e/red.marker ]; then
               echo "e2e/red.marker exists on the default branch: failing on purpose"
               exit 1
             fi
   ```

   `runs-on` is the label of your runner; use the one your other workflows use. If your default branch is not `main`, change the `GITHUB_REF` comparison and the scenarios' `default` branch is still read from the repository. The workflow must run on every push, so that the merge commit of the marker gets a status.

   A repository without this step still runs scenarios 1, 3, 4 and 5; scenario 2 then fails at its `mergeCommit` wait (the merge is green).

5. **Nothing else** should write to the test repository while the suite runs. The cleanup assumes that the numbers above the first ticket of a run belong to the run.

## Run it

**On demand.** `POST /e2e/run` starts a run and answers `202` at once; a run already going answers `409`. The endpoint changes a test repository, so it is protected more strictly than `/status.json`:

```sh
curl -s -X POST -H "Authorization: Bearer $STATUS_TOKEN" http://forgehands.example:8080/e2e/run
```

- No `E2E_REPO`: `404` (there is no endpoint).
- `E2E_REPO` set but no `STATUS_TOKEN`: `403`. A run is not allowed without a token.
- Missing or wrong bearer token: `401`. The session cookie of the status page is **not** accepted here.

Watch the progress on `/status` (an "End-to-end" section) or `/status.json` (`e2e.running`, `e2e.last`).

## Operator-run release candidate rollout check

The operator starts this check, either by following the scenarios manually or by running the on-demand suite on the isolated RC instance. It does not run on install or start another deployment. Use only a dedicated `E2E_REPO`; the suite makes real test-repository changes and restores the test tree. Do not send the status token, forge credentials, or raw status logs with unrelated tickets in the review record.

1. Start with the Forgejo prerelease for the RC. Record its tag, exact commit SHA, OCI index digest and the deployed platform. Resolve the matching platform config digest from that index, not from the value the running service reports.
2. Before the run, check on the test host that the instance actually uses that immutable image. Record the running container ID, start time and image config digest. Target that same instance directly, not a load-balanced endpoint that can switch instances during the run.
3. For the on-demand suite, record the previous `e2e.last.at` and the new request time, require `202`, and wait for an idle suite and a fresh `e2e.last` with `trigger: manual`, `error: null`, all expected scenarios present, `ok: true` and `cleanup: ok`. For a manual run, record the equivalent per-scenario checks and cleanup with fresh start and end times. A `409`, an older result, an inconclusive step, or failed cleanup is not a pass.
4. Check the same container ID, start time and config digest again after the test. A restart, replacement or mismatched digest invalidates the run. Keep the outcome with the tag, commit, image digests, test-repository identity and times in the operator's release record.

A successful image CI job proves the image worked in CI, not which image the test host ran. Likewise, `/status.json` can preserve a prior successful run after restart and is not sufficient by itself. This checklist does not grant Stable publication rights or automatically unlock Stable; the release gate still requires trusted rollout evidence bound to the exact RC.

## Scenarios

| Name                 | Experimental | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `normal-delivery`    | no           | A ticket with `ai:ready` gets a pull request from `ai/issue-<n>`; the review verdict is `Verdict: OK`; the pull request is merged and the ticket closed.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `revert-on-red`      | no           | The ticket adds `e2e/red.marker`; the merge turns the default branch red; ForgeHands starts a revert (`ai/revert-<n>`); the revert is merged; the ticket is reopened with the cause comment (exactly one) and started again **once**; that restarted run delivers nothing and comments that the scenario is done (the ticket body says so, so it opens no operator ticket); after a settle of three minutes it has exactly one revert restart (`revertRestarts`, see below). A hand-back escalation after the restart is allowed and listed in the notes. Ends with a green default branch. |
| `empty-runs`         | yes          | A worker that delivers nothing twice escalates once (`ai:escalate`), and then a human is called (`ai:blocked`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `stuck-pull-request` | yes          | A reviewer that keeps saying NOT OK on an unchanged head gets the pull request blocked (`ai:blocked`) by the stuck-PR watchdog, and it is not merged.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `conflict-round`     | yes          | Two tickets change the same file; after the first merge the second gets a conflict round (`ai:conflict`), exactly once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Scenarios 1 and 2 are deterministic on the repository above. Scenarios 3 to 5 depend on what the agents do; their `precondition` is in the definition (`src/e2e/scenarios.ts`) and says what the test ticket and the instance must look like. Their expectations (the names of the labels that mark the human hand-over and the conflict round) are **assumptions** that were not checked against a live instance: run them once by name (`E2E_SCENARIOS=empty-runs`) and adjust the definition if the label differs.

`E2E_SCENARIOS` names the scenarios to run, in order. Unset, every non-experimental scenario runs.

The tickets a run creates are exempt from the ticket watchdog (`TICKET_STALL_MINUTES`, see the README's stalled tickets): the watchdog does not restart or call a human for them, while the suite runs and after it (for the life of the ForgeHands process). The hand-overs that a scenario expects (`ai:blocked` in `empty-runs` and `stuck-pull-request`) are not affected.

**Scenario tickets must pass the ticket pre-flight** (the README section "A ticket is checked before a worker starts"), whether or not `TICKET_PREFLIGHT` is on at the instance. A ticket that breaks a rule gets no worker: the planner splits it, the run goes elsewhere, and the scenario waits for a pull request that never comes from its branch. So every ticket body in `src/e2e/scenarios.ts` has a `## Files` section (exact paths, or marked `(new)`), a `## Steps` section that names only listed paths, and a `## Acceptance` section with a fenced command that the worker can run and that is deterministic for the scenario. A unit test runs every ticket body of every scenario, the experimental ones too, through the pre-flight and fails on a violation: a new scenario gets that check for free. A ticket of a scenario that the pre-flight rejects anyway fails the scenario at once with the reason `preflight_rejected` (the rule of the comment is in the reason), instead of at its timeout.

## Format

Scenarios are data, in the format of `src/e2e/format.ts`. A new bug becomes a new scenario: a list of steps and a predicate per check. Steps:

- `ticket`: creates an issue with a title and body, puts a label on it and names it (`as`). ForgeHands' route for the label starts a run.
- `wait`: polls a predicate until it holds, or until its `timeoutMinutes` (default: the rest of the scenario's time). With `as` on a `findPull` wait it captures the number of the pull request it found. Every poll and every `assert` first checks the tickets of the run for the pre-flight rejection comment (`ForgeHands: the ticket breaks the pre-flight`): one that carries it fails the scenario with `preflight_rejected`.
- **A wait for a run** (a `findPull` of `ai/issue-<n>` or `ai/revert-<n>`, and a `runs` count) does not count its time from the start of the wait. Its clock comes from the ticket's runs in the ledger, so that a queue is not taken for a slow run:
  - A run that is **going** gets `timeoutMinutes` from its start (a `findPull` defaults to 20 minutes: a pull request that does not appear within 20 minutes of the start of its run is a failed run).
  - A run that **waits in the queue** gets the queue allowance `E2E_QUEUE_MINUTES` (default 60) from the moment it was queued. A run still queued after that fails with `queued_too_long: <n> runs ahead, ...`, where `<n>` is the number of runs that go first (running ones, and queued ones created before it). A ticket with no run at all gets the allowance from its creation.
  - With no run active, the allowance counts from the last thing that happened to the ticket (the end of its last run), which covers the gap before a restart.
  - Provider quota or backoff waits do not consume the scenario's own deadline (`E2E_TIMEOUT_MINUTES`) while they hold up its ticket. Overlapping provider waits count once, with at most another `E2E_TIMEOUT_MINUTES` of wall-clock budget, excluding cleanup. A provider stall that exhausts this allowance is inconclusive, not a product failure.
  - Queueing gets no priority: the suite's ticket is queued like any other one.
- `assert`: checks a predicate once.
- `settle`: waits a number of seconds without asking anything, so that a late restart or merge shows up in the checks after it.

Predicates name a resource by `$name` (`$ticket`, `$pr`) and check one thing: `issue` (state, label, comment), `pull` (state, label, comment), `findPull` (a pull request from a head branch), `mergeCommit` (the commit status of the commit that merged a pull request), `branch` (the commit status of a branch; `default` is the default branch) `runs` (how many runs ForgeHands started for an issue, from its ledger) and `revertRestarts` (how many of them were restarts caused by a revert of the ticket's change). `revertRestarts` counts the runs whose event carries the `revert_retry` marker, which the dispatcher sets on the run that a merged revert starts again (`revertMerged` in `src/agent/dispatch.ts`); the hand-back escalation that follows a restart is a different run without the marker, so it is not counted. A scenario that must see exactly one restart asserts `{ revertRestarts: '$ticket', exactly: 1 }`, which fails on a second one. The result's `notes` (and the `notes` of the status page's last run) list every run of each ticket with its origin: `first run`, `revert restart`, `escalated after <state>` or `delivery retry`; runs beyond the first are allowed and reported, not failed. A `runs` count is taken **across the issue routes** (every route of kind `issue`: the worker label, its escalation, the fallbacks), because a ticket that is escalated or sent to a fallback keeps its count. Name a `label` only when the route itself is what is checked (scenarios 3 and 5 do). A run that was only queued and never started is not counted. A `comment` check counts the comments that contain a text (`min`, `max`). A scenario that refers to a name no earlier step sets is refused at start.

## What the cleanup does

The cleanup runs whatever the scenario did (it is in a `finally`, after a failure, a timeout or a read error). In this order:

1. Pull requests **open** on a run branch (`ai/issue-<n>`, `ai/revert-<n>`) with `n` at or above the first ticket are closed.
2. The run's tickets are closed, and so is every other open issue above the first ticket: a planner that split a ticket leaves sub-issues with numbers above it, and a pull request that merges can leave them open. Issues and pull requests share one number space, so the walk goes up from the first ticket and ends after three numbers in a row that do not exist; it skips pull requests, which the first step has already judged.
   Forgejo refuses to close an issue that has an open dependency (HTTP 412). A worker can make its ticket depend on an operator ticket it opens, so before a ticket is closed the open issues that block it and that were **created after the scenario started** are closed first. If the close is still refused with 412 (a dependency that appeared after that read), those blockers are closed again and the close is retried once. A blocker the run did not create is left alone: the close then fails and `cleanup_reason` names the 412.
3. **The queued runs of the tickets are dropped** (ForgeHands' dispatcher: the runs that wait or are queued end as `deleted`, with no comment and no mail). A closed ticket's queued run would otherwise start later and deliver onto the branch of the next scenario. A run that is **already going** cannot be stopped from ForgeHands; the cleanup waits for it instead.
4. **The runs of the tickets that still go are waited for**, every 30 seconds for at most 30 minutes. A run still going after that is reported in `cleanup_reason` (`runs of the tickets still going after 1800 s: #<n> running`), and the next scenario starts after it anyway. So a scenario that timed out does not leave its run to write into the next scenario's window, as far as the bound allows.
5. Branches `ai/issue-<n>` and `ai/revert-<n>` with `n` at or above the first ticket are deleted.
6. The default branch is put back to the tree it had when the scenario started. The forge's REST API cannot move a branch pointer, so every file that differs is written back (or deleted) by a commit of its own. The history grows by one commit per changed file, and each commit runs CI.

Step 6 runs in passes. Each pass reads the files at the commit the branch has (its id), not at the branch name, and writes back what differs. The verdict is not taken from the branch: the forge can answer a read of the branch, or a compare, a little behind a commit that was just written (a cache, or the hooks that update the branch after the commit). So the verdict reads each path of the run at **the commit the restore wrote last**, the id that the contents API names in the answer to its write, and compares it with the start. A pass that left something (a commit that landed while it ran, a file the API refused) is followed by another, at most three passes with two seconds between them.

A difference that survives the passes gets the settle schedule: after 2, 4, 8, 16 and 30 seconds (about a minute in all) the branch is read afresh, what still differs is restored again, and the verdict is taken again. Only a difference that survives all of that is judged. The retries log the path names (never the contents).

What still differs is judged by the paths **the run touched**: the files that its pull requests and its branches change against the start commit. Those are the run branches (`ai/issue-<n>`, `ai/revert-<n>`) with a number from the first ticket on, so a delivery of an earlier ticket that lands during the run is not the run's, whatever its pull request number.

- A difference in a path the run touched fails the cleanup. `cleanup_reason` names the paths (never their contents): `reset main: main still differs from <sha> in 1 file(s) of the run: e2e/red.marker`.
- A difference in a path the run did not touch is not the run's concern: the cleanup holds, and `cleanup_note` says what was left alone. Typical cases: a symlink or a change of the file mode (the contents API cannot write those).
- A commit of someone else that lands on main after the restore is not judged, except for the paths the run touched: when it changes one of them, `cleanup_note` says `main moved on after the restore` with the paths, and the cleanup holds. A commit on any other path is ignored.

Each action is tried on its own: one that fails is listed in `cleanup_reason`. **The steps and the cleanup are judged apart.** In status JSON, `ok` is `true` when the steps held, `false` when they failed, or `null` when the result was inconclusive; `cleanup` (and `forgehands_e2e_cleanup_ok`) whether the cleanup held. A scenario whose steps held but whose cleanup failed is `ok: true, cleanup: failed`: the notification says so, and the log says "held, but the cleanup failed". Two runs in a row leave the repository as it was when their cleanups hold.

**What the live run of ForgeHands 0.9.13 showed, and what the code does about it.** Both scenarios failed although their work had landed: (a) `normal-delivery` timed out in `wait findPull` after 20 minutes from the creation of its ticket, while the ticket was still queued behind four production runs (the concurrency limit), and its pull request came 40 minutes later. The waits now count from the start of the run, with the queue allowance above. (b) `revert-on-red` counted the restart of its ticket under `ai:escalate` as missing, because the `runs` count named `ai:ready`; counts are now across the issue routes. (c) The cleanup of (b) failed on two files that were already restored. Two causes fit that: a verification that read a stale answer, and a delivery of scenario (a) that merged during (b) and was counted as (b)'s own by its pull request number. Which one it was is not confirmed. The cleanup now reads by commit id, settles before it judges, takes only run branches as the run's, drops the queued runs of its closed tickets, and waits for the running ones. Those are the fixes; the live repository was not inspected again after them.

**What the first live run (ForgeHands 0.9.10) showed, and what the code does about it.** Both scenarios held their steps, and the cleanup failed with main still different from the start in 3 and 4 files. The code paths that produce such a result, and that are now handled, are: a single pass that let a commit landing during the restore stay (now: passes, see above); a path the contents API cannot read, which the restore skipped silently and which therefore stayed different (now: `readFile` throws for non-regular entries and for a file without content, so the restore reports it, and the touched-path rule decides); and a difference that the run did not cause at all (now: judged by the touched paths). The live repository was not inspected, so which of these happened there is not confirmed. To check it: list the open pull requests of the test repository with a number below the first ticket of the failed run (the cleanup does not close those), and look at the commits on main after the run's start for paths the run did not create. Leftovers of runs that were interrupted before their cleanup are in the start tree and are no difference at all.

## Results and reporting

- **The gauges**, per scenario, of the last run:
  - `forgehands_e2e_scenario_ok{scenario="<name>"}` is `1` for success and `0` for failure. There is no sample for an inconclusive scenario.
  - `forgehands_e2e_scenario_inconclusive{scenario="<name>"}` is `1` for an inconclusive scenario and `0` for a decided one.
  - `forgehands_e2e_cleanup_ok{scenario="<name>"}` is `1` when its cleanup held and `0` when it did not, independent of the scenario result.
  - Gauges are absent until a run. The ledger (`meta.e2e`) preserves the last run across restarts. Earlier records with only a boolean verdict remain decided.
- **The status section**: `/status` and the dashboard distinguish success, failed, and inconclusive scenarios. `/status.json` reports them as `ok: true`, `ok: false`, and `ok: null`, with `reason`, `failed_step`, `cleanup`, `cleanup_reason`, and `cleanup_note` retained.
- **A notification** of kind `failed` reports a failed scenario or a suite that cannot run. An inconclusive scenario alone does not send one, but its cleanup failure still does. Notifications require `failed` in `NOTIFY_IMMEDIATE` and a configured channel (SMTP or a webhook).
- The log names failed and inconclusive scenarios with their reasons.

## Configuration

| Variable              | Default              | Meaning                                                                                                                                                        |
| --------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E2E_REPO`            | unset (off)          | The test repository, `owner/name`, one of `ALLOWED_REPOS`. Needs direct mode and `FORGE_URL` / `FORGE_TOKEN`.                                                  |
| `E2E_SCENARIOS`       | all non-experimental | Comma separated scenario names, run in the order given. Unknown names are configuration errors.                                                                          |
| `E2E_TIMEOUT_MINUTES` | `90`                 | Base minutes per scenario (1 to 1440), excluding cleanup. Provider waits can add at most the same allowance.                                  |
| `E2E_QUEUE_MINUTES`   | `60`                 | How long a run of a ticket of the suite may wait in the queue before a wait for it fails (`queued_too_long`), 1 to 1440. Queueing is not part of the run time. |

## Forges

Forgejo and Gitea: yes (the fixtures the suite needs are implemented in `src/forge/forgejo`, Gitea inherits them). GitLab: no. Where the forge lacks them, `POST /e2e/run` answers `409` with `unsupported`, for an unsupported forge.

## Limits and open points

- The suite cannot see the notifications ForgeHands sends (scenario 4's "block notified once" is not checked): it checks the forge and the ledger.
- Scenario 2's restart count comes from the ledger of the ForgeHands process the suite runs in, not from the forge. With a second ForgeHands instance on the same forge the count is not seen.
- Experimental scenarios 3 to 5 are not verified against a live instance; see their preconditions.
- A run of the suite is not a test of the agent's quality: the tickets are small, and a model that does not deliver fails scenario 1 for reasons that are not ForgeHands' bug. Read the reason before you blame the code.
- The `main` restore commits trigger CI on the test repository each time: that is the price of the REST-only cleanup.

### Verify isolated GitLab release preparation

This operator check covers the optional GitLab label-to-private-draft path
(#363/#364). It is **not** the signed Forgejo RC flow, the RC10 rollout check,
or authorization for Stable. Do not run it against a production project.

1. Use a disposable GitLab project and a dedicated ForgeHands deployment with
   an empty, persistent ledger. Use an existing separately isolated OpenHands
   test service with its own profile and key. Confirm it receives no secrets,
   checkout or mounted production data and cannot run tools or reach your
   forge, deployment system or artifact registry. Use harmless synthetic commits.
2. In the test project, record a protected default-branch SHA and an existing
   ancestor tag, for example `v1.2.3`. The branch needs at least one and no more
   than 60 commits after that tag. Use a GitLab read identity that can read the
   branch, tags, issues and dependency links; an inaccessible dependency read
   is a blocked case, not evidence that there are no dependencies.
3. Enroll only the test project in the allowlists and
   [opt in to GitLab preparation](../README.md#isolated-gitlab-release-preparation-off-by-default)
   with a fresh cutoff, a private persistent preparation directory, and a
   test-only label configured as an `on: release` route. Configure native
   Issues events for the test project using the
   [GitLab webhook setup](../README.md#gitlab-setup). Do not use global dry run for
   the isolated positive case; it intentionally prevents any preparation start.
4. As an approved human, open an unlabelled issue titled `Release patch`.
   Add only the test release label in a second action. In GitLab's delivery
   view, verify the authenticated issue update contains a complete before/after
   label delta adding exactly that label. A label present on issue creation
   or a later snapshot is not the positive case.
5. Check the dedicated OpenHands service for exactly one preparation session
   and the regular service for none. Verify the queue reports
   `release held: private draft ready for review` and the private
   `draft-*.json` has the same project and issue, version `1.2.4`, exact
   baseline and source SHAs, and one result for every commit in the range.
   The queue can be read with a status bearer token through
   `GET /api/queue?repository=group/test-project`. There must be no new
   branch, tag, merge request, publication or deployment.

For the negative cases, use fresh fixture requests after the previous isolated
session is confirmed terminal and the previous issue no longer reserves
admission. Do not release an unresolved reservation merely to continue a test.

| Check | Expected result |
| --- | --- |
| Redeliver the same native event within its validity window, and restart ForgeHands with the same test state | No second start; the saved draft still refers to the same issue and SHAs. |
| Submit while an issue dependency is open, or pause the test project | No isolated or regular worker starts while blocked. |
| Use an unauthorized test actor or omit the native positive label event | No preparation session is created. |
| In a separate disposable run, simulate losing the isolated start response after receipt | One start request at most; no automatic retry after restart or source issue closure. A new request for the same project waits until the unresolved reservation is reconciled. |

For the last row, use a test-only controlled endpoint or fault injection; a
normal success is not a substitute for an ambiguous response. If the fixture
cannot exercise this case, record it as untested in the real environment.

Record the tested ForgeHands commit or image digest, test issue and delivery
references, baseline and source SHAs, resolved version, observed start counts,
and which rows passed. Do not attach bearer keys, full webhook payloads,
model prompts or private draft text. Stop the disposable scheduler and verify
its isolated sessions are inactive before dismantling the fixture. The test
never requires triggering a release or changing a production configuration.

### Rehearse release proposal through tagging without a live release

Run with Node 26 and Git:

```sh
node --test test/release/proposal-git-e2e.test.ts test/release/stable-rollout-e2e.test.ts
```

This test delivers a signed webhook to the real ForgeHands HTTP handler, opens
one proposal against a loopback Forgejo fixture and a disposable Git remote,
and simulates the reviewed merge as a separate two-parent commit. The protected
release verifier checks mock Forgejo and GitHub push CI for that exact merge.
Wrong approval SHA, red Forgejo CI, skipped platform jobs, and green jobs for
the proposal head cannot create a tag. With all checks green, a replay leaves
exactly one tag on the merge commit, and mock OCI manifests for both platforms
are verified against that commit. The same fixture then records a failed
rollout for that RC. Even with green CI on the Stable merge, the failed native
confirmation keeps the gate closed and no Stable tag is written.

Use these checks for different parts of acceptance:

| Check | Evidence to keep | What it does not prove |
| --- | --- | --- |
| Local release rehearsal above | Tested source commit and passing test output | Hosted workflow permissions or rollout |
| Protected RC workflows, on an explicitly enrolled test repository | Original signed request, reviewed release PR, exact merge SHA, and read-back of the tag target | Running image or successful cleanup |
| Isolated test-host rollout below | Runner JSON for the same tag, merge SHA and OCI index digest, with both scenarios and cleanup green | Permission to publish Stable |

The hosted acceptance is operator-run. Do not send a test release command to
the production repository to fill in missing evidence. If the protected release
workflows are not enrolled for a dedicated fixture repository, record that
part as unverified. A green local run is not a substitute.

### Run the RC rollout E2E from the test host

For the automated option, run this from a ForgeHands checkout on the Docker test
host, against an **already running isolated test container** pinned to the OCI
index digest. Use Node 26, the full container ID, and the dedicated test
repository as the instance's only `ALLOWED_REPOS` entry. Both default scenarios
(`normal-delivery`, `revert-on-red`) must be configured. Do not start another
test in the same instance while this command is running.

```sh
node tools/rc-rollout-e2e.ts --isolated-test-container \
  "$CONTAINER_ID" "$TEST_REPO" "$RC_TAG" "$RC_COMMIT" "$OCI_INDEX_DIGEST" amd64
```

Use `arm64` for an ARM64 instance. The command verifies the published OCI index
and platform config, inspects the exact container before and after the test, and
starts one suite via loopback inside that container. It uses the instance's
existing status bearer without printing it. Both scenarios must pass with
successful cleanup; an old result, a restart, or a busy response is not a pass.
Observation is bounded to 30 minutes. If a fresh result on the same container
shows a scenario or cleanup failure, the command exits nonzero and prints a
`status: "failed"` JSON record with the exact tag, commit, image digest, and
the failed scenario names. It omits raw test reasons and does not send anything
to Forgejo. If the run could not be verified, the command instead reports that
on stderr without attributing a failure to the release. Check whether the suite
is still running before retrying. The command does not deploy, restart, tag,
or publish.
Keep the successful JSON with the release record; it is **not** a Forgejo
confirmation and cannot authorize publication. The confirmation below is separate.

### Confirm the RC rollout for a stable release

After running the tests above, use Forgejo Actions → **Confirm RC rollout** on
`master`. The repository variable `FORGEHANDS_RC_ROLLOUT_CONFIRMATION=1` enables
this manually dispatched job; only `FORGEHANDS_RC_PUBLISH_APPROVER`
can confirm. Enter the tested RC tag, Git commit and OCI index digest, and only
check **I tested this RC** if the tests and cleanup passed on the same running
container. The job compares your inputs to Git, the release record and the
published image for both architectures. It does not contact the deployment.
This is your attestation, not a second run of the deployment tests.
By default a green confirmation only prints a `ticketUpdate` for an RC with an
unambiguous release-ticket reference. To opt in to posting it, set
`FORGEHANDS_RC_TICKET_FEEDBACK=1` in Forgejo Actions and provide
`FORGEHANDS_RC_TICKET_FEEDBACK_TOKEN`, a separate issue-write credential for
ForgeHands only. Keep the token out of app and agent environments. Enter the
original issue number in `release_issue`; it must match the immutable proposal
commit. The original, unchanged release command must still be on that issue and
be authored by the authorized confirmation operator. A newer release command
on the same ticket blocks automatic feedback.

For a verified red result, leave `confirm_tested` unchecked and list only the
failed checks from the isolated runner: `normal-delivery`, `revert-on-red` or
`cleanup`, comma-separated. Do not report unverified runs as failures.
The workflow posts the exact tag, commit, image digest and outcome, and closes
the issue only for a green result. It leaves red issues open and exits with a
failed status so the run cannot unlock Stable. It reads a lost write response
back instead of blindly posting twice, and never reopens a closed issue.
A rejected confirmation or ambiguous ticket reference produces no suggested
comment. Older RCs may not carry the proposal metadata and still work normally.

For the next stable release, dispatch **Confirm ForgeHands release tag**
separately and copy the successful confirmation's numeric `runId` from its job
output into `rollout_run_id` (not the run number in the page URL). The publisher
verifies the native Forgejo run and its successful first-attempt job, the
operator, the exact RC identity, and a maximum age of 24 hours. If `master` has
moved since confirmation, start a new confirmation on the current protected
commit. RC releases do not use this input. Stable still requires its usual
publish flags, a separate confirmation and green CI on the exact merge commit.

### Record the isolated release acceptance

For the Epic #3 acceptance (issue #98), record the hosted and test-host results
separately. A rehearsal on an older RC is useful, but cannot prove a newer RC.
If a hosted step is not enrolled for your fixture repository, mark it
`not verified` rather than running a test release in production.

Copy this checklist to the acceptance issue. Link only evidence reviewers are
authorized to see; never paste credentials, environment dumps, or raw logs.

```text
Candidate tag:
Full release merge SHA:
OCI index digest:
Hosted test repository and original signed release request:
Reviewed release PR:
Exact-merge CI links (Forgejo, GitHub if required by the release policy):
Tag target read-back (must equal the release merge SHA):
Test-host runner JSON (same tag, SHA and index digest):
  normal-delivery: passed / failed / not verified
  revert-on-red: passed / failed / not verified
  cleanup: passed / failed / not verified
Rollout confirmation run and feedback on the original release issue:
Failed-rollout gate evidence (test fixture; no Stable tag or publication):
```

Record only observed results. Prefer the runner's sanitized JSON over a pasted
log. A locally simulated gate failure is not hosted proof; label it accordingly
if that is all you have. A green result can support the separate confirmation
step above, but is not itself permission to publish Stable.

### Verify a published npm artifact

With an npm `artifact_check` enrolled in `RELEASE_REPOS`, an operator or a
trusted job can run this read-only check. Provide the expected SHA-512 SRI
from trusted build evidence, not from the registry response being checked.

```sh
node tools/verify-npm-release.ts "$REPOSITORY" "$VERSION" "$EXPECTED_INTEGRITY"
```

The check requires an exact SemVer, an HTTPS registry and a same-origin
tarball below its configured registry path. It follows no redirects,
sends no credentials, and verifies both metadata and archive bytes. A
request is limited to 10 seconds, metadata to 256 KiB and archives to
16 MiB. It neither unpacks nor installs the package. A verified receipt is
returned as JSON only. To wait for registry propagation, add the explicit
`--wait` flag before the repository:

```sh
node tools/verify-npm-release.ts --wait "$REPOSITORY" "$VERSION" "$EXPECTED_INTEGRITY"
```

This retries a missing artifact and selected temporary HTTP responses with
increasing delays, within a maximum of 60 minutes and without changing the
requested version or integrity. It stops on mismatches, authorization errors,
redirects, and responses with `Retry-After` rather than guessing when to retry.
The waiting receipt also includes the configured repository and attempt count.
This command does not schedule background work, publish, or persist the
result. A trusted caller can separately use `verifyAndStoreNpmRelease`
with an already approved repository, tag, commit, version and expected
integrity, a read-only tag adapter and a protected evidence directory.

`planNpmDeployment` is an opt-in, read-only helper for that caller. It
requires the configured target repository and a flat env file with one
literal pin such as `APP_VERSION={version}` in `deployment.pin_pattern`.
It rechecks the tag and saved proof and returns a candidate file against an
exact target commit. It declines ambiguous pins and downgrades. A trusted caller may pass a
target-bound forge adapter and separate deployment approval to
`proposeNpmDeploymentDraft`. The proposal helper rechecks approval and
proof before writing, reconciles duplicate requests, and can open a draft
only. These helpers are not connected to a live workflow and cannot
merge or deploy.

A protected caller can use `runNpmPostPublication` with independent
publication/CI confirmation, separate deployment approval, and
`npmReleaseStatusJournal` in a private persistent directory. It records
artifact failure or verification before attempting a deployment draft.
If recording cannot be confirmed, the step stops. The status journal is
for reporting only and never authorizes a retry or write. The existing
ForgeHands OCI workflow does not select this npm step.

The separate **Verify published npm artifact** Forgejo workflow is manual,
off by default, and runs its verifier from the protected ForgeHands master.
To enroll it, an operator configures `FORGEHANDS_NPM_POST_PUBLISH=1`,
`FORGEHANDS_NPM_OPERATOR`, `FORGEHANDS_NPM_RELEASE_REPOS` (the npm source
policy), a source-scoped read-only secret `FORGEHANDS_NPM_READ_TOKEN`, and
`FORGEHANDS_NPM_STATUS_DIR` (an existing mode-0700 directory on a persistent
runner mount). The separately managed `FORGEHANDS_NPM_PUBLICATION_APPROVAL`
must contain `repository`, `version`, `tag`, `commitSha`, `integrity`
from trusted build evidence, and a nonempty `checks` array of required
Forgejo contexts. Dispatch fields must match exactly. The job rechecks
those contexts and the current tag before it trusts the artifact, and
writes a bounded outcome to the step summary.

To show those observations, opt in with `release.npmArtifactStatusDirectory`
(`FORGEJO_NPM_ARTIFACT_STATUS_DIR` in the legacy environment). Mount the
same protected journal read-only in the app, at the configured absolute
path, readable with the app's UID. The runner must still have its own
persistent write mount. Without `STATUS_TOKEN`, neither public status nor
public metrics reads the journal. Status shows the latest recorded outcome
and the counts by outcome; the Prometheus gauges are
`forgehands_npm_artifact_journal_available` and
`forgehands_npm_artifact_releases{result}`. No package name, token, integrity
hash or path appears. Results are last observed, not proof that a tag is
still current. The reader stops at 2,048 directory entries; retain or
archive older observations outside this mount as needed.

A draft is optional. Only set `propose_draft` with a separate
`FORGEHANDS_NPM_DEPLOYMENT_APPROVAL` record for the same release plus
`destination: { repository, base, file }`. The base and token come from
`FORGEHANDS_NPM_DEPLOYMENT_BASE` and `FORGEHANDS_NPM_DEPLOYMENT_TOKEN`;
grant that token access only to the enrolled target. Keep the two
approval records in operator-managed settings, not repository files,
dispatch text or build logs. An existing tag, a green commit, or the
draft checkbox alone is insufficient. Neither workflow approves a merge,
publishes npm packages, or runs a deployment.

For the optional npm deployment draft, set `sourceIssue` to the canonical
issue number in the protected `FORGEHANDS_NPM_PUBLICATION_APPROVAL` record.
The exact release commit must contain one matching version heading in
`CHANGELOG.md` followed (after any blank lines) by `Release issue: #27` with
that same issue number. The workflow reads the file at the approved SHA and
confirms the issue exists in the source repository with its existing read-only
token. Missing or ambiguous evidence blocks only the deployment draft; the
artifact verification still runs and is recorded. The draft links both pieces
of evidence. This does not enable posting feedback to the issue.

After opening or recovering a draft, or after the bounded registry wait
times out, the protected workflow can include a read-only handover in its
step summary. It checks the required CI contexts, source issue, exact
changelog and current tag again. The handover links the source issue and
changelog, and links the deployment draft if one exists. A timeout is
still a failed verification. Missing or changed evidence suppresses the
handover without changing the recorded outcome.

To also post an automatic comment on the verified source issue after an npm
timeout, opt in with `FORGEHANDS_NPM_TIMEOUT_FEEDBACK=1` and provide a separate
`FORGEHANDS_NPM_TIMEOUT_TICKET_TOKEN` secret for a dedicated Forgejo account
restricted to reading and commenting in the enrolled source repository. Do not
reuse the verifier or deployment credential. The protected approval's
`sourceIssue` must match the release-commit changelog marker. The workflow
checks CI, changelog, issue and tag before writing. It leaves the issue open
and does not tag, retry publication, or create a deployment draft. Replaying a
confirmed timeout does not post again. If the comment cannot be confirmed, the
handover remains in the summary and the timeout stays failed.

## Protected hotfix publication (disabled by default)

This follows the hotfix worker queue. It does not merge an open hotfix PR,
create a maintenance branch, enable the automation, or start a backport.

- **Confirm ForgeHands hotfix stage** verifies a staged metadata commit and
  exact open PR on a stable maintenance line using the enrolled stage service.
  The successful native Forgejo run binds the stage receipt and reviewed head.
  A dispatched or queued job is not a successful stage. The source of that
  receipt must be the verified staging helper, not a ticket body or worker
  comment. Production wiring from the worker ledger to that helper remains separate.
- After human merge, the allowed operator can choose **Publish approved ForgeHands
  hotfix** on protected `master`. It must target the successful stage run, exact
  reviewed head, next patch tag and the exact maintenance merge with green
  Forgejo and GitHub image CI. The stage service and publishing operator cannot
  be the same identity. A mismatched tag is never overwritten.
- After the versioned images are available, the publication workflow checks
  both platform configs against the exact commit and records the image digest
  and Git commit in the stable Forgejo release. No automatic backport follows.

The two workflows stay off unless `FORGEHANDS_HOTFIX_STAGE_ANCHOR` and
`FORGEHANDS_HOTFIX_PUBLISH` are explicitly set to `1`. Set their separate
stage and operator identities and narrowly scoped credentials only after
review and isolated verification. Never run these production workflows as
tests. The local test uses disposable Git and fixture HTTP responses:

```sh
node --test test/release/hotfix/patch-from-git.test.ts test/release/hotfix/stage-native.test.ts
```
