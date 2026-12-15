
# The end-to-end suite of the GitHub pipeline

This is the only end-to-end test of ForgeHands. It runs in the GitHub pipeline against the built image (`test/ci-e2e/run.sh`, run by `.github/workflows/ghcr.yml`). The former scenario suite that ran against a live test repository (`E2E_*` settings, `POST /e2e/run`) and the RC rollout check that ran it are removed; see [UPGRADING](UPGRADING.md). No end-to-end result is a release gate (see `docs/decisions.md`).


## Deterministic GitHub CI check

The GHCR workflow runs **Test → Build → E2E → Publish**. Build makes one multi-platform OCI archive. The AMD64 and ARM64 E2E jobs each load their platform from that archive and verify its checksum and source revision. Only after both jobs pass does Publish copy the same archive to GHCR, preserving its digests and without rebuilding. Pull requests never publish. To run the fixture locally with Docker and Compose:

```sh
bash test/ci-e2e/run.sh
```

By default it builds the checkout. To test an already loaded local image without a rebuild, pass `--image IMAGE`. In either case it starts a fresh SQLite Forgejo, the built ForgeHands image and a scripted OpenHands service on a private Compose network, then removes the network, containers and volumes. No ports, production tokens or model providers are needed. Forgejo creates and delivers real ticket, label and push events and stores real commits, statuses, pull requests and merges. Only OpenHands behavior and Actions completion events are scripted; this does not exercise a live Actions runner or a real model provider.

The check starts a worker from a ticket, restarts ForgeHands with that worker still running and verifies that the same attempt completes with one draft PR. The normal-delivery scenario verifies a review verdict, merge, content and issue closure. A second ticket runs revert-on-red independently: it verifies red CI, the revert PR, the cause comment exactly once, the restored tree, green CI, and one restart of the reopened issue.  Each GitHub E2E job runs on its native architecture.

### Image and test-suite coverage

The GitHub **Test** job uploads `forgehands-suite-coverage-*`, which measures the backend coverage of the full Node test suite. This is separate from the image E2E artifacts: the reports have the same `src/` scope but exercise different paths, so the percentages should not be added together.

After a passing E2E run, each matrix job reports ForgeHands backend coverage in the GitHub job summary. Download its architecture-specific artifact for LCOV, an HTML report, and JSON totals. The report combines both service processes across the restart and counts unexecuted `src/` files too. It does not measure the dashboard, mock, Forgejo, or provider code. No coverage percentage is required, but a missing or empty report fails the check.

To generate a local report, use a fresh raw output directory:

```sh
npm ci
E2E_COVERAGE_RAW_DIR=/tmp/forgehands-e2e-v8 bash test/ci-e2e/run.sh
node test/ci-e2e/coverage.mjs /tmp/forgehands-e2e-v8 /tmp/forgehands-e2e-coverage
```

### Verify isolated GitLab release preparation

This operator check covers the optional GitLab label-to-private-draft path
(#363/#364). It is **not** the signed Forgejo RC flow, the RC rollout confirmation,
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
are verified against that commit. The same fixture then records a failed rollout for that RC. A failed rollout does not gate Stable: with green CI on the Stable merge, the Stable tag is written (see `docs/decisions.md`).

Use these checks for different parts of acceptance:

| Check | Evidence to keep | What it does not prove |
| --- | --- | --- |
| Local release rehearsal above | Tested source commit and passing test output | Hosted workflow permissions or rollout |
| Protected RC workflows, on an explicitly enrolled test repository | Original signed request, reviewed release PR, exact merge SHA, and read-back of the tag target | Running image or successful cleanup |


The hosted acceptance is operator-run. Do not send a test release command to
the production repository to fill in missing evidence. If the protected release
workflows are not enrolled for a dedicated fixture repository, record that
part as unverified. A green local run is not a substitute.

### Confirm the RC rollout for a stable release

After you have tested the RC on its running container, use Forgejo Actions → **Confirm RC rollout** on
`master`. The repository variable `FORGEHANDS_RC_ROLLOUT_CONFIRMATION=1` enables
this manually dispatched job; only `FORGEHANDS_RC_PUBLISH_APPROVER`
can confirm. Enter the tested RC tag, Git commit and OCI index digest, and only
check **I tested this RC** if your test passed on that same running container. The job compares your inputs to Git, the release record and the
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

For a verified red result, leave `confirm_tested` unchecked and list only the failed checks of your test, using the names the workflow accepts (`normal-delivery`, `revert-on-red` or `cleanup`), comma-separated. Do not report unverified runs as failures.
The workflow posts the exact tag, commit, image digest and outcome, and closes
the issue only for a green result. It leaves red issues open and exits with a failed status. The recorded result is not read by any release gate. It reads a lost write response
back instead of blindly posting twice, and never reopens a closed issue.
A rejected confirmation or ambiguous ticket reference produces no suggested
comment. Older RCs may not carry the proposal metadata and still work normally.

For the next stable release, dispatch **Confirm ForgeHands release tag** with its usual publish flags and green CI on the exact merge commit. The publisher no longer reads the `rollout_run_id` input: the rollout confirmation is recorded but does not gate Stable (see `docs/decisions.md`).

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

Rollout confirmation run and feedback on the original release issue:
Failed-rollout confirmation evidence (test fixture; no Stable tag or publication):
```

Record only observed results. Prefer sanitized output over a pasted log. A locally simulated gate failure is not hosted proof; label it accordingly
if that is all you have. A green result of your own test is not permission to publish Stable; the release checks decide that.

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
