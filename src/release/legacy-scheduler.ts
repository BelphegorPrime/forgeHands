import { createHash } from 'node:crypto';
import { isDry } from '../dry.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, Fetch, Job, LegacyReleasePreparationConfig } from '../types.ts';
import { parseCommentTime } from './held-intent.ts';
import { beginLegacyReleaseForReview, type LegacyPreparationHost } from './legacy-preparation.ts';
import { withPrivatePlanDirectory } from './plan-intake.ts';
import { reservePlanSlot } from './plan-slot.ts';
import { createReleasePreparationTransport, releasePreparationOrigin } from './preparation-transport.ts';

export function readLegacySchedulerOptions(
  env: NodeJS.ProcessEnv,
  secrets: NodeJS.ProcessEnv,
  config: Pick<DirectConfig, 'forge' | 'allowedRepos' | 'releaseRepos'>,
  ordinary: { url: string; key: string; forgeUrl?: string; forgeKey?: string; forwarded: Record<string, string> },
): LegacyReleasePreparationConfig | undefined {
  if (env.GITLAB_RELEASE_PREPARATION_ISOLATED !== '1') return undefined;
  const endpoint = env.GITLAB_RELEASE_PREPARATION_URL ?? '';
  const apiKey = secrets.GITLAB_RELEASE_PREPARATION_KEY ?? '';
  const profile = env.GITLAB_RELEASE_PREPARATION_PROFILE ?? '';
  const repository = env.GITLAB_RELEASE_PREPARATION_REPO ?? '';
  const from = parseCommentTime(env.GITLAB_RELEASE_PREPARATION_FROM);
  const options = { endpoint, apiKey, profile, deploymentIsolationConfirmed: true, repository, from: from ?? 0 };
  if (
    config.forge !== 'gitlab' ||
    repository !== repository.toLowerCase() ||
    !config.allowedRepos.has(repository) ||
    ![...config.releaseRepos.keys()].some((repo) => repo.toLowerCase() === repository) ||
    from === null ||
    !releasePreparationOrigin(options) ||
    new URL(endpoint).hostname === new URL(ordinary.url).hostname ||
    (ordinary.forgeUrl && new URL(endpoint).hostname === new URL(ordinary.forgeUrl).hostname) ||
    [ordinary.key, ordinary.forgeKey, ...Object.values(ordinary.forwarded)].includes(apiKey)
  )
    throw new Error('Invalid isolated GitLab release preparation settings');
  return options;
}

type ForgeReads = LegacyPreparationHost['forge'] & Pick<Forge, 'readVerifiedReleaseRange'>;

type Host = {
  config: DirectConfig;
  forge: ForgeReads;
  send: Fetch;
  /** Recheck the live dispatch hold and job identity immediately before each external action. */
  canProceed(): boolean;
};

const sha = (data: string) => createHash('sha256').update(data).digest('hex');

type Outcome =
  | { status: 'deferred' | 'dependencies' | 'repository_busy' | 'retry' | 'pending' | 'prepared' }
  | { status: 'stop'; reason: NonNullable<Job['legacyReleaseStop']> };

/** Advance only the isolated preparation. Never use the normal worker or set its conversation_id. */
export async function advanceLegacyRelease(host: Host, job: Job): Promise<Outcome> {
  const { config, forge } = host;
  const options = config.legacyReleasePreparation;
  if (
    !options ||
    config.forge !== 'gitlab' ||
    forge.kind !== 'gitlab' ||
    !forge.readVerifiedReleaseRange ||
    job.heldRelease !== true ||
    !job.releaseAuthorization ||
    job.event.repository.full_name !== options.repository ||
    !Number.isSafeInteger(job.created) ||
    job.created <= options.from ||
    isDry(config, options.repository) ||
    !host.canProceed()
  )
    return { status: 'deferred' };
  const transport = createReleasePreparationTransport(options, host.send);
  if (!transport) return { status: 'stop', reason: 'unverified' };
  const directory = config.dataFile + '.legacy-release-preparation';
  const scope = sha(JSON.stringify([new URL(options.endpoint).origin, options.profile, sha(options.apiKey)]));
  const result = await beginLegacyReleaseForReview(
    {
      config,
      forge,
      directory,
      transport,
      scope,
      canProceed: () => host.config.legacyReleasePreparation === options && host.canProceed(),
      readVerifiedRange: (repo, tag) => forge.readVerifiedReleaseRange!(repo, tag),
    },
    job,
  );
  if (!host.canProceed()) return { status: 'deferred' };
  if (result.status !== 'started') {
    switch (result.reason) {
      case 'release_preparation_repository_busy':
        return { status: 'repository_busy' };
      case 'dependencies_open':
        return { status: 'dependencies' };
      case 'issue_unavailable':
      case 'dependencies_unavailable':
      case 'tags_unavailable':
      case 'legacy_release_range_unverified':
        return { status: 'retry' };
      case 'release_preparation_start_unconfirmed':
      case 'release_preparation_receipt_mismatch':
        return { status: 'stop', reason: 'start_unconfirmed' };
      default:
        return { status: 'stop', reason: 'unverified' };
    }
  }
  // A freshly confirmed start is observed on a later pass, including after a process restart.
  if (!result.reused) return { status: 'pending' };
  const polled = await transport.poll(result.conversationId, result.input);
  if (!host.canProceed()) return { status: 'deferred' };
  if (polled.status === 'pending') return { status: 'pending' };
  if (polled.status === 'unavailable') return { status: 'retry' };
  if (polled.status !== 'prepared') return { status: 'stop', reason: 'draft_invalid' };
  const admission = job.releaseAuthorization;
  const filename =
    'draft-' +
    sha(JSON.stringify([admission.repository, admission.issue, admission.login, admission.deliveryId])) +
    '.json';
  try {
    return await withPrivatePlanDirectory(directory, async () => {
      if (!host.canProceed()) return { status: 'deferred' };
      const content = JSON.stringify({ repository: admission.repository, issue: admission.issue, draft: polled.draft });
      const stored = await reservePlanSlot(directory, filename, content);
      if (stored !== 'won' && stored !== 'seen') return { status: 'stop', reason: 'draft_invalid' };
      return (await result.complete()) ? { status: 'prepared' } : { status: 'stop', reason: 'start_unconfirmed' };
    });
  } catch {
    return { status: 'stop', reason: 'draft_invalid' };
  }
}
