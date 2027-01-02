# Upgrading

The overview comes first, then the 1.0.0-rc.7 and 0.10.0 notes. After them, each section covers one release, oldest first, and says what changes for an operator. [CHANGELOG.md](../CHANGELOG.md) lists everything else.

## The backend is compiled (unreleased)

The backend is compiled with `tsc` into `dist/src` and Node runs the compiled files. Operators who run the image change nothing: the Docker builder compiles it. Operators who run ForgeHands without Docker must build before they start: `npm ci && npm run build && node --env-file=.env dist/src/index.js` (the old start, `node src/index.ts`, no longer works). `npm start` runs the compiled entry point, so it needs `npm run build` first. Keep the start command of a systemd unit or a script in step with this.

## Unreleased: AGENT_SECRETS refuses server secrets

ForgeHands now refuses to start when `AGENT_SECRETS` names one of its own server secrets: `CONTROL_TOKEN`, `STATUS_TOKEN`, `FORGE_WEBHOOK_SECRET`, `FORGEJO_WEBHOOK_SECRET`, `OPENHANDS_API_KEY`, `OPENHANDS_WEBHOOK_SECRET`, `PRIORITY_CONTROL_FORGE_TOKEN`, `EPIC_REVIEWER_METADATA_TOKEN`, `GITLAB_RELEASE_PREPARATION_KEY`, `SMTP_PASSWORD`, `SMTP_USER` or `NOTIFY_WEBHOOK_AUTH`. Before, only `CONTROL_TOKEN` was refused. The message names the variable, never its value. Remove that name from `AGENT_SECRETS` and start again; the agents never needed these values. `FORGE_TOKEN` and `FORGE_URL` stay allowed, as the worker's own credentials. A reviewer's token (a `forgejo_token_secret` entry) is still an ordinary extra name and stays allowed.

## Unreleased: repository-role credentials in the mounted file (opt-in)

Nothing changes unless `openHands.repositoryCredentials` is in `config.yaml`. If it is, ForgeHands checks it at start and refuses to start when it is invalid: a key that is not a lowercase `owner/repo`, a role other than `worker`, `reviewer`, `managedReviewer` or `reader`, a binding that is not set in the environment, or a binding or value that another secret already uses. The message names the entry and the role, not the value; fix the file and start again. The policy is read from the file only, so an environment variable with the same name does nothing. An enrolled repository gets only its role's dedicated credential at each start, and a start without one (a missing role, a `broker-required` role, a fallback that changes the role, a managed Epic review, a run without a role) is held until the policy or the run changes. An enrolled repository also needs an explicit entry in the top-level `repositoryInstances` map of `config.yaml`: its canonical lowercase `owner/repo` key must name exactly `default`, and that `default` instance (the flat forge settings or a `forges` entry named `default`) must match the active forge URL and kind. Enrollment does not bind the repository or grant it a start. A missing, ambiguous, unknown or non-`default` binding, or a mismatched default, holds every ordinary enrolled conversation start before any broker grant or OpenHands request with a fixed reason phrase that names no credential or binding value; the isolated release preparation branch of a held release runs before this binding gate (see [Repository-role credentials](../README.md#repository-role-credentials-opt-in)). Only `default` is supported; non-default routing is not available and production repositories should not be enrolled. `repositoryInstances` has no environment override and is restart-only: a saved change waits until the next start.

**What to do.** For each repository you enroll in `openHands.repositoryCredentials`, add `owner/repo: default` under the top-level `repositoryInstances` map using its canonical lowercase `owner/repo` key, check that the `default` instance matches the active forge URL and kind, and restart ForgeHands. Repositories that are not enrolled need no action. The disposable real-credential verification remains tracked in #1671.

## Unreleased: `ai:hold` and `needs:operator` stop a waiting ticket

ForgeHands now reads the labels of a ticket right before its run starts. `HOLD_LABEL` (`ai:hold`) or `OPERATOR_LABEL` (`needs:operator`) on a ticket keeps the run in the queue until the label is off. Before, a ticket that waited for a dependency started when that dependency closed, whatever its labels were by then. `BLOCKED_LABEL` stops it too when it was put on after the run was asked for.

**What to do.** Look for open tickets that carry `ai:hold` together with a route label: they used to start and now wait. Take `ai:hold` off the ones that should run.

## Unreleased: the ticket watchdog ends in `ai:needs-human`

A ticket whose runs end three times in a row without a comment and without a pull request is now labelled `ai:needs-human` (`NEEDS_HUMAN_RUNS`, default 3; the label is `NEEDS_HUMAN_LABEL`, default `ai:needs-human`). Before, the second stall set `ai:blocked`; that no longer happens. A ticket the watchdog blocked before the upgrade keeps its `ai:blocked` until a person takes it off. Check your label filters and dashboards for `ai:blocked` on stalled tickets. To release a ticket that carries `ai:needs-human`, take the label off; the count then starts again. `NEEDS_HUMAN_RUNS=0` keeps the watchdog from labelling anything: a stalled ticket is started once more and then left alone. Labels set by hand (`ai:blocked`, `ai:hold`) are never changed by the watchdog.

## Unreleased: open pull requests of closed tickets are closed

A CI event (green, red or a sensitive review) of an agent pull request whose ticket is closed now starts no run, and the pull request is closed with a comment; its branch stays. This is on by default. To keep such pull requests open, set `CLOSE_PULL_ON_CLOSED_TICKET=0` before the upgrade. Pull requests of bots and pull requests without an `ai/issue-<n>` branch are not touched.

## Unreleased: status session revoke and the Secure flag

The status session cookie (`forgehands_status`, 8 hours) is now signed with a generation that lives in memory. Three things change for an operator.

- **Behind a TLS proxy, set `STATUS_COOKIE_SECURE=1`.** The cookie used to be `Secure` when the proxy sent `X-Forwarded-Proto: https`. ForgeHands no longer reads that header, so a browser behind a TLS-terminating proxy gets a cookie without `Secure` unless you set `STATUS_COOKIE_SECURE=1`. Any other value than `0` or `1` stops the start. Plain HTTP without the setting stays without `Secure`.
- **A restart ends the browser sessions.** Each process starts a new generation, so after an upgrade or a restart a browser logs in again with `STATUS_TOKEN`. Bearer and basic auth are unchanged.
- **A new control route** `POST /api/control/status-sessions/revoke` ends every status session at once. It needs the `CONTROL_TOKEN` bearer; a `STATUS_TOKEN` or a session cookie is refused. Use it after a session may have leaked.

Check it after the upgrade: with `STATUS_TOKEN` set, `curl -fsS -D - -o /dev/null -H "authorization: Bearer ${STATUS_TOKEN}" "https://<your-host>/status.json"` prints a `set-cookie` header, which ends in `; Secure` only when the connection is TLS or `STATUS_COOKIE_SECURE=1` is set.

## Unreleased: the status data has no totals of cost

`/status.json`, `/api/dashboard` and the dashboard WebSocket no longer add up the reported cost. An earlier note said that a script that totals `cost` keeps working. That no longer holds: change such a script to tokens.

- **Removed.** `cost` in `summary[repo].last_7_days` and `last_30_days`, in `issues[].usage`, its `by_kind`, `issues[].usage_by_role` and `expensive[]`; and `attempt_analytics.currencies`. Read the `tokens` next to them instead, and for a model `attempt_analytics.dimensions.requested_model[].spent`.
- **Changed.** `most_expensive_open_issues` ranks by tokens (prompt, completion and reasoning), and its rows have `tokens` in place of `cost`. `expensive` leaves out standalone pull requests, as `most_expensive_open_issues` already did.
- **Kept.** `issues[].runs[].cost` is the amount the ledger has for one run, now unrounded. Amounts from before this release may be sums over several conversations, so do not build a total from them. The ledger itself is not rewritten.

Check your scripts before the upgrade: `curl -fsS -H "authorization: Bearer ${STATUS_TOKEN}" "https://<your-host>/status.json" | jq '.most_expensive_open_issues[0]'` shows `tokens` after it.

## Unreleased: stricter HTTP input checks

Three checks now refuse what they used to accept. Most clients are unaffected.

- **WebSocket key.** `GET /dashboard/ws` (and any other WebSocket upgrade) answers `400` unless `Sec-WebSocket-Key` is the standard form: 24 base64 characters ending in `==`, decoding to 16 bytes. A key without the `==` padding, or with a character such as `-` or `*`, is refused. A client that follows RFC 6455 already sends this form.
- **JSON content type.** A webhook POST, or any other request that checks it, with a media type such as `application/jsonp` now gets `415` (`expected_json`). Only `application/json`, in any letter case and optionally followed by `;` and parameters, is accepted. Check any tool that sent a longer type; it must send `application/json`.
- **Dashboard asset path.** `/assets/.` and `/assets/..` (and `/assets/...`) get `404` with no file read. Dashboard assets are never requested by these names.

Nothing else changes: the routes, the status codes and the authentication stay as they were.

## Removing startup E2E runs

Remove `E2E_ON_START` from your deployment. ForgeHands ignores the old variable and no longer starts a new suite at startup. The former default scenarios run against isolated test services before the release image is published. Keep `E2E_REPO` only if you want to run the live suite manually. Historical startup results remain readable.

## From 0.4.x to 0.10.0 at a glance

Many features added since 0.4.0 are **on by default**, so a setup that only changes the image gets them. Check each row before you upgrade, and set its switch if you want the old behaviour:

| Since  | Feature, on by default                                                                                                            | Switch to turn it off                                                                      |
| ------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 0.4.10 | Review and merge in a repository without any CI workflow                                                                          | `REVIEW_WITHOUT_CI=0`                                                                      |
| 0.4.11 | A comment of `HUMAN_LOGIN` restarts a failed run                                                                                  | `COMMENT_RESTARTS=0`                                                                       |
| 0.6.0  | A stuck or timed out run is continued once; a round escalates to `escalate_to`                                                    | `RESUME_ATTEMPTS=0`, `FAILURE_ESCALATE=0`                                                  |
| 0.6.0  | A request for changes of the operator starts a round                                                                              | `HUMAN_REVIEW_ROUNDS=0`                                                                    |
| 0.8.0  | A paused run is resumed (up to 3 times)                                                                                           | `PAUSE_RESUMES=0`                                                                          |
| 0.8.0  | Nudge at 65 % of the iteration limit, stall alert after 90 minutes, ledger sync every 6 hours, closed tickets hidden after 7 days | `NUDGE_AT_PERCENT=0`, `STALL_ALERT_MINUTES=0`, `LEDGER_SYNC_HOURS=0`, `STATUS_HIDE_DAYS=0` |
| 0.8.2  | **A red default branch after a ForgeHands merge is reverted**                                                                     | `REVERT_ON_RED=0`                                                                          |
| 0.9.0  | A comment answers a planner and restarts it                                                                                       | `PLAN_ANSWER_RESTARTS=0`                                                                   |
| 0.9.3  | The review sweep every 10 minutes starts missing reviews and merges approved pull requests whose event was lost                   | `REVIEW_SWEEP_MINUTES=0`                                                                   |
| 0.9.7  | The stuck-PR watchdog blocks pull requests that nothing moves on                                                                  | `STUCK_PR_MINUTES=0`                                                                       |
| 0.9.8  | The ticket pre-flight checks a worker's ticket before it starts; the reviewer gets the forge's check results                      | `TICKET_PREFLIGHT=0`, `CHECKS_FROM_CI=0`                                                   |
| 0.9.10 | A worker that hands its ticket back is run again or escalated; an epic left open goes back to the planner                         | `HANDBACK_HANDLING=0`, `EPIC_GAP_REPLAN=0`                                                 |
| 0.9.18 | The ticket watchdog restarts stalled tickets                                                                                      | `TICKET_STALL_MINUTES=0`                                                                   |

Configuration that must change:

- **`two_keys` in `MERGE_POLICY`** (0.8.2) needs `SECURITY_REVIEWERS` and a `forgejo_token_secret` on every `sensitive_review` route, or ForgeHands does not start. Setups without `two_keys` are not affected.

## Upgrading to the next release: provider block settings (optional)

- **Nothing to do.** Four settings are new: `PROVIDER_BLOCK_RELEASE` (default `1`), `PROVIDER_BLOCK_SWEEP_LIMIT` (default `5`, 1 to 20), `PROVIDER_BLOCK_QUIET_MINUTES` (default `120`, 0 to 10080) and `PROVIDER_BLOCK_MAX_RELEASES` (default `2`, 1 to 5). The defaults keep the behaviour of the current release: the release stays on, and five blocks are swept per pass.
- **Switching the release off.** `PROVIDER_BLOCK_RELEASE=0` records no new provider block and releases none. The blocks already in the ledger are kept untouched, so a later switch back on resumes them. Until then a ticket with a provider block stays with the human.
- **Invalid values stop the start.** A value outside its range, or one that is not a whole number (`PROVIDER_BLOCK_RELEASE` takes only `0` or `1`), stops the start with a message that names the variable.

## Upgrading to the next release: run history directories are lower-case

Run history directories are now named with the owner and the repository in lower case, whatever casing the forge or your configuration used. Before, `Marcel/ForgeHands` and `marcel/forgehands` could each get a directory of their own. Digests written before the upgrade stay where they are, but ForgeHands reads only the lower-case directory, so an old directory with capitals in its name is no longer read, and its digests are no longer shown to new runs or pruned by retention. Merge them once, in `history/` beside `JOBS_FILE` and in `.forgehands/history/` of `WORKSPACE_DIR` if you use the workspace copy:

```sh
cd /path/to/history
for d in *[A-Z]*; do
  [ -d "$d" ] || continue
  lower=$(printf '%s' "$d" | tr 'A-Z' 'a-z')
  mkdir -p "$lower" && cp -an "$d"/. "$lower"/
done
```

Check the copy, then remove the old directories. Digests are named by a hash of the conversation, so files of the two directories do not collide. Digests from before this change may show `Conversation: [redacted]`; they are not rewritten. New digests show the conversation ID.

## Upgrading to the next release: release and hotfix tickets (opt-in)

