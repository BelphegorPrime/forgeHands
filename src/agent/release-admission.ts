import type { Logger, DirectConfig, ReleaseAuthorization } from '../types.ts';
import type { Forge } from '../types/forge.ts';

// A release label is inert until its repository and route are configured; otherwise only explicitly authorized senders may release.
export function releaseDecision(config: DirectConfig, evidence: ReleaseAuthorization): 'authorized' | 'unauthorized' | 'ignore' {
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
  try {
    await host.forge.removeLabel(evidence.repository, evidence.issue, { id: evidence.label, name: evidence.label }, 'issue');
  } catch (error) {
    host.logger.error('could not remove release label:', error);
  }

  try {
    await host.forge.addComment(
      evidence.repository,
      evidence.issue,
      'This comment was created by an AI agent (ForgeHands) on behalf of the repository operator. ' +
        'The release label was removed because the sender is not authorized to request a release. ' +
        'Ask the repository operator to add the sender to RELEASE_ALLOWED_SENDERS if this label should be authorized.',
      'issue',
    );
  } catch (error) {
    host.logger.error('could not comment on release denial:', error);
  }
}
