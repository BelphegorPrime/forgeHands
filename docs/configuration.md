# File configuration

Mount the **directory**, not an individual file. Docker looks for
`/app/data/config.yaml` automatically. Set `FORGEHANDS_CONFIG_FILE` only if you
want a different path. With Node directly and no configured path, the existing
environment-only startup is unchanged.

```yaml
services:
  forgehands:
    # Keep your existing image, ports and secret environment.
    volumes:
      - ./forgehands:/app/data
```

On first start, ForgeHands writes a missing config with mode `0600`. It uses
safe defaults and migrates ordinary settings from the environment to their
sections. It never replaces a file that already exists. The directory must be
writable by the container user and outside any workspace managed by agents.

The file is versioned YAML 1.2. The section names are stable, and related
settings have native YAML types rather than strings copied from Compose:

```yaml
version: 1
forge:
  kind: forgejo
  url: https://forge.example
  allowedRepos:
    - owner/project
openHands:
  apiUrl: http://openhands:3000
  routes:
    ai:ready:
      profile: 22222222-2222-4222-8222-222222222222
scheduler:
  maxConcurrent: 2
runHistory:
  enabled: true
  ticketSnapshot: true
  parentContext: false
  retentionDays: 90
```

A top-level `forges:` list names the forge servers, one entry each. It holds
only names and the environment variables that carry each server's token and
webhook secret, never the values:

```yaml
forges:
  - name: alpha
    kind: forgejo
    url: https://alpha.example
    tokenEnv: ALPHA_TOKEN
    webhookSecretEnv: ALPHA_WEBHOOK_SECRET
```

Without `forges:`, the flat `forge` settings and `FORGE_TOKEN` name one server
called `default`. Each entry is checked when the file is read: an unknown kind,
a URL with a path, a missing environment variable or a secret shorter than 16
characters stops the start and names the entry. Each server has its own webhook
secret, and two servers that name the same value stop the start too. With more
than one server a delivery belongs to the server whose secret verifies it. The
server of the flat settings is known by `FORGE_WEBHOOK_SECRET` and its address,
and its events work as before. Only the release merges of any other server are
handled, through the `repositoryInstances` map below; its other events start
nothing. The other forge
calls still use the flat `forge` settings.

The [settings mapping](../src/runtime/config-schema.ts) lists all supported
section fields and their legacy variable names. Duplicate keys, aliases,
custom tags, unknown fields and incorrect YAML types are rejected.
Once the file exists, its keys take priority over environment variables.
Unset keys fall back to the environment, then to the application defaults.
To return one setting to Env control, remove that key from the file.
Credentials and named secret values always come from the actual environment,
not YAML. The migration does not copy credential-bearing endpoint URLs.

## Opt-in repository-role credentials

