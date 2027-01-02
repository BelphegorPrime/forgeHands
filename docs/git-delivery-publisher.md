# Git delivery publisher (stage one of #1612)

**Status: not wired.** `src/delivery/` is a tested component. The dispatcher does not call it, no setting enables it, and the running service behaves exactly as before. It exists so the publisher can be checked in isolation before write-free workers are enabled. Enabling it for ordinary implementation work is a later stage with its own setting, ledger entry and decision.

## What it does

`createDeliveryPublisher` (`src/delivery/publisher.ts`) takes a bounded patch artifact and the trusted binding of one attempt (repository, ticket, attempt id, base branch, exact base commit). It then:

1. Checks the identity, the base, the title and the patch digest against the binding, and parses the patch (`src/delivery/patch.ts`). The parser refuses binary content, mode changes, symlinks, submodules, copies, quoted paths, parent or absolute paths, `.git` and Git's special files, paths outside the operator's scope, and duplicate or case-colliding paths. Renames must be in scope on both sides. It also enforces the operator's size and file-count limits.
2. Applies the patch in a fresh temporary repository (`src/delivery/git.ts`) into a private index, never into a checkout. The resulting raw diff must match the declared entries exactly, and every changed file must be a plain file.
3. Reads the forge: the base must still be the bound commit, and the attempt's branch (`ai/delivery-<ticket>-<attempt>`) must be absent or hold exactly the same tree on the same base. Existing pull requests of the branch are read before anything is written.
4. Pushes once, without force, to a new branch, then reads the remote back. A failed push is reconciled from the remote before any second try.
5. Opens one draft pull request (`WIP:` title) through `Forge.createPull`, then reads the pull requests back. A create that lost its response is found by that read and is not sent again.

Every result is one of `published`, `already_published`, `dry_run`, `held` (retry later, with a reason) or `rejected` (the artifact cannot work).

## Threat model in brief

- **Worker content is data.** No repository code runs: git runs with an empty home, no system or user configuration, hooks, fsmonitor, attribute filters and external diff disabled, and no checkout.
- **The token** is passed to git as an environment value for the header of an https request. It is never in argv or a URL, and error text, logs and results carry only reason codes.
- **Writes are idempotent.** The branch name is fixed per attempt. The same event twice gives one push and one draft, also when it arrives at the same time (one process serialises one attempt).
- **No forced writes.** A branch that appeared with other content makes the push fail, and the delivery is held.
- **DRY_RUN:** git writes do not pass the forge transport, so the publisher checks the flag itself: a dry run neither pushes nor calls `createPull`. It still reads and builds the commit, and logs the would-be writes.

## Not in this stage

- No ledger entry and no retry state: a retry needs the same artifact, which the caller must keep. No new model run is needed for a retry.
- The operator's scope, limits, identity and remote (`DeliveryRemote`, `DeliveryPatchPolicy`) are parameters. Their configuration and validation in `src/config.ts` come with the wiring.
- The base check is read just before the push. A base that moves between that read and the push is not detected; the window is short and the pull request shows the base anyway.
- The title comes from the worker. It also becomes the first line of the commit message, where the forge acts on references. So a title is refused (`title_invalid`) when it is too long or has control characters, an issue or pull request reference (`#12`, `!12`), a link or an `@` mention. The pull request body is written by the publisher and holds no worker text.
