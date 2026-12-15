import type { Forge } from '../types/forge.ts';
import type { DirectConfig, Job, Logger, ReleaseAuthorization } from '../types.ts';

// A release label is inert until its repository and route are configured; otherwise only explicitly authorized senders may release.
export function releaseDecision(
  config: DirectConfig,
  evidence: ReleaseAuthorization,
): 'authorized' | 'unauthorized' | 'ignore' {
  const repository = evidence.repository.toLowerCase();
  const configured = [...config.releaseRepos.keys()].some((name) => name.toLowerCase() === repository);
  if (config.routes.get(evidence.label)?.kind !== 'release' || !configured) return 'ignore';

  const login = (evidence.login ?? '').toLowerCase();
  if (
    login &&
    config.releaseAllowedSenders.has(login) &&
    (config.allowedSenders === null || config.allowedSenders.has(login))
  )
    return 'authorized';
  return 'unauthorized';
}

// Best effort keeps an unauthorized label visible to the operator even when the forge refuses one of the writes.
export async function denyRelease(
  host: { forge: Forge; logger: Logger },
  evidence: ReleaseAuthorization,
): Promise<void> {
  let removed = false;
  try {
    const labels = await host.forge.labelsOf(evidence.repository, evidence.issue, 'issue');
    const exact = labels.filter((label) => label?.name === evidence.label);
    if (exact.length === 1) {
      // Forgejo/Gitea remove by numeric ID; GitLab removes by name.
      const id = exact[0].id;
      if (host.forge.kind === 'gitlab' || (typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) {
        await host.forge.removeLabel(evidence.repository, evidence.issue, exact[0], 'issue');
        removed = true;
      }
    }
  } catch (error) {
    host.logger.error('could not remove release label:', error);
  }

  try {
    await host.forge.addComment(
      evidence.repository,
      evidence.issue,
      'This comment was created by an AI agent (ForgeHands) on behalf of the repository operator. ' +
        (removed
          ? 'The release label was removed because the sender is not authorized to request a release. '
          : 'The release request was denied because the sender is not authorized; label removal was not confirmed. ') +
        'Ask the repository operator to add the sender to RELEASE_ALLOWED_SENDERS if this label should be authorized.',
      'issue',
    );
  } catch (error) {
    host.logger.error('could not comment on release denial:', error);
  }
}

/** Legacy release rows remain inert through restarts and route changes. A route or quarantined row alone grants no start. */
export function hasLegacyReleaseReservation(job: Job): boolean {
  return Object.hasOwn(job, 'heldRelease') || Object.hasOwn(job, 'releaseAuthorization');
}

export function isHeldRelease(config: Pick<DirectConfig, 'routes'>, job: Job): boolean {
  return hasLegacyReleaseReservation(job) || config.routes.get(job.label)?.kind === 'release';
}
