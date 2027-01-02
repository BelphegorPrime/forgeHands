# ADR: Logical factories as budget groups inside one instance

- **Status:** Proposed
- **Decision scope:** Opt-in. Changes runtime behaviour only for an install that sets `factory_profiles.logical_factories`; otherwise nothing changes.

## Context

Repositories already have a profile (`factory_profiles.factories`, #1618) and run against the global limits of one instance (`MAX_CONCURRENT`, `MAX_RUNS_PER_HOUR`). Job keys are `repository#issue:label` and are already unique per repository, and a repository is routed to one forge instance (#1412), so a repository has one key space. Epic #1607 needs a group of repositories that can be exhausted without stopping the others. Access separation is out of scope (decision of 2027-01-02, #1622: static roles only when needed).

## Decision

A logical factory is an operator-owned id with a list of repositories and two optional budgets, `max_concurrent` and `max_starts_per_hour`. Each repository is in at most one. A run records its factory on its job when it starts, and both budgets count jobs by that record. The budgets are checked after the global limits and before the tier quota, so an exhausted factory holds only its own jobs. Budgets may only be below the global limits, which is checked at the start.

## Alternatives

- **Rekey jobs by factory.** Not chosen: a repository has one factory, so the existing keys cannot collide, and rekeying would change the ledger and every reader of `key` for no gain.
- **Put the factory on the profile.** Not chosen: a profile is reusable by several repositories (#1618), and the budget must be separate for each group, so the id belongs to the assignment.
- **Count by the current assignment.** Not chosen: moving a repository would move the use of its running jobs to the new factory, so a budget could be over-counted or freed while the runs still execute. Counting by the pin keeps the use where the run started.
- **A separate config section.** Not chosen: it would need its own parser and a change to the config file reader, which another branch (#177) also changes. The list sits next to the profiles it uses.

## Consequences

- The ledger format does not change: `logical_factory` is an optional job field, and jobs without it count as the default factory.
- A repository moved between factories keeps its running jobs in the old budget until they end. The operator can see them in `/status.json` under `limits.logical_factories`.
- This is not tenant isolation. Users and their rights are unchanged.
- The operator decides whether to accept this design; until then it is not recorded in `docs/decisions.md`.
