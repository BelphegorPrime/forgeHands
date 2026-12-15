# ADR: GitHub as a full forge kind

- **Status:** Accepted (operator chose option 3 on 2026-12-18; the entry is in [docs/decisions.md](../decisions.md)).
- **Decision scope:** Adds `github` to `FORGES` as a routable forge kind with a full `Forge` implementation. Changes runtime behaviour only for a repository that is configured on a GitHub instance; existing Forgejo and GitLab setups are unchanged.

## Context

Today the Forgejo instance is the source. A push mirror sends its git data (branches, tags, commits) to GitHub, and nothing else. The GitHub client that exists (`src/forge/github/`) is a read-only prototype: it reads the mirror's action runs for the hotfix merge checks and is not in `FORGES` (`src/types/forge.ts`, `src/runtime/config/load.ts`). The forge contract (`src/types/forge.ts`, `Forge`) has about ninety members. Most are optional and may be absent (`createIssue?`, `readFile?`, `actionRun?`), and the core checks them before use. The design already allows several instances, each with its own URL, credentials and webhook secret (decision of 2026-12-14, #1412).

The push mirror cannot carry issues, pull request reviews or labels. Option 1 (mirror git only) keeps GitHub passive. Option 2 (one-way status sync of issues) needs a write client and a number mapping, and still leaves GitHub as a copy. Option 3 makes GitHub a forge in its own right.

## Decision

Add `github` as a routable kind. Each GitHub instance is configured like the others (its own API URL, token, webhook secret). The implementation maps GitHub's model into the existing shapes: a pull request into `PullRequest`, a commit status and check run into `CommitStatus`, a review into `Review`, a sub-issue or blocked-by link into the dependency methods. Capabilities GitHub lacks or that ForgeHands cannot read completely stay absent, and the core refuses where they are needed. Webhooks are normalized in `src/forge/github/webhook.ts`, verified with `X-Hub-Signature-256`.

## Phases

Each phase is one pull request and keeps the suite green.

1. **Read path.** The `Forge` read methods (pulls, commits, statuses, issues, comments, labels, tags, files) in `src/forge/github/`, mapped by `read.ts` and tested on recorded answers and a live read of the mirror. A commit's status combines its legacy statuses and its check runs, because GitHub Actions reports check runs only. `github` stays out of `FORGES` in this phase, so no configuration can route to it. The writes still throw. Configuration, token handling and the `ForgeTraits` entry come with phase 3.
2. **Webhooks.** Signature check, event normalization for issues, pull requests, reviews, comments, check runs and workflow runs; delivery ids from `X-GitHub-Delivery`.
3. **Write path, and `github` in `FORGES`.** Comments, labels, closing and reopening, merges, reviews, branch updates, reruns and dispatches. Every write goes through the transport, so `DRY_RUN` applies.
4. **Optional capabilities.** Releases and tags, milestones, action run lists for the hotfix checks, dependencies, file reads and writes. Each one is added only when it can be read completely; otherwise it stays absent.

   Status: done, with these members left absent. `actionRun` and `actionRunJobs` (the hotfix checks read Forgejo's run records: workflow id, trigger user, event payload), `readVerifiedReleaseRange`, `getReleaseIssue`, `releaseDependencies` and `dispatchReleaseProposal` (the release plan), `syncMirrors` (GitHub is not a push-mirror source), `riskCommitStatus` (no complete risk evidence) and `deployKey` (GitHub does not send the fingerprint the caller checks). The core refuses those paths on GitHub.

## Consequences

- A GitHub repository can be routed to ForgeHands directly. The operator must configure a token and a webhook secret per instance, and the token needs the rights of the capabilities it is used for.
- The prototype's read-only guarantee ends for that instance. The write path is the risk, so phase 3 has its own review and a dry-run test.
- Text from GitHub issues and pull requests is untrusted input, as for Forgejo: it goes into prompts between markers and only `ALLOWED_SENDERS` can steer an agent.
- The push mirror to GitHub stays in place for repositories that are still hosted on Forgejo. A repository is routed to one instance only, so the mirror and a GitHub instance must not both be the source of the same repository.
- `CONTRIBUTING.md` (where to add a forge) and the README must name `github` once phase 1 lands; `openapi.yaml` changes only if a route or status field changes.
