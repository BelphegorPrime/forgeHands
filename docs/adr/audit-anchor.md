# ADR: The audit chain is anchored in a separate Forgejo repository, without a signature

- **Status:** Accepted
- **Decision scope:** Where the newest link of the audit chain is kept outside the ledger, and how a ledger is checked against it. Off by default; without the settings nothing changes at runtime.

## Context

The audit timeline is linked by a hash chain (`src/store/audit-ledger.ts`). That shows an edited, deleted or reordered record. It does not show a complete rewrite: whoever can write the data directory can change a record and compute every later link and the head again. Issue #1621 asks for checkpoints outside the ledger, authenticated by a signing library, with key rotation.

ForgeHands runs on one host, Forgejo on another. One operator runs both.

## Decision

- ForgeHands writes the newest link to a repository of its own on the configured Forgejo or Gitea server, at most once an hour and only when the link changed. A checkpoint holds a format version, the sequence number and the hash. No event content leaves ForgeHands.
- Every checkpoint is a new file. A correct history only adds files, so a changed or removed one is evidence by itself.
- An account of its own writes there, with its own token (`AUDIT_ANCHOR_TOKEN`). The repository is not in `ALLOWED_REPOS`, and the agents never get the token.
- Checkpoints are not signed.
- `tools/verify-audit.ts --anchors` compares a ledger with a clone of that repository, offline, and reads the whole git history of the checkpoints.

## Alternatives

- **Signed checkpoints.** The signing key would have to be on the ForgeHands host, next to the ledger it protects. Whoever can rewrite the ledger there can sign as well, so a signature adds a key to rotate and no protection. It becomes useful when the key is somewhere the host cannot read it.
- **A file on the same host.** Protects against nothing that can write the data directory.
- **Object storage with a write-once lock, or a public timestamping service.** Stronger, because not even an administrator can change a locked object. It needs another service to run or an outside party that receives data, which is too much for one operator today.
- **Only backups.** A backup shows a rewrite when somebody compares it by hand, and the next backup run may replace the good copy.

## Consequences

- A rewrite of records up to the newest checkpoint is detected. Records after it, up to about an hour of work, are reported as not yet anchored.
- The protection is as good as the separation: a person who administers both the ForgeHands host and the Forgejo server can change both. Nothing here makes the audit immutable.
- The operator creates the account, the repository and the branch protection (README, "The external anchor").
- After a deliberate restore of an older ledger the existing checkpoints no longer match. The operator then starts a new anchor repository or branch and keeps the old one.
- A repository grows by at most 24 small files a day.
