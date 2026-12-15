# ADR: Provider block release and the residual risk of the label removal

- **Status:** Accepted, 2026-12-15 (the entry in [docs/decisions.md](../decisions.md)).
- **Decision scope:** Runtime behaviour of the release of a provider block (`src/agent/provider-blocks.ts`). No configuration or environment variable changes.

## Context

A job stopped by a provider outage is handed to a human with the blocked label. When its tier's breaker has recovered, ForgeHands releases the block: it removes the label and requeues the job (see the README section "Provider blocks are released when their tier recovers"). Before the removal ForgeHands reads the evidence (the label history, the subject's state and head, the breaker); the removal itself is a plain `DELETE` of the label. Forgejo, Gitea and GitLab have no compare-and-delete, so the evidence cannot be checked atomically with the removal. A human who changes the label between the read and the removal is overridden: the job is requeued while the ticket is the human's.

## Decision

After the removal, ForgeHands reads the label history again. An event by anyone other than the authenticated ForgeHands account, with an id after the watermark observed before the removal, means a human acted in the window. ForgeHands then does not requeue the job. It puts the blocked label back and hands the ticket over through the hand-over (`handOver`, which writes the comment and the mention). The release is not recorded, and the block is dropped. A history that cannot be read after the removal is treated as a human change (fail closed).

The window is not closed. A human change that lands before the removal is overridden by it and detected by the second read. A change that lands after the second read is not seen.

## Alternatives

- **Keep the read-before-removal only (status quo).** Smallest code, but a human change in the window is silently overridden, and the ticket is requeued against the human's intent. Rejected.
- **Do not remove the label at all; requeue the job and leave the label.** This removes the write that the release needs for the ticket's state. Rejected, since the blocked label would still say the job is blocked.
- **Use a forge's conditional write.** None of the three supported forges offers compare-and-delete on a label. Not available.
- **Let the forge's own label removal be the atomic step, with an optimistic lock on the ticket body.** Forges do not provide the lock for labels. Not available.

## Consequences

- The operator accepts that a human change in the removal window is overridden for a moment (the label is gone until the second read puts it back), and that a change after the second read is not caught.
- A ticket whose label history cannot be read after a release is handed to a human, not released. This is the fail-closed choice; an operator who sees more hand-backs than expected should check the forge's history API.
- The hand-back needs the blocked label to be writable. If the label put back fails, the ticket is left without the blocked label, and the human is told by the notification; the log line says so.
- The intent receipt is removed after the hand-back. A restart between the removal and the hand-back can still reconcile the release as done (see "a removal whose response was lost" in `test/provider-blocks.test.ts`); this is not changed here.
