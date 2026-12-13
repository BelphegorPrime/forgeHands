# ForgeHands

ForgeHands bridges a git forge and OpenHands: it takes a labelled ticket through a run, its pull request, CI, review and merge, and calls a human only when one is needed. The README is the specification; this file fixes the words.

## Language

### Work

**Ticket**:
An issue on the forge that ForgeHands works on, identified as `repo#n`.
_Avoid_: task, card

**Route**:
The operator-configured link from a ticket label to an agent profile, its limits and its token.
_Avoid_: pipeline, workflow (workflow is reserved for CI workflow files)

**Worker**:
The agent that implements a ticket and opens its pull request.
_Avoid_: coder, developer

**Planner**:
The agent that splits a ticket into sub-issues and sets their dependencies.
_Avoid_: architect

**Run**:
One OpenHands conversation started for a ticket or pull request.
_Avoid_: session, job (a job is the ledger's record of a run)

**Round**:
One further run on the same pull request after CI failed or a review asked for changes.
_Avoid_: iteration, retry (a retry repeats a run after an infrastructure failure)

**Hand-back**:
A worker run that gives its ticket back by a comment instead of delivering.
_Avoid_: bounce

### The human

**Hand-over**:
The moment a ticket or pull request is given to a human: a comment that mentions them, the blocked label and a notification. Nothing else mentions the human.
_Avoid_: escalation (escalation means a stronger model), block, alert

**Hold**:
A deliberate wait: a two-key merge on hold, a ticket waiting for its dependencies, or a start held by a breaker.
_Avoid_: pause, freeze

### Safety

**Breaker**:
A guard that holds new starts after repeated failures of one shared cause (a clone outage, a provider outage). It is closed, open or half-open.
_Avoid_: circuit, fuse

**Trial**:
The single start admitted while a breaker is half-open; only positive evidence from it closes the breaker, time alone never does.
_Avoid_: probe, canary

**Ledger**:
The file that holds every fact that must survive a restart: jobs, holds, breaker state and the small facts that belong to no job.
_Avoid_: database, state file

### The forge

**Forge**:
The git hosting system ForgeHands talks to: Forgejo, Gitea or GitLab. In prose "pull request" also means a GitLab merge request.
_Avoid_: provider (a provider is an LLM provider), host

**Capability**:
Something a forge can or cannot do, asked of the forge instead of tested by its name.
_Avoid_: feature flag

**Operator**:
The person who runs ForgeHands and owns its policy, which lives in its environment and never in the repository it acts on.
_Avoid_: admin, maintainer (the maintainer makes releases)

## Flagged ambiguities

- "forgejo" appears in the code as a name for "the configured forge"; the domain term is **Forge**. It stays Forgejo only where a feature really is Forgejo-only (the release flow).
- "escalate" means a stronger model, never a human; calling a human is a **Hand-over**.
