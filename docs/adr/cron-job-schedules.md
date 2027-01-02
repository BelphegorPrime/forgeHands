# ADR: Cron schedules for periodic jobs

- **Status:** Proposed; moving a job to cron expressions needs explicit operator approval per job.
- **Decision scope:** Which periodic jobs take a cron expression, and how. The parser and the schedule service exist (`src/schedule/`); no job uses them yet. This ADR changes no runtime behaviour.

## Context

ForgeHands runs its periodic work on fixed intervals (`setInterval` with a first pass after start) or on a daily time of day. Each job has its own setting:

| Job                                | Setting, default                                   | Trigger today                                                                                           | Shape                                      |
| ---------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Digest                             | `NOTIFY_DIGEST`, off                               | once a day at `HH:MM` in `TZ`; the date of the last one is kept in the ledger              | time of day                                |
| Reminder pass                      | `REMIND_AFTER_DAYS`, off                           | `0 8 * * *` in `TZ`, last run in the ledger (`reminder_sent`); `REMIND_AFTER_DAYS` is the age threshold | time of day (moved to cron in this change) |
| AGENTS.md check | `AGENTS_MD_CHECK`, off | `0 6 * * 1` in `TZ`; the week of the last look is kept in the ledger | time of day |
| Ledger sync                        | `LEDGER_SYNC_HOURS`, 6 (0 = off, 1 to 23) | cron `0 */N * * *` in `TZ`                                                              | interval                                   |
| Review sweep (also the epic sweep) | `REVIEW_SWEEP_MINUTES`, 10 (0 = off, at most 1440) | every N minutes, a reconciler for lost or deferred events                                               | interval                                   |
| Workspace cleanup                  | `WORKSPACE_CLEANUP_DIR`, off                       | fixed pass interval; the disk-pressure hold is checked on every dispatch pass                           | reaction loop                              |
| Dispatch poll                      | `POLL_MS`                                          | the core scheduling loop                                                                                | reaction loop                              |
| Operator inbox                     | fixed 60 s                                         | refresh of the human inbox                                                                              | reaction loop                              |

`TZ` is the zone of every schedule (UTC when unset). `src/schedule/cron.ts` parses five-field expressions and macros such as `@daily`, and returns the next run strictly after a given time, skipping local times that do not exist and firing a repeated local time once.

## Which jobs fit cron

**Good fit: time of day.**

- **Digest.** `0 8 * * *` in `TZ` is exactly the current behaviour. The catch-up rule carries over: a run is due when the next run after the last sent date is not in the future. A restart after the time still sends the day's digest once, as now.
- **Reminder pass.** Moved to `0 8 * * *` in `TZ`. The last run is in the ledger (`reminder_sent`), so a restart after 08:00 runs the missed pass once. Before this change it ran 24 hours after the last run in memory, so a restart ran it at once. `REMIND_AFTER_DAYS` stays the threshold for each pull request.

**Fits with a limit: a fixed frequency.**

- **Ledger sync.** `0 */6 * * *` is the default, with `LEDGER_SYNC_HOURS` as the step. A step in the hour field counts from midnight, so a step that does not divide 24, such as `0 */7 * * *` (00, 07, 14, 21 o'clock, then a three-hour gap to midnight), gives uneven runs. That is the operator's choice, not a reason to keep the interval: once the setting takes cron expressions, the operator decides which fits.
- **Review sweep.** `*/10 * * * *` works for divisors of 60 only. Its setting goes up to 1440 minutes, so most values would need the interval form. Keep it as an interval unless an operator needs a fixed slot.

**Not a schedule.** These react to state and do not run on a clock:

- Workspace cleanup. The disk-pressure hold is checked on every dispatch pass, and the retention settings are ages, not times. A cron expression could only add a window, such as "cleanup at 03:00 only", and that is a new feature, not a move.
- Dispatch poll, operator inbox, websocket heartbeat, merge and notification retries, stall alert, quota holds.

## Consequences

- **Compatibility.** The current settings keep working. A cron form would be an additional setting or an accepted value, never a replacement that breaks existing configuration. `NOTIFY_DIGEST=08:00` stays a valid value.
- **Startup.** The first pass after start stays. A cron schedule has no startup run, so the interval jobs keep their first pass and the time-of-day jobs keep their catch-up rule.
- **Operator change.** A cron form changes how an operator writes a setting. It is documented in the README and in `docs/UPGRADING.md` when it ships.
- **No dependency.** The parser is ForgeHands' own (`src/schedule/cron.ts`), on the standard library `Intl` for zones.

## Recommendation

1. Start with the digest. It is the clearest case, and its current setting already has the right shape.
2. The reminder pass follows (done in this change), with its last run in the ledger.
3. The ledger sync runs on `0 */N * * *` in `TZ`, with N from `LEDGER_SYNC_HOURS` (1 to 23, default 6, 0 off). The review sweep keeps its interval setting.
4. Do not change the reaction loops.

Each step is one pull request with its own tests, README section and `openapi.yaml` check if a status field changes.