- **New switches, all off by default.** `RELEASE_TICKETS=1` enables the ticket flow, `RELEASE_TICKET_LABEL` (default `release`) and `HOTFIX_TICKET_LABEL` (default `hotfix`) name the labels. Nothing changes without `RELEASE_TICKETS=1`.
- **State in the ledger.** The release state is kept in the job ledger (`JOBS_FILE`), not in a directory. No directory is needed before you enable the flow. See the next section for an older `.release-tickets` directory.
- **Required checks.** A repository in `RELEASE_REPOS` that should release by ticket needs `required_checks` listing its commit-status contexts. Without it the release is refused. `[]` states that no gate is wanted.
- **Token scope changes.** The forge token that ForgeHands already uses now also creates tags and releases in every release repository. The tag-only secret of the RC workflows is not used by this flow. The operator accepted this in docs/decisions.md.
- **The RC workflows stay.** They are not removed in this release; the ticket flow does not replace them yet.

## Upgrading to the next release: release ticket state is in the ledger

The state of each release ticket (tagged, released, waiting for the artifact, deployment proposed) is kept in the job ledger in `meta.release_tickets`, not in the directory `DATA_FILE` + `.release-tickets`. The ledger is the file a restart reads, so the state now survives a restart like the other ledger facts.

- **Automatic import, once.** On first use the release ticket records of an existing `DATA_FILE` + `.release-tickets` directory are copied into the ledger. The ledger then records that the import is done (`meta.release_tickets_imported`), and ForgeHands never reads or writes that directory again.
- **A record that cannot be read blocks.** If a file in the old directory is not a valid release record, the release is blocked with `journal_unavailable` and nothing is tagged. Fix or remove that file, then retry the merge or wait for the next delivery.
- **Clean up after the first start.** Once the first start has imported the records (`meta.release_tickets_imported` is set in the ledger), the `.release-tickets` directory is no longer needed and can be deleted. ForgeHands does not write to it again.
- **No directory to create.** A missing `.release-tickets` directory no longer blocks a release.

## Upgrading to the next release: the artifact wait and the deployment proposal (opt-in)

- **Only with `artifact_check`.** A repository without `artifact_check` in `RELEASE_REPOS` releases exactly as before: no wait, no pull request.
- **Waiting releases.** With `artifact_check` set, a ticket release waits for its artifact after the tag, up to `timeout_minutes` (default 60). The release state in the job ledger gets the new states `awaiting_artifact` and the ones after it (see the README release section).
- **Deployment pull requests.** With `deployment` set as well, a found artifact opens one pull request in the deployment repository, titled `feat(<stack>): <name> v<version>`. It is never merged by ForgeHands; review and merge it as before. The `pin_pattern` must now name the artifact's own line: `image: <artifact_check image>:{version}` for a container, `NAME={version}` for npm. Any other pattern stops the start with a `RELEASE_REPOS[...]` message. `deployment` without `artifact_check` also stops the start.
- **Allowed repositories.** With `RELEASE_TICKETS=1`, the deployment repository must be in `ALLOWED_REPOS`, or the start stops.
- **Token.** The deployment branch and pull request use the same forge token as the tag and release, in the deployment repository.

## Upgrading to the next release: the webhook mode is removed

ForgeHands no longer has a webhook mode. The mode forwarded signed issue events to an OpenHands Automation custom webhook and did not run the loop. Every installation now runs the direct mode, which starts the OpenHands conversations itself. No known installation runs the webhook mode.

**Before you upgrade.** Set up direct mode: `OPENHANDS_API_URL` and `OPENHANDS_API_KEY` (the backend key), and `LABEL_ROUTES` with a route for each trigger label. For most features also set `FORGE_URL` and `FORGE_TOKEN`. The [README](../README.md#openhands-setup) and `.env.example` show the settings.

**What changes.**

- ForgeHands refuses to start without `OPENHANDS_API_URL`.
- ForgeHands refuses to start while `OPENHANDS_WEBHOOK_URL` or `OPENHANDS_WEBHOOK_SECRET` is set, in the environment or in a mounted config file. Remove both; they are not read any more.
- The forge's webhook still goes to `/webhooks/forgejo`, `/webhooks/gitea` or `/webhooks/gitlab`, with the same signature check. Its answers no longer include `forwarded`. Configure the events that direct mode uses (see the README's forge setup), not only **Issues**.
- The OpenHands Automation webhook, its event automation and its secret are no longer needed. Remove them on the OpenHands side when you are done with them.

**Rollback.** Run the image of the release before this one, with its settings.

## Upgrading to the next release: hotfix stages, forge tokens and the reviewer metadata token

- **A release repository needs the hotfix stage workflow.** When `FORGEJO_HOTFIX_STAGE_ROUTE` is set, ForgeHands refuses to start if a release repository has no `.forgejo/workflows/hotfix-stage-anchor.yaml` on its default branch. Add that workflow to each release repository before you start the new version. Then the refusal does not apply.
- **The hotfix stage starts with `FORGE_TOKEN`.** The stage workflow is started with the main forge token, which needs permission to dispatch workflows on each release repository. No deployment variable names a separate staging token, so there is nothing to remove.
- **`EPIC_REVIEWER_METADATA_TOKEN` may equal `FORGE_TOKEN`.** ForgeHands no longer refuses this setting. The token must still differ from every `key_secret` value, and that check still applies. Keep a separate token if you want the reviewer's metadata access apart from the main token.
- **Before you upgrade,** nothing needs backing up; the ledger format does not change.
- **Rollback.** An older release does not check for the stage workflow, so a rollback needs no change to the workflow files.

## Upgrading to the decision inbox (opt-in)

The decision inbox is off after the upgrade and changes nothing until you set `DECISION_INBOX=1`. Turn it on in a staging instance first, and only then in production.

- **Default and switch.** `DECISION_INBOX=0` (or unset) keeps every hand-back as before: a comment and the blocked label for the human. `DECISION_INBOX=1` records a final hand-back of an issue run as a typed retry decision as well. Any other value stops the start. The switch needs `FORGE=forgejo` and `HUMAN_LOGIN`; on another forge, or without the login, the start stops with a message that names the missing piece.
- **Who answers.** Only `HUMAN_LOGIN` answers, with a comment on the affected issue that is exactly `/decision <id> <version> <retry|reject|defer> <reason>`. The comment reaches ForgeHands through the signed **Issue comment** webhook you already have (the same subscription as `COMMENT_RESTARTS`); ForgeHands then reads the comment again from Forgejo by its ID. Comments of anybody else, of the agent's own login, quoted commands and commands with mentions are not answers. Keep the webhook signing secret and `HUMAN_LOGIN` as they are.
- **The API answer.** `POST /api/decisions/resolve` also answers a decision. It needs `CONTROL_TOKEN`, which is the control bearer staged outside `AGENT_SECRETS` by #263. Use the same value only for this route: with `DECISION_INBOX=1` the start stops if `CONTROL_TOKEN` equals the forge token, the webhook secret, the OpenHands key, the status token or a value of `AGENT_SECRETS`. Do not put `CONTROL_TOKEN` in `AGENT_SECRETS`, in a prompt, in a file the agents can read, or in the dashboard: the dashboard never asks for it and never stores it. The route accepts the bearer only (no cookie, no query parameter, no basic auth), refuses any browser request (an `Origin` header, or a cross-site or same-site `Sec-Fetch-Site`) with 403 and sends no CORS headers. Keep it on private ingress, as the status page is.
- **Native review and merge authority.** A decision never reviews, approves, merges or removes `ai:hold`, and it never puts a route label back on the issue. A retry is one fresh run of the hand-back's route on the branch head that was recorded; a pull request still goes through the native reviews, the two-key and protected-path rules and the required checks, exactly as before. A decision that refers to a pull request is shown read-only with a link to the forge.
- **Checks before a retry.** Just before a retry is accepted and again before it is queued, ForgeHands reads the branch head and the issue. A changed head, a closed issue or `ai:hold` refuses the retry and queues nothing. A forge that cannot be read does the same. The run queues once per decision; a restart is repaired from the ledger.
- **The block of the hand-back.** A queued retry starts with the blocked label still on only when that label is the one its own hand-back added, which ForgeHands records at the hand-back. A hand-back from before this release has no such record: its retry waits (`blocked` in the log) until you take the blocked label off the issue.
- **Outstanding decisions when you turn it off.** `DECISION_INBOX=0` stops the decision workflow at once: no pending decision is answered, expired or resumed, and the answering comments are ignored, so a `/decision` comment becomes an ordinary comment of the human again. The decisions stay in the ledger (the `decisions` section of `JOBS_FILE`). A hand-back comment that named a decision still stands, and the human handles that ticket as before. Turning the switch back on picks the pending decisions up again; a decision whose window of seven days has passed is expired on the first tick.
- **Ledger.** The decisions are a section of `JOBS_FILE` (`jobs.json`), written with the same atomic rename as the rest of the ledger. A ledger without that section loads as before. Stop ForgeHands, or drain and stop it (see "Deploying without interrupting runs"), and copy `jobs.json` before the first start with the switch on. Rolling back to a release without the inbox needs that copy: that build runs no decision workflow, so restore the file taken before the upgrade if decisions were in flight.
- **What the pending count and age mean.** The dashboard's **Decisions** page, `/api/decisions`, `/status.json` (`decision_inbox`) and the gauges `forgehands_decision_inbox_pending` and `forgehands_decision_inbox_oldest_pending_age_seconds` count the decisions that wait for an answer (pending and deferred, not expired). The age is that of the oldest of them, since its creation. Zero means nothing waits, and zero is also the value while the switch is off.
- **Check it safely.** After the upgrade, with `STATUS_TOKEN` set, `curl -fsS -H "authorization: Bearer ${STATUS_TOKEN}" "https://<your-host>/api/decisions?view=pending&limit=1"` returns 200 and one page, and the same request without the token returns 401. With the switch off the route answers 404. The request is read-only; it changes nothing. The answer route with an empty body and the control bearer answers 400, and without a bearer 401; do not send a valid body to test it.

## Upgrading to the audit trail: the timeline, its routes and retention

