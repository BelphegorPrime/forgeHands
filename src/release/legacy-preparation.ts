import { createHash } from 'node:crypto';
import { isDry } from '../dry.ts';
import type { DirectConfig, Job } from '../types.ts';
import { validateLegacyReleaseStart } from './legacy-start-preflight.ts';
import { beginReleasePreparation } from './preparation-attempt.ts';
import type { ReleasePreparationInput, ReleasePreparationTransport } from './preparation-transport.ts';

export interface LegacyPreparationHost {
  config: DirectConfig;
  forge: Parameters<typeof validateLegacyReleaseStart>[2];
  directory: string;
  transport: ReleasePreparationTransport | null;
  scope?: string;
  canProceed?(): boolean;
  /** Trusted adapter: prove a complete bounded range against the current protected branch and selected tag. */
  readVerifiedRange(
    repository: string,
    baselineTag: string,
  ): Promise<{
    baselineTag: string;
    baseline: string;
    source: string;
    changes: ReleasePreparationInput['changes'];
  } | null>;
}

const block = (reason: string) => ({ status: 'blocked', reason }) as const;
function changesDigest(changes: ReleasePreparationInput['changes']) {
  return createHash('sha256')
    .update(JSON.stringify(changes.map(({ sha, subject }) => [sha, subject])))
    .digest('hex');
}

/** Explicit review preparation only; not reachable from an ordinary scheduler, webhook body, or workflow. */
export async function beginLegacyReleaseForReview(host: LegacyPreparationHost, job: Job) {
  const { config, forge, transport } = host;
  const repo = job.event.repository.full_name.toLowerCase();
  if (!transport || host.canProceed?.() === false || isDry(config, repo))
    return block('legacy_release_preparation_disabled');
  try {
    const checked = await validateLegacyReleaseStart(job, config, forge);
    if (checked.status !== 'ready') return checked;
    const plan = checked.plan;
    const baselineTag = plan.baselineTag;
    if (baselineTag === null) return block('legacy_release_baseline_unverified');
    const readRange = () => host.readVerifiedRange(plan.repository, baselineTag);
    const range = await readRange();
    if (!range || range.baselineTag !== baselineTag || !range.changes.length || range.changes.length > 60)
      return block('legacy_release_range_unverified');
    const input: ReleasePreparationInput = {
      repository: plan.repository,
      version: plan.version,
      baseline: range.baseline,
      source: range.source,
      changes: range.changes.map(({ sha, subject }) => ({ sha, subject })),
    };
    const digest = changesDigest(input.changes);
    const result = await beginReleasePreparation(
      host.directory,
      {
        repository: plan.repository,
        issue: plan.issue,
        actor: plan.actor,
        deliveryId: plan.deliveryId,
        baseline: input.baseline,
        source: input.source,
        version: input.version,
        changesDigest: digest,
        scope: host.scope,
      },
      async () => {
        if (host.canProceed?.() === false || isDry(config, plan.repository)) return false;
        const fresh = await validateLegacyReleaseStart(job, config, forge);
        if (fresh.status !== 'ready' || JSON.stringify(fresh.plan) !== JSON.stringify(plan)) return false;
        const current = await readRange();
        return (
          host.canProceed?.() !== false &&
          current?.baselineTag === baselineTag &&
          current.baseline === input.baseline &&
          current.source === input.source &&
          current.changes.length === input.changes.length &&
          changesDigest(current.changes) === digest
        );
      },
      (attemptId) =>
        host.canProceed?.() === false
          ? Promise.resolve({ status: 'invalid_input' } as const)
          : transport.start(input, attemptId),
    );
    return result.status === 'started' ? { ...result, input } : result;
  } catch {
    return block('legacy_release_preparation_unverified');
  }
}