The example below is the opt-in syntax for dedicated repository-role
credentials and the explicit instance binding an enrolled repository needs to
start. ForgeHands reads both from the mounted file only. It validates
`openHands.repositoryCredentials` at start: an invalid credential mapping stops
the start and names the entry and role, never the value. `repositoryInstances`
is loaded at start and checked by the enrolled-job gate below, which holds the
start with a fixed reason phrase instead of stopping service startup. An
enrolled repository's conversations get only the dedicated credential of
their role (see [Repository-role credentials](../README.md#repository-role-credentials-opt-in)),
and a start without one is held. Both maps are restart-only: a saved change to
either is refused until the next start. Neither has an environment override.

Keys are canonical, lowercase `owner/repo` paths. Each role entry names a
dedicated uppercase environment binding, never the credential value. Follow
[File configuration](#file-configuration): keep the mounted directory private
and outside agent-managed workspaces, with mode `0600` on `config.yaml`.
Credential values always come from the trusted process environment, not YAML.

```yaml
version: 1
repositoryInstances:
  owner/project: default
  owner/infra: default
  owner/brokered: default
openHands:
  repositoryCredentials:
    owner/project:
      worker: FORGEHANDS_WORKER_TOKEN
      reviewer: FORGEHANDS_REVIEWER_TOKEN
    owner/infra:
      worker: FORGEHANDS_INFRA_WORKER_TOKEN
      managedReviewer: FORGEHANDS_INFRA_MANAGED_REVIEWER_TOKEN
    owner/brokered:
      reviewer: broker-required
```

The top-level `repositoryInstances` map is the explicit repository-to-instance
binding. Its keys are canonical lowercase `owner/repo` names, and its value is
the instance name. Today the only supported value is exactly `default`: the
`default` instance is the flat forge settings or a `forges` entry named
`default`, and its URL and forge kind must match the active forge
(`forgeAccess.url` and the configured forge). A missing, ambiguous, unknown or
non-`default` binding, or a `default` instance whose URL or kind does not match,
holds every ordinary enrolled conversation start of that repository before any
broker grant or OpenHands request, with a fixed reason phrase; the logged phrase
never contains a credential or a binding value. The isolated release
preparation branch of a held release runs before this binding gate (see
[Repository-role credentials](../README.md#repository-role-credentials-opt-in)),
so a release still prepares and reconciles as before. Enrollment in
`openHands.repositoryCredentials` does not bind the repository to an instance or
grant it a start; the `repositoryInstances` entry is separate and explicit. The
verified bound URL is the one sent as `FORGEJO_URL` and used for the enrolled
prompt's authenticated clone target. Non-default routing is not supported for
enrolled starts and production repositories should not be enrolled yet. The
release path (tag, release, artifact wait, deployment proposal) does read this
map and writes through the named server when several are configured; a
missing, ambiguous or unknown entry there refuses the release and never falls
back to `default` (see README, Release and hotfix tickets). A release merge
signed by a server other than the one its repository is bound to is refused
with `webhook_origin_mismatch`.

The exact roles are `worker`, `reviewer`, `managedReviewer` and `reader`. The
`reader` role is the clone and read identity: it is decoded as its own credential
and must not share a value with any other role or with a publisher or control
secret. No run takes it yet, so it is never sent. The exact
value `broker-required` is a reserved sentinel, not an environment binding:
that repository-role combination requires a grant from the credential broker
of its forge instance and has no static fallback. No forge adapter supports
grants yet, so such a start is held until one does.

Dispatch uses the mapping for enrolled repositories only. It does not provision
or grant anything, it does not enroll repositories automatically, it does not
infer scope, and it does not fill omitted roles from legacy secrets. A binding name must not be a name ForgeHands already uses for a
secret (its own tokens, the forge instance secrets, the Epic reviewer keys and
the names in `AGENT_SECRETS`), and a credential value must not equal one of those
values or another role's value. An omitted role is denied for an enrolled
repository. Static identities (the
environment bindings referenced above) must have repository-limited
permissions, verified by the operator at enrollment time. There is no new
public environment setting for this policy.

## Opt-in workflow definitions

The same file may hold a `workflows` section: a versioned list of workflow
definitions. ForgeHands checks it at start and compiles each workflow into a
fixed plan with a revision, and it prints the plans with
`node tools/explain-workflows.ts CONFIG_FILE` (from a source checkout, and the
file is read only). Nothing runs a workflow yet, so the section changes no
behaviour. A file without it behaves exactly as before. A full example with
three workflows is in [docs/examples/workflows.yaml](examples/workflows.yaml).

```yaml
workflows:
  version: 1
  definitions:
    - id: bugfix
      version: 1
      trigger:
        label: ai:bugfix
      repositories: [owner/project]
      on_failure: human
      stages:
        - id: plan
          route: ai:plan
          timeout_minutes: 60
          retries: 1
        - id: fix
          route: ai:ready
          depends_on: [plan]
          timeout_minutes: 120
        - id: docs
          check: { id: documentation-drift, version: 1 }
          depends_on: [fix]
          timeout_minutes: 5
```

A stage names either a `LABEL_ROUTES` entry of kind issue or pull request, or a
built-in check. A trigger label must not be one that `LABEL_ROUTES` routes, and
two workflows may not share a trigger. Repositories must be in `ALLOWED_REPOS`.
The graph is bounded: at most 12 stages, 4 dependencies and 4 dependents per
stage, 3 retries and 1440 minutes per stage. A workflow cannot set CI, merge,
hold, reviewer, quota or allowed-sender policy, and credentials or template
expressions are refused. Each refusal stops the start and names the definition
and stage, never a value. Changing the section takes effect at the next start;
a live edit is refused and the previous settings stay.

## Reloading settings while running

In direct mode ForgeHands checks the file about twice a second. Changes to
`scheduler.maxConcurrent`, `scheduler.maxConcurrentPerTier`,
`scheduler.maxRunsPerHour`, `runHistory.enabled`, `runHistory.parentContext`,
`runHistory.ticketSnapshot` and `server.hideClosedAfterDays` take effect for
the next operation. Lowered limits block new starts, not existing runs.
Temporary operator limits still take precedence. Disabling capture does not
delete history or cancel an in-progress capture.

An invalid, missing or unreadable file leaves the last good configuration
active. Save changes to live settings separately from mounts, credentials,
routes and other startup-only settings. If a save includes any effective
startup-only change, ForgeHands applies none of it until restart and logs
why without logging file contents.

## Configuration migrations

Each migration is a registered class under
[`src/runtime/migrations/`](../src/runtime/migrations), with an ID, date,
source version and target version. A missing file starts at version zero.
The first step imports eligible non-secret ForgeHands environment settings
when present. With none, it writes only defaults. It never imports into an
existing version-1 file.

At startup the migration service applies missing steps in version order,
rejects gaps and files from a newer release, and validates the whole
candidate before replacing an older file. When an existing file is upgraded,
ForgeHands keeps a private copy of the exact source file next to it.
Re-reading an up-to-date file performs no writes. Hot reload never migrates
or rewrites configuration. RC 10 introduces schema version 1; there is no
production v1-to-v2 migration yet.

## Persistent state and migration

With no legacy path overrides the mounted directory holds `deliveries.json`,
`jobs.json` (the existing ledger) and the existing `history/` layout for
captured runs and ticket snapshots. Optional `storage.directory` points at
a different existing volume. ForgeHands rejects combining it with
`DATA_FILE` or `JOBS_FILE`; omitting it with legacy paths preserves the old
rules. Agent workspaces and their cleanup settings are separate.

Keep the same data volume when upgrading and back it up while ForgeHands is
stopped. Do not start a second writer on the volume. If you have custom paths,
leave them in place or deliberately move the ledger, delivery store and
history together before changing them. Bootstrap migrates configuration only.
It does not move your data or create a new ledger format.