- **The audit is part of the ledger.** The timeline is the top-level `audit` object of `JOBS_FILE` (normally `jobs.json`). It is not a second file. A ledger that predates the audit loads with an empty timeline and an explicit `legacy` gap. Nothing is rebuilt from the jobs, so no history is invented for the time before the upgrade. The file is ledger version 7 (the same version as the risk holds below). A version 6 file loads unchanged and is saved as version 7 on the first write after the upgrade, so a rollback to a build that reads only version 6 needs the backup taken before that first write.
- **Before you upgrade,** stop ForgeHands, or drain and stop it (see "Deploying without interrupting runs" in the README), and copy `jobs.json`. Keep that copy until the new version has run for a while.
- **Retention is bounded.** The timeline keeps at most 10,000 events and at most 8 MiB of serialized JSON, drops events older than 30 days, and keeps at most 256 gap markers. The oldest events go first, and the sequence numbers are never reused, so a rotated prefix shows up as missing history, not as renumbered history. There is no setting for these bounds in this release.
- **Storage growth.** The audit part of the file is at most about 8 MiB. Watch the size of `jobs.json` and the `gaps` list of `/api/audit`, not a metric labelled with correlation identifiers. Correlation identifiers are never Prometheus labels.
- **Crash windows.** A write is one atomic rename: after a crash the file holds either the previous complete state or the new one. Events staged but not yet renamed are lost with the crash, and their loss is not recorded, because the process that would record it is gone. A conversation start whose answer was lost stays an intent without an outcome; after a restart it shows as an `unpaired_intent` gap until a matching outcome is committed. A failed write that the process survives is recorded as a `write_failed` gap on the next successful write.
- **Incomplete history is marked, not repaired.** Gaps (`legacy`, `corrupt_record`, `unsupported_record`, `missing_sequence`, `unpaired_intent`, `write_failed`) tell a reader that the timeline is incomplete. Replay reports them; it never fills them in, and it never writes to the ledger.
- **Trust boundary.** The timeline is a local file with the same trust as the rest of the ledger. Anyone who can write the data directory can change or delete events. Records are linked by a hash chain, which `node tools/verify-audit.ts jobs.json` checks offline from a source checkout. The chain shows partial edits only: there are no signatures or remote copies, and a rewrite of the whole file stays undetected unless the chain is anchored in a separate repository (README, [The external anchor](../README.md#the-external-anchor)), so the audit is not tamper-proof and must not be presented as forensic evidence.
- **Schema evolution.** Each event carries `schemaVersion: 1`. An event with a schema version this build does not know is kept only as an `unsupported_record` gap, never read with fields dropped. A ledger written by a newer ForgeHands stops the start instead of being rewritten.
- **Backup and recovery.** Back up the whole ledger from a stopped or drained instance, with the ForgeHands version that wrote it. Restoring a backup restores jobs and audit together; restoring only the audit is not supported. An optional checksum (for example `sha256sum jobs.json > jobs.json.sha256`) detects a damaged copy. It does not make the file tamper-proof, because a checksum stored beside the file can be rewritten with it.
- **Rollback.** An older build refuses a ledger written by a newer one. To roll back, stop ForgeHands, restore the backup taken before the upgrade and start the older version. Jobs and audit events recorded after the upgrade are lost with that restore. Audit records are never replayed into the live state, and a replay never changes a job.
- **Operator acts in the timeline.** Hand-overs to a human, decision answers and expiries, and accepted or refused control actions (drain, pause, resume, limit set or clear) are now events of the timeline. Each is keyed so that a restart adds no second event. A control event names no ticket, and no event holds an operator's reason or a worker's comment. Expect more events per ticket after the upgrade; the 30-day and 10,000-event bounds are unchanged.
- **Check the read-only endpoint.** After the upgrade, with `STATUS_TOKEN` set, `curl -fsS -H "authorization: Bearer ${STATUS_TOKEN}" "https://<your-host>/api/audit?limit=1"` returns 200 and one page. The same request without the token returns 401, and without `STATUS_TOKEN` in the environment the route returns 403, even with `STATUS_PUBLIC=1`. Public status never carries audit records.

## Upgrading to 1.0.0-rc.10: the mounted configuration file

- **Docker writes a config file on first start.** If `/app/data/config.yaml` is missing, ForgeHands writes it with mode `0600`, with safe defaults and the ordinary settings migrated from your environment. Check the file after the first start. An existing file is never replaced.
- **An existing file takes precedence.** Settings it omits still fall back to the environment. Credentials stay in environment variables. Mount the directory, not the single file. See the file configuration in the [README](../README.md).

## Risk rules: advisory by default, enforced on opt-in

Upgrading changes nothing for a repository whose `MERGE_POLICY` entry has no `risk` object. The schema and its validation are in the [README's Risk rules section](../README.md#risk-rules). The `risk` object sits in the repository's `MERGE_POLICY` entry, set by the operator in the environment or the trusted mounted config file, never in the repository. There is no separate variable. ForgeHands reads `MERGE_POLICY` at start, so restart after you change it.

- **The default is advisory.** A `risk` object without `mode` is `advisory`. There are no built-in rules, path globs or named checks: `rules` defaults to none and `trusted_check_publishers` to `[]`. Adding `risk` removes no existing `deny` or `two_keys` entry and grants no access.
- **Advisory changes no merge.** It records one assessment per merge decision in the ledger's `risk_records` (at most 500, newest first; a record older than seven days is pruned on the next save, see `RISK_RECORD_LIMIT` and `RISK_RECORD_KEEP_MS` in `src/store/job-store.ts`) and shows the newest 20 under `risk_assessments` in `/status.json`, `GET /api/dashboard` and the dashboard's read-only **Risk assessments** section.

**Before you opt into `enforced`, check in advisory mode:**

1. In the dashboard or `/status.json`, each row's severity, matched rule ids and missing evidence match what the pull request changes. Check the merge decision log line too: it names the policy revision, head, severity, rule ids and missing evidence.
2. Missing evidence has stable codes: `diff_unknown`, `check_missing:<name>`, `migration_proof_missing:<name>`. A check name must be the exact name the forge reports.
3. Trusted check publishers are dedicated CI logins, never the pull request worker. Each named check reports `success` on the exact head from one of them.
4. A rule above `low`, or one with `security_review: true`, needs `SECURITY_REVIEWERS` and a `sensitive_review` route with its own `forgejo_token_secret`. Startup names whichever of these is missing and refuses to start. A complete configuration starts.

**Enforced mode** (`"mode": "enforced"`) adds requirements after every existing guard. It can only wait or hand over; it never merges a pull request that a guard refuses. A pull request waits or goes to a human in these cases:

- `risk_checks_missing`: a named check has not reported `success` on this head from a trusted publisher. The next look decides again.
- `migration_proof_missing:<name>`: a named migration proof did not report `success`. The pull request goes to a human.
- `awaiting_security_review`, `security_review_missing`, `security_review_stale`, or `CONCERNS` in the review: the review must be an exact `OK` from a `SECURITY_REVIEWERS` login that names this head, merge base and policy revision. A missing, stale or unreadable comment is no verdict.
- `risk_stale`: the head or merge base moved since the assessment. `risk_unavailable`: this look has no assessment. Neither merges.
- `human: true`, an unknown severity or an unverifiable diff: the pull request goes to a human.

Unreadable evidence never means low risk. A diff ForgeHands cannot verify has unknown severity, and a status whose creator cannot be attributed counts as missing evidence.

**What a hand-over does.** ForgeHands writes one comment per pull request for each head, merge base, policy revision and reason. It mentions `HUMAN_LOGIN`, and it sends one notice to the operator's notification channels. A restart can repeat that once. The risk gates write no typed decision record: the decision inbox does not see them until the shared decision contract (#175) is in. The workflow-backed gates (#177 and #178) are not built, so this rollout gives no workflow stage gate.

**Rollback without a ledger change.** Set the repository's `mode` back to `"advisory"`, or remove the `risk` object, and restart. The gates stop on the next look. Holds an enforced run recorded stay in the ledger with their risk fields; with no risk record, ForgeHands does not compare those fields, so they run out as ordinary two-key holds. Changing `rules` changes the policy revision, so under `enforced` a hold tied to the old revision starts again.

**Rollback to an older build (ledger).** The current build writes ledger version 8, and a build below that refuses the file. Risk records came with version 4 and risk hold fields with version 7, so any build older than this one needs the same restore. Before the upgrade, stop ForgeHands or drain it, then back up the ledger (`JOBS_FILE`, normally `jobs.json`). To roll back, stop ForgeHands, restore that backup and start the older version. Jobs, audit events and risk records written after the backup are lost. Do not edit the file's `version` to bypass the check.

## Upgrading to ledger version 7: risk holds record their base and policy

- **The ledger is version 7.** A hold that a risk gate adds in `enforced` mode now also records the pull request's merge base (`risk_merge_base`) and the policy revision (`risk_policy_revision`). Both fields come as a pair, or not at all. Holds written before the upgrade and holds of other kinds keep their shape. Version 6 files load unchanged and are saved as version 7 on the next write.
- **Before you upgrade,** stop ForgeHands and back up the ledger (`JOBS_FILE`, normally `jobs.json`).
- **What changes after the upgrade.** Before a merge in `enforced` mode, ForgeHands reads the pull request again. If its head or merge base no longer matches the assessed record, the merge is refused with `risk_stale` and nothing is merged. A risk hold starts again when its base or the policy revision changes.
- **Rollback is not compatible.** A ForgeHands below this version refuses a version 7 file with the message that it was written by a newer ForgeHands. To roll back, stop ForgeHands, restore the backup taken before the upgrade, and start the older version. Changes made after the backup are lost. Do not edit the file's version to bypass the check.

## Upgrading to ledger version 8: deployment proposals record the artifact

- **The ledger is version 8.** A deployment proposal that ForgeHands creates or adopts now also records the verified artifact identity (`artifactIdentity` on the release ticket's deployment record). Version 7 files load unchanged and are saved as version 8 on the next write. Release tickets written before the upgrade get no invented identity.
- **Before you upgrade,** stop ForgeHands and back up the ledger (`JOBS_FILE`, normally `jobs.json`).
- **Rollback is not compatible.** A ForgeHands below this version refuses a version 8 file with the message that it was written by a newer ForgeHands. To roll back, stop ForgeHands, restore the backup taken before the upgrade, and start the older version. Changes made after the backup are lost. Do not edit the file's version to bypass the check.

## Upgrading to ledger version 4

- Before starting the new version, stop ForgeHands and back up the configured ledger (`JOBS_FILE`, normally `jobs.json`).
- Version 2, versionless, and version 3 ledgers load without inventing risk records. Existing valid attempts remain. The next save writes version 4, with `risk_records` omitted until a valid explanation is recorded.
- For rollback to a version that reads only through v3, stop ForgeHands and restore the pre-upgrade backup before starting the older version. The older version refuses a v4 file. Do not edit the file's version to bypass the check. Changes made after the backup will not appear in the restored ledger.

## Upgrading to 1.0.0-rc.7: attempt records and ledger version 3

- **The ledger is version 3.** The ledger (`jobs.json`) gains an `attempts` collection. Version 2 and versionless files migrate on the first start without backfill: no historical attempts are invented. The next save writes version 3.
- **What an attempt record holds.** Scalar telemetry only: identifiers, route, profile and tier, workflow kind and stage, round, retry, timestamps in milliseconds, terminal reason, infrastructure kind, models, provider, token totals, cost amount and currency, and review verdict. A record never holds prompts, event bodies, credentials, personal data or provider payloads.
- **Retention.** The newest 10,000 attempts are kept. A terminal attempt is removed 30 days after it finished, a non-terminal one 30 days after it started. Job and merge retention are unchanged.
- **Attempt capture.** Version 1.0.0-rc.7 introduced the store but did not write attempts. For behaviour on `master`, see [Attempt telemetry](../README.md#attempt-telemetry); earlier conversations are not backfilled.
- **Rollback is not compatible.** Before upgrading, take a backup copy of `jobs.json`. An older build refuses a version 3 file, saying it was written by a newer ForgeHands. To roll back, restore the backup (attempts recorded after the upgrade are lost), or move the file away to start with an empty ledger.

## Upgrading to 0.10.0: `ai:hold` stops every merge, and the ledger checks its version

- **`HOLD_LABEL` (`ai:hold`) stops every merge ForgeHands would make**, not only a two-key merge. This includes plain approved pull requests and revert pull requests (`REVERT_ON_RED`). The refusal is counted as `forgehands_merge_refusals_total{reason="held_label"}`. Taking the label off an approved pull request looks at the merge again. If you used `ai:hold` for another purpose on agent pull requests, choose another label or set `HOLD_LABEL`.
- **The ledger (`jobs.json`) is read according to its `version`.** A ledger written by a newer ForgeHands stops the start with a message instead of being read with parts lost. A rollback below 0.10.0 still reads the file, because the format is unchanged. An entry that is not valid is left out and logged as `ledger: dropped an invalid entry of <collection> (<key>)`. Seeing these lines once after the upgrade is expected for entries older releases left behind. Seeing them again points to a problem.
- **A label set again while ForgeHands checks the delivery of a run that just ended** no longer starts a second run on the same ticket.

## Upgrading from 0.3.x to 0.4.0

This page is for an operator who runs ForgeHands `v0.3.x` in direct mode (webhook mode has no breaking change). A 0.3.x setup starts on 0.4.0 and behaves as before once you have checked the three items under "Before you upgrade". Everything new is off or unchanged until you switch it on.

### Before you upgrade

1. **`TIER_WEEKLY_BUDGETS` is gone.** The weekly cost cap per tier no longer exists. If the variable is still set, ForgeHands logs `TIER_WEEKLY_BUDGETS is ignored, it was removed in 0.4.0` at start and carries on; runs of a tier are then no longer held back by accumulated cost. Remove the variable and, if you relied on the cap, use `max_budget` on the routes (it caps one run) and `MAX_RUNS_PER_HOUR` (the global guard).
2. **The ledger of v0.2.0 to v0.2.4 is no longer read.** A `jobs.json` written since v0.2.5 is `{"version": 2, ...}` and loads as before. A file that is a bare JSON array (the v0.2.0 to v0.2.4 format) now stops the start with `Invalid job store`. A 0.3.x ledger is already in the new format. If you still have an old file, start any v0.2.5 to v0.3.x release once, which rewrites it, then upgrade; or delete it and accept that the history, the seen labels and the rounds used are lost.
3. **Variables that are stricter or wider than before.**
   - `STATUS_TOKEN` is new; when set it must be at least 16 characters, otherwise the start fails.
   - `ALLOWED_REPOS`, `MERGE_POLICY` and `REPO_WEIGHTS` now accept paths with subgroups (`group/sub/project`) for GitLab. Every entry you had still validates; on Forgejo and Gitea a path with more than one slash never matches a repository.

Nothing else is required. In particular the default `VERDICT_SOURCE` is `comment`, the 0.3 behaviour. Set it explicitly if you want that to stay so whatever the defaults become:

```sh
VERDICT_SOURCE=comment
```

### What changed without a switch

These apply from the first start on 0.4.0:

- **An approved pull request on a protected path that conflicts** with the default branch gets a conflict round once the forge reports it as not mergeable, instead of waiting for a human who cannot merge it. The hand-over to the human is one comment (what is done, why a human, what the security review found) that waits for a security review still under way.
- **An iteration limit is not retried.** A run that reached its iteration limit ends as `max_iterations` (which `SPLIT_LABEL` sends to the planner) instead of being run once more.
- **Quota holds.** A tier out of quota is held back at most `QUOTA_HOLD_MAX_HOURS` (default 8; it was a fixed 6 hours), and a job is given up after `QUOTA_GIVE_UP_HOURS` (default 24) out of quota instead of after 12 attempts. Reset times given in words ("reset after 4h 12m") are read.
- **The status page** gains a summary above the ticket table and refreshes itself every 30 seconds.
- **The start logs a warning** when `STATUS_TOKEN` is not set: `/status`, `/status.json` and the new `/metrics` are then open to everybody who can reach the port.
- **The code moved**: `src/forgejo/` is now `src/forge/`. This matters only if you patch or script against the source.
- **The revert rate is measured** (`forgehands_merges_reverted_ratio`, the revert fields of the status summary). It needs no switch; the alert is off until you set `REVERT_RATE_ALERT`. The figure is built from the merge ledger from now on: a revert merged before the upgrade is found only when it is among the last 20 closed pull requests of a push to the default branch after the upgrade, so the figure for the first 30 days may read low.

### New features and their switches

| Feature                                                                                    | Switch                                                                                                                                 | Default       | Where to read                           |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------- | --------------------------------------- |
| Gitea and GitLab as forges                                                                 | `FORGE=gitea` or `FORGE=gitlab`; neutral names `FORGE_URL`, `FORGE_TOKEN`, `FORGE_WEBHOOK_SECRET` (the `FORGEJO_*` names keep working) | `forgejo`     | README, Forge setup                     |
| Native reviews as the verdict, several approvals                                           | `VERDICT_SOURCE=review` or `both`, `REQUIRED_APPROVALS`, `forgejo_token_secret` on review routes                                       | `comment`, 1  | README, Reviewer accounts               |
| Escalation of the last round to a stronger profile                                         | `escalate_to` on a round route, `ESCALATE_FROM_ROUND`                                                                                  | off           | README, Follow-up rounds and escalation |
| Dependency bot pull requests (Renovate)                                                    | `BOT_AUTHORS`, `BOT_BRANCH_PREFIXES`, `BOT_FIX_ROUNDS`                                                                                 | off           | README, Dependency bot pull requests    |
| Reminders for pull requests that wait for a human                                          | `REMIND_AFTER_DAYS`, `REMIND_MAX`, `STALE_LABEL`                                                                                       | off           | README, Reminders                       |
| Notifications of ForgeHands' own (SMTP, webhook, daily digest) instead of the forge's mail | `SMTP_*`, `NOTIFY_WEBHOOK_URL`, `NOTIFY_IMMEDIATE`, `NOTIFY_DIGEST`, `HUMAN_MENTION`                                                   | off           | README, Notifications                   |
| Dry run                                                                                    | `DRY_RUN=1`, `DRY_RUN_REPOS`                                                                                                           | off           | README, Dry run                         |
| Cleaning of the OpenHands workspace and a disk guard (0.7.0)                               | `WORKSPACE_CLEANUP_DIR`, `DISK_WARN_PERCENT`, `DISK_MIN_FREE_GB`                                                                       | off           | README, Cleaning the workspace          |
| Token for the status page, summary, Prometheus metrics                                     | `STATUS_TOKEN`, `GET /metrics`                                                                                                         | open          | README, Status page and metrics         |
| Revert rate of the merges and an alert above a threshold (per repository, once a day)      | `REVERT_RATE_ALERT` (percent), `REVERT_RATE_MIN_MERGES`                                                                                | off (`0`), 10 | README, The revert rate                 |

### Setting up reviewer accounts (optional)

If you want branch protection to see the reviews, move to native reviews. It needs a forge user per reviewer, so that the author of a pull request is not its approver. The short path, in full in README "Reviewer accounts":

1. Create the reviewer user and a token. Give it write access.
2. Add the token to `AGENT_SECRETS` under its own name and to the review route as `forgejo_token_secret`.
3. Set `VERDICT_SOURCE=both`, subscribe the webhook events for approved and rejected reviews, set the branch protection (required approvals, approvals whitelist, dismiss stale approvals) and add the reviewer logins to `ALLOWED_SENDERS` if you use it.
4. When every review route has its token, set `VERDICT_SOURCE=review`.

### Checking the upgrade

1. Set `DRY_RUN=1` for the first start. ForgeHands judges and logs every write but sends none (README "Dry run").
2. Open `/status` (with `STATUS_TOKEN` if you set one) and look at the summary and the queue.
3. Check `/healthz`, then remove `DRY_RUN` and restart.

A rollback to 0.3.x works: v0.3.10 loads a `jobs.json` written by 0.4.0 (including `dry` jobs and the new ticket fields) and starts with a 0.4 configuration, because it ignores the route fields it does not know (`escalate_to`, `forgejo_token_secret`) and the new variables. Checked with the code of both releases; not tried against a live forge. Two things to do first:

- **Take the reviewer tokens out of `AGENT_SECRETS`.** 0.3.x hands every entry of `AGENT_SECRETS` to every conversation; keeping a reviewer's token private to its route is a 0.4 feature. Left in, the worker would hold the reviewer's token too.
- Features you switched on, such as reviews by users of their own, bot pull requests, escalation or reminders, are not understood by 0.3.x and simply do nothing; with `VERDICT_SOURCE=review` the reviewer posts a native review, but 0.3.x looks for a verdict comment and a label, finds none and hands the pull request to a human after two reviews, so switch to `comment` (and the old reviewer prompt) before you roll back.

## Upgrading to 0.4.10: repositories without CI

A repository that has no workflow file never produces a CI run, so until now the pull request of an agent (or of a bot) there was never reviewed, never approved and never merged. From 0.4.10 the review starts without waiting for a green run in such a repository. Nothing else changes: **a repository that has any workflow file behaves exactly as before** (red, pending, and "no status yet" all keep waiting for the real run).

- **The switch is `REVIEW_WITHOUT_CI`, default `1`.** Set `REVIEW_WITHOUT_CI=0` to restore the old behaviour everywhere. Any other value stops the start with `REVIEW_WITHOUT_CI must be 0 or 1`.
- **How "no CI" is decided.** At the head commit of the pull request the commit has no commit status at all, and `.forgejo/workflows`, `.gitea/workflows` and `.github/workflows` (Forgejo's order; the first folder that exists counts) hold no `.yml` or `.yaml` file. ForgeHands reads that through the contents API. A forge that cannot be read starts no review.
- **Webhook events.** The review starts from the **Push** event you already send, and from **Pull request** events (opened, reopened, synchronized) for a pull request that is opened after its branch was pushed. If your webhook sends only the label event of pull requests, add the pull request events, or a branch pushed before its pull request exists is only reviewed with its next commit.
- **Merge.** `MERGE_POLICY` merges a pull request of such a repository on the approved review alone; the merge comment says `there is no CI in this repository` instead of `CI green`. Nothing is merged without `MERGE_POLICY` for the repository, as before.
- **Not covered.** GitLab (the switch has no effect there).
- **Rollback.** Set `REVIEW_WITHOUT_CI=0` (or go back to 0.4.9: it ignores the variable and never starts such a review).

## Upgrading to 0.4.11: a comment restarts a failed run

A comment of the operator (`HUMAN_LOGIN`) on an issue whose last run failed, or was handed to him, starts that run again, with the same label, and the run reads the comment. Until now such a run stayed failed until its label was taken off and put on again. README "Comments and earlier work" describes the rules.

- **The hook must deliver `issue_comment`.** Add the **Issue comment** event to the webhook of each allowed repository (Forgejo and Gitea). The reference installation's hooks already do. Without the event nothing changes.
- **Switches.** The feature needs `HUMAN_LOGIN`, which is off without it. `COMMENT_RESTARTS` (default `2`) caps the restarts per issue and label; `COMMENT_RESTARTS=0` switches the feature off. Any other value than an integer from 0 to 100 stops the start with `COMMENT_RESTARTS must be an integer between 0 and 100`.
- **What changes without a switch.** Nothing else. A comment on a pull request, an edited or deleted comment, and a comment of anybody else are ignored as before. The ledger gains a `dedupe` section (the ids of comments that restarted a run, and the notices sent); 0.4.10 ignores it.
- **Rollback.** Go back to 0.4.10: it ignores `issue_comment` events and the new ledger section, so comments no longer restart runs.

## Upgrading to 0.5.2: a comment on the parent delivers a run

A worker run on a ticket that blocks another ticket (its parent) now counts as delivered when the agent user comments on that parent, as it already did for a comment on the ticket itself. Before, such a run was run once more and then failed as `no_delivery`, and the parent waited for ever. README "A run that finishes without delivering is not done" has the rule.

- **No switch.** Nothing to set. The forge is read with two more calls: `GET /user` (once) and `GET /issues/<n>/blocks`. A failed read counts as no delivery, as before.
- **What you see.** The log says `<repo>#<n>: delivered as a comment on #<parent>` and the status page shows the run as done with that comment. ForgeHands does not close the ticket.

## Upgrading to 0.6.0: a stuck or timed out run is continued before a human is asked

**Behaviour change.** A run that ends `stuck` (OpenHands' stuck detection) or hits `MAX_RUN_MINUTES` used to hand its ticket or pull request to a human at once. From 0.6.0 ForgeHands first continues it, then escalates a round, and only then calls a human. README "Humans and failures" describes the three stages.

- **Stage A, resume (`RESUME_ATTEMPTS`, default `1`).** One message goes into the same conversation (the run stopped as `stuck` or `timeout`, do not repeat what was done last, take another approach, finish with a summary) and the run starts again on that conversation. A timed out run is paused first. Set `RESUME_ATTEMPTS=0` to switch it off; at most `5`. Any other value stops the start with `RESUME_ATTEMPTS must be an integer between 1 and 5`.
- **Stage B, escalate (`FAILURE_ESCALATE`, default `1`).** A round on a route with `escalate_to` that is still stuck, timed out or out of iterations starts once more on the profile of that route, once per head commit of the pull request, and not counted against `MAX_ROUNDS`. Set `FAILURE_ESCALATE=0` to switch it off. Any other value than `0` or `1` stops the start with `FAILURE_ESCALATE must be 0 or 1`.
- **Stage C, the human.** Unchanged, once A and B are used up or do not apply.

**What it costs and what it changes.**

- Each stuck run now costs one more OpenHands run on its conversation, and a round that escalates runs on the escalation profile (the stronger model, possibly with a higher cost). Point `escalate_to` only at a profile you trust for that repository, as before.
- An iteration limit (`max_iterations`) is not continued; a round that reaches it escalates at once, an issue run goes to `SPLIT_LABEL` as before.
- Quota holds, `ERROR_RETRIES`, the `no_delivery` re-run, comment restarts and `DRY_RUN` are unchanged.
- The ledger gains the fields `resumes`, `resumed_from`, `resumed_at`, `resume_pending`, `failure_escalation` and `escalated_after`. Version 0.5.1 ignores them.
- The metrics `forgehands_resumes_total{kind,state}` and `forgehands_failure_escalations_total` and the status page ("resumed", "escalated after stuck") are new.

**To keep the old behaviour** set both switches:

```sh
RESUME_ATTEMPTS=0
FAILURE_ESCALATE=0
```

**Rollback.** Go back to 0.5.1. A job whose conversation was continued when it went back is polled as before: its conversation state decides, and a stuck conversation goes to the human as 0.5.1 did. The unanswered run call of such a job (`resume_pending`) is not repeated by 0.5.1.

### Also in 0.6.0: a request for changes of the operator starts a round

In comment mode (the default `VERDICT_SOURCE=comment`) a formal request for changes of `HUMAN_LOGIN` on a pull request did nothing; the label `ai:changes` had to be set by hand. From 0.6.0 that request starts the changes round itself, as the label does.

- **The switch is `HUMAN_REVIEW_ROUNDS`, default `1`.** `0` restores the old behaviour. It needs `HUMAN_LOGIN`; without it the feature is off and the start logs nothing about it. Any other value than `0` or `1` stops the start with `HUMAN_REVIEW_ROUNDS must be 0 or 1`.
- **Webhook events.** The review events of the webhook must reach ForgeHands: **Pull request review approved**, **Pull request review rejected** and **Pull request review comment** (`pull_request_review_approved`, `pull_request_review_rejected`, `pull_request_review_comment`). The reference installation's hooks already deliver them: its Forgejo **Pull request** event expands to them, so nothing has to be added there. Without the events nothing changes.
- **ALLOWED_SENDERS.** The request is checked against `ALLOWED_SENDERS` like any rejection. If that is set, `HUMAN_LOGIN` has to be on it, or his review starts nothing.
- **What changes without a switch.** Nothing else. Reviews of anybody else are still ignored in comment mode, and with `VERDICT_SOURCE=review` or `both` the review path is the one of 0.5.1.
- **Rollback.** Set `HUMAN_REVIEW_ROUNDS=0`, or go back to 0.5.1, which ignores the review comment events and the new fields of the review event.

## Upgrading to 0.9.5: a merged revert reopens and restarts its ticket

**New, on by default (`REVERT_RETRIES`, default `1`).** Until now a revert of a merge that turned the default branch red was started, but after it was merged nothing followed: the ticket stayed closed. Now, when the revert pull request is merged, ForgeHands reopens the ticket, comments once with the cause, and starts the worker again, once (see README, "After the revert").

- **What you see.** The ticket reopens and the worker runs again. The comment quotes the revert's own account of the failed step; the revert run now also writes that account into its pull request body. The counter `forgehands_revert_retries_total` counts the restarts. At the limit the ticket gets `ai:blocked` and the human is called.
- **Reopened tickets block their dependents.** A ticket that depends on the reopened one waits again. That is the intended order.
- **Needs push events.** The revert's merge is seen on the push to the default branch, so `UPDATE_BRANCHES` must not be `0`.
- **Caveat.** A revert that was merged before this version is not picked up: its record does not exist. Reopen such a ticket by hand, or leave it.
- **Rollback.** Set `REVERT_RETRIES=0`. The ledger gains `reverts`; the previous version ignores it.

## Upgrading to 0.9.3: the review sweep starts the missing reviews

**New, on by default.** A pull request whose head never got a review (a lost or deferred event, or a round that ended without a new commit) used to wait for ever. Now every `REVIEW_SWEEP_MINUTES` (default `10`) ForgeHands starts the review of such a head, when its CI is green or absent.

- **What changes.** Some open pull requests get a review they did not get before. They go through the usual verdict, and an approved one merges as it always would. The first pass runs about 90 seconds after start, then every interval; at most 5 reviews a pass.
- **What to check.** The first pass logs one line per start (`<repo>#<n>: head <sha7> has no review, starting it`). A pull request you parked without a label, and that has no review on purpose, will now get one: set `BLOCKED_LABEL` or `ai:hold` on it, or set `REVIEW_SWEEP_MINUTES=0`.
- **Rollback.** Set `REVIEW_SWEEP_MINUTES=0`. Nothing else is written.

## Upgrading to 0.8.0: the ledger is closed up, the status page hides old tickets

This is a feature release on top of 0.7.0 and nothing needs a change. Three things are new; each one is on by default and can be switched off.

- **`LEDGER_SYNC_HOURS`** (default `6`, `0` = off). The ledger reads the state in the forge of the tickets it holds as open and marks the closed ones closed, at most 60 reads a pass. On the first start a ledger with many dead tickets is worked off over several passes. Needs `FORGEJO_URL` and `FORGEJO_TOKEN`.
- **`STATUS_HIDE_DAYS`** (default `7`, `0` = hide nothing). Closed tickets older than that are left off `/status` and `/status.json`; `/status.json` gets `hidden` (their count) and `?all=1` shows them. The counters are not affected.
- **The follow-up figure in the digest** (`NOTIFY_DIGEST`): one line on the follow-up fixes after the automatic merges of 7 days. It is read from the forge, at most 120 calls a digest, and Forgejo and Gitea only. It is a quality figure, not a task for you.

### Also in 0.7.0: the workspace is cleaned up

Every OpenHands run clones the repository into its own directory below the workspace, and nothing removed them. On one host 35 GB sat in about 60 of them (mostly `node_modules`), the disk filled up, and the next deploy and the runs failed. From 0.7.0 ForgeHands can remove them itself and keep new runs from starting while the disk is nearly full.

- **The version.** This is a feature release, not a fix: it adds settings, a notification kind (`disk_full`), a field of the status JSON and a new behaviour (queued runs wait on low disk space). So it takes the minor number. The release commit sets it; the feature branch does not.
- **Off until you set it.** Nothing changes without `WORKSPACE_CLEANUP_DIR`. Mount the host directory of the OpenHands workspace into the ForgeHands container and set the variable to the mount point (README: Cleaning the workspace). The path must be absolute and not `/`; otherwise the start fails with a message that names the variable.
- **Check the permissions first.** OpenHands writes its clones as root; the ForgeHands image runs as `node`. A delete that the user may not make fails, is logged and is tried again every pass, so the disk keeps filling. Give the ForgeHands container a `user:` that may delete them, or check that the clones are owned by it.
- **Try it in a dry run.** Set `WORKSPACE_CLEANUP_DRY=1` first: the log then says `would be cleaned` for each directory and deletes nothing. Remove the variable when the list looks right.
- **Settings and their defaults.** `WORKSPACE_KEEP_HOURS` 12 (a finished run's clone), `WORKSPACE_KEEP_FAILED_HOURS` 72 (a failed run's, to look at it), `WORKSPACE_ORPHAN_HOURS` 48 (a clone no ledger job names), `DISK_WARN_PERCENT` 85 (one `disk_full` notification a day), `DISK_MIN_FREE_GB` 3 (no new run below it). `0` switches the two disk settings off.
- **What changes without a switch.** Nothing. The `disk_full` notification is sent whenever a channel is configured, without `NOTIFY_IMMEDIATE`, but only once the feature is on.
- **Rollback.** Unset `WORKSPACE_CLEANUP_DIR`. Directories already removed stay removed; nothing else is written.

## Upgrading to 0.7.1: a paused run is resumed, not split

**Behaviour change.** A run that ends `paused` used to count as a ticket that is too big: with `SPLIT_LABEL` the planner was asked to split it, and without it the human was called. An OpenHands restart pauses the runs that were going, so healthy tickets were split for nothing (openapi-generator #32 was split into two sub-tickets, a small ticket). From 0.7.1 a pause is an interruption: the run continues on its own conversation, and it is never split.

- **Pause resume (`PAUSE_RESUMES`, default `3`).** One neutral message goes into the conversation ("the run was interrupted ... continue from where you stopped ... end with the finish tool") and the run starts again, for every kind of run. Its budget is its own: stuck and timed out runs keep `RESUME_ATTEMPTS`, and the pauses do not use it up or the other way round. Set `PAUSE_RESUMES=0` to switch the resume off; a paused run then goes to the human (never to the planner). Any other value than an integer from 0 to 10 stops the start with `PAUSE_RESUMES must be an integer between 1 and 10` (`0` is the switch, the message does not mention it).
- **How to stop a run now.** Remove its trigger label from the ticket (for a round, from the pull request), or close the ticket. A paused run whose label is gone or whose ticket is closed is not resumed: it ends as `failed` with result `paused`, the log says `paused, the trigger label is gone: not resumed`, and nothing is written to the ticket. **`POST /api/conversations/<id>/pause` alone no longer stops a run**: ForgeHands resumes it, up to `PAUSE_RESUMES` times, and then hands it to the human.
- **Caveat for rounds.** The round prompt tells the agent to remove the trigger label as its last step. A pause that lands after that step (before the agent's finish) is therefore not resumed, because the label is gone; the run ends as `paused` and the human is called. Stop a round by removing the label, and check the pull request after a restart.
- **What you see.** The status page shows a run that is continued as "resumed". The metric `forgehands_resumes_total` counts the pause resumes under `state="paused"`. The job ledger gains `pause_resumes`.
- **Rollback.** Go back to 0.7.0. Its ledger loads with the new field ignored. A job that was resumed after a pause is then polled as 0.7.0 does: a paused conversation goes to the split or the human again.

## Upgrading to 0.8.0: a run is nudged, a stall is reported, tokens are counted

This is a feature release on top of 0.7.1. Two of the three changes are on by default and change what a run does, so read the first item before you upgrade.

- **A worker that explores is nudged (`NUDGE_AT_PERCENT`, default `65`).** Measured on 60+ runs, 10 of the 12 worker runs that hit their iteration limit had pushed no branch. Once a worker run on an issue has used 65 % of its route's `max_iterations` and the forge shows no branch `ai/issue-<n>`, the conversation gets one message to stop exploring and push. Nothing else changes; a run that pushes in time never sees it. Set `NUDGE_AT_PERCENT=0` to keep the former behaviour. `NUDGE_MESSAGE` replaces the text.
- **Stalls are reported (`STALL_ALERT_MINUTES`, default `90`, `0` = off).** The log of a dispatch pass that starts nothing now says why work waits (the `idle:` line), `/status.json` has an `idle` field while it does, and the gauge `forgehands_idle_jobs{reason}` shows the same. The alert needs a channel and `NOTIFY_IMMEDIATE=stalled`, like `failed`; without `stalled` in that list nothing is sent.
- **Tokens are counted.** `forgehands_tokens_total{repository,tier,kind,type}` adds up the tokens of a run when its conversation ends, and each tier in `/status.json` has `tokens` for the last 7 days. Nothing to set. The cost stays what OpenHands reports, which is 0 for the gateway models.
- **The ledger** gains `nudged`, `nudge_settled`, `tokens` and `tokens_seen` on a job. A 0.7.1 release ignores them, so rolling back is safe.
- **Rollback.** Set `NUDGE_AT_PERCENT=0` and `STALL_ALERT_MINUTES=0` first, or go back to 0.7.1 directly.

## Upgrading to 0.8.2: safety nets for merges without a human

This is a feature release on top of 0.8.1. It changes no default: the hold and the daily limit are off until you set them, and the revert needs a route of kind `main_red` before it starts a run. Without that route, `REVERT_ON_RED` (on by default) only comments on the merged pull request and tells you.

- **The hold (`TWO_KEYS_HOLD_MINUTES`, default `0`, `HOLD_LABEL`, default `ai:hold`).** A two-key merge can wait this many minutes after both keys agreed. The label stops it for as long as it is on. Nothing to change while it is off.
- **The daily limit (`TWO_KEYS_DAILY_LIMIT`, default `0`).** At most this many two-key merges per repository in 24 hours; the next one is handed to a human with the reason in the comment.
- **Revert on red (`REVERT_ON_RED`, default `1`, `REVERT_WINDOW_MINUTES`, default `120`).** A failed run of the default branch for a commit ForgeHands merged is read now; before, a failed push run was ignored. To use the revert, add a route `"on": "main_red"` to `LABEL_ROUTES`. Check it once with a real red push to the default branch: the failed run's event payload must carry the branch (`ref`), which ForgeHands reads to tell a push to the default branch apart. Set `REVERT_ON_RED=0` to keep the old behaviour.
- **Revert pull requests** (`ai/revert-<n>`) are handled as dependency bot pull requests: no ticket, no worker fixes them, `BOT_FIX_ROUNDS` decides whether a red run of one gets a fix round. Check that your reviewer accepts them.
- **The ledger** gains `holds` (the holds of two-key merges, per pull request) and `merges` (what ForgeHands merged: repository, pull request, branch, merge commit, time, two keys; kept 30 days). Version 0.8.1 ignores both fields, but it has no hold: a two-key pull request that was waiting for one merges at its next event there. Before you roll back, put `HOLD_LABEL` on the pull requests you want to keep.
- **Rollback.** Set `TWO_KEYS_HOLD_MINUTES=0`, `TWO_KEYS_DAILY_LIMIT=0` and `REVERT_ON_RED=0` first (and see the note on holds above), or go back to 0.8.1.

## Upgrading to 0.8.1: the nudge waits for its answer in the background

**Fix.** On a real run the nudge's message timed out after the normal 10 seconds (a message to a running conversation answers after the agent's current step) and was lost. From this version the nudge has its own timeout, `NUDGE_TIMEOUT_SECONDS` (default `180`, 10 to 600), it is sent in the background, and a timeout is checked in the events before the message is sent again.

- Nothing to set. Any other value than an integer from 10 to 600 stops the start with `NUDGE_TIMEOUT_SECONDS must be an integer from 10 to 600`.
- Resume is unchanged: its messages keep the normal timeout.
- The log gains `nudge pending (timeout), checking the events` and `nudge confirmed in the events`. A nudge that never shows in the events is sent once more, then the run gets no further nudges (`the nudge was not delivered after 2 tries`).
- Rollback: go back to 0.8.0. A pending nudge in the ledger (`nudge_pending`) is ignored there.

## Upgrading to 0.9.1: old conversations are deleted in OpenHands

**New, off by default.** Archiving tags a run, but OpenHands keeps the conversation on disk, so its data directory grows every day. `DELETE_AFTER_DAYS` (default `0`, off) lets ForgeHands delete the conversation of an archived run that ended that many days ago. Set `ARCHIVE_AFTER_DAYS` as well: only archived runs are deleted.

- **What is lost.** The trajectory and events of the deleted runs, in OpenHands. The ledger keeps every run with its result, cost and tokens, and the token and cost metrics stay.
- **Failed runs** may keep their conversation longer: `DELETE_FAILED_AFTER_DAYS` (default `0`, the same value). It must not be lower than `DELETE_AFTER_DAYS`.
- **Round size.** At most 40 deletions per hourly round. A large backlog goes down over a few rounds.
- **What you should check.** Whether OpenHands removes the conversation's directory on disk when it is deleted: compare `du -sh` of its data directory and the count at `/api/conversations/count` before and after the first round. The first round logs `conversations: N deleted, M kept`.
- **Rollback.** Set `DELETE_AFTER_DAYS=0`. Deleted conversations do not come back; the ledger and the status page keep working without them.

## Upgrading to 0.9.0: a comment answers a planner

**Behaviour change.** A planner that asked its questions as comments and finished without sub-issues used to get no reaction to the operator's answers. Now a comment of `HUMAN_LOGIN` on such an issue starts the planner again (see README, "A comment answers a planner without sub-issues").

- **On by default** (`PLAN_ANSWER_RESTARTS`, default `5`, `0` switches it off). Nothing to set if the planner's prompt does not ask questions; a planner that finishes with sub-issues is never restarted.
- **Caveat.** A comment that arrives while the planner still runs starts nothing, as before. Answer once the run has finished.
- **What you see.** The log says `<repo>#<n>: <login> commented on a plan without sub-issues, running <label> again`; the counter `forgehands_plan_answer_restarts_total` counts it. At the limit one notice comment on the issue says so.
- **The webhook answer.** With `COMMENT_RESTARTS=0` a comment now reaches the dispatcher when `PLAN_ANSWER_RESTARTS` is on, so the webhook answers `comment_restarts_off` where it used to answer `ignored`. Nothing starts in either case.
- **Rollback.** Set `PLAN_ANSWER_RESTARTS=0`, or go back to the previous version. The ledger gains `plan_answer` on a job; the previous version ignores it.

## Upgrading to 0.9.11: blocks do not hold back an answer to a planner

**Fix.** A comment of `HUMAN_LOGIN` on a planner's issue was ignored (`has_sub_issues`, silently) when that issue blocked other issues or had dependencies from before the planner ran, so a plan that asked its questions got no answer. Now only the sub-issues created by the planner run count (README, "A comment answers a planner without sub-issues").

- **Nothing to set.** `PLAN_ANSWER_RESTARTS` keeps its meaning and default.
- **What you see.** An answer that starts nothing after a finished planner is logged as `<repo>#<n>: <login> commented, not restarting the plan: <reason>` and counted by `forgehands_comment_ignored_total{reason}`. Watch this counter after the upgrade: a `has_sub_issues` on a ticket whose planner created no sub-issues is a bug to report.
- **Existing jobs.** A planner run that started before this version has no record of its dependencies. Its answers count only the dependencies created after the run started, when Forgejo gives creation times, and every dependency otherwise (as before).
- **Rollback.** Go back to the previous version. The ledger gains `deps_before` on planner jobs; the previous version ignores it.

## Upgrading to 0.8.2: tickets deleted in the forge leave the queue

**Fix.** A ticket deleted in Forgejo kept its waiting jobs in the ledger: the dependency read answered 404 on every look, the log repeated the same line, and when its dependencies resolved a run would have started for a ticket that no longer exists. From this version a 404 of the ticket itself (not of its dependency list) drops its waiting and queued jobs.

- Nothing to set. The jobs end with status `deleted` and the ticket shows as `deleted` on the status page, in the closed list. No comment is written, no human is called and no mail goes out.
- Once per ticket the log says `<repo>#<n>: deleted in the forge, its waiting jobs are dropped`; the counter `forgehands_deleted_tickets_total` counts them.
- The ledger sync now also reads tickets with waiting or queued jobs (running ones are still left to their run), within its usual 60 reads a pass. A 404 of a dependency list alone changes nothing.
- Rollback: go back to 0.8.1. Jobs marked `deleted` are not waiting there, so they stay out of the queue.

## Upgrading to 0.9.2: same-files waits no longer close cycles

**Fix.** With `WAIT_FOR_SAME_FILES=1` a ticket that shares files with an older one waited for it, and the older one could already wait for the newer one through an explicit dependency (a split epic and its children, a ticket that depends on the epic). Nothing in such a loop could start. From this version the same-files wait is skipped when the older ticket already waits for this one, and nothing else changes.

- Nothing to set. Skipped waits are logged once per pair (`not waiting for #m (same files): #m is blocked by this ticket (cycle)`) and counted in `forgehands_wait_cycles_broken_total`.
- An explicit dependency cycle (A depends on B, B on A) is never broken automatically. It is logged once (`dependency cycle: ...`), counted as the idle reason `cycle` (`/status.json` `idle.reasons.cycle` and `cycles`, gauge `forgehands_idle_jobs{reason="cycle"}`), and it now raises the stall notification (`STALL_ALERT_MINUTES`, sent when `NOTIFY_IMMEDIATE` names `stalled`), which names the tickets. Break it by removing one of the dependencies in the forge.
- Rollback: go back to 0.9.1. The same-files waits of the loop come back, and so do the deadlocks.
- The same-files check also reads the open dependencies of an epic whose job is done (its children are only in the forge): at most 40 such reads a pass, each ticket once per 10 minutes, so a pass costs a few reads at most. A failed read is taken as no dependencies.

## Upgrading to 0.9.6: an issue run that delivers nothing is escalated once

**Fix.** A worker run on an issue that finished twice without a pull request or a comment went straight to the human, even when a stronger model was at hand. A route with `escalate_to` now gets one more try: after the second empty run a fresh run starts on the profile and tier of that route, on the same ticket. Only if that run is empty as well is the human called (`no_delivery`). A cheap model that claims a file cannot be read no longer costs a human a ticket.

- Nothing to set. The switch is `FAILURE_ESCALATE` (default 1; `0` restores the former behaviour). Routes without `escalate_to` behave as before.
- To use it, add `escalate_to` to an issue route in `LABEL_ROUTES`, for example `"ai:ready": {"profile": "<uuid>", "tier": "free", "escalate_to": "ai:escalate"}`. An issue route may now name `escalate_to`; the validation no longer refuses it (other route kinds still need a round route).
- The escalated run is shown on the status page as "escalated after no_delivery" and counted in the tier statistics under the target's tier (`escalated`); `forgehands_failure_escalations_total` counts it too. The second empty run is still counted as `finished` and, when it is the last one, as `no_delivery` (as before).
- Rollback: go back to the previous version, or set `FAILURE_ESCALATE=0`.

## Upgrading to 0.9.7: stuck pull requests reach a human

**A fix and a new switch.** A pull request whose last allowed round ended with a NOT OK verdict, or whose round pushed nothing, could stand still for hours: the rounds were used up, nothing else looked at it, so no label and no mail came, and the tickets that waited behind it waited for ever. Two things change.

- **The last round is checked when it ends.** When the last round of `MAX_ROUNDS` ends and the head it left has a NOT OK verdict, the pull request gets `BLOCKED_LABEL`, the comment that mentions the human, and the notification (`NOTIFY_IMMEDIATE` with `blocked`). It used to happen only when a further round was asked for, which no event does after the last one. This is on at once and has no switch.
- **The stuck-PR watchdog (`STUCK_PR_MINUTES`, default `90`, `0` = off).** In each review sweep pass an open `ai/issue-<n>` pull request is blocked for a human when its rounds are used up (at once), or when its latest verdict says NOT OK, nothing is queued or running for its issue, and that has been so for `STUCK_PR_MINUTES`. Once per head and reason. A pull request waiting for its CI or its first review is not touched. The tickets that wait behind a blocked pull request show `waiting behind stuck #<n>` on the status page, with `blocked_by_stuck`, and count as `behind a blocked pull request` in the idle line and in `forgehands_idle_jobs{reason="stuck"}`.

- **What to check.** The first pass after the upgrade blocks the pull requests with rounds used up at once, and the ones with a NOT OK verdict once the grace has run from that first look; each gets one comment and one notification. A pull request you want to keep moving: remove `BLOCKED_LABEL` (it is eligible again after the grace) or push a commit. Pull requests you parked on purpose have `ai:hold` or `ai:approved`, which the watchdog leaves alone. The watchdog runs with the review sweep, so `REVIEW_SWEEP_MINUTES=0` switches it off as well. The review sweep reads at most 50 open pull requests per repository; a pull request beyond that page is not looked at by the watchdog.
- **Rollback.** Set `STUCK_PR_MINUTES=0`: no new blocks and no chain marks. The last-round check has no switch; to undo it, run the previous version. The ledger gains `stuck`, which the previous version ignores.

## Upgrading to 0.9.8: checks from the forge

Review runs now get the forge's check result of their head as data (`ForgeHands check facts`), and a verdict of OK is not accepted while the head's check is a failure.

- **The switch is `CHECKS_FROM_CI`, default `1`.** Set `CHECKS_FROM_CI=0` to restore the old prompts and verdicts. Any other value stops the start with `CHECKS_FROM_CI must be 0 or 1`.
- **One extra read per review run and per verdict.** The commit status of the head is read again (one call), and a repository without a check report gets one more call for the workflow folder, as with `REVIEW_WITHOUT_CI`.
- **A failed head gets no OK.** A pull request whose head check failed is refused at the merge gate as `ci_not_green`, even with an approving review or a verdict comment. Before, the same refusal came from the merge gate's own CI check; the difference is that a review of such a head is no longer accepted either.
- **A repository without CI is reported once.** A notice (kind `checks`) per repository and process; it is sent only when `NOTIFY_IMMEDIATE` names `checks`. The review is not held back.
- **Not covered.** Check names come only from what the forge reports; step names of a failed job are not read. ForgeHands does not run the repository's check command; `.forgehands.yaml` is a planned format, see the README.
- **Rollback.** Set `CHECKS_FROM_CI=0`, or go back to the previous version (it ignores the variable).

## Upgrading to 0.9.8: a ticket is checked before a worker starts

**A new check, on by default.** A broken ticket used to start a worker anyway, which then failed, and the reviewer kept sending the pull request back. Two of three stuck pull requests on 2026-11-18 came from a ticket whose acceptance command grepped for text that no longer existed, and another whose steps required a file that its file list forbade. Now ForgeHands checks a worker's ticket (an issue on a worker route, not a planner) before the run starts: the `Steps`, `Files` and `Acceptance` sections, and that the listed files exist. The rules and their details are in the README, [A ticket is checked before a worker starts](../README.md#a-ticket-is-checked-before-a-worker-starts).

- **What changes for your tickets.** A ticket with no `Acceptance` section, or whose `Acceptance` has no fenced block with a command, now starts no run. A path named in `Steps` must be listed in `Files`, and a path listed in `Files` must exist on the default branch unless its line says `new`. Check your open `ai:ready` tickets before you upgrade: the ones that do not follow this shape will be sent back. The file list may use the heading `Exact files` (the one `WAIT_FOR_SAME_FILES` reads) instead of `Files`.
- **What happens to a broken ticket.** With `SPLIT_LABEL` set the ticket goes to the planner, with no mention. Without it the ticket gets `BLOCKED_LABEL` and the comment mentions `HUMAN_LOGIN`. Either way the trigger label comes off, and one comment names each violated rule. A ticket is commented once per revision: when you fix it, its title or body changes and it is checked and commented again; set the label again to start it.
- **Not checked yet.** The acceptance command is not run on the default branch to see that it fails there (that needs a checkout and a runner ForgeHands does not have). Rule 4 is not checked on GitLab.
- **Rollback.** Set `TICKET_PREFLIGHT=0`: tickets are not checked at all, as before. The ledger gains one `preflight:` mark per rejected revision, which the previous version ignores.

## Upgrading to 0.9.8: an end-to-end suite (off by default)

**A new feature, nothing changes until you switch it on.** ForgeHands can run a suite of scenarios against a dedicated test repository: a ticket goes through its run, the pull request is reviewed and merged, a change that turns the default branch red is reverted and its ticket started again once. The scenarios clean up after themselves. The suite is described in [docs/e2e.md](e2e.md).

- Nothing to set: without `E2E_REPO` the suite is off, no endpoint answers runs (`/e2e/run` is `404`), and no metric or notification changes. `/status.json` has `"e2e": null`.
- To use it, prepare a dedicated test repository first (its own `ALLOWED_REPOS` entry, the worker label, the CI step of docs/e2e.md) and set `E2E_REPO`. In that release, `E2E_ON_START=1` ran the suite once per version after a start (now removed), and `POST /e2e/run` with `Authorization: Bearer <STATUS_TOKEN>` runs it on demand. Never point it at a repository with real work in it.
- The new gauge `forgehands_e2e_scenario_ok{scenario}` (1 held, 0 failed) appears after the first run. `failed` notifications need `failed` in `NOTIFY_IMMEDIATE`, as every other immediate kind.
- The result of the last run is kept in the ledger (`meta.e2e` in `jobs.json`). Existing results remain readable.
- The cleanup restores the default branch with commits (the forge's REST API cannot move a branch pointer): the test repository's history grows by a commit per changed file in each run, and CI runs on them. This is why the repository must be a test repository.
- Rollback: unset `E2E_REPO` (or go back to the previous version). The ledger's `meta.e2e` is ignored by the previous version.

## Upgrading to 0.9.9: recurring findings become check tickets (off by default)

**A new feature, nothing changes until you switch it on.** When the same correction of the reviewer comes back, ForgeHands can now file one ticket that asks for a deterministic check (a lint rule, a test or a type constraint) instead of another line of prompt. See README, "Recurring findings become checks".

- Nothing to set: `RECURRING_REASON_MIN` defaults to `0`, so nothing is read, counted or filed, and the ledger gains no records until a changes round runs with the variable on.
- To use it, set `RECURRING_REASON_MIN=3` (50 at most). A NOT OK point of a changes round counts once per pull request head and repository; the third one within 14 days files `Make this a check: <point>` in that repository, labelled with `SPLIT_LABEL` when it is set (the planner route). Without `SPLIT_LABEL` the ticket gets a comment that mentions `HUMAN_LOGIN`.
- Tickets are filed once per point while they are open, and not again for 14 days after one was closed. Forges without issue creation (GitLab) file nothing and log that once.
- The ledger gains `findings` (30 days) and `filed_findings` (kept while needed). The previous version ignores both.
- Rollback: unset `RECURRING_REASON_MIN` (or set `0`). Tickets already filed stay where they are.

## Upgrading to 0.9.10: the watchdog sees WIP pull requests, revert pull requests and conflicts

The stuck-PR watchdog (`STUCK_PR_MINUTES`, default 90) missed agent pull requests in three cases. A pull request titled `WIP:` (every agent pull request until it is merged) was skipped when Forgejo reports it as a draft (its `draft` field follows the `WIP:` title), so a NOT OK pull request could stand still unseen for ever. Revert pull requests (`ai/revert-<n>`) were never looked at. A pull request that Forgejo reports as not mergeable was not stuck, however long it waited. This release fixes the three. It changes no variable and no default.

- **What changes without a switch.** Agent pull requests with a `WIP:` title are swept and watched even when Forgejo reports them as drafts. A draft without the WIP marker is still left alone. Revert pull requests are watched and, when the revert ledger has their original merge, their ticket is marked on the status page. A conflicting pull request with no run queued or running is blocked after `STUCK_PR_MINUTES` (reason `stuck_conflict`); a conflict round that is queued or running keeps it out.
- **Expect more blocks, once.** A pull request that was stuck before this release is blocked by the next pass after the grace (when it has been seen for `STUCK_PR_MINUTES`). One comment and one notification per head and reason, as before.
- **Metrics.** `forgehands_stuck_pr_blocks_total` has a new reason `stuck_conflict`.
- **Rollback.** Go back to 0.9.9. Revert pull requests and drafts are then unwatched again. Set `STUCK_PR_MINUTES=0` to switch the watchdog off, which also keeps the new conflict blocks from starting.

## Upgrading to 0.9.10: a worker that hands its ticket back is not a delivery

**A fix, on by default.** A worker run on an issue that ended with a comment counted as delivered, whatever the comment said. A worker that wrote "Blocked by conflicting scope ... npm ci exits with EUSAGE" (the ticket itself was broken) or "Implementation complete in working tree" (nothing was pushed, no pull request exists) ended in "worker done, waiting for the next event" for ever: nothing escalated, no planner, no human, and the tickets that depend on it waited with it. Now such a comment is a hand-back, and ForgeHands acts on it: see [A run that "finishes" without delivering is not done](../README.md#humans-and-failures).

- **What to expect.** A "done, but nothing pushed" comment runs the route once more, with the prompt asking it to push `ai/issue-<n>` and open the pull request. A blocker runs the route once more on its `escalate_to` profile (shown as "escalated after `handback`"). A second hand-back goes to the planner (`SPLIT_LABEL`): the worker's comment is quoted on the issue, and the trigger label is swapped for the planner's label. Without `SPLIT_LABEL` the ticket gets `BLOCKED_LABEL` and the mention of `HUMAN_LOGIN`, and the notification `blocked` goes out.
- **What does not change.** A question, a plan or a progress comment is still a delivery. A run that opened or updated its pull request is still a delivery, whatever it also commented. A comment on a parent issue (`delivered_on`) is still a delivery.
- **Check before you upgrade.** Look at the tickets whose latest run is `failed` with the result `handback` after the upgrade: the comment on each says why. A blocker that is really a question of the operator (for example a missing decision) reads as a blocker too, so it now goes to the planner or the human instead of waiting for ever. The classification is by words, so a comment that says "blocked" about something that is not the work is sent on as well; answer it on the ticket, or set the label again after the ticket is fixed.
- **Switch.** `HANDBACK_HANDLING` (default `1`). `HANDBACK_HANDLING=0` restores the former rule, where any comment is a delivery. Any other value than `0` or `1` stops the start with `HANDBACK_HANDLING must be 0 or 1`.
- **Metrics and state.** The counter `forgehands_handbacks_total{kind}` counts the steps (`retry`, `escalate`, `planner`, `blocked`). The ledger gains `handback_retry` and `handback_push` on a job; the previous version ignores both, and the result `handback` shows as a failed run there.
- **Dry run.** Under `DRY_RUN` the steps are decided and logged, and nothing is written to the forge.
- **Rollback.** Set `HANDBACK_HANDLING=0`, or go back to the previous version.
## Upgrading to 0.9.10: an epic that stays open goes back to the planner, then to a human

**A behaviour change, on by default.** Before, an epic that the epic review left open (a criterion not met) was silent: no label, no mail, no status, and the tickets that waited for it waited for ever (two epics in the homegraf repository for hours on 2026-11-18). Now ForgeHands reads the epic after the review. Open means a gap: the first one sends the epic back to its planner once (`EPIC_GAP_REPLAN=1`, the default), and the human is called only when the epic is still open after that second review.

- **What you see.** A comment on the epic with the reviewer's `Not met` lines quoted, and the planner label (`ai:plan`, or `SPLIT_LABEL`) taken off and on again, which starts the planner. Then, if the gap remains, a comment that mentions `HUMAN_LOGIN`, `BLOCKED_LABEL` on the epic, one `handover` notification, and "Waiting for a human" on `/status` with the reason. Tickets waiting for the epic show `waiting behind epic with gaps #n`.
- **The reviewer no longer mentions the human.** The epic review's prompt used to tell the reviewer to start its comment with `@HUMAN_LOGIN` when a gap was found, which mailed the human at once. Now only ForgeHands does, and only when a human is needed.
- **Epics that were already left open are not picked up.** The new decision is taken when an epic review run finishes. An epic whose review ran before the upgrade has no record and no run of its own, so nothing starts for it: a human has to close it, add its sub-issues or change its criteria.
- **Rollback.** `EPIC_GAP_REPLAN=0` calls the human at once instead of trying the planner first. Running the previous version restores the former silence. The ledger gains `epic_gaps`, which the previous version ignores.
- **Metric.** `forgehands_epic_gaps_total{action}` (`replanned`, `handed`, and since the replan-run check `rereviewed`, `handed_no_plan`) is new.
- **A replan that went nowhere.** An epic that was sent back to its planner before the upgrade and whose planner run created no sub-issues used to wait for ever. The tick now decides it once the planner run ended `EPIC_GAP_STALL_MINUTES` ago (default `180`, `0` = off): the epic review starts once more, or the human is called. Nothing else changes; the ledger gains `rereview` and `rereview_at` on the records, which the previous version ignores.

## Upgrading to 0.9.11: the notice about an empty issue run names the escalation

**Fix.** An issue run that stays empty after its escalation was reported as if nothing had been tried: "the run for ai:ready finished twice without a pull request and without a comment". The escalation is read from the route the ticket was started with (`job.label`), not from the route the run happened to start on, so a run that fell back to a `fallback_to` route is escalated as before. The notice to the human now says what happened: after two empty runs and the escalation, "finished twice without a pull request and without a comment, and once more after `ai:escalate`"; after a hand-back that escalated the run, "was handed back by a comment, and the run after it on `ai:escalate` finished without a pull request and without a comment". Routes without `escalate_to`, or with `FAILURE_ESCALATE=0`, get the notice as before.

- Nothing to set. Behaviour is unchanged; only the text of the comment and the `no_delivery` notice differs.
- Rollback: go back to the previous version.

## Upgrading to 0.9.12: the ticket pre-flight stops rejecting real tickets

**Fixes to the pre-flight of 0.9.8.** In ten hours it rejected three tickets written by the planner that were workable: openapi-generator#53 (its pull request #85 was open, with finished rounds, and the planner re-route closed it) and levelUp#75 and #76. The causes were false positives. A name in `Steps` that is code (`import.meta.url`, `process.env.X`, `Array.isArray`), a version (`users-3.1.yaml`), a URL, or a bare file name that a listed file has (`models.ts`, `index.ts`) was read as a missing path. Rule 4 read files that a ticket creates, which the planner does not always mark `new`.

- **Rule 1 is narrower.** A name in `Steps` counts as a file only with a file extension of a repository and not as code. A bare name is listed when a listed file has its basename. A file that exists on the default branch is no violation.
- **Rule 4 is taken as new** when a line says `new`, when `Steps` has a creating word (create, add, new, emit, write, generate), or when one listed file exists. A ticket is broken only when no listed file exists and nothing says a file is created.
- **A ticket with an open pull request is not checked.** Nor is one that was worked on before (a finished worker run in the ledger). Its rounds follow their own rules. So the pre-flight never sends such a ticket to the planner, and never closes its pull request. If the forge cannot list the open pull requests, the ticket is not rejected.
- **The rejection comment** names at most six violations and says `and N more`.
- **Metric.** `forgehands_preflight_total{result,rule}` (`ok`, `skipped`, `rejected` by rule `1` to `4`) is new.

- Nothing to set. A ticket that the previous version rejected for one of these reasons now starts a run. A ticket that really breaks a rule is still rejected.
- Check `forgehands_preflight_total{result="rejected"}` after the upgrade: a rise in rule 1 or rule 4 rejections of tickets that look right is a bug to report.
- Rollback: `TICKET_PREFLIGHT=0` turns the check off, as in the section above.

## Upgrading to 0.9.13: the ticket pre-flight advises instead of rejecting

**Fix.** The check of the previous version rejected most of the tickets that a worker could do. Measured on 2026-11-19 on three real repositories, with the forge's file contents: 9 of 14 workable open tickets would have been rejected, nearly all by rule 1 (a name in `Steps` that `Files` does not list). These were mentions, not work: the names of files that a generator emits (`commands.ts`, `models.ts`, `dist/index.js`), a helper script (`scripts/update-golden.sh`), a file read for context (`factory_smoke.py`, `ci.yaml`). The rejections of that measurement were rule 1 and one rule 4.

- **The new default.** `TICKET_PREFLIGHT_BLOCK=2,3`. Only rules 2 (no command in `Acceptance`) and 3 (a placeholder command, or a quote that never closes) reject a ticket, as before. Rule 1, and rule 4 in its weaker form (a listed file is missing while another exists, or `Steps` say files are created), never reject. ForgeHands gives the worker the finding as a note in its prompt, `Pre-flight notes, not blockers: ...`, and counts it in `forgehands_preflight_total{result="advised"}`. No comment and no label change for an advisory finding.
- **Rule 4 in its strict form is not blocking by default.** A ticket whose listed files all are missing, with no word in `Steps` that creates one, can be stuck. The default list leaves it out, so it now starts with a note. Set `TICKET_PREFLIGHT_BLOCK=2,3,4` to reject it as before. This differs from the README's rule list, which marks that form as blocking; the list is what counts.
- **Setting the list.** `TICKET_PREFLIGHT_BLOCK` is a comma list of rule numbers from 1 to 4, or `none`. A blank value is the default. Anything else stops the start with `TICKET_PREFLIGHT_BLOCK must be a comma list of rule numbers from 1 to 4 (or none), default 2,3`. `TICKET_PREFLIGHT_BLOCK=1,2,3,4` gives the rejections of the previous version exactly.
- **Turning the check back on is safe with this default.** If you set `TICKET_PREFLIGHT=0` to roll back, set `TICKET_PREFLIGHT=1` again now: a ticket is rejected only for a missing or placeholder command in `Acceptance` (rules 2 and 3). It is no longer rejected for a name in `Steps`, nor for a listed file that does not exist yet (rules 1 and 4 in their advisory or strict form). The `preflight:` marks kept in the ledger while it was off or rejecting only stop a repeated comment for the same revision; they do nothing else.
- **What to check.** After the upgrade, `forgehands_preflight_total{result="rejected"}` should show rules 2 and 3 only. A rejection by rule 1 or 4 under the default list is a bug to report. `result="advised"` shows how often the notes go to a worker, by rule; a note that is wrong about a ticket is worth a report too.
- **Rollback.** Set `TICKET_PREFLIGHT=0` (no check at all), or `TICKET_PREFLIGHT_BLOCK=1,2,3,4` to get back the previous rejections. Or go back to the previous version.

## Upgrading to 0.9.14: the end-to-end suite counts a run from its start, not from its ticket

**Nothing changes in production.** The changes are in the suite (off unless `E2E_REPO` is set, see the section above). A ticket outside the suite is dispatched, queued and cleaned up as before.

- **A new setting, optional.** `E2E_QUEUE_MINUTES` (default `60`, 1 to 1440) is how long a run of a suite ticket may wait in the queue before its wait fails with `queued_too_long: <n> runs ahead`. Set it only if your queue is regularly longer than an hour.
- **Waits for a run count from the start of the run.** A `findPull` wait used to time out 20 minutes after its ticket was created, so a ticket queued behind other runs failed the suite although its run delivered. Now the 20 minutes start when the run starts, and the queue has its own allowance. A `failed` notification with `queued_too_long` means the queue was longer than `E2E_QUEUE_MINUTES`: look at the concurrency limit (`MAX_CONCURRENT`) and at the production runs, not at the code.
- **A `runs` count is across the issue routes.** It used to count the runs under one label. A ticket that is escalated (`ai:escalate`) or sent to a fallback keeps counting. Runs that were queued and never started are not counted any more.
- **The cleanup drops queued runs of its tickets.** The dispatcher ends the queued runs of a closed suite ticket as `deleted` (no comment, no mail), so that a run queued during a timed out scenario does not deliver onto the branch of the next one. Running runs are not stopped: the cleanup waits up to 30 minutes for them, and reports `runs of the tickets still going` if they do not end. A closed ticket outside the suite is not touched: its queued runs still start, as before.
- **The cleanup judges only its own run.** Pull requests, branches and touched paths count only for run branches (`ai/issue-<n>`, `ai/revert-<n>`) with a number from the first ticket of the run. A delivery of an earlier ticket that lands during a run is left alone. The default branch is read at each commit's id, and a remaining difference is looked at once more after three seconds before the cleanup fails.
- **What to check.** After the first run on the new version, `/status.json` (`e2e.last.results`) should show `cleanup: ok` for each scenario, and `cleanup_note` names anything left alone on the test repository.
- **Rollback.** Go back to the previous version. The record of the last run (`meta.e2e`) keeps its format, so nothing in the ledger needs changing.

## Upgrading to 0.9.14: a WIP title is not a conflict

**Behaviour change, no switch.** Forgejo reports `mergeable: false` for every pull request titled `WIP:`, even when its branch merges cleanly. Two places took that for a conflict; neither does now.

- **The stuck-PR watchdog** (`STUCK_PR_MINUTES`) blocked an agent pull request that had a NOT OK verdict as `stuck_conflict`, and the human was told it conflicts with the default branch. Now a WIP-titled pull request with a NOT OK (or changes-requested) verdict is blocked as `stuck_verdict`, with the verdict's reason. A conflict is reported only for a pull request whose title is clean. Expect `forgehands_stuck_pr_blocks_total{reason="stuck_conflict"}` to fall for the pull requests of a WIP title.
- **The merge after the WIP marker is removed.** Forgejo may still say `mergeable: false` on the first read after the title change. ForgeHands now reads the pull request again up to four times, two seconds apart, and refuses with `not_mergeable` only when the flag stays false. An approved, green pull request therefore waits up to eight seconds more before it is merged or refused.
- **What to check.** A WIP-titled pull request that the watchdog blocks should carry the verdict's reason in its comment, not `conflicts with`. A `conflict` mail for a pull request that merges cleanly is a bug to report.
- **Rollback.** Go back to the previous version. Nothing in the ledger changes.

## Upgrading to 0.9.15: the end-to-end cleanup judges the commit it wrote

**Nothing changes in production.** The changes are in the end-to-end suite (off unless `E2E_REPO` is set). A ticket outside the suite is dispatched and delivered as before.

- **The verdict of the cleanup's restore is taken at the commit the restore wrote last**, not at the branch. The v0.9.14 cleanup read the branch right after its last commit, and a stale answer there failed two runs whose main was already correct (`reset main: main still differs from <sha> in 1 file(s) of the run`). The contents API now names the commit of each write, and the paths of the run are read at that commit.
- **A difference that survives the passes waits longer before it fails.** The settle schedule is 2, 4, 8, 16 and 30 seconds (about a minute), with a fresh read of the branch and another restore before each look. The retries log the path names, never the contents. Only a difference that survives all of it fails the cleanup.
- **A later commit of someone else is a note.** If another ticket's commit lands on main after the restore and changes a path of the run, `cleanup_note` says `main moved on after the restore` with the paths, and the cleanup holds. A commit on any other path is ignored.
- **What to check.** After the first run on the new version, `/status.json` (`e2e.last.results`) should show `cleanup: ok`. A `cleanup_reason` that still names paths means the difference is real on the test repository: look at those paths on main, not at the timing.
- **Rollback.** Go back to the previous version. The record of the last run (`meta.e2e`) keeps its format, so nothing in the ledger needs changing.

## Upgrading to 0.9.16: every merge decision is logged

**Nothing changes in the forge.** The merge rules are the same; what changes is what ForgeHands says about an approved pull request, and one label event that used to be lost.

- **An approval label is no longer hidden by a leftover round label.** A label change that adds `APPROVED_LABEL` while `ai:changes` (or another round label) is still on the pull request used to be read as a round, and the approval never reached the merger. It is the approval now when the label memory says the approval was not there before. A label event without that memory keeps the old reading.
- **Every decision after an approval is logged.** One line `<repo>#<pr>: not merged: <reason>` for each refusal (once an hour per head commit and reason) and `<repo>#<pr>: merged (<sha7>)` for each merge. Look for these lines first when an approved pull request waits.
- **The approval safety net.** The review sweep hands an approved, green pull request with an OK verdict to the merger once per head and 30 minutes, when it is not merged. A held, blocked, protected or drafted pull request is still left alone.
- **New metric and status field.** `forgehands_merge_decisions_total{result,reason}`; `merge_decision: {reason, at}` on the ticket of an open pull request in `/status.json`.
- **What to check.** After the first approval on the new version, the log shows `merged (<sha7>)` for the head, or a `not merged` line that names the reason. An approved pull request without either for an hour is a bug to report.
- **Rollback.** Go back to the previous version. Nothing in the ledger changes; the decisions live in memory only.

## Upgrading to 0.9.18: stalled tickets and parent comments

**Behaviour change, one new switch.** Two kinds of ticket waited for ever in v0.9.17: a ticket whose run was "delivered as a comment on #<parent>" with no pull request (openapi-generator #99, homegraf #316, levelUp #86), and a ticket whose last run ended "done" after a comment with no pull request and no restart.

- **A comment on the parent is a hand-back while the ticket is open.** It is no delivery any more: the parent comment goes through the same routing as a comment on the ticket (`HANDBACK_HANDLING`). "Done, nothing pushed" asks the route for the push once more, a blocker escalates to `escalate_to`, a second hand-back goes to the planner or the human. A closed ticket is still delivered. The log line is `<repo>#<n>: the run commented on #<parent> and left the ticket open, a hand-back` instead of `delivered as a comment`.
- **The ticket watchdog (`TICKET_STALL_MINUTES`, default `180`, `0` = off).** In the review sweep, an open ticket whose last run ended without a delivery for that long is started once more; the second stall calls the human (`BLOCKED_LABEL`, `waiting_for_human` reason `stalled_ticket`, dependents show `waiting behind stalled #<n>`). Tickets with an open agent pull request, a run waiting, queued or running, or a blocked or hold label are left alone; epics and planner tickets too. It needs `REVIEW_SWEEP_MINUTES` on (the default) and a `ci_success` route, like the stuck-PR watchdog.
- **Expect a burst, once.** On the first pass after the upgrade every open ticket that was already stalled (its last run ended more than `TICKET_STALL_MINUTES` ago without a delivery) is started once more, however long ago that was. Set `TICKET_STALL_MINUTES=0` before the upgrade if you want to look at the list first (`/status` shows the states).
- **Metrics.** `forgehands_stalled_ticket_actions_total{action="restart"|"human"}` (counter) and `forgehands_stalled_tickets` (gauge, the tickets the human was called for). `forgehands_blocks_total` has the new reason `stalled_ticket`.
- **Ledger.** A new key `stalled` (one record per ticket). Older versions ignore it.
- **What to check.** After the first pass, the tickets of `/status` that read `waiting for ...` after a `done` run should be restarted or listed under "Waiting for a human" within `TICKET_STALL_MINUTES`.
- **Rollback.** Set `TICKET_STALL_MINUTES=0` to stop the watchdog. The parent-comment change has no switch: going back to the previous version restores "delivered as a comment" (the tickets that waited for it wait again).

## Upgrading to 0.9.17: a deleted issue leaves the status page

**Behaviour change, no switch.** Issues deleted in the forge used to stay on the status page as open for ever (`worker done, waiting for the next event`), and every pass of the sweep of closed tickets wrote `could not read #n of <repo>: ... HTTP 404`.

- **A deleted issue is marked deleted in the forge.** The ledger sync (`LEDGER_SYNC_HOURS`) reads each issue of the ledger; an issue whose own read answers 404 is counted, and marked deleted on the second pass that finds it missing. A read that finds it again, or fails for another reason, does not count. The count and the mark are kept in `jobs.json` (new keys `deleted_in_forge` and `gone_checks`; the file stays version 2, an older ForgeHands ignores them).
- **On the status page** the ticket has the state `deleted in the forge` and `closed: true` in `/status.json`, so it leaves the open list. Its waiting and queued jobs are dropped as `deleted`, and a ticket that waited for it is released from that wait (also when the dependency list still names it as open).
- **The log.** One line per deleted issue: `<repo>#<n>: deleted in the forge, removed from the status page`. The sweep of closed tickets no longer logs a 404; the repeated `could not read #n` lines stop.
- **Pull requests are unchanged.** A pull request answering 404 still drops its queued jobs at once.
- **What to check.** After the first pass on the new version, the eight tickets that were deleted (openapi-generator and levelUp in the v0.9.16 report) should read `deleted in the forge` on the second pass, with one log line each, and the `could not read` lines should be gone. A ticket that is open in the forge but shows `deleted in the forge` is a bug to report: look at the `could not read` line of the sweep, if any, and the forge's answer to `GET /issues/<n>`.
- **Rollback.** Go back to the previous version. It ignores the new keys, but the jobs of a deleted issue keep their `archived_view` flag (a closed ticket on the status page), so the ticket stays closed there, and its waiting jobs stay `deleted`.

## Upgrading to 0.9.18: operator prerequisites

**New behaviour, one label.** Work that needs something only a person can set up (a token or secret, a forge, registry or runner setting, an access right) used to make the worker end without a pull request, and the ticket went back and forth. Now such an item is a ticket labelled `OPERATOR_LABEL` (default `needs:operator`).

- **Nothing to set for the default.** The label is read from `OPERATOR_LABEL`; without it the name is `needs:operator`. Create the label in the repositories where you want it, or let the planner create it on its first operator ticket (it does so when it is missing). A comma in the name is refused at the start, as is a name of more than 50 characters.
- **Planners and workers get new instructions.** The planner lists the operator items before it splits a plan and makes the work depend on them; a worker that finds such a need creates the ticket, depends on it and finishes once. Prompts of your own agent profiles that say the same thing can be shortened.
- **Operator tickets start no run**, even with a route label added by mistake. Each is announced once by a `handover` notification and shows in `/status.json` under `waiting_for_human` with `reason: "operator_prerequisite"` and its `title`. The list is kept in the ledger (`operator_tickets` in `jobs.json`) and loses a ticket when it is closed.
- **A worker run that ends waiting for such a ticket** is no longer a hand-back or a `no_delivery`: it waits and starts again when the ticket is closed.
- **What to check.** Put one test ticket with the label on a repository, check that no run starts and that the notification and the `/status.json` entry appear, then close it and check that the tickets that depend on it start.
- **The ticket watchdog (`TICKET_STALL_MINUTES`) leaves such a ticket alone**: a ticket that waits for an open operator ticket is not stalled, and no restart is started for it.
- **Rollback.** Go back to the previous version. It ignores `operator_tickets`; a ticket that waits for an operator ticket then waits for the forge's dependency, which the older version reads as before. Remove the label from the tickets, or close them, first if you want the old behaviour.

## Upgrading to 0.9.19: the ticket watchdog reads the tickets that are open

**Behaviour change, no switch.** On v0.9.18 the ticket watchdog (`TICKET_STALL_MINUTES`) read at most 20 candidates per pass in the same ledger order. Old tickets that were closed in the forge used up those reads on every pass, so stalled open tickets of the same repository were never reached (homegraf #316, openapi-generator #99 and levelUp #86 waited for ever).

- **Known closed tickets are not read.** A ticket whose jobs the ledger marks closed (the ledger sync, or a close event) or that is deleted in the forge costs no read.
- **A read that finds a ticket closed is remembered.** Its jobs are marked closed in the ledger, so it is never read again. Such a read does not count against the 20 of the pass.
- **A pass starts where the last one stopped.** The candidates are read oldest finished run first, and the start moves on by the number of candidates visited (kept in memory per repository). Every open candidate is reached within a bounded number of passes, however many there are. After a restart the cursor is in memory only: a restart of ForgeHands starts again at the oldest candidate.
- **What to check.** After the first passes, the tickets of `/status` that read `waiting for ...` after a `done` run are restarted within `TICKET_STALL_MINUTES` per pass (`forgehands_stalled_ticket_actions_total{action="restart"}` counts them). The log line `ticket watchdog: could not read` should be rare.
- **A reopened ticket is restarted only with a new run.** A ticket that was closed and reopened by hand, without a new run, keeps the closed mark in the ledger, so the watchdog does not read it. It is looked at again once a run of it exists.
- **Rollback.** Go back to the previous version, or set `TICKET_STALL_MINUTES=0` to stop the watchdog. The closed marks already set stay in the ledger; the previous version reads the same flags on the status page.

## Upgrading to 0.11.0: the status page is closed without a token

**What changes.** Without `STATUS_TOKEN`, ForgeHands closes these endpoints. They used to be open to everybody who could reach the port, with a warning at start:

- `/` (the dashboard), `/api/dashboard` and `/dashboard/ws`
- `/status` and `/status.json`
- `/metrics`

They now answer `401` with `{"error": "status_closed"}`. `/healthz` stays open.

**What to do.**

- **Recommended:** set `STATUS_TOKEN` (at least 16 characters) and send it as `Authorization: Bearer <token>`. Prometheus does this with `credentials_file`, see "Status page and metrics" in the README.
- **To keep the old open page:** set `STATUS_PUBLIC=1`. Only do this when the port is reachable from a trusted network alone. Setting both variables stops the start.

**Rollback.** Set `STATUS_PUBLIC=1`, or go back to the previous release.

## Upgrading to 0.11.0: deprecated settings warn at start

Nothing stops working. These settings are deprecated and will be removed in 1.0.0. When one is set, the start logs `warning: <NAME> is deprecated and will be removed in 1.0.0: ...` with what to do instead:

- **`FORGEJO_URL`, `FORGEJO_TOKEN`, `FORGEJO_WEBHOOK_SECRET`.** Rename them to `FORGE_URL`, `FORGE_TOKEN` and `FORGE_WEBHOOK_SECRET`, in the environment and in `AGENT_SECRETS`. Nothing changes for the agents: they still receive the values as `FORGEJO_URL` and `FORGEJO_TOKEN`.
- **`HUMAN_REVIEW_ROUNDS` and `HANDBACK_HANDLING`.** In 1.0.0 both are always on. If you set either to `0`, plan for that behaviour now.

## Upgrading to 1.0.0: the deprecated settings are gone

**A behaviour change, on by default.** `EPIC_GAP_REPLAN` now defaults to `2` instead of `1`. A second or later replan runs only when the gaps shrink, with at most `EPIC_GAP_MAX_TICKETS` small tickets (default `3`). **Rollback.** Set `EPIC_GAP_REPLAN=1` to restore the old limit of one replan.

The settings that warned at start since 0.11.0 are removed. A start with one of them still set **stops** with a message that names what to set instead. Check your environment for them before you upgrade:

| Removed                                                  | Instead                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FORGEJO_URL`, `FORGEJO_TOKEN`, `FORGEJO_WEBHOOK_SECRET` | `FORGE_URL`, `FORGE_TOKEN` and `FORGE_WEBHOOK_SECRET`, also in `AGENT_SECRETS` (for example `AGENT_SECRETS=FORGE_TOKEN,FORGE_URL`). The agents still receive the values as `FORGEJO_URL` and `FORGEJO_TOKEN`, so prompts and scripts in the agent are unchanged. |
| `HUMAN_REVIEW_ROUNDS`                                    | Remove it. A request for changes of `HUMAN_LOGIN` always starts a round.                                                                                                                                                                                         |
| `HANDBACK_HANDLING`                                      | Remove it. A run that hands its ticket back by a comment is always handled as a hand-back.                                                                                                                                                                       |

`TIER_WEEKLY_BUDGETS` (removed in 0.4.0) is no longer mentioned at start. Setting it does nothing.

**Rollback.** Go back to the last 0.x release. It reads the same ledger.

## Upgrading to 1.0.0: the ledger sync runs at a cron time

**What changes.** `LEDGER_SYNC_HOURS` (default `6`, `0` = off) is now the hour step of the cron schedule `0 */N * * *` in `TZ`. With the default, the ledger sync runs at 00:00, 06:00, 12:00 and 18:00 in `TZ`. Before, it ran every N hours counted from the start. The first pass after a start is unchanged.

- Only whole numbers from 0 to 23 are accepted. Before, values up to 720 were accepted. A value of 24 or more now **stops** the start with `LEDGER_SYNC_HOURS must be a whole number from 0 to 23`. A sync once a day cannot be set with this variable.
- A step that does not divide 24 gives uneven runs. `7` runs at 00:00, 07:00, 14:00 and 21:00, and then not again until the next midnight.

**What to do.**

- Check `LEDGER_SYNC_HOURS` in the environment. If it is 24 or more, set a value from 1 to 23 (`12` runs at 00:00 and 12:00 in `TZ`), or `0` to switch the sync off.
- Set `TZ` to the zone you want the runs in. Without it they run at UTC times.

**Rollback.** Go back to the previous release and set `LEDGER_SYNC_HOURS` to its old value. That release accepts values up to 720 and runs every N hours from the start.

## Upgrading to 1.0.0: one time zone, and the reminders at 08:00

**What changes.**

- **`NOTIFY_TIMEZONE` is removed.** The daily digest uses `TZ` now, the time zone of every schedule (for example `TZ=Europe/Berlin`). Before, the digest read `NOTIFY_TIMEZONE`, which defaulted to `UTC`. A start with `NOTIFY_TIMEZONE` still set **stops**, with a message that names `TZ`.
- **The reminders run once a day at 08:00 in `TZ`.** Before, the pass for pull requests that wait for a human (`REMIND_AFTER_DAYS`) ran once every 24 hours, counted from its last run in memory. The time is fixed and cannot be set. The time of the last pass is kept in the ledger (`reminder_sent` in `jobs.json`), so a restart does not send a second round on the same day.

**What to do.**

- If you set `NOTIFY_TIMEZONE`, remove it and set `TZ` to the same zone. Without `TZ` the digest is in `UTC`, as before.
- `TZ` also moves the digest for an installation that already sets `TZ` for other reasons. Check the send time of the digest after the upgrade.
- The first reminder pass after a start runs as before. Afterwards a pass runs at the next 08:00 in `TZ`.

**Rollback.** Go back to the previous release and set `NOTIFY_TIMEZONE` again. That release ignores `reminder_sent` and returns to the 24-hour rhythm.

## Upgrading to the next release: the planner's release suggestion (opt-in)

- **New switch, off by default.** `RELEASE_SUGGESTION=1` lets the planner (route `ai:plan`) suggest a release or hotfix in its comment. `0` (the default) changes nothing: the planner suggests nothing.
- **Create the label first.** In each repository that should show suggestions, create the label `release-suggested` before you set `RELEASE_SUGGESTION=1`. ForgeHands does not create it, and the planner cannot set a label that does not exist.
- **Tagging clears it.** Once a ticket release is tagged, ForgeHands removes `release-suggested` from every open ticket in that repository that carries it. The planner's ticket is not linked to the release pull request, so the clearing is repository-wide.
- **Withdrawn suggestions stay.** A suggestion that a human decides against is not cleared automatically. Remove the label by hand.
- **No change to releases.** The label starts no run and no release decision reads it. A release still starts only when a human merges a pull request with the release or hotfix label.

## Upgrading to the next release: the old end-to-end scenario suite and the RC rollout check are removed

**What changes.**

- **The `E2E_*` settings are removed.** `E2E_REPO`, `E2E_SCENARIOS`, `E2E_TIMEOUT_MINUTES` and `E2E_QUEUE_MINUTES` are no longer read and have no effect.
- **`POST /e2e/run` is gone.** It answers `404` like any unknown route.
- **The status has no `e2e` section.** `/status`, `/status.json` and `/api/dashboard` drop the field, and the `forgehands_e2e_*` metrics are no longer exported.
- **The ledger keeps the old record unread.** An older `jobs.json` with `meta.e2e` still loads. The record is ignored and dropped on the next save; no migration is needed.
- **The RC rollout check is removed.** `tools/rc-rollout-e2e.ts` and its operator step in `docs/e2e.md` are gone. The RC workflows in `.forgejo/workflows/rc-*.yaml` are unchanged.
- **No end-to-end result is a release gate.** A final or hotfix release is gated by the required checks of the merge commit and by the verified RC. The **Confirm RC rollout** workflow still records an operator's result, but no release reads it, and the publish workflow no longer reads its `rollout_run_id` input.
- The end-to-end tests that remain are the isolated ones in the GitHub pipeline (`test/ci-e2e/run.sh`, run by `.github/workflows/ghcr.yml`). They are unchanged.

**What to do.**

- Remove `E2E_REPO`, `E2E_SCENARIOS`, `E2E_TIMEOUT_MINUTES` and `E2E_QUEUE_MINUTES` from your environment and from any trusted config file.
- Remove any script or dashboard that calls `POST /e2e/run`, reads `e2e` from `/status.json` or `/api/dashboard`, or scrapes `forgehands_e2e_*`.
- Do not run `tools/rc-rollout-e2e.ts`. Check RC and stable releases by their required checks and the verified RC receipt.
- Test repositories that only the old suite used may be archived. ForgeHands no longer creates or cleans them.

**Rollback.** Go back to the previous release and set the `E2E_*` values again if you still want the old suite. Its last-run record was dropped on the first save of this release, so its status starts empty.

## Upgrading to the next release: tokens instead of money (additive)

- **Nothing to configure, nothing to migrate.** The change is additive. The ledger keeps every field it had; no record is rewritten and no version of the ledger changes.
- **The dashboard shows tokens, not money.** The Cost columns and the "Run cost" card are now Tokens, and "Most expensive open tickets" is "Most tokens in open tickets". If you read a dollar figure from the dashboard, read the token totals instead.
- **New fields in `/status.json` and `/api/dashboard` (additive).** `summary[repo].last_7_days.tokens` and `last_30_days.tokens` give the tokens a window spent (`prompt`, `completion`, `reasoning`, `total`); `attempt_analytics.dimensions.requested_model[].spent` gives the tokens each configured model spent. A counter no run reported is `null`, never `0`. `expensive` is the ranking the dashboard uses.
- **The reported cost.** This step kept `cost` and its totals in the data. A later one removes the totals: see "Unreleased: the status data has no totals of cost".
- **The server-rendered status table** has a Tokens column in place of Cost.
