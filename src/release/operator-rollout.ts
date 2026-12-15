/** The released repository, which the confirmation and its run must belong to. */
type Candidate = { repository: string; tag: string; commitSha: string; digest: string };

/** The title of the operator's rollout confirmation issue for one RC. The confirmation records a human's attestation; it gates no release. */
export function rcRolloutConfirmationTitle(candidate: Candidate): string | null {
  const { tag, commitSha, digest } = candidate;
  if (
    !/^v(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})-rc\.[1-9][0-9]{0,8}$/.test(tag) ||
    !/^[0-9a-f]{40}$/.test(commitSha) ||
    !/[1-9a-f]/.test(commitSha) ||
    !/^sha256:[0-9a-f]{64}$/.test(digest)
  )
    return null;
  return 'Confirm RC rollout ' + tag + ' ' + commitSha + ' ' + digest;
}
