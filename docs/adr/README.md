# Architecture decision records

An ADR records a decision that has alternatives and consequences, and the reasoning behind it. The binding decision itself is a short entry in [docs/decisions.md](../decisions.md), which agents read before they ask the operator. An entry with an ADR links to it. An entry without one needs no ADR.

## When to write one

- The decision chooses between real alternatives, for example a package against hand-written code, or one design against another.
- The decision changes what the operator has to do or configure later.
- Someone will ask why later. If the answer fits in two sentences, it belongs only in the entry.

## Status

- **Proposed:** written, not yet decided. The operator has not approved it.
- **Accepted:** the operator decided it. The entry in `docs/decisions.md` names it.
- **Superseded:** a later ADR replaced it. Name the replacement at the top of the old ADR. The old entry is removed from `docs/decisions.md`.

## Template

```markdown
# ADR: <short title>

- **Status:** Proposed | Accepted | Superseded by [<other ADR>](<file>.md)
- **Decision scope:** What the decision covers, and whether it changes runtime behaviour.

## Context

What the situation is, and what forces push on it. Cite the code, the tickets and the decisions this depends on.

## Decision

What was decided, in full sentences.

## Alternatives

What else was considered, and why it was not chosen.

## Consequences

What this makes easier and harder, and what the operator has to do.
```

The matching entry in [docs/decisions.md](../decisions.md) has the date, the ticket, and the decision in two to four sentences, followed by a link to the ADR.

## Index

- [Autowiring container with a build step](dependency-injection-autowiring.md): Accepted, 2026-12-16.
- [Dependency injection container (tsyringe)](dependency-injection-container.md): Superseded by the autowiring container, 2026-12-16.
- [Cron schedules for periodic jobs](cron-job-schedules.md): Proposed.
- [Optional durable scheduler and PostgreSQL ledger](optional-durable-scheduler.md): Proposed.
- [Logical factories as budget groups inside one instance](logical-factories.md): Accepted, 2027-01-02.
- [Provider block release and the residual risk of the label removal](provider-block-release-residual-risk.md): Accepted, 2026-12-15.
- [GitHub as a full forge kind](github-forge.md): Accepted, 2026-12-18.
- [Workflow definitions in the trusted config file](workflow-schema.md): Accepted, 2027-01-02.
