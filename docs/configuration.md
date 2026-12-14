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

The [settings mapping](../src/runtime/config-schema.ts) lists all supported
section fields and their legacy variable names. Duplicate keys, aliases,
custom tags, unknown fields and incorrect YAML types are rejected.
Once the file exists, its keys take priority over environment variables.
Unset keys fall back to the environment, then to the application defaults.
To return one setting to Env control, remove that key from the file.
Credentials and named secret values always come from the actual environment,
not YAML. The migration does not copy credential-bearing endpoint URLs.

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
why without logging file contents. Webhook mode still requires a restart.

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
