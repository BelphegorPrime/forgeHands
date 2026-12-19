import type { CommitStatus, Forge } from '../types/forge.ts';
import type { ReleaseRepoSettings } from '../types.ts';
import type { DeploymentObservationState } from '../store/release-tickets.ts';
import type { TicketRecord } from './ticket-journal.ts';

type Observation = NonNullable<NonNullable<TicketRecord['deployment']>['observation']>;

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

/** The commit status the GitOps bridge publishes for the deployment merge. Only this exact context is read. */
const rolloutContext = 'forgehands/gitops-deployment';
const fullSha = /^[0-9a-f]{40}$/;

/**
 * Reads the rollout outcome of one merged deployment proposal, as the operator's GitOps bridge reports it. A merge alone is
 * configuration_merged; success or failure is recorded only from the one status the configured publisher wrote for that exact merge commit.
 * Resolves to undefined when nothing may be recorded yet: no GitOps, not merged, a changed destination or a changed merge commit.
 */
export async function observeRollout(
  forge: Pick<Forge, 'getPull' | 'getRepository' | 'riskCommitStatus'>,
  record: TicketRecord,
  settings: ReleaseRepoSettings,
): Promise<Observation | undefined> {
  const publisher = settings.gitops?.statusPublisher;
  const destination = settings.deployment?.repository.toLowerCase();
  const proposal = record.deployment;
  if (!publisher || !destination || !proposal?.artifactIdentity || !forge.getRepository) return undefined;
  if (proposal.repository.toLowerCase() !== destination) return undefined;

  const repository = await forge.getRepository(destination);
  const pull = await forge.getPull(destination, proposal.pullRequest);
  if (!pull.merged || pull.base?.ref !== repository.default_branch) return undefined;
  const mergeSha = pull.merge_commit_sha;
  if (typeof mergeSha !== 'string' || !fullSha.test(mergeSha)) return undefined;
  // A merge commit that differs from the recorded one is not the merge this proposal was observed for; nothing is recorded for it.
  if (proposal.observation !== undefined && proposal.observation.mergeSha !== mergeSha) return undefined;

  // Without a readable status the merge is known but its outcome is not: it stays configuration_merged.
  const status = forge.riskCommitStatus ? await forge.riskCommitStatus(destination, mergeSha) : null;
  return { mergeSha, state: rolloutState(status, mergeSha, publisher) };
}

// Only the publisher's own status for this exact commit can state an outcome. A missing, stale, untrusted or conflicting
// entry leaves the merge at configuration_merged, and so does a pending one.
function rolloutState(status: CommitStatus | null, mergeSha: string, publisher: string): DeploymentObservationState {
  if (status === null || status.sha !== mergeSha) return 'configuration_merged';
  const entries = (status.statuses ?? []).filter((entry) => entry.context === rolloutContext);
  if (entries.length === 0) return 'configuration_merged';
  const states = new Set<string>();
  for (const entry of entries) {
    if (entry.creator?.login?.toLowerCase() !== publisher) return 'configuration_merged';
    states.add(entry.status ?? entry.state ?? '');
  }
  if (states.size !== 1) return 'configuration_merged';
  switch ([...states][0]) {
    case 'success':
      return 'deployment_succeeded';
    case 'failure':
    case 'error':
      return 'deployment_failed';
    default:
      return 'configuration_merged';
  }
}
