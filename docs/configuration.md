# File configuration

The Docker image uses `/app/data/config.json` by default. To use settings from a
versioned JSON file, mount the
**directory** (not an individual file) at `/app/data`:

```yaml
services:
  forgehands:
    # Keep your existing ForgeHands image, ports and secret environment.
    volumes:
      - ./forgehands:/app/data
    environment:
      FORGEHANDS_CONFIG_FILE: /app/data/config.json
```

The mount must exist and be readable and writable by the container user. Keep it outside agent workspaces and never mount it from a repository ForgeHands acts on. On first
start ForgeHands creates a missing config with safe defaults, mode `0600`,
without overwriting an existing file. It seeds documented non-secret settings
from the container environment and fills in safe defaults. Credentials, values
referenced as secrets, and URLs with embedded credentials or query values
remain in the environment. Set the normal repository, endpoint and authentication
settings before starting. Outside Docker, set `FORGEHANDS_CONFIG_FILE` explicitly.
A missing mount or malformed configuration is an error, not a reason to run
with a different configuration.

For example, after bootstrap, put regular settings in `settings`:

```json
{
  "version": 1,
  "settings": {
    "FORGE": "forgejo",
    "FORGE_URL": "https://forge.example",
    "OPENHANDS_API_URL": "http://openhands:3000",
    "ALLOWED_REPOS": "owner/project",
    "MAX_CONCURRENT": 2,
    "RUN_HISTORY": true,
    "RUN_HISTORY_TICKET_SNAPSHOT": true
  }
}
```

Settings use the documented environment names. Comma-separated settings stay
strings. For usual switches, JSON booleans are converted to `1` or `0`; JSON
numbers work for numeric settings. Object settings such as `LABEL_ROUTES` may be
written as JSON objects. Keep credentials, webhook signing secrets, reviewer
keys and any custom secret values in the container environment. To resolve a
named agent or reviewer secret, ForgeHands reads its value from the actual
environment, not this file. After the file exists, its values take precedence. Keys missing from the file
still fall back to the environment, then to the application defaults. To let a
Compose variable control a seeded key again, remove that key from the file.
Set `FORGEHANDS_CONFIG_FILE=` for environment-only mode, even if a file exists.

## Reloading settings while running

In direct mode ForgeHands checks the file about twice a second. Changes to
`MAX_CONCURRENT`, `MAX_CONCURRENT_PER_TIER`, `MAX_RUNS_PER_HOUR`, `RUN_HISTORY`,
`RUN_HISTORY_PARENT_CONTEXT` and `STATUS_HIDE_DAYS` take effect for the next
operation without a restart. Lowered limits block new starts, not existing runs;
temporary operator limits still take precedence. Disabling capture does not
delete history or cancel an in-progress capture.

An invalid, missing or unreadable file leaves the last good configuration
active. Save changes to live settings separately from changes to mounts,
credentials, routes and other startup-only settings. If a save includes any
effective startup-only change, ForgeHands applies none of it until restart and
logs why without logging file contents. Webhook mode still requires a restart
for effective changes.

## State and migration

With no legacy path overrides the directory containing the config holds
`deliveries.json`, `jobs.json` (the current persistent ledger) and the existing
`history/` layout for captured runs and ticket snapshots. An optional
top-level absolute `dataDirectory` points at a different existing volume.
ForgeHands rejects combining it with `DATA_FILE` or `JOBS_FILE`. If you omit it
but keep a legacy path override, ForgeHands uses the old path rules. Agent
workspaces and their cleanup settings are separate and do not move.

For an existing installation, keep the same persistent mount, stop ForgeHands
for a backup and do not start a second writer on the volume. If you have custom
paths, leave them set for the first upgrade or deliberately move the existing
ledger, delivery store and history together before changing the paths.
ForgeHands does not relocate files or create a new database format. For a rollback to the old configuration method, set
`FORGEHANDS_CONFIG_FILE=` and restore your previous environment. This leaves
the config and persistent state untouched.
